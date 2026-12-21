/**
 * Dashboard API Routes — Supabase-backed
 * All endpoints under /api/*  (same surface as before)
 */
const express   = require('express');
const router    = express.Router();
const axios     = require('axios');
const supabase  = require('../db/supabase');
const Lead      = require('../models/Lead');
const MeetingRecording = require('../models/MeetingRecording');
const MeetingTranscript = require('../models/MeetingTranscript');
const MeetingAnalysis = require('../models/MeetingAnalysis');
const poller    = require('../jobs/poller');
const twilioSvc = require('../services/twilioService');
const sheetsSvc = require('../services/sheetsService');
const emailSvc  = require('../services/emailService');
const cfg       = require('../config');
const logger    = require('../logger');

// ── JS aggregation helpers ────────────────────────────────────────────────────
function groupBy(arr, key) {
  const m = {};
  for (const item of arr) {
    const k = item[key] ?? 'unknown';
    m[k] = (m[k] || 0) + 1;
  }
  return Object.entries(m).map(([_id, count]) => ({ _id, count }));
}

// ── Role-based Lead Filter Helper ──────────────────────────────────────────
function applyCounselorLeadFilter(q, profile, requestedCounselorId = null, tablePrefix = '') {
  const colC = tablePrefix ? `${tablePrefix}.counselor_id` : 'counselor_id';
  const colA = tablePrefix ? `${tablePrefix}.assigned_counselor_id` : 'assigned_counselor_id';
  const colB = tablePrefix ? `${tablePrefix}.created_by` : 'created_by';

  if (profile?.role !== 'admin') {
    const uid = profile?.id;
    if (!uid) return q;
    return q.or(`${colC}.eq.${uid},${colA}.eq.${uid},${colB}.eq.${uid}`);
  }

  if (requestedCounselorId && requestedCounselorId !== 'all') {
    return q.or(`${colC}.eq.${requestedCounselorId},${colA}.eq.${requestedCounselorId},${colB}.eq.${requestedCounselorId}`);
  }

  return q;
}

// Stats cache — per counselor key. Stale-while-revalidate: a cached result is
// returned immediately and recomputed in the background once it's older than
// STATS_TTL_MS, so the dashboard never waits on the full-table scan unless the
// cache is cold or very old.
const _statsCache = {};
const _statsInflight = {};
const STATS_TTL_MS = 15000;          // refresh in the background after 15s
const STATS_MAX_STALE_MS = 5 * 60000; // older than this → wait for fresh data

router.get('/stats', async (req, res) => {
  try {
    const isAdmin = req.profile?.role === 'admin';
    const counselorFilter = !isAdmin ? req.profile.id : (req.query.counselorId || 'all');
    const scopeId = !isAdmin ? req.profile.id
      : (req.query.counselorId && req.query.counselorId !== 'all' ? req.query.counselorId : null);
    const cacheKey = counselorFilter;
    const cacheEntry = _statsCache[cacheKey];

    if (cacheEntry) {
      const age = Date.now() - cacheEntry.timestamp;
      if (age < STATS_MAX_STALE_MS) {
        if (age >= STATS_TTL_MS) refreshStats(cacheKey, scopeId, req.profile).catch(() => {});
        return res.json(cacheEntry.data);
      }
    }
    res.json(await refreshStats(cacheKey, scopeId, req.profile));
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// One computation per cache key at a time; concurrent requests share it.
function refreshStats(cacheKey, counselorId, profile) {
  if (!_statsInflight[cacheKey]) {
    _statsInflight[cacheKey] = computeStats(counselorId, profile)
      .then(data => { _statsCache[cacheKey] = { data, timestamp: Date.now() }; return data; })
      .finally(() => { delete _statsInflight[cacheKey]; });
  }
  return _statsInflight[cacheKey];
}

async function computeStats(counselorId, profile) {
    let q = supabase
      .from('leads')
      .select('status, lead_category, lead_score, call_attempts, counselor_id, assigned_counselor_id, created_by')
      .neq('source', 'Prep365');

    q = applyCounselorLeadFilter(q, profile, counselorId);

    const { data: rows, error } = await q;

    if (error) throw new Error(error.message);
    const all = rows || [];

    // Compute all counts in JS — zero extra round-trips
    let newLeads=0, queued=0, calling=0, contacted=0, qualified=0,
        meetingsScheduled=0, meetingsCompleted=0, enrolled=0, lost=0,
        hot=0, warm=0, cold=0, callsCompleted=0, callsTotal=0, totalScore=0;

    for (const r of all) {
      switch (r.status) {
        case 'new':                 newLeads++;          break;
        case 'queued':              queued++;            break;
        case 'calling':             calling++;           break;
        case 'contacted':           contacted++;         break;
        case 'qualified':           qualified++;         break;
        case 'meeting-scheduled':   meetingsScheduled++; break;
        case 'meeting-completed':   meetingsCompleted++; break;
        case 'enrolled':            enrolled++;          break;
        case 'lost':                lost++;              break;
      }
      switch (r.lead_category) {
        case 'hot':  hot++;  break;
        case 'warm': warm++; break;
        case 'cold': cold++; break;
      }
      totalScore += r.lead_score || 0;
      const attempts = r.call_attempts || [];
      callsTotal += attempts.length;
      callsCompleted += attempts.filter(a => a.status === 'completed').length;
    }

    const total = all.length;
    const avgScore = total ? Math.round(totalScore / total) : 0;
    const conversionRate = total ? ((enrolled / total) * 100).toFixed(1) : '0.0';
    const meetingRate = contacted
      ? ((meetingsScheduled / (contacted + meetingsScheduled)) * 100).toFixed(1)
      : '0.0';

    const statsData = {
      total, new: newLeads, queued, calling, contacted, qualified,
      meetingsScheduled, meetingsCompleted, enrolled, lost,
      hot, warm, cold, callsCompleted, callsTotal, avgScore,
      conversionRate, meetingRate,
    };
    return statsData;
}

// ═══════════════════════════════════════════════════════════════════════
//   ANALYTICS
// ═══════════════════════════════════════════════════════════════════════
router.get('/analytics', async (req, res) => {
  try {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 86400000);

    let q = supabase
      .from('leads')
      .select('source, course_interest, call_attempts, created_at, counselor_id, assigned_counselor_id, created_by')
      .neq('source', 'Prep365');

    q = applyCounselorLeadFilter(q, req.profile, req.query.counselorId);

    const { data: allLeads } = await q;

    const rows = allLeads || [];

    // By source
    const bySource = groupBy(rows, 'source');

    // By program (top 6, non-empty)
    const byProgram = Object.entries(
      rows
        .filter(r => r.course_interest)
        .reduce((m, r) => { m[r.course_interest] = (m[r.course_interest] || 0) + 1; return m; }, {})
    )
      .map(([_id, count]) => ({ _id, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 6);

    // Daily new leads (last 30 days)
    const recentLeads = rows.filter(r => new Date(r.created_at) >= thirtyDaysAgo);
    const dailyMap = {};
    recentLeads.forEach(r => {
      const day = new Date(r.created_at).toISOString().slice(0, 10);
      dailyMap[day] = (dailyMap[day] || 0) + 1;
    });
    const dailyLeads = Object.entries(dailyMap)
      .map(([_id, count]) => ({ _id, count }))
      .sort((a, b) => a._id.localeCompare(b._id));

    // Sentiment breakdown from callAttempts
    const sentimentMap = {};
    rows.forEach(r => {
      (r.call_attempts || []).forEach(ca => {
        if (ca.sentiment) sentimentMap[ca.sentiment] = (sentimentMap[ca.sentiment] || 0) + 1;
      });
    });
    const sentiment = Object.entries(sentimentMap).map(([_id, count]) => ({ _id, count }));

    res.json({ bySource, byProgram, dailyLeads, sentiment });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════
//   LEADS
// ═══════════════════════════════════════════════════════════════════════
router.get('/leads', async (req, res) => {
  try {
    const { status, category, search, campaignId, counselorId, page = 1, limit = 50 } = req.query;
    const limitNum = parseInt(limit, 10) || 50;
    const offset = (parseInt(page, 10) - 1) * limitNum;

    // Build Supabase query directly — skip heavy JS-model layer for the list view
    // Only fetch columns needed for the table. Omit call_attempts.transcript (huge).
    let q = supabase
      .from('leads')
      .select('id, full_name, email, phone, parent_name, parent_email, grade, course_interest, status, lead_score, lead_category, total_call_attempts, last_call_at, next_retry_at, campaign_id, meeting, meeting_status, created_at, call_attempts, qualification, is_qualified, sheet_row_index, notes, country_code, country, time_zone, counselor_id, assigned_counselor_id, created_by', { count: 'exact' })
      .order('lead_score', { ascending: false })
      .order('created_at', { ascending: false })
      .range(offset, offset + limitNum - 1);

    q = applyCounselorLeadFilter(q, req.profile, counselorId);

    if (status)   q = q.eq('status', status);
    if (category) q = q.eq('lead_category', category);
    if (campaignId === '__none__') q = q.is('campaign_id', null);
    else if (campaignId) q = q.eq('campaign_id', campaignId);
    // Strip PostgREST filter syntax chars — a phone like "(555) 123-4567" would
    // otherwise break the or() expression and 500 the whole request.
    const term = String(search || '').replace(/[,()*%\\]/g, ' ').trim();
    if (term) {
      q = q.or(`full_name.ilike.%${term}%,email.ilike.%${term}%,phone.ilike.%${term}%`);
    }

    if (req.query.source) {
      q = q.eq('source', req.query.source);
    } else {
      q = q.neq('source', 'Prep365');
    }

    const { data, count, error } = await q;
    if (error) throw new Error(error.message);

    // Convert to camelCase for the dashboard, strip transcript from call_attempts
    const { rowToAPI } = require('../db/document');
    const leads = (data || []).map(row => {
      const doc = rowToAPI(row);
      // Strip large transcript field to keep payload small
      if (doc.callAttempts) {
        doc.callAttempts = doc.callAttempts.map(({ transcript, ...rest }) => rest);
      }
      return doc;
    });

    res.json({ leads, total: count || leads.length, page: parseInt(page, 10) || 1, limit: limitNum });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});



router.get('/leads/export', async (req, res) => {
  try {
    let q = supabase.from('leads').select('*').neq('source', 'Prep365').order('created_at', { ascending: false }).limit(5000);
    q = applyCounselorLeadFilter(q, req.profile);
    const { data: leadsRows, error: expErr } = await q;
    if (expErr) throw expErr;
    const { rowToAPI } = require('../db/document');
    const leads = (leadsRows || []).map(rowToAPI);
    const headers = ['Full Name','Grade','Email','Phone','Parent Name','Parent Email',
      'Course','Status','Lead Score','Category','Call Attempts','Last Call',
      'Meeting Date','Meet Link','Created'];
    const rows = leads.map(l => [
      l.fullName, l.grade, l.email, l.phone,
      l.parentName || '', l.parentEmail || '', l.courseInterest || '',
      l.status, l.leadScore, l.leadCategory,
      l.totalCallAttempts || 0,
      l.lastCallAt ? new Date(l.lastCallAt).toISOString() : '',
      l.meeting?.scheduledAt ? new Date(l.meeting.scheduledAt).toISOString() : '',
      l.meeting?.meetLink || '',
      new Date(l.createdAt).toISOString(),
    ]);
    const csv = [headers, ...rows]
      .map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(','))
      .join('\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="leads-${new Date().toISOString().slice(0,10)}.csv"`);
    res.send(csv);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/leads/:id', async (req, res) => {
  try {
    const id = req.params.id.trim();
    // Validate UUID format to avoid unnecessary DB calls
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      return res.status(400).json({ error: `Invalid lead ID format: "${id}"` });
    }

    // Fetch directly from Supabase with full diagnostics
    let q = supabase.from('leads').select('*').eq('id', id);
    q = applyCounselorLeadFilter(q, req.profile);
    const { data: row, error: dbErr } = await q.single();

    if (dbErr) {
      logger.error('GET /leads/:id — Supabase error', { id, code: dbErr.code, msg: dbErr.message });
      if (dbErr.code === 'PGRST116') return res.status(404).json({ error: 'Lead not found', id });
      return res.status(500).json({ error: dbErr.message });
    }
    if (!row) {
      logger.warn('GET /leads/:id — row not found', { id });
      return res.status(404).json({ error: 'Lead not found', id });
    }

    const { rowToAPI } = require('../db/document');
    const lead = rowToAPI(row);

    // Fetch the latest meeting from meetings table
    const { data: latestMeeting } = await supabase
      .from('meetings')
      .select('*')
      .eq('lead_id', id)
      .order('scheduled_at', { ascending: false })
      .limit(1)
      .single();

    if (latestMeeting) {
      lead.meeting = {
        id: latestMeeting.id,
        scheduledAt: latestMeeting.scheduled_at,
        meetLink: latestMeeting.meet_link,
        hostMeetLink: latestMeeting.meet_link,
        roomName: latestMeeting.room_name,
        status: latestMeeting.status,
        date: latestMeeting.date,
        time: latestMeeting.time,
        timezone: latestMeeting.timezone,
      };
    }

    res.json(lead);
  } catch(e) {
    logger.error('GET /leads/:id — unexpected error', { id: req.params.id, msg: e.message });
    res.status(500).json({ error: e.message });
  }
});

router.get('/leads/:id/recording/:attemptIdx', async (req, res) => {
  try {
    const lead = await Lead.findById(req.params.id);
    if (!lead) return res.status(404).type('text/plain').send('Lead not found');

    const attempt = (lead.callAttempts || [])[parseInt(req.params.attemptIdx)];
    if (!attempt?.recordingUrl) return res.status(204).end();

    const auth = Buffer.from(`${cfg.twilio.accountSid}:${cfg.twilio.authToken}`).toString('base64');
    const stream = await axios.get(attempt.recordingUrl, {
      headers: { Authorization: `Basic ${auth}` },
      responseType: 'stream',
      validateStatus: () => true,
    });
    if (stream.status !== 200) return res.status(204).end();

    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    stream.data.pipe(res);
  } catch(e) {
    logger.error('Recording stream error', { msg: e.message });
    res.status(204).end();
  }
});

// AI Meeting Recording — most recent meeting recording for this lead, as a
// short-lived signed URL for <audio>/<video> playback or download.
router.get('/leads/:id/meeting-recording', async (req, res) => {
  try {
    const rec = await MeetingRecording.findOne({ leadId: req.params.id });
    if (!rec) return res.status(204).end();
    if (rec.status === 'failed' || !rec.storagePath) {
      return res.json({ status: rec.status, durationSeconds: rec.durationSeconds || 0 });
    }
    const { data, error } = await supabase.storage
      .from(cfg.supabaseStorage.bucket)
      .createSignedUrl(rec.storagePath, 3600); // 1 hour
    if (error) {
      logger.error('Meeting recording signed URL error', { msg: error.message });
      return res.json({ status: rec.status, durationSeconds: rec.durationSeconds || 0 });
    }
    res.json({ status: rec.status, durationSeconds: rec.durationSeconds || 0, url: data.signedUrl });
  } catch (e) {
    logger.error('Meeting recording lookup error', { msg: e.message });
    res.status(500).json({ error: e.message });
  }
});

// AI Meeting Transcription — speaker-labeled, timestamped transcript for this lead's meeting.
router.get('/leads/:id/meeting-transcript', async (req, res) => {
  try {
    const transcript = await MeetingTranscript.findOne({ leadId: req.params.id });
    if (!transcript) return res.status(204).end();
    res.json({ fullText: transcript.fullText, segments: transcript.segments || [], language: transcript.language });
  } catch (e) {
    logger.error('Meeting transcript lookup error', { msg: e.message });
    res.status(500).json({ error: e.message });
  }
});

// AI Meeting Intelligence (Phase 2) — summary, action items, sentiment timeline, conversation intelligence.
router.get('/leads/:id/meeting-analysis', async (req, res) => {
  try {
    const analysis = await MeetingAnalysis.findOne({ leadId: req.params.id });
    if (!analysis) return res.status(204).end();
    res.json({
      _id: analysis._id,
      summary: analysis.summary,
      actionItems: analysis.actionItems || [],
      sentimentTimeline: analysis.sentimentTimeline || [],
      intelligence: analysis.intelligence || {},
    });
  } catch (e) {
    logger.error('Meeting analysis lookup error', { msg: e.message });
    res.status(500).json({ error: e.message });
  }
});

// Toggle a single action item's done state (counselor checks it off in the CRM).
router.patch('/leads/:id/meeting-analysis/action-item', async (req, res) => {
  try {
    const { index, done } = req.body;
    const analysis = await MeetingAnalysis.findOne({ leadId: req.params.id });
    if (!analysis) return res.status(404).json({ error: 'No meeting analysis found for this lead' });
    const items = analysis.actionItems || [];
    if (!items[index]) return res.status(400).json({ error: 'Invalid action item index' });
    items[index].done = !!done;
    const updated = await MeetingAnalysis.findByIdAndUpdate(analysis._id, { actionItems: items });
    res.json({ actionItems: updated.actionItems });
  } catch (e) {
    logger.error('Meeting action-item toggle error', { msg: e.message });
    res.status(500).json({ error: e.message });
  }
});

router.post('/leads/:id/call', async (req, res) => {
  try {
    const lead = await Lead.findById(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    let formattedPhone = lead.phone ? lead.phone.replace(/[^\d+]/g, '') : '';
    if (formattedPhone.length === 10 && /^\d{10}$/.test(formattedPhone)) formattedPhone = '+1' + formattedPhone;
    else if (formattedPhone.length === 11 && /^1\d{10}$/.test(formattedPhone)) formattedPhone = '+' + formattedPhone;
    else if (formattedPhone.startsWith('00')) formattedPhone = '+' + formattedPhone.substring(2);
    else if (!formattedPhone.startsWith('+') && /^\d+$/.test(formattedPhone)) formattedPhone = '+' + formattedPhone;

    if (!formattedPhone || !/^\+[1-9]\d{6,14}$/.test(formattedPhone)) {
      return res.status(400).json({ error: `Invalid phone number "${lead.phone}". Must be E.164 (e.g. +14155551234).` });
    }
    
    // Save normalized phone back to lead
    if (lead.phone !== formattedPhone) {
      lead.phone = formattedPhone;
    }

    const { getCurrentUrl } = require('../utils/tunnel');
    const baseUrl = getCurrentUrl() || cfg.server.baseUrl;
    if (!baseUrl || baseUrl.includes('localhost') || baseUrl.includes('your-ngrok')) {
      return res.status(503).json({ error: 'Public tunnel is not active. Cannot place call — Twilio webhooks would fail.' });
    }

    // Accept a campaignType hint from the dashboard (e.g. 'sat-batch').
    // This lets the webhook pick the right script even before the campaigns table exists.
    // Falls back to the lead's own campaignId → DB lookup → demo default.
    const campaignSvc = require('../services/campaignService');
    const campaignReg = require('../campaigns/registry');
    let campaignId = (req.body && req.body.campaignId) || (req.body && req.body.campaignType) || null;
    let campaignVars = (req.body && req.body.campaignVars) || null;
    // If not supplied by caller, try to resolve from the lead's stored campaignId
    if (!campaignId && lead.campaignId) {
      campaignId = lead.campaignId;
    }
    
    // Save campaignVars on the lead object to avoid Twilio URL length limits
    if (campaignVars) {
      lead.campaignVars = campaignVars;
    }

    lead.status = 'calling';
    lead.totalCallAttempts = (lead.totalCallAttempts || 0) + 1;
    lead.lastCallAt = new Date().toISOString();
    lead.callAttempts = lead.callAttempts || [];
    lead.callAttempts.push({
      attemptNumber: lead.totalCallAttempts,
      startTime:     new Date().toISOString(),
      status:        'initiated',
      campaignId:    campaignId,
      campaignVars:  campaignVars,
    });
    await lead.save();

    logger.info(`Manual call requested → ${lead.fullName} ${lead.phone} via ${baseUrl}` +
      (campaignId ? ` [campaignId: ${campaignId}]` : ''));

    let callSid;
    try {
      const result = await twilioSvc.call(lead, baseUrl, campaignId, campaignVars);
      callSid = result.callSid;
    } catch (twilioErr) {
      lead.status = 'queued';
      lead.totalCallAttempts -= 1;
      lead.callAttempts.pop();
      await lead.save();
      logger.error('Twilio call rejected:', twilioErr.message);
      return res.status(502).json({ error: `Twilio error: ${twilioErr.message}` });
    }

    lead.callAttempts[lead.callAttempts.length - 1].callSid = callSid;
    await lead.save();

    res.json({ ok: true, callSid, message: `Calling ${lead.fullName} at ${lead.phone}` });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Every bulk-calling entry point (Leads, Classes → Entire / Selected, custom
// campaigns) lands here and goes through the one shared queue.
router.post('/leads/bulk-call', async (req, res) => {
  try {
    const { leadIds, classId, campaignId, campaignVars } = req.body;

    let targetIds = leadIds;
    let label = '';
    if (classId) {
      // Entire class = every current member at launch time.
      const StudentClass = require('../models/StudentClass');
      const students = await StudentClass.getStudentsInClass(classId);
      targetIds = students.map(s => s.id);
      const cls = await StudentClass.findById(classId).catch(() => null);
      label = cls?.name || '';
    }

    if (!Array.isArray(targetIds) || !targetIds.length) {
      return res.status(400).json({ error: 'leadIds array or classId is required, and must not be empty' });
    }

    const { getCurrentUrl } = require('../utils/tunnel');
    const baseUrl = getCurrentUrl() || cfg.server.baseUrl;
    if (!baseUrl || baseUrl.includes('localhost') || baseUrl.includes('your-ngrok')) {
      return res.status(503).json({ error: 'Public tunnel is not active. Cannot place call — webhooks would fail.' });
    }

    const bulkCalls = require('../services/bulkCallService');
    const run = await bulkCalls.enqueue({
      leadIds: targetIds,
      campaignId,
      campaignVars,
      classId: classId || null,
      counselor: req.profile?.email || req.user?.email || 'system',
      label: [label, campaignId].filter(Boolean).join(' · '),
    });

    res.json({
      ok: true,
      runId: run.runId,
      queued: run.queued,
      skipped: run.skipped,
      failed: run.failed,
      skippedDetails: run.skippedDetails,
      message: `Queued ${run.queued} for AI calling` +
        (run.skipped + run.failed ? ` (${run.skipped + run.failed} not dialed)` : '') + '.',
    });
  } catch (e) {
    logger.error('Bulk call launch failed', { msg: e.message });
    res.status(500).json({ error: e.message });
  }
});

// Live progress for bulk-call runs (active + finished in the last few hours).
router.get('/bulk-calls', (req, res) => {
  res.json(require('../services/bulkCallService').list());
});

// One run with per-student diagnostics (timestamps, call IDs, errors).
router.get('/bulk-calls/:runId', (req, res) => {
  const run = require('../services/bulkCallService').getRun(req.params.runId);
  if (!run) return res.status(404).json({ error: 'Run not found (finished runs are kept for 6 hours)' });
  res.json(run);
});

router.post('/bulk-calls/:runId/stop', async (req, res) => {
  try {
    const run = await require('../services/bulkCallService').stopRun(req.params.runId);
    if (!run) return res.status(404).json({ ok: false, error: 'Run not found' });
    res.json({ ok: true, run });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════

//   BULK EMAIL
// ═══════════════════════════════════════════════════════════════════════

// In-memory job store for progress tracking (server restarts clear it — acceptable)
const _bulkEmailJobs = {};

// Email template registry — all map to existing emailService methods
const BULK_EMAIL_TEMPLATES = {
  welcome:           { label: 'Welcome Email',          fn: (l) => emailSvc.sendNewLeadWelcome(l) },
  confirmation:      { label: 'Meeting Confirmation',   fn: (l) => emailSvc.sendMeetingConfirmation(l) },
  reminder:          { label: 'Meeting Reminder',       fn: (l) => emailSvc.sendMeetingReminder(l) },
  noAnswer:          { label: 'No Answer Follow-up',    fn: (l) => emailSvc.sendNoAnswer(l) },
  'success-stories': { label: 'Success Stories',        fn: (l) => emailSvc.sendSuccessStories(l) },
  enrollment:        { label: 'Enrollment Follow-up',   fn: (l) => emailSvc.sendEnrollmentFollowup(l) },
  thankyou:          { label: 'Thank You Email',        fn: (l) => emailSvc.sendEnrollmentReminder(l) },
  programBenefits:   { label: 'Program Benefits',       fn: (l) => emailSvc.sendProgramBenefits(l) },
  limitedSeat:       { label: 'Limited Seat Alert',     fn: (l) => emailSvc.sendLimitedSeat(l) },
  counselorReachOut: { label: 'Counselor Reach-Out',    fn: (l) => emailSvc.sendCounselorReachOut(l) },
  reEngagement:      { label: 'Re-Engagement',          fn: (l) => emailSvc.sendReEngagement(l) },
  parentDiscussion:  { label: 'Parent Discussion',      fn: (l) => emailSvc.sendParentDiscussion(l) },
};

// GET /api/leads/bulk-email/templates — list all available templates
router.get('/leads/bulk-email/templates', (req, res) => {
  const list = Object.entries(BULK_EMAIL_TEMPLATES).map(([key, t]) => ({ key, label: t.label }));
  res.json(list);
});

// POST /api/leads/bulk-email — kick off a bulk email job
router.post('/leads/bulk-email', async (req, res) => {
  try {
    const { leadIds, templateType } = req.body;
    if (!Array.isArray(leadIds) || !leadIds.length) {
      return res.status(400).json({ error: 'leadIds array is required' });
    }
    if (!templateType || !BULK_EMAIL_TEMPLATES[templateType]) {
      return res.status(400).json({
        error: `Unknown templateType "${templateType}". Valid: ${Object.keys(BULK_EMAIL_TEMPLATES).join(', ')}`,
      });
    }

    const jobId = require('crypto').randomUUID();
    const job = {
      id: jobId, templateType,
      label: BULK_EMAIL_TEMPLATES[templateType].label,
      total: leadIds.length,
      sent: 0, failed: 0, pending: leadIds.length,
      errors: [],
      startedAt: new Date().toISOString(),
      done: false,
    };
    _bulkEmailJobs[jobId] = job;

    // Respond immediately; send in background
    res.json({ ok: true, jobId, queued: leadIds.length, templateType });

    // Background execution — sequential with small delays (avoids Brevo rate limits)
    setImmediate(async () => {
      const tpl = BULK_EMAIL_TEMPLATES[templateType];
      for (const id of leadIds) {
        try {
          const lead = await Lead.findById(id);
          if (!lead) {
            job.failed++; job.pending--;
            job.errors.push({ id, error: 'Lead not found' });
            continue;
          }
          if (!lead.email) {
            job.failed++; job.pending--;
            job.errors.push({ id, leadName: lead.fullName, error: 'No email address on file' });
            continue;
          }

          const result = await tpl.fn(lead);

          if (result.ok) {
            job.sent++; job.pending--;
            // Persist to lead record
            try {
              lead.emailsSent = lead.emailsSent || [];
              lead.emailsSent.push({
                type: templateType,
                label: tpl.label,
                sentAt: new Date().toISOString(),
                status: 'sent',
                messageId: result.messageId || null,
              });
              await lead.save();
            } catch (saveErr) {
              logger.warn('bulk-email: Could not save emailsSent', { id, err: saveErr.message });
            }
          } else {
            job.failed++; job.pending--;
            job.errors.push({ id, leadName: lead.fullName, error: result.error || 'Send failed' });
            // Still log the attempt as failed
            try {
              lead.emailsSent = lead.emailsSent || [];
              lead.emailsSent.push({
                type: templateType,
                label: tpl.label,
                sentAt: new Date().toISOString(),
                status: 'failed',
                error: result.error || 'Send failed',
              });
              await lead.save();
            } catch (_) { /* ignore */ }
          }
        } catch (err) {
          job.failed++; job.pending--;
          job.errors.push({ id, error: err.message });
          logger.error(`bulk-email: Error for lead ${id}:`, err.message);
        }
        // Brief pause to avoid rate limiting Brevo
        await new Promise(r => setTimeout(r, 300));
      }
      job.done = true;
      job.finishedAt = new Date().toISOString();
      logger.info(`bulk-email job ${jobId} done — sent:${job.sent} failed:${job.failed}`);
      // Auto-clean job after 30 minutes
      setTimeout(() => { delete _bulkEmailJobs[jobId]; }, 30 * 60 * 1000);
    });

  } catch(e) {
    logger.error('bulk-email endpoint error', { msg: e.message });
    res.status(500).json({ error: e.message });
  }
});

// GET /api/leads/bulk-email/progress/:jobId — poll job status
router.get('/leads/bulk-email/progress/:jobId', (req, res) => {
  const job = _bulkEmailJobs[req.params.jobId];
  if (!job) return res.status(404).json({ error: 'Job not found or expired' });
  res.json(job);
});

// GET /api/email-analytics — aggregate email send stats across all leads
router.get('/email-analytics', async (req, res) => {
  try {
    const { data: rows } = await supabase
      .from('leads')
      .select('emails_sent')
      .not('emails_sent', 'eq', '[]');

    let totalSent = 0, totalFailed = 0;
    const byTemplate = {};

    (rows || []).forEach(r => {
      (r.emails_sent || []).forEach(e => {
        totalSent += (e.status !== 'failed') ? 1 : 0;
        totalFailed += (e.status === 'failed') ? 1 : 0;
        const key = e.label || e.type || 'Unknown';
        byTemplate[key] = (byTemplate[key] || 0) + 1;
      });
    });

    const byTemplateArr = Object.entries(byTemplate)
      .map(([label, count]) => ({ label, count }))
      .sort((a, b) => b.count - a.count);

    res.json({
      totalSent,
      totalFailed,
      totalEmails: totalSent + totalFailed,
      byTemplate: byTemplateArr,
    });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/leads/:id/stop-call', async (req, res) => {
  try {
    // Still waiting in a bulk queue → just take them out of it.
    const dequeued = await require('../services/bulkCallService').cancelLead(req.params.id);

    const lead = await Lead.findById(req.params.id);
    if (!lead) return res.status(404).json({ ok: false, error: 'Lead not found' });
    if (dequeued) {
      return res.json({ ok: true, hungUp: false, message: `${lead.fullName} removed from the call queue.` });
    }

    const lastAttempt = [...(lead.callAttempts || [])].reverse()
      .find(a => a.callSid && !['completed','canceled','failed','no-answer','busy'].includes(a.status));
    const callSid = lastAttempt?.callSid;

    let hungUp = false;
    if (callSid) {
      try {
        await twilioSvc.endCall(callSid);
        hungUp = true;
        logger.info(`Admin stopped call ${callSid} for ${lead.fullName}`);
      } catch (e) {
        logger.warn(`Stop-call: Twilio hangup failed: ${e.message}`);
      }
    }

    if (lead.status === 'calling' || lead.status === 'queued') lead.status = 'contacted';
    if (lastAttempt && !['completed','canceled'].includes(lastAttempt.status)) {
      lastAttempt.status  = 'canceled';
      lastAttempt.endTime = new Date().toISOString();
    }
    lead.nextRetryAt = null;
    await lead.save();

    res.json({
      ok: true, hungUp,
      message: hungUp
        ? `Call stopped for ${lead.fullName}.`
        : `No active call found — status reset for ${lead.fullName}.`,
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

router.post('/leads/:id/email', async (req, res) => {
  const { type } = req.body || {};
  const leadId = req.params.id;
  try {
    const cfg2 = require('../config');
    if (!cfg2.brevo.apiKey) return res.status(200).json({ ok: false, error: 'Email service not configured: BREVO_API_KEY missing.' });
    if (!type) return res.status(400).json({ ok: false, error: 'Email type required.' });

    const lead = await Lead.findById(leadId);
    if (!lead) return res.status(404).json({ ok: false, error: 'Lead not found' });
    if (!lead.email) return res.status(200).json({ ok: false, error: `Lead "${lead.fullName}" has no email address on file` });

    const map = {
      welcome:           () => emailSvc.sendNewLeadWelcome(lead),
      confirmation:      () => emailSvc.sendMeetingConfirmation(lead),
      reminder:          () => emailSvc.sendMeetingReminder(lead),
      noAnswer:          () => emailSvc.sendNoAnswer(lead),
      enrollment:        () => emailSvc.sendEnrollmentFollowup(lead),
      'success-stories': () => emailSvc.sendSuccessStories(lead),
    };
    if (!map[type]) return res.status(400).json({ ok: false, error: `Unknown email type "${type}".` });

    logger.info(`Sending "${type}" email to ${lead.email}`, { leadId });
    const result = await map[type]();

    if (result.ok) {
      try {
        lead.emailsSent = lead.emailsSent || [];
        lead.emailsSent.push({ type, sentAt: new Date().toISOString() });
        await lead.save();
      } catch(saveErr) {
        logger.warn('Could not save emailsSent', { leadId, err: saveErr.message });
      }
    }
    return res.status(200).json(result);
  } catch(e) {
    logger.error('Email endpoint error', { leadId, type, msg: e.message });
    return res.status(200).json({ ok: false, error: `Unexpected error: ${e.message}` });
  }
});

// Create lead manually
router.post('/leads', async (req, res) => {
  try {
    const { fullName, email, phone, grade, courseInterest, parentName, parentEmail, status, notes, campaignId } = req.body;
    if (!fullName?.trim()) return res.status(400).json({ error: 'Full name is required' });
    if (!email?.trim())    return res.status(400).json({ error: 'Email is required' });
    if (!phone?.trim())    return res.status(400).json({ error: 'Phone is required' });

    const query = { email: email.trim().toLowerCase() };
    if (campaignId) {
      query.campaignId = campaignId;
    } else {
      query.campaignId = null;
    }

    const existing = await Lead.findOne(query);
    if (existing) return res.status(409).json({ error: `A lead with email "${email}" already exists in this campaign` });

    const lead = await Lead.create({
      counselorId: req.profile.id,
      assignedCounselorId: req.profile.id,
      createdBy: req.profile.id,
      fullName: fullName.trim(),
      email:    email.trim().toLowerCase(),
      phone:    phone.trim(),
      grade:    grade?.trim() || '',
      courseInterest: courseInterest?.trim() || '',
      parentName:     parentName?.trim() || '',
      parentEmail:    parentEmail?.trim() || '',
      status:  status || 'new',
      notes:   notes?.trim() || '',
      source:  'manual',
      state:   req.body.state || '',
      timeZone: req.body.timeZone || '',
      meetingStatus: req.body.meetingStatus || 'Not Booked',
      nextScheduledCall: req.body.nextScheduledCall || null,
      ...(campaignId ? { campaignId } : {}),
    });
    logger.info(`Lead created manually: ${lead.fullName} <${lead.email}>`);
    res.status(201).json(lead);
    emailSvc.sendNewLeadWelcome(lead).catch(e => logger.error('Welcome email failed', { msg: e.message }));
  } catch(e) {
    if (e.message?.includes('unique') || e.message?.includes('duplicate')) {
      return res.status(409).json({ error: 'A lead with this email already exists in the database. You must drop the unique email constraint in your Supabase SQL Editor.' });
    }
    res.status(500).json({ error: e.message });
  }
});

// Bulk create leads
router.post('/leads/bulk', async (req, res) => {
  try {
    const { leads, campaignId } = req.body;
    if (!Array.isArray(leads) || leads.length === 0) {
      return res.status(400).json({ error: 'An array of leads is required' });
    }

    const results = {
      total: leads.length,
      successCount: 0,
      failedCount: 0,
      errors: []
    };
    const newLeads = [];

    for (const data of leads) {
      try {
        const email = data.email?.trim().toLowerCase();
        if (!email) throw new Error('Email is required');
        
        const phone = data.phone?.trim();
        const query = { $or: [{ email }] };
        if (phone) {
          query.$or.push({ phone });
          if (phone.startsWith('+')) {
            query.$or.push({ phone: phone.slice(1) });
          } else {
            query.$or.push({ phone: '+' + phone });
          }
        }

        const existingMatches = await Lead.find(query);
        let existing = null;
        if (existingMatches && existingMatches.length > 0) {
            const cleanName = (name) => (name||'').toLowerCase().replace(/[^a-z0-9]/g, '');
            const targetName = cleanName(data.fullName);
            existing = existingMatches.find(m => cleanName(m.fullName) === targetName);
            if (!existing && !targetName) existing = existingMatches[0];
        }

        if (existing) {
          if (phone && phone.startsWith('+') && existing.phone !== phone) {
            try {
              await Lead.findByIdAndUpdate(existing._id, { phone });
            } catch (e) {
              // Ignore update error
            }
          }
          results.successCount++;
          results.createdLeadIds = results.createdLeadIds || [];
          results.createdLeadIds.push(existing._id);
          continue;
        }

        const newLead = await Lead.create({
          counselorId: req.profile.id,
          assignedCounselorId: req.profile.id,
          createdBy: req.profile.id,
          fullName: data.fullName?.trim() || '',
          email:    email,
          phone:    data.phone?.trim() || '',
          grade:    data.grade?.trim() || '',
          courseInterest: data.courseInterest?.trim() || '',
          parentName:     data.parentName?.trim() || '',
          parentEmail:    data.parentEmail?.trim() || '',
          status:  data.status || 'new',
          notes:   data.notes?.trim() || '',
          source:  'bulk_import',
          state:   data.state || '',
          timeZone: data.timeZone || '',
          meetingStatus: data.meetingStatus || 'Not Booked',
          nextScheduledCall: data.nextScheduledCall || null,
          ...(campaignId ? { campaignId } : {}),
        });
        results.successCount++;
        results.createdLeadIds = results.createdLeadIds || [];
        results.createdLeadIds.push(newLead._id);
        newLeads.push(newLead);
      } catch (e) {
        results.failedCount++;
        let errMsg = e.message;
        if (errMsg.includes('leads_email_key') || errMsg.includes('unique constraint')) {
          errMsg = 'Email already exists (To allow siblings with the same email, drop the unique email constraint in Supabase SQL editor).';
        }
        results.errors.push({ 
          name: data.fullName || 'Unknown', 
          email: data.email || '', 
          row: data.rowIndex || '?', 
          error: errMsg 
        });
      }
    }

    if (results.createdLeadIds) {
      results.createdLeadIds = [...new Set(results.createdLeadIds)];
    }

    res.status(200).json(results);

    // Welcome emails for newly created leads only, one at a time in the background.
    (async () => {
      for (const l of newLeads) {
        await emailSvc.sendNewLeadWelcome(l).catch(e => logger.error('Welcome email failed', { msg: e.message }));
      }
    })();
  } catch (e) {
    logger.error('Bulk leads import error', { msg: e.message });
    res.status(500).json({ error: e.message });
  }
});

// Update lead
router.patch('/leads/:id', async (req, res) => {
  try {
    const existing = await Lead.findById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Lead not found' });

    // Enforce counselor isolation on updates
    if (req.profile?.role !== 'admin') {
      const uid = req.profile.id;
      const isOwner = existing.counselorId === uid || existing.assignedCounselorId === uid || existing.createdBy === uid;
      if (!isOwner) {
        return res.status(403).json({ error: 'You are not authorized to update this lead.' });
      }
    }

    const allowed = ['status','leadCategory','notes','fullName','email','phone',
                     'grade','courseInterest','parentName','parentEmail','meeting.status','campaignId',
                     'countryCode','country','state','timeZone','meetingStatus','lastMorningCall','lastEveningCall','nextScheduledCall'];
    const update = {};
    allowed.forEach(k => { if (req.body[k] !== undefined) update[k] = req.body[k]; });
    const lead = await Lead.findByIdAndUpdate(req.params.id, update, { new: true });
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    // Sync updated fields back to Google Sheet if sheetRowIndex is present
    if (lead.sheetRowIndex) {
      sheetsSvc.updateLeadFields(lead.sheetRowIndex, lead).catch(err => {
        logger.error('Failed to sync lead edit back to Google Sheet', err);
      });
    }

    // Broadcast SSE update to all open dashboard clients
    try {
      const crmRouter = require('./crm');
      if (crmRouter.broadcastUpdate) {
        crmRouter.broadcastUpdate('lead-updated', { leadId: lead._id });
      }
    } catch (_) {}

    res.json(lead);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Delete lead
router.delete('/leads/:id', async (req, res) => {
  if (req.profile?.role !== 'admin') {
    return res.status(403).json({ error: 'Only admins can delete leads.' });
  }
  try {
    const lead = await Lead.findById(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    
    if (lead.sheetRowIndex) {
      const sheetsSvc = require('../services/sheetsService');
      await sheetsSvc.updateRow(lead.sheetRowIndex, { status: 'Deleted', summary: 'Lead permanently deleted from CRM.' });
    }

    await Lead.findByIdAndDelete(req.params.id);
    logger.info(`Lead deleted: ${lead.fullName} <${lead.email}>`);
    res.json({ ok: true, message: `Lead "${lead.fullName}" deleted successfully` });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Bulk Delete leads
router.post('/leads/bulk-delete', async (req, res) => {
  if (req.profile?.role !== 'admin') {
    return res.status(403).json({ error: 'Only admins can bulk delete leads.' });
  }
  try {
    const { leadIds } = req.body;
    if (!Array.isArray(leadIds) || !leadIds.length) {
      return res.status(400).json({ error: 'No leadIds provided' });
    }
    
    const sheetsSvc = require('../services/sheetsService');
    let deletedCount = 0;
    
    for (const id of leadIds) {
      const lead = await Lead.findById(id);
      if (lead) {
        if (lead.sheetRowIndex) {
          await sheetsSvc.updateRow(lead.sheetRowIndex, { status: 'Deleted', summary: 'Bulk deleted from CRM.' });
        }
        deletedCount++;
      }
    }
    
    await Lead.deleteMany(leadIds);
    logger.info(`Bulk deleted ${deletedCount} leads`);
    res.json({ ok: true, message: `${deletedCount} leads deleted successfully.` });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Delete a single call attempt
router.delete('/leads/:id/calls/:callId', async (req, res) => {
  try {
    const lead = await Lead.findById(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const before = (lead.callAttempts || []).length;
    lead.callAttempts = (lead.callAttempts || []).filter(
      c => String(c._id) !== req.params.callId
    );
    if (lead.callAttempts.length === before) {
      return res.status(404).json({ error: 'Call record not found' });
    }

    lead.totalCallAttempts = lead.callAttempts.length;
    lead.lastCallAt = lead.callAttempts.length
      ? lead.callAttempts[lead.callAttempts.length - 1].startTime
      : null;
    await lead.save();

    logger.info(`Call deleted: leadId=${req.params.id} callId=${req.params.callId}`);
    res.json({ ok: true, message: 'Call record deleted' });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════
//   MEETINGS
// ═══════════════════════════════════════════════════════════════════════
router.get('/meetings', async (req, res) => {
  try {
    const now = new Date();
    const { counselorId } = req.query;

    let q = supabase
      .from('meetings')
      .select(`
        *,
        leads!inner (
          id, full_name, email, phone, parent_name, parent_email, lead_score, course_interest, grade, status, counselor_id, assigned_counselor_id, created_by
        )
      `)
      .order('scheduled_at', { ascending: false })
      .limit(1000);

    // OR across the joined lead's columns must be passed with referencedTable
    // (a "leads." prefix inside or() is a parse error). leads!inner then keeps
    // only meetings whose lead matches.
    const scopeId = req.profile?.role !== 'admin'
      ? req.profile.id
      : (counselorId && counselorId !== 'all' ? counselorId : null);
    if (scopeId) {
      q = q.or(`counselor_id.eq.${scopeId},assigned_counselor_id.eq.${scopeId},created_by.eq.${scopeId}`, { referencedTable: 'leads' });
    }

    const { data: meetingsRows, error } = await q;

    if (error) throw error;

    const leads = (meetingsRows || [])
      .filter(m => m.leads)
      .map(m => {
        const r = m.leads;
        return {
          _id: r.id, id: r.id,
          fullName: r.full_name, email: r.email, phone: r.phone,
          parentName: r.parent_name, parentEmail: r.parent_email,
          status: r.status,
          meeting: {
            id: m.id,
            scheduledAt: m.scheduled_at,
            meetLink: m.meet_link,
            hostMeetLink: m.meet_link,
            roomName: m.room_name,
            status: m.status,
            date: m.date,
            time: m.time,
            timezone: m.timezone
          },
          leadScore: r.lead_score,
          courseInterest: r.course_interest, grade: r.grade,
        };
      });

    leads.sort((a, b) => new Date(a.meeting.scheduledAt) - new Date(b.meeting.scheduledAt));

    const upcoming = leads.filter(l => new Date(l.meeting.scheduledAt) >= now);
    const past     = leads.filter(l => new Date(l.meeting.scheduledAt) <  now);
    res.json({ upcoming, past, total: leads.length });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Create a meeting for an existing lead (e.g. logging a historical/manually-arranged
// meeting). Meetings live as a single `meeting` JSONB blob on the lead record — there
// is no separate meetings entity to create independently of a lead.
router.post('/meetings', async (req, res) => {
  try {
    const { leadId, scheduledAt, meetLink, status, courseInterest } = req.body;
    if (!leadId || !scheduledAt) {
      return res.status(400).json({ error: 'leadId and scheduledAt are required' });
    }
    const lead = await Lead.findById(leadId);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    lead.meeting = {
      ...(lead.meeting || {}),
      scheduledAt,
      meetLink: meetLink || '',
      status: status || 'Scheduled',
    };
    if (courseInterest) lead.courseInterest = courseInterest;
    lead.meetingStatus = 'Booked';
    await lead.save();

    logger.info(`Meeting created manually for lead ${lead.fullName} (${lead._id})`);
    
    // Send confirmation email asynchronously so we don't block the API response
    const emailSvc = require('../services/emailService');
    emailSvc.sendMeetingConfirmation(lead).catch(e => logger.error('Manual booking email failed', e));

    res.status(201).json(lead);
  } catch (e) {
    logger.error('Meeting create error', { msg: e.message });
    res.status(500).json({ error: e.message });
  }
});

// Update an existing meeting (Edit on the Meetings page).
router.patch('/meetings/:leadId', async (req, res) => {
  try {
    const lead = await Lead.findById(req.params.leadId);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (!lead.meeting?.scheduledAt) return res.status(404).json({ error: 'This lead has no meeting to edit' });

    const { scheduledAt, meetLink, status, courseInterest, grade } = req.body;
    
    const { data: latestMeeting } = await supabase
      .from('meetings')
      .select('id')
      .eq('lead_id', lead._id)
      .order('scheduled_at', { ascending: false })
      .limit(1)
      .single();

    if (latestMeeting) {
      const updatePayload = {};
      if (scheduledAt !== undefined) updatePayload.scheduled_at = scheduledAt;
      if (meetLink !== undefined) updatePayload.meet_link = meetLink;
      if (status !== undefined) updatePayload.status = status;
      updatePayload.updated_at = new Date().toISOString();
      await supabase.from('meetings').update(updatePayload).eq('id', latestMeeting.id);
    }

    lead.meeting = {
      ...lead.meeting,
      ...(scheduledAt !== undefined ? { scheduledAt } : {}),
      ...(meetLink !== undefined ? { meetLink } : {}),
      ...(status !== undefined ? { status } : {}),
    };
    if (courseInterest !== undefined) lead.courseInterest = courseInterest;
    if (grade !== undefined) lead.grade = grade;
    await lead.save();

    // Send updated confirmation email
    const emailSvc = require('../services/emailService');
    emailSvc.sendMeetingConfirmation(lead).catch(e => logger.error('Manual reschedule email failed', e));

    res.json(lead);
  } catch (e) {
    logger.error('Meeting update error', { msg: e.message });
    res.status(500).json({ error: e.message });
  }
});

// Delete a meeting (clears it so the lead drops out of Upcoming/Past Meetings).
router.delete('/meetings/:leadId', async (req, res) => {
  try {
    const lead = await Lead.findById(req.params.leadId);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    await supabase.from('meetings').delete().eq('lead_id', lead._id);

    lead.meeting = {};
    lead.meetingStatus = 'Not Booked';
    await lead.save();

    logger.info(`Meeting deleted for lead ${lead.fullName} (${lead._id})`);
    res.json({ ok: true, message: `Meeting removed for "${lead.fullName}"` });
  } catch (e) {
    logger.error('Meeting delete error', { msg: e.message });
    res.status(500).json({ error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════
//   CALLS
// ═══════════════════════════════════════════════════════════════════════
router.get('/calls', async (req, res) => {
  try {
    const { counselorId } = req.query;
    
    let q = supabase
      .from('leads')
      .select('id, full_name, email, phone, call_attempts, lead_score, status, last_call_at, counselor_id, assigned_counselor_id, created_by')
      .neq('source', 'Prep365')
      .not('call_attempts', 'eq', '[]')
      .order('last_call_at', { ascending: false, nullsFirst: false })
      .limit(500);

    q = applyCounselorLeadFilter(q, req.profile, counselorId);

    const { data: rows } = await q;

    const calls = [];
    (rows || []).forEach(r => {
      (r.call_attempts || []).forEach((c, idx) => {
        calls.push({
          leadId:        r.id,
          leadName:      r.full_name,
          leadPhone:     r.phone,
          leadScore:     r.lead_score,
          leadStatus:    r.status,
          callId:        c._id,
          attemptIdx:    idx,
          attemptNumber: c.attemptNumber,
          callSid:       c.callSid,
          startTime:     c.startTime,
          duration:      c.duration,
          status:        c.status,
          recordingUrl:  c.recordingUrl,
          aiSummary:     c.aiSummary,
          sentiment:     c.sentiment,
          hasTranscript: !!c.transcript,
          error:         c.error,
          classId:       c.classId,
          counselor:     c.counselor,
          campaignId:    c.campaignId,
          campaignVars:  c.campaignVars,
        });
      });
    });
    calls.sort((a, b) => new Date(b.startTime || 0) - new Date(a.startTime || 0));
    res.json(calls);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════
//   SYSTEM
// ═══════════════════════════════════════════════════════════════════════
router.post('/poll', async (req, res) => {
  try {
    await poller.pollOnce();
    res.json({ ok: true, message: 'Sheets polled' });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/system', (req, res) => {
  const { getCurrentUrl } = require('../utils/tunnel');
  const tunnelUrl = getCurrentUrl() || cfg.server.baseUrl;
  res.json({
    baseUrl:       cfg.server.baseUrl,
    tunnelUrl,
    twilioPhone:   cfg.twilio.phoneNumber,
    counselorName: cfg.company.counselorName,
    pollInterval:  cfg.sheets.pollIntervalSeconds,
    uptime:        Math.round(process.uptime()),
    env:           cfg.server.env,
    timestamp:     new Date().toISOString(),
  });
});

router.get('/config-check', (req, res) => {
  const check = val => val ? '✅ Set' : '❌ MISSING';
  res.json({
    info: 'Shows which environment variables are configured. No secret values are returned.',
    environment: cfg.server.env,
    email: {
      SMTP_HOST:        check(cfg.smtp.host),
      SMTP_PORT:        check(cfg.smtp.port),
      SMTP_USER:        check(cfg.smtp.user),
    },
    twilio: {
      TWILIO_ACCOUNT_SID:  check(cfg.twilio.accountSid),
      TWILIO_AUTH_TOKEN:   check(cfg.twilio.authToken),
      TWILIO_PHONE_NUMBER: cfg.twilio.phoneNumber || '❌ MISSING',
    },
    ai: {
      OPENAI_API_KEY: check(cfg.openai.apiKey),
      LLM_PROVIDER:   cfg.llm.provider,
    },
    google: {
      GOOGLE_CLIENT_EMAIL: check(cfg.google.clientEmail),
      GOOGLE_PRIVATE_KEY:  check(cfg.google.privateKey),
      GOOGLE_SHEETS_ID:    check(cfg.google.sheetsId),
    },
    supabase: {
      SUPABASE_URL:              check(cfg.supabase.url),
      SUPABASE_SERVICE_ROLE_KEY: check(cfg.supabase.serviceRoleKey),
    },
    server: {
      BASE_URL:          cfg.server.baseUrl,
      MEETING_BASE_URL:  cfg.server.meetingBaseUrl,
      PORT:              cfg.server.port,
      meetingBaseUrlSafe: !['serveousercontent.com','lhr.life','ngrok','localhost','127.0.0.1'].some(d => (cfg.server.meetingBaseUrl||'').includes(d)),
    },
  });
});

// ═══════════════════════════════════════════════════════════════════════
//   MEETING LINK RESCUE — POST /api/meetings/fix-links
//   Rewrites all bad tunnel-domain meeting links in Supabase to use
//   MEETING_BASE_URL. Safe to call multiple times.
// ═══════════════════════════════════════════════════════════════════════

const BAD_LINK_PATTERNS = [
  /https?:\/\/[a-z0-9\-]+\.serveousercontent\.com/gi,
  /https?:\/\/[a-z0-9\-]+\.lhr\.life/gi,
  /https?:\/\/[a-z0-9\-]+\.ngrok\.io/gi,
  /https?:\/\/[a-z0-9\-]+\.ngrok-free\.app/gi,
  /https?:\/\/[a-z0-9\-]+\.localtunnel\.me/gi,
  /https?:\/\/localhost:\d+/gi,
  /http:\/\/localhost:\d+/gi,
];

function _isBadMeetLink(url) {
  if (!url) return false;
  return BAD_LINK_PATTERNS.some(p => { p.lastIndex = 0; return p.test(url); });
}

function _rewriteMeetLink(url, baseUrl) {
  const m = url.match(/\/meeting\/([^?#\s]+)([\?#].*)?$/);
  if (!m) return null;
  return `${baseUrl}/meeting/${m[1]}${m[2] || ''}`;
}

router.post('/meetings/fix-links', async (req, res) => {
  try {
    const targetBase = (process.env.MEETING_BASE_URL || cfg.server.meetingBaseUrl || '').replace(/\/$/, '');
    if (!targetBase || !targetBase.startsWith('https')) {
      return res.status(400).json({ error: 'MEETING_BASE_URL is not set to a valid HTTPS URL. Set it in your .env file.' });
    }

    // Check if meetingBaseUrl is itself a bad domain
    if (_isBadMeetLink(targetBase + '/meeting/test')) {
      return res.status(400).json({ error: `MEETING_BASE_URL "${targetBase}" is a tunnel domain. Set it to your permanent production URL.` });
    }

    let meetFixed = 0, meetSkipped = 0, meetFailed = 0;
    let leadFixed = 0, leadSkipped = 0;
    const errors = [];

    // ── Fix meetings table ──────────────────────────────────────────
    const { data: meetings } = await supabase
      .from('meetings')
      .select('id, meet_link, lead_id')
      .not('meet_link', 'is', null)
      .neq('meet_link', '');

    for (const row of meetings || []) {
      if (!_isBadMeetLink(row.meet_link)) { meetSkipped++; continue; }
      const fixed = _rewriteMeetLink(row.meet_link, targetBase);
      if (!fixed) { meetFailed++; errors.push(`Cannot parse room from: ${row.meet_link}`); continue; }

      const { error } = await supabase.from('meetings').update({ meet_link: fixed }).eq('id', row.id);
      if (error) { meetFailed++; errors.push(error.message); }
      else {
        logger.info(`fix-links: meetings[${row.id}] ${row.meet_link} → ${fixed}`);
        meetFixed++;
      }
    }

    // ── Fix leads table ─────────────────────────────────────────────
    const { data: leads } = await supabase
      .from('leads')
      .select('id, meeting')
      .not('meeting', 'is', null);

    for (const row of leads || []) {
      const mtg = row.meeting;
      if (!mtg || (!mtg.meetLink && !mtg.hostMeetLink)) { leadSkipped++; continue; }
      let changed = false;
      const updated = { ...mtg };

      if (mtg.meetLink && _isBadMeetLink(mtg.meetLink)) {
        const f = _rewriteMeetLink(mtg.meetLink, targetBase);
        if (f) { updated.meetLink = f; changed = true; }
      }
      if (mtg.hostMeetLink && _isBadMeetLink(mtg.hostMeetLink)) {
        const f = _rewriteMeetLink(mtg.hostMeetLink, targetBase);
        if (f) { updated.hostMeetLink = f; changed = true; }
      }

      if (!changed) { leadSkipped++; continue; }

      const { error } = await supabase.from('leads').update({ meeting: updated }).eq('id', row.id);
      if (error) { errors.push(error.message); }
      else { leadFixed++; }
    }

    logger.info(`fix-links complete: meetings ${meetFixed} fixed / ${meetSkipped} ok | leads ${leadFixed} fixed / ${leadSkipped} ok`);

    res.json({
      ok: true,
      targetBase,
      meetings: { fixed: meetFixed, alreadyOk: meetSkipped, failed: meetFailed },
      leads:    { fixed: leadFixed,  alreadyOk: leadSkipped },
      errors:   errors.length ? errors : undefined,
    });
  } catch(e) {
    logger.error('fix-links error', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════
//   PREP365 CHECK-INS & SYNC
// ═══════════════════════════════════════════════════════════════════════
function maskPhone(phone) {
  if (!phone) return 'N/A';
  const clean = String(phone).trim();
  if (clean.length <= 6) return '***';
  const prefix = clean.startsWith('+') ? clean.slice(0, 3) : clean.slice(0, 2);
  const suffix = clean.slice(-4);
  return `${prefix}******${suffix}`;
}

const PREP365_REASON_MAP = {
  MISSED_ASSIGNED_TOPICS: { code: 'MISSED_ASSIGNED_TOPICS', label: 'Missed Topics', color: 'amber' },
  NO_RECENT_TESTS: { code: 'NO_RECENT_TESTS', label: 'No Recent Tests', color: 'rose' },
  CUSTOM_PREP_BEHIND: { code: 'CUSTOM_PREP_BEHIND', label: 'Custom Prep Behind', color: 'purple' },
  INACTIVE: { code: 'INACTIVE', label: 'Inactive', color: 'slate' },
  DECLINING_PERFORMANCE: { code: 'DECLINING_PERFORMANCE', label: 'Declining Score', color: 'orange' },
};

/**
 * 1. GET /api/prep365/checkins & /api/prep365/candidates
 * Returns all students who need attention, byReason breakdown, callable count, testMode.
 */
// One Prep365 fetch at a time; concurrent page loads share it.
let _prep365RefreshInflight = null;
function prep365RefreshOnce(prep365Svc) {
  if (!_prep365RefreshInflight) {
    _prep365RefreshInflight = prep365Svc.fetchCandidates().finally(() => { _prep365RefreshInflight = null; });
  }
  return _prep365RefreshInflight;
}

router.get(['/prep365/checkins', '/prep365/candidates'], async (req, res) => {
  try {
    const prep365Svc = require('../services/prep365Service');
    const prep365Store = require('../services/prep365StudentStore');
    const prep365Sheet = require('../services/prep365SheetService');

    // Load the list from Prep365 GET /candidates (read-only: never claims or calls):
    //  - ?refresh=1 (Refresh / Sync buttons) -> always fetch now
    //  - empty store, or not synced since this server started (Render restarts
    //    wipe/reset the disk) -> fetch now, fall back to the saved copy on error
    //  - saved copy older than 30 min -> serve it, refresh in the background
    let storeData = null;
    if (req.query.refresh === '1' || req.query.refresh === 'true') {
      storeData = await prep365Svc.fetchCandidates();
    } else {
      storeData = await prep365Store.getStudents();
      const empty = !storeData || !storeData.students || storeData.students.length === 0;
      const neverSynced = !prep365Svc.getLastSync().timestamp;
      const savedAt = Date.parse(storeData?.updatedAt || storeData?.syncedAt || 0) || 0;
      if (empty || neverSynced) {
        logger.info(`[Prep365] ${empty ? 'Store empty' : 'First load since restart'} — fetching fresh candidates…`);
        storeData = await prep365RefreshOnce(prep365Svc).catch(err => {
          logger.warn('[Prep365] Fresh fetch failed, using saved copy: ' + err.message);
          return storeData;
        });
      } else if (Date.now() - savedAt > 30 * 60 * 1000) {
        prep365RefreshOnce(prep365Svc).catch(err => logger.warn('[Prep365] Background refresh failed: ' + err.message));
      }
    }

    // This app decides who is callable (valid phone, not opted out, not
    // Do-Not-Contact); Prep365's own callStatus is kept as prep365CallStatus.
    // Callable students come first.
    const prep365Calling = require('../services/prep365Calling');
    const students = await prep365Calling.decorateStudents(storeData.students || []);
    const dryRun = process.env.PREP365_DRY_RUN === 'true';

    // Live stats from real call data only.
    let calledToday = 0, answered = 0, noAnswer = 0, failed = 0, optedOut = 0;
    const todayStr = new Date().toISOString().slice(0, 10);
    const breakdown = { total: students.length, callable: 0, noPhone: 0, invalidPhone: 0, optedOut: 0, doNotContact: 0, contactedRecently: 0 };
    const weekAgo = Date.now() - 7 * 86400000;

    for (const s of students) {
      const cs = s.callStatus || {};
      const lastCall = cs.lastCall || {};
      if (lastCall.at && String(lastCall.at).slice(0, 10) === todayStr) calledToday++;
      const st = String(lastCall.status || '').toLowerCase();
      if (st === 'completed') answered++;
      else if (st === 'no_answer' || st === 'no-answer') noAnswer++;
      else if (st === 'failed') failed++;
      if (cs.blockedReason === 'opted_out') optedOut++;

      if (cs.callable) breakdown.callable++;
      else if (cs.blockedReason === 'no_phone') breakdown.noPhone++;
      else if (cs.blockedReason === 'invalid_phone') breakdown.invalidPhone++;
      else if (cs.blockedReason === 'opted_out') breakdown.optedOut++;
      else if (cs.blockedReason === 'do_not_contact') breakdown.doNotContact++;
      if (cs.prep365Cooldown || (lastCall.at && Date.parse(lastCall.at) > weekAgo)) breakdown.contactedRecently++;
    }

    const stats = {
      needsAttention: typeof storeData.count === 'number' ? storeData.count : students.length,
      callable: breakdown.callable,
      calledToday,
      answered,
      noAnswer,
      failed,
      optedOut
    };

    res.json({
      testMode: Boolean(storeData.testMode),   // Prep365's test mode (informational only now)
      dryRun,                                   // our PREP365_DRY_RUN (phones never ring)
      testStudentIds: storeData.testStudentIds || [],
      count: stats.needsAttention,
      callableCount: stats.callable,
      breakdown,
      syncedAt: storeData.syncedAt || storeData.updatedAt || null,
      byReason: storeData.byReason || {},
      thresholds: storeData.thresholds || null,
      stats,
      students,
      sheetUrl: prep365Sheet.getSheetUrl(),
      lastSync: prep365Svc.getLastSync()
    });
  } catch (e) {
    logger.error('Error fetching Prep365 check-ins:', e.message);
    res.status(500).json({ error: e.message });
  }
});

/**
 * POST /api/prep365/call-students   { studentIds: [...], campaignId? }
 * The ONLY way Prep365 students get called: an admin/counselor clicked "Call" or
 * "Call selected" and confirmed. Eligibility is re-checked here (valid phone, not
 * opted out, not Do-Not-Contact); calls go through the shared bulk-call queue.
 * PREP365_DRY_RUN=true returns the plan without dialing.
 */
router.post('/prep365/call-students', handlePrep365CallStudents);
async function handlePrep365CallStudents(req, res) {
  try {
    const { studentIds, recipientKeys, campaignId } = req.body || {};
    // Phones ring only for a signed-in user's click — never for the server-to-server key.
    if (req.user?.id === 'prep365_service') return res.status(403).json({ error: 'Use POST /api/prep365/automation/requests to ask for a call' });
    if (campaignId) {
      const { data: camp } = await supabase.from('campaigns').select('id').eq('id', campaignId).maybeSingle();
      if (!camp) return res.status(400).json({ error: 'Unknown campaign' });
    }
    const prep365Calling = require('../services/prep365Calling');
    // Students / Parents views: exact recipients (s:<id> / p:<phone>).
    if (Array.isArray(recipientKeys)) {
      if (!recipientKeys.length) return res.status(400).json({ error: 'recipientKeys must not be empty' });
      if (recipientKeys.length > 500) return res.status(400).json({ error: 'Too many recipients in one request (max 500)' });
      const result = await prep365Calling.startRecipientCalls({
        recipientKeys, campaignId: campaignId || null,
        user: req.user?.email || req.user?.id, dryRun: process.env.PREP365_DRY_RUN === 'true',
      });
      return res.json({ ok: true, ...result });
    }
    if (!Array.isArray(studentIds) || !studentIds.length) {
      return res.status(400).json({ error: 'studentIds array is required' });
    }
    if (studentIds.length > 500) return res.status(400).json({ error: 'Too many students in one request (max 500)' });
    const result = await prep365Calling.startCalls({
      studentIds,
      campaignId: campaignId || null,
      user: req.user?.email || req.user?.id,
      dryRun: process.env.PREP365_DRY_RUN === 'true',
    });
    res.json({ ok: true, ...result });
  } catch (e) {
    logger.error('Prep365 call-students error: ' + e.message);
    res.status(500).json({ error: e.message });
  }
}

/**
 * 2. POST /api/prep365/sync
 * Manually refresh/sync candidate students from Prep365.
 */
router.post('/prep365/sync', async (req, res) => {
  try {
    const prep365Svc = require('../services/prep365Service');
    const result = await prep365Svc.fetchCandidates();
    res.json({ ok: true, ...result });
  } catch (e) {
    logger.error('Prep365 sync error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

/**
 * 3. POST /api/prep365/call-selected  (legacy name) -> same as /prep365/call-students.
 * One calling path only: eligibility check + shared bulk-call queue.
 */
router.post('/prep365/call-selected', handlePrep365CallStudents);

/**
 * Prep365 automation (Test Mode / Production Mode) — see services/prep365Automation.js
 *   GET  /api/prep365/automation       status, settings, per-student automation state
 *   PUT  /api/prep365/automation       admin: { testMode?, audience?, selectedRecipients?, waitMinutes?, dailyLimit?,
 *                                      retryMinutes?, recheckHours?, parentMaxCalls?, testFastTimers?, enabledReasons? }
 *   POST /api/prep365/automation/run   admin: run one automation pass now (same rules as the schedule)
 */
const { requireAdmin: requireAdminRole } = require('../middleware/auth');
router.get('/prep365/automation', async (req, res) => {
  try { res.json(await require('../services/prep365Automation').getStatus()); }
  catch (e) { logger.error('automation status: ' + e.message); res.status(500).json({ error: e.message }); }
});
router.put('/prep365/automation', requireAdminRole, async (req, res) => {
  try {
    const automation = require('../services/prep365Automation');
    const settings = await automation.updateSettings(req.body || {}, { id: req.user?.id, email: req.user?.email });
    res.json({ ok: true, settings });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
/** POST /api/prep365/automation/call-again { key: 's:<studentId>' } — Test Mode only: call that Test-list student again. */
router.post('/prep365/automation/call-again', requireAdminRole, async (req, res) => {
  try { res.json(await require('../services/prep365Automation').callAgain(req.body?.key, { id: req.user?.id, email: req.user?.email })); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.post('/prep365/automation/run', requireAdminRole, async (req, res) => {
  try {
    const result = await require('../services/prep365Automation').runOnce({ trigger: 'manual:' + (req.user?.email || 'admin') });
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * GET /api/prep365/recipients — Students and Parents views.
 * Built on the server from the synced list (same rules the automation uses):
 * parents are linked to students only as Prep365 lists them.
 */
/**
 * ?scope=test (admin) — the Test Mode selection list: EVERY Prep365 student, also
 * active / no-issue / newly registered ones (Prep365 /candidates?all=true), with the
 * registration date and whether each is on the Test list. &refresh=1 re-fetches now.
 * Without scope: Prep365's attention feed (unchanged).
 */
router.get('/prep365/recipients', async (req, res) => {
  try {
    const R = require('../services/prep365Recipients');
    const prep365Calling = require('../services/prep365Calling');
    const testScope = req.query.scope === 'test';
    if (testScope) return requireAdminRole(req, res, () => sendRecipients().catch(e => res.status(500).json({ error: e.message })));
    return await sendRecipients();
    async function sendRecipients() {
      const store = testScope
        ? await require('../services/prep365Service').fetchAllStudents({ force: req.query.refresh === '1' })
        : await require('../services/prep365StudentStore').getStudents();
      const [dnc, live, settings] = await Promise.all([
        prep365Calling.getDncPhones().catch(() => new Set()),
        prep365Calling.getRecipientCallState(),
        testScope ? require('../services/prep365Automation').getSettings().catch(() => null) : null,
      ]);
      const { students, parents } = R.buildRecipients(store.students || [], dnc);
      const now = Date.now();
      const onList = new Set(settings?.selectedRecipients || []);
      const view = rec => {
        const v = { ...R.toView(rec, now), call: live.get(rec.key) || null };
        if (testScope) {
          v.onTestList = onList.has(rec.key);
          if (rec.type === 'student') v.joinedAt = rec.children[0]?.student?.joinedAt || null;
          v.needsAttention = settings ? R.childrenNeedingAttention(rec, settings.enabledReasons).length > 0 : null;
        }
        return v;
      };
      res.json({ scope: testScope ? 'test' : 'attention', students: students.map(view), parents: parents.map(view), syncedAt: store.syncedAt || store.updatedAt || null });
    }
  } catch (e) {
    logger.error('prep365 recipients: ' + e.message);
    res.status(500).json({ error: e.message });
  }
});

/**
 * POST /api/prep365/automation/requests   (Prep365 server, Bearer PREP365_API_KEY)
 *   { eventId, recipientType: 'student'|'parent', studentId, parentId?, parentPhone?,
 *     linkedStudentIds?, timeZone?, reason?, activities?, deadline?, campaignId?, reminderStage? }
 * → { status: accepted|deferred|rejected, requestId, eventId, reason }   (idempotent by eventId)
 * GET  /api/prep365/automation/results?since=ISO   finished automated calls for Prep365 to pull.
 */
const prep365ServiceOrAdmin = (req, res, next) => (req.user?.id === 'prep365_service' ? next() : requireAdminRole(req, res, next));
router.post('/prep365/automation/requests', prep365ServiceOrAdmin, async (req, res) => {
  try {
    const r = await require('../services/prep365Automation').receiveRequest(req.body || {});
    res.status(r.duplicate ? 200 : (r.status === 'rejected' ? 422 : 202)).json(r);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.get('/prep365/automation/results', prep365ServiceOrAdmin, async (req, res) => {
  try { res.json({ results: await require('../services/prep365Automation').getResults({ since: req.query.since || null, limit: req.query.limit }) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * GET /api/prep365/automation/call-history?studentId=…[&parentPhone=…|&parentId=…][&since=ISO]
 *   Shared call history for ONE student: calls to the student and calls to their
 *   parent about them (one record per call). With a parent, the parent must be a
 *   verified linked parent of that student (403 otherwise).
 */
router.get('/prep365/automation/call-history', prep365ServiceOrAdmin, async (req, res) => {
  try {
    res.json(await require('../services/prep365Automation').getCallHistory({
      studentId: req.query.studentId, parentPhone: req.query.parentPhone || null, parentId: req.query.parentId || null,
      since: req.query.since || null, limit: req.query.limit,
    }));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
/**
 * GET /api/prep365/automation/selection
 *   The admin's automation scope, for Prep365 to apply the same scope to its SMS
 *   reminders: mode, selected attention categories, and the Test list student /
 *   parent keys. Read-only.
 */
router.get('/prep365/automation/selection', prep365ServiceOrAdmin, async (req, res) => {
  try {
    const auto = require('../services/prep365Automation');
    const s = await auto.getSettings();
    if (!s) return res.status(503).json({ error: 'Automation is not set up' });
    res.json({
      mode: s.testMode ? 'test' : 'production',
      audience: s.audience,
      categories: s.enabledReasons.map(code => ({ code, label: auto.REASON_LABELS[code] || code })),
      testList: s.testMode ? {
        studentIds: s.selectedRecipients.filter(k => k.startsWith('s:')).map(k => k.slice(2)),
        parentKeys: s.selectedRecipients.filter(k => k.startsWith('p:')),
      } : null,
      updatedAt: s.updatedAt,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * GET /api/prep365/automation/report?key=s:<studentId>|p:<E.164>[&from=ISO&to=ISO]
 *   Follow-up report for one student or parent: calls (recordings, transcripts), SMS
 *   (Telnyx), emails (reported by Prep365), follow-up status and what needs attention. Admin.
 */
router.get('/prep365/automation/report', requireAdminRole, async (req, res) => {
  try {
    res.json(await require('../services/prep365Report').getFollowUpReport({ key: req.query.key, from: req.query.from || null, to: req.query.to || null }));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

/** GET /api/prep365/automation/calls/:id — one call record with transcript + summary (admin). */
router.get('/prep365/automation/calls/:id', requireAdminRole, async (req, res) => {
  try {
    const call = await require('../services/prep365Automation').getCall(req.params.id);
    if (!call) return res.status(404).json({ error: 'Call not found' });
    res.json(call);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
/**
 * GET /api/prep365/automation/calls/:id/recording — the call's audio (MP3), kept in our
 * private storage so the link never expires. Prep365 server (service key) or admin.
 */
router.get('/prep365/automation/calls/:id/recording', prep365ServiceOrAdmin, async (req, res) => {
  try {
    if (!/^[\w-]{1,64}$/.test(req.params.id)) return res.status(400).json({ error: 'Bad call id' });
    const buf = await require('../services/prep365Automation').getRecording(req.params.id);
    if (!buf) return res.status(404).json({ error: 'Recording not found' });
    res.set({ 'Content-Type': 'audio/mpeg', 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=3600' });
    res.end(buf);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
/**
 * GET /api/prep365/live-calls — Prep365 calls in dial order: in progress, up next,
 * recently finished (manual + automated, Test and Production).
 */
router.get('/prep365/live-calls', requireAdminRole, async (req, res) => {
  try {
    const q = require('../services/bulkCallService').liveQueue();
    const all = [...q.current, ...q.next, ...q.recent];
    const det = await require('../services/prep365Automation').liveDetails([...new Set(all.map(j => j.leadId))]);
    const missing = all.filter(j => !j.name && !det.get(String(j.leadId))?.name).map(j => j.leadId);
    const names = new Map();
    if (missing.length) {
      const { data } = await require('../db/supabase').from('leads').select('id, full_name').in('id', [...new Set(missing)]);
      for (const l of data || []) names.set(String(l.id), l.full_name);
    }
    const add = j => { const d = det.get(String(j.leadId)) || {}; return { ...j, ...d, name: j.name || d.name || names.get(String(j.leadId)) || 'Unknown', automated: j.source === 'prep365-automation' }; };
    res.json({ ...q, current: q.current.map(add), next: q.next.map(add), recent: q.recent.map(add), at: new Date().toISOString() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
/** POST /api/prep365/live-calls/:jobId/stop — admin: hang up a live call or drop a waiting one. */
router.post('/prep365/live-calls/:jobId/stop', requireAdminRole, async (req, res) => {
  try {
    const r = await require('../services/bulkCallService').stopJob(String(req.params.jobId));
    if (!r) return res.status(404).json({ error: 'That call already finished' });
    if (r.source === 'prep365-automation') {
      await require('../services/prep365Automation').onAdminStop(r.leadId, { live: r.wasLive, by: req.user?.email || null }).catch(() => {});
    }
    logger.info(`[LIVE] ${req.user?.email || 'admin'} stopped ${r.wasLive ? 'live' : 'queued'} call job=${req.params.jobId} lead=${r.leadId}`);
    res.json({ ok: true, wasLive: r.wasLive, message: r.wasLive ? 'Call hung up — the next call goes out now.' : 'Removed from the queue.' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
/** POST /api/prep365/automation/sync/retry — re-send failed call records to Prep365 (admin). */
router.post('/prep365/automation/sync/retry', requireAdminRole, async (req, res) => {
  try { res.json({ ok: true, requeued: await require('../services/prep365Automation').retrySync(req.body?.ids || null) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * 4. GET /api/prep365/call-log and GET /call-log
 * Download Excel (CSV) or JSON of call history.
 */
router.get(['/prep365/call-log', '/call-log'], async (req, res) => {
  try {
    const prep365Svc = require('../services/prep365Service');
    const { format, from, to, studentId } = req.query;

    const result = await prep365Svc.getCallLog({ format, from, to, studentId });

    if (format === 'csv' && result.csv) {
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="prep365_call_log.csv"');
      return res.send(result.csv);
    }

    res.json(result);
  } catch (e) {
    logger.error('Prep365 call-log error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

/**
 * 5. GET /api/prep365/sheet-url
 * Returns Google Sheet URL and ID.
 */
router.get('/prep365/sheet-url', (req, res) => {
  const prep365Sheet = require('../services/prep365SheetService');
  res.json({
    sheetId: prep365Sheet.sheetId,
    sheetUrl: prep365Sheet.getSheetUrl()
  });
});

/**
 * 6. POST /api/prep365/backfill
 * Backfill past calls (e.g. outreach 1 for Shashi, 61s) into the Google Sheet.
 */
router.post('/prep365/backfill', requireAdminRole, async (req, res) => {
  try {
    const prep365Sheet = require('../services/prep365SheetService');
    // Every finished Prep365 check-in call (automated + manual) from the call ledger.
    const r = await require('../services/prep365Automation').backfillSheet({ days: Number(req.body?.days) || 60 });
    res.json({ ok: true, count: r.total, written: r.written, sheetUrl: prep365Sheet.getSheetUrl() });
  } catch (e) {
    logger.error('Prep365 backfill error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;


