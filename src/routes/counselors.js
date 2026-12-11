/**
 * Counselor Management Routes  —  /api/counselors/*
 * All routes require Admin role (enforced in index.js via requireAdmin)
 */
const express  = require('express');
const router   = express.Router();
const supabase = require('../db/supabase');
const logger   = require('../logger');
const { invalidateAuthCache } = require('../middleware/auth');
const { approvalSupported, statusOf, syncAuthClaims } = require('../services/accessService');

const toDto = (p, leadsCount = 0) => ({
  id:             p.id,
  fullName:       p.full_name,
  email:          p.email,
  role:           p.role,
  requestedRole:  p.requested_role || (statusOf(p) === 'pending' ? p.role : null),
  phone:          p.phone,
  isActive:       p.is_active,
  approvalStatus: statusOf(p),
  reviewedAt:     p.reviewed_at || null,
  leadsCount,
  createdAt:      p.created_at,
});

/** Persist a profile change, then refresh caches/claims so it applies on the next request. */
async function saveProfile(id, update) {
  const { data, error } = await supabase.from('profiles')
    .update({ ...update, updated_at: new Date().toISOString() })
    .eq('id', id).select().single();
  if (error || !data) return null;
  invalidateAuthCache(id);
  await syncAuthClaims(id, data);
  return data;
}

/**
 * Approve: the role is assigned here, server-side, from the stored request
 * (or the admin's explicit choice) — never from anything the applicant sent.
 */
async function approve(profile, reviewerId, roleOverride) {
  const role = roleOverride || profile.requested_role || profile.role || 'counselor';
  if (!['admin', 'counselor'].includes(role)) throw Object.assign(new Error('Invalid role'), { status: 400 });
  const withApproval = await approvalSupported();
  return saveProfile(profile.id, {
    role,
    is_active: true,
    ...(withApproval ? { approval_status: 'approved', reviewed_by: reviewerUuid(reviewerId), reviewed_at: new Date().toISOString() } : {}),
  });
}

/** reviewed_by is a profiles FK: only store real user ids (not the service key identity). */
const reviewerUuid = id => (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id || '') ? id : null);

async function loadProfile(id) {
  const { data } = await supabase.from('profiles').select('*').eq('id', id).maybeSingle();
  return data || null;
}

// ── GET /api/counselors ── list all counselors (+ admin)
router.get('/', async (req, res) => {
  try {
    const { search, active } = req.query;

    let q = supabase.from('profiles').select('*').order('created_at', { ascending: false });

    if (active !== undefined) q = q.eq('is_active', active === 'true');
    if (search) q = q.ilike('full_name', `%${search}%`);

    const { data, error } = await q;
    if (error) return res.status(500).json({ error: error.message });

    // Attach lead counts
    const ids = (data || []).map(p => p.id);
    let leadCounts = {};
    if (ids.length) {
      const { data: lcRows } = await supabase
        .from('leads')
        .select('assigned_counselor_id')
        .in('assigned_counselor_id', ids);
      (lcRows || []).forEach(r => {
        leadCounts[r.assigned_counselor_id] = (leadCounts[r.assigned_counselor_id] || 0) + 1;
      });
    }

    res.json((data || []).map(p => toDto(p, leadCounts[p.id] || 0)));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/counselors/:id ── single counselor
router.get('/:id', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('profiles')
      .select('*')
      .eq('id', req.params.id)
      .single();
    if (error || !data) return res.status(404).json({ error: 'Counselor not found' });
    res.json(toDto(data));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── POST /api/counselors ── create new counselor (creates Supabase auth user)
router.post('/', async (req, res) => {
  try {
    const { fullName, email, password, phone, role = 'counselor' } = req.body;
    if (!fullName?.trim()) return res.status(400).json({ error: 'Full name is required' });
    if (!email?.trim())    return res.status(400).json({ error: 'Email is required' });
    if (!password || password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }
    if (!['admin','counselor'].includes(role)) {
      return res.status(400).json({ error: 'Role must be admin or counselor' });
    }

    // Create Supabase auth user
    const { data: authData, error: authErr } = await supabase.auth.admin.createUser({
      email:          email.trim().toLowerCase(),
      password,
      email_confirm:  true,
      user_metadata:  { full_name: fullName.trim(), role },
    });
    if (authErr) {
      if (authErr.message?.includes('already registered')) {
        return res.status(409).json({ error: 'A user with this email already exists' });
      }
      return res.status(500).json({ error: authErr.message });
    }

    // Created by an approved admin → approved and active immediately. (Explicit
    // values: the auth trigger now creates every new profile as pending.)
    const withApproval = await approvalSupported();
    const { data: profile, error: profErr } = await supabase
      .from('profiles')
      .upsert({
        id:        authData.user.id,
        full_name: fullName.trim(),
        email:     email.trim().toLowerCase(),
        role,
        phone:     (phone || '').trim(),
        is_active: true,
        ...(withApproval ? { approval_status: 'approved', reviewed_by: reviewerUuid(req.user?.id), reviewed_at: new Date().toISOString() } : {}),
      }, { onConflict: 'id' })
      .select()
      .single();

    if (profErr) {
      await supabase.auth.admin.deleteUser(authData.user.id).catch(() => {});
      return res.status(500).json({ error: profErr.message });
    }
    await syncAuthClaims(profile.id, profile);

    logger.info(`Account created by admin: ${profile.id} (${role})`);
    res.status(201).json(toDto(profile));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── POST /api/counselors/:id/approve ── approve a pending (or rejected) request
// Body (optional): { role: 'admin' | 'counselor' } — defaults to the requested role.
router.post('/:id/approve', async (req, res) => {
  try {
    const profile = await loadProfile(req.params.id);
    if (!profile) return res.status(404).json({ error: 'Account not found' });
    const data = await approve(profile, req.user?.id, req.body?.role);
    if (!data) return res.status(500).json({ error: 'Could not approve the account' });
    logger.info(`Account approved: ${data.id} as ${data.role} by ${req.user?.id}`);
    res.json(toDto(data));
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ── POST /api/counselors/:id/reject ── reject a pending request (cannot sign in)
router.post('/:id/reject', async (req, res) => {
  try {
    if (req.params.id === req.user?.id) return res.status(400).json({ error: 'You cannot reject your own account' });
    const profile = await loadProfile(req.params.id);
    if (!profile) return res.status(404).json({ error: 'Account not found' });
    const withApproval = await approvalSupported();
    const data = await saveProfile(profile.id, {
      is_active: false,
      // Never leave admin rights on a rejected account.
      ...(profile.role === 'admin' && statusOf(profile) !== 'approved' ? { role: 'counselor' } : {}),
      ...(withApproval ? { approval_status: 'rejected', reviewed_by: reviewerUuid(req.user?.id), reviewed_at: new Date().toISOString() } : {}),
    });
    if (!data) return res.status(500).json({ error: 'Could not reject the request' });
    logger.info(`Account request rejected: ${data.id} by ${req.user?.id}`);
    res.json(toDto(data));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── PATCH /api/counselors/:id ── update name/phone/role/active
router.patch('/:id', async (req, res) => {
  try {
    const self = req.params.id === req.user?.id;
    if (req.body.role !== undefined && !['admin','counselor'].includes(req.body.role)) {
      return res.status(400).json({ error: 'Invalid role' });
    }
    if (self && req.body.isActive === false) return res.status(400).json({ error: 'You cannot deactivate your own account' });
    if (self && req.body.role === 'counselor') return res.status(400).json({ error: 'You cannot remove your own admin role' });

    const profile = await loadProfile(req.params.id);
    if (!profile) return res.status(404).json({ error: 'Counselor not found' });

    const update = {};
    if (req.body.fullName !== undefined) update.full_name = String(req.body.fullName).trim();
    if (req.body.phone    !== undefined) update.phone     = String(req.body.phone || '').trim();
    if (req.body.role     !== undefined) update.role      = req.body.role;

    let data;
    if (req.body.isActive === true && statusOf(profile) !== 'approved') {
      // Activating a pending/rejected/deactivated account = approving it, with
      // the requested role (this is what used to leave approved admins as counselors).
      if (Object.keys(update).length) await saveProfile(profile.id, update);
      data = await approve({ ...profile, ...update }, req.user?.id, req.body.role);
    } else {
      if (req.body.isActive === false) {
        update.is_active = false;
        if (await approvalSupported()) update.approval_status = 'deactivated';
      }
      data = Object.keys(update).length ? await saveProfile(profile.id, update) : profile;
    }
    if (!data) return res.status(500).json({ error: 'Could not update the account' });

    logger.info(`Account updated: ${data.id} (role=${data.role}, status=${statusOf(data)})`);
    res.json(toDto(data));
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ── DELETE /api/counselors/:id ── remove auth user (cascades to profile)
router.delete('/:id', async (req, res) => {
  try {
    // Prevent deleting self
    if (req.params.id === req.user?.id) {
      return res.status(400).json({ error: 'You cannot delete your own account' });
    }

    const { error } = await supabase.auth.admin.deleteUser(req.params.id);
    if (error) return res.status(500).json({ error: error.message });

    invalidateAuthCache(req.params.id);
    logger.info(`Counselor deleted: ${req.params.id}`);
    res.json({ ok: true, message: 'Counselor deleted' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/counselors/:id/stats ── performance metrics
router.get('/:id/stats', async (req, res) => {
  try {
    const cid = req.params.id;

    // Fetch all leads assigned to this counselor
    const { data: leads } = await supabase
      .from('leads')
      .select('id, status, lead_category, call_attempts, meeting, lead_score, created_at')
      .eq('assigned_counselor_id', cid);

    const rows = leads || [];
    const totalLeads     = rows.length;
    const hotLeads       = rows.filter(r => r.lead_category === 'hot').length;
    const qualifiedLeads = rows.filter(r => ['qualified','meeting-scheduled','meeting-completed','enrolled'].includes(r.status)).length;
    const enrolled       = rows.filter(r => r.status === 'enrolled').length;
    const meetingsBooked = rows.filter(r => r.meeting?.scheduledAt).length;
    const callsMade      = rows.reduce((s, r) => s + (r.call_attempts || []).length, 0);
    const avgScore       = totalLeads
      ? Math.round(rows.reduce((s, r) => s + (r.lead_score || 0), 0) / totalLeads)
      : 0;

    // Enrollment + payment totals
    const leadIds = rows.map(r => r.id);
    let totalRevenue = 0;
    if (leadIds.length) {
      const { data: pmts } = await supabase
        .from('payments')
        .select('amount_paid, payment_status')
        .in('lead_id', leadIds)
        .in('payment_status', ['paid','partial-paid']);
      totalRevenue = (pmts || []).reduce((s, p) => s + (p.amount_paid || 0), 0);
    }

    // Recent activity (last 5 leads)
    const recentLeads = [...rows]
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
      .slice(0, 5)
      .map(r => ({
        id: r.id, status: r.status, leadCategory: r.lead_category,
        leadScore: r.lead_score, createdAt: r.created_at,
      }));

    res.json({
      totalLeads, hotLeads, qualifiedLeads, enrolled,
      meetingsBooked, callsMade, avgScore, totalRevenue, recentLeads,
      conversionRate: totalLeads ? ((enrolled / totalLeads) * 100).toFixed(1) : '0.0',
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/counselors/:id/leads ── leads assigned to this counselor
router.get('/:id/leads', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('leads')
      .select('id, full_name, email, phone, status, lead_category, lead_score, meeting, last_call_at, call_attempts, created_at')
      .eq('assigned_counselor_id', req.params.id)
      .order('created_at', { ascending: false })
      .limit(200);

    if (error) return res.status(500).json({ error: error.message });

    res.json((data || []).map(r => ({
      id:           r.id, _id: r.id,
      fullName:     r.full_name, email: r.email, phone: r.phone,
      status:       r.status, leadCategory: r.lead_category, leadScore: r.lead_score,
      meeting:      r.meeting, lastCallAt: r.last_call_at, callAttempts: r.call_attempts || [], createdAt: r.created_at,
    })));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── POST /api/counselors/:id/assign ── assign leads to this counselor
router.post('/:id/assign', async (req, res) => {
  try {
    const { leadIds } = req.body;
    if (!Array.isArray(leadIds) || !leadIds.length) {
      return res.status(400).json({ error: 'leadIds array is required' });
    }

    const { error } = await supabase
      .from('leads')
      .update({
        assigned_counselor_id: req.params.id,
        counselor_id: req.params.id,
        updated_at: new Date().toISOString()
      })
      .in('id', leadIds);

    if (error) return res.status(500).json({ error: error.message });

    logger.info(`Assigned ${leadIds.length} leads to counselor ${req.params.id}`);
    res.json({ ok: true, assigned: leadIds.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/counselors/:id/enrollments ── enrollments for leads assigned to counselor
router.get('/:id/enrollments', async (req, res) => {
  try {
    const { data: leads } = await supabase
      .from('leads')
      .select('id')
      .eq('assigned_counselor_id', req.params.id);
    const leadIds = (leads || []).map(l => l.id);
    if (!leadIds.length) return res.json([]);

    const { data: enrollments, error } = await supabase
      .from('enrollments')
      .select('*')
      .in('lead_id', leadIds)
      .order('created_at', { ascending: false });

    if (error) return res.status(500).json({ error: error.message });

    res.json((enrollments || []).map(e => ({
      id: e.id,
      _id: e.id,
      leadId: e.lead_id,
      studentName: e.student_name,
      grade: e.grade,
      program: e.program,
      learningMode: e.learning_mode,
      paymentPlan: e.payment_plan,
      programFee: e.program_fee,
      enrollmentStatus: e.enrollment_status,
      notes: e.notes,
      createdAt: e.created_at,
    })));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/counselors/:id/followups ── follow-up tasks for leads assigned to counselor
router.get('/:id/followups', async (req, res) => {
  try {
    const { data: leads } = await supabase
      .from('leads')
      .select('id')
      .eq('assigned_counselor_id', req.params.id);
    const leadIds = (leads || []).map(l => l.id);
    if (!leadIds.length) return res.json([]);

    const { data: followups, error } = await supabase
      .from('follow_ups')
      .select('*')
      .in('lead_id', leadIds)
      .order('scheduled_date', { ascending: true });

    if (error) return res.status(500).json({ error: error.message });

    // Enrich with lead name
    const { data: leadNames } = await supabase
      .from('leads')
      .select('id, full_name, email, status')
      .in('id', leadIds);
    const leadMap = {};
    (leadNames || []).forEach(l => { leadMap[l.id] = l; });

    res.json((followups || []).map(f => ({
      ...f,
      leadName: leadMap[f.lead_id]?.full_name || 'Unknown',
      leadEmail: leadMap[f.lead_id]?.email || '',
      leadStatus: leadMap[f.lead_id]?.status || '',
    })));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;

