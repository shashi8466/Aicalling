/**
 * Book a Demo requests.
 *
 *   publicRouter  → mounted at /public/demo-requests  (no login; visitors submit)
 *   adminRouter   → mounted at /api/demo-requests     (requireAuth + requireAdmin)
 *
 * Rows live in public.demo_requests (supabase/migration_auth_approval_and_demo.sql).
 * The table has RLS with no public policy, so the only way in for visitors is
 * POST here: validated, rate-limited, duplicate-checked, inserted with the
 * service role. Visitors can never read submissions.
 */
const express  = require('express');
const supabase = require('../db/supabase');
const logger   = require('../logger');

const publicRouter = express.Router();
const adminRouter  = express.Router();

const STATUSES = ['new', 'contacted', 'converted', 'closed'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const LIMITS = { name: 120, email: 254, phone: 32, message: 2000, notes: 5000 };
const NOT_READY = 'Demo requests are not set up yet. Run supabase/migration_auth_approval_and_demo.sql in Supabase.';

const isMissingTable = err => err && (err.code === 'PGRST205' || err.code === '42P01' || /does not exist|could not find the table/i.test(err.message || ''));
const clean = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const phoneDigits = p => String(p || '').replace(/\D/g, '');
const escHtml = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function validate(body) {
  const fullName = clean(body.fullName, LIMITS.name + 1);
  const email    = clean(body.email, LIMITS.email + 1).toLowerCase();
  const phone    = clean(body.phone, LIMITS.phone + 1);
  const message  = String(body.message ?? '').trim().slice(0, LIMITS.message + 1);
  const errors = {};
  if (!fullName) errors.fullName = 'Full name is required';
  else if (fullName.length > LIMITS.name) errors.fullName = 'Name is too long';
  if (!email) errors.email = 'Email address is required';
  else if (email.length > LIMITS.email || !EMAIL_RE.test(email)) errors.email = 'Enter a valid email address';
  if (!phone) errors.phone = 'Phone number is required';
  else if (!/^[+\d][\d\s().-]*$/.test(phone) || phoneDigits(phone).length < 7 || phoneDigits(phone).length > 15) errors.phone = 'Enter a valid phone number (7–15 digits)';
  if (!message) errors.message = 'Message is required';
  else if (message.length > LIMITS.message) errors.message = `Message must be under ${LIMITS.message} characters`;
  return { errors, row: { full_name: fullName, email, phone, message } };
}

// ── Simple per-IP rate limit (in memory): 5 submissions / 10 minutes ────────
const WINDOW_MS = 10 * 60 * 1000, MAX_PER_WINDOW = 5;
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter(t => now - t < WINDOW_MS);
  if (recent.length >= MAX_PER_WINDOW) { hits.set(ip, recent); return true; }
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some(t => now - t < WINDOW_MS)) hits.delete(k);
  return false;
}
// The hosting proxy appends the real client address as the LAST entry; earlier
// entries can be set by the visitor, so they are not used for rate limiting.
const clientIp = req => String(req.headers['x-forwarded-for'] || '').split(',').pop().trim() || req.ip || 'unknown';

// ── POST /public/demo-requests ── visitor submission ─────────────────────────
publicRouter.post('/', async (req, res) => {
  try {
    const body = req.body || {};
    if (body.website) return res.status(201).json({ ok: true }); // honeypot: bots fill hidden fields

    const { errors, row } = validate(body);
    if (Object.keys(errors).length) {
      return res.status(400).json({ error: Object.values(errors)[0], fields: errors });
    }
    if (rateLimited(clientIp(req))) {
      return res.status(429).json({ error: 'Too many requests. Please wait a few minutes and try again.' });
    }

    // Duplicate guard: same email + same message within 10 minutes.
    const since = new Date(Date.now() - WINDOW_MS).toISOString();
    const { data: dup, error: dupErr } = await supabase.from('demo_requests')
      .select('id').eq('email', row.email).eq('message', row.message).gte('created_at', since).limit(1);
    if (isMissingTable(dupErr)) return res.status(503).json({ error: 'Demo requests are temporarily unavailable. Please try again later.' });
    if (dup && dup.length) {
      return res.status(200).json({ ok: true, duplicate: true, message: 'We already have your request — our team will contact you soon.' });
    }

    const { data, error } = await supabase.from('demo_requests')
      .insert({ ...row, status: 'new' }).select('id, created_at').single();
    if (error) {
      logger.error('demo request insert failed', { msg: error.message });
      return res.status(isMissingTable(error) ? 503 : 500).json({ error: 'Could not submit your request. Please try again later.' });
    }

    logger.info(`Demo request received: ${data.id}`);
    if (process.env.DEMO_REQUEST_NOTIFY !== 'false') {
      try {
        require('../services/emailService').sendAdminNotification(
          'New Book a Demo request',
          `<strong>${escHtml(row.full_name)}</strong> (${escHtml(row.email)}, ${escHtml(row.phone)}) requested a demo:<br><br>${escHtml(row.message).replace(/\n/g, '<br>')}<br><br>View it in Admin → Demo Requests.`
        ).catch(() => {});
      } catch (_) { /* notification is optional */ }
    }
    res.status(201).json({ ok: true, id: data.id, message: 'Thank you! Your demo request has been received. Our team will contact you shortly.' });
  } catch (e) {
    logger.error('demo request failed', { msg: e.message });
    res.status(500).json({ error: 'Could not submit your request. Please try again later.' });
  }
});

// ── Admin ────────────────────────────────────────────────────────────────────
const toDto = r => ({
  id: r.id, fullName: r.full_name, email: r.email, phone: r.phone, message: r.message,
  status: r.status, adminNotes: r.admin_notes || '', createdAt: r.created_at, updatedAt: r.updated_at,
});

/** Shared filters: search (name/email/phone), status, from/to (ISO timestamps). */
function applyFilters(q, { search, status, from, to }) {
  if (status && STATUSES.includes(status)) q = q.eq('status', status);
  if (from && !isNaN(Date.parse(from))) q = q.gte('created_at', new Date(from).toISOString());
  if (to && !isNaN(Date.parse(to)))     q = q.lte('created_at', new Date(to).toISOString());
  // Strip PostgREST filter syntax characters before building the OR filter.
  const s = String(search || '').replace(/[,()*%\\:"']/g, ' ').trim().slice(0, 100);
  if (s) q = q.or(`full_name.ilike.*${s}*,email.ilike.*${s}*,phone.ilike.*${s}*`);
  return q;
}

// GET /api/demo-requests?search=&status=&from=&to=&page=1&limit=25
adminRouter.get('/', async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 25, 1), 200);
    const page  = Math.max(parseInt(req.query.page, 10) || 1, 1);
    let q = supabase.from('demo_requests').select('*', { count: 'exact' })
      .order('created_at', { ascending: false })
      .range((page - 1) * limit, page * limit - 1);
    q = applyFilters(q, req.query);
    const [{ data, error, count }, all] = await Promise.all([
      q, supabase.from('demo_requests').select('status'),
    ]);
    if (error) {
      if (isMissingTable(error)) return res.json({ setupRequired: true, message: NOT_READY, requests: [], total: 0, counts: {} });
      return res.status(500).json({ error: error.message });
    }
    const counts = { all: 0, new: 0, contacted: 0, converted: 0, closed: 0 };
    for (const r of all.data || []) { counts.all++; if (counts[r.status] !== undefined) counts[r.status]++; }
    res.json({ requests: (data || []).map(toDto), total: count || 0, page, limit, counts });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/demo-requests/summary → { new, total } for the sidebar badge
adminRouter.get('/summary', async (_req, res) => {
  const [n, t] = await Promise.all([
    supabase.from('demo_requests').select('id', { count: 'exact', head: true }).eq('status', 'new'),
    supabase.from('demo_requests').select('id', { count: 'exact', head: true }),
  ]);
  if (n.error) return res.json({ new: 0, total: 0, setupRequired: isMissingTable(n.error) });
  res.json({ new: n.count || 0, total: t.count || 0 });
});

// GET /api/demo-requests/export.csv (same filters as the list, no paging)
adminRouter.get('/export.csv', async (req, res) => {
  try {
    let q = supabase.from('demo_requests').select('*').order('created_at', { ascending: false }).limit(10000);
    q = applyFilters(q, req.query);
    const { data, error } = await q;
    if (error) return res.status(isMissingTable(error) ? 503 : 500).json({ error: isMissingTable(error) ? NOT_READY : error.message });
    // Quote every cell; prefix formula-looking values so spreadsheets don't execute them.
    const cell = v => {
      let s = String(v ?? '');
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return '"' + s.replace(/"/g, '""') + '"';
    };
    const head = ['Name', 'Email', 'Phone', 'Message', 'Status', 'Admin Notes', 'Submitted At', 'Updated At'];
    const lines = (data || []).map(r => [r.full_name, r.email, r.phone, r.message, r.status, r.admin_notes, r.created_at, r.updated_at].map(cell).join(','));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="demo_requests.csv"');
    res.send('﻿' + [head.map(cell).join(','), ...lines].join('\r\n'));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/demo-requests/:id
adminRouter.get('/:id', async (req, res) => {
  const { data, error } = await supabase.from('demo_requests').select('*').eq('id', req.params.id).maybeSingle();
  if (error || !data) return res.status(404).json({ error: 'Demo request not found' });
  res.json(toDto(data));
});

// PATCH /api/demo-requests/:id  { status?, adminNotes? }
adminRouter.patch('/:id', async (req, res) => {
  const update = {};
  if (req.body?.status !== undefined) {
    if (!STATUSES.includes(req.body.status)) return res.status(400).json({ error: 'Status must be New, Contacted, Converted or Closed' });
    update.status = req.body.status;
  }
  if (req.body?.adminNotes !== undefined) {
    const notes = String(req.body.adminNotes ?? '');
    if (notes.length > LIMITS.notes) return res.status(400).json({ error: `Notes must be under ${LIMITS.notes} characters` });
    update.admin_notes = notes;
  }
  if (!Object.keys(update).length) return res.status(400).json({ error: 'Nothing to update' });
  const { data, error } = await supabase.from('demo_requests').update(update).eq('id', req.params.id).select().maybeSingle();
  if (error || !data) return res.status(404).json({ error: 'Demo request not found' });
  logger.info(`Demo request ${data.id} updated by ${req.user?.id}: ${Object.keys(update).join(', ')}`);
  res.json(toDto(data));
});

// DELETE /api/demo-requests/:id
adminRouter.delete('/:id', async (req, res) => {
  const { data, error } = await supabase.from('demo_requests').delete().eq('id', req.params.id).select('id');
  if (error) return res.status(500).json({ error: error.message });
  if (!data || !data.length) return res.status(404).json({ error: 'Demo request not found' });
  logger.info(`Demo request ${req.params.id} deleted by ${req.user?.id}`);
  res.json({ ok: true });
});

module.exports = { publicRouter, adminRouter };
