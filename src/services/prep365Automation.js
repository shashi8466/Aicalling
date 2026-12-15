/**
 * Prep365 automated AI calls — one workflow, two recipient types, two modes.
 *
 * Recipients (services/prep365Recipients.js):
 *   student 's:<id>'    → the student's own phone, about their own pending work
 *   parent  'p:<phone>' → the parent's phone, about the LINKED children (as listed
 *                         by Prep365) who need attention — one combined call
 *
 *   Test Mode ON   → only recipients an admin put on the Test list (typed keys:
 *                    a selected student never means their parent, or vice versa).
 *                    Empty list = nobody. Does not use the daily allowance.
 *   Test Mode OFF  → every recipient who needs attention, for the configured
 *                    audience (students / parents / both). Max `daily_limit`
 *                    production calls per US-Eastern day; the rest carry over.
 *
 * Every run (every 15 min, or right after Prep365 sends a call request):
 *   1. Re-sync from Prep365 (GET /candidates, read-only). A failed sync = no calls.
 *   2. Track each recipient's attention "episode" (signature of what is pending).
 *      A new episode waits `wait_minutes` (2 h, the SMS window) and is rechecked;
 *      recipients whose work got done are marked resolved and never called.
 *      A Prep365 call request (event ID) skips the wait — Prep365 already reminded.
 *   3. Due = in scope · callable (valid phone, not opted out, not Do-Not-Contact,
 *      verified parent link) · not called in 24 h (by recipient AND by phone
 *      number) · something new since the last automated call · 8 AM–11 PM local
 *      (otherwise "deferred" and rechecked next run).
 *   4. Ledger row first (unique per recipient per day → no duplicates), then one
 *      job in the shared bulkCallService queue (sequential, 4-ring timeout).
 *   5. checkBeforeDial() re-validates every job right before it dials; parent
 *      calls are refreshed to the children who STILL need attention.
 *   6. onCallTerminal() (from the Telnyx status webhook) records the outcome.
 *
 * Fails closed: settings/tables missing (incl. the v2 migration), sync failure,
 * Test Mode with an empty list → no calls. PREP365_DRY_RUN=true → plans only.
 */
const supabase = require('../db/supabase');
const logger = require('../logger');
const prep365Svc = require('./prep365Service');
const prep365Store = require('./prep365StudentStore');
const prep365Calling = require('./prep365Calling');
const R = require('./prep365Recipients');
const { checkContactWindow } = require('../utils/contactWindow');
const moment = require('moment-timezone');

const RUN_SOURCE = 'prep365-automation';
const ALL_REASONS = ['INACTIVE', 'NO_RECENT_TESTS', 'MISSED_ASSIGNED_TOPICS', 'CUSTOM_PREP_BEHIND', 'DECLINING_PERFORMANCE'];
const REASON_LABELS = {
  INACTIVE: 'Inactive on Prep365',
  NO_RECENT_TESTS: 'Tests not attempted',
  MISSED_ASSIGNED_TOPICS: 'Missed assigned topics',
  CUSTOM_PREP_BEHIND: 'Custom Prep behind',
  DECLINING_PERFORMANCE: 'Declining performance',
};
const AUDIENCES = ['students', 'parents', 'both'];
const DAY_ZONE = 'America/New_York';
const OPEN_REQUEST = ['accepted', 'deferred'];
const REQUEST_TTL_MS = 7 * 86400000;

let running = false;
let lastRun = null;

const isDryRun = () => process.env.PREP365_DRY_RUN === 'true';
const today = (when = new Date()) => moment(when).tz(DAY_ZONE).format('YYYY-MM-DD');
const isMissingTable = e => e && (e.code === 'PGRST205' || e.code === '42P01' || /could not find the table|does not exist/i.test(e.message || ''));
const keyType = key => (String(key).startsWith('p:') ? 'parent' : 'student');
const audienceAllows = (audience, type) => audience === 'both' || (audience === 'parents' ? type === 'parent' : type === 'student');
const err = (msg, status) => Object.assign(new Error(msg), { status });

// ── Settings ────────────────────────────────────────────────────────────────
function toSettings(row) {
  return {
    testMode: row.test_mode !== false,
    audience: AUDIENCES.includes(row.audience) ? row.audience : 'students',
    selectedRecipients: (row.selected_recipients || []).map(String),
    enabledReasons: (row.enabled_reasons && row.enabled_reasons.length ? row.enabled_reasons : ALL_REASONS),
    waitMinutes: row.wait_minutes || 120,
    dailyLimit: row.daily_limit ?? 100,
    cooldownHours: row.cooldown_hours || 24,
    updatedBy: row.updated_by_email || null,
    updatedAt: row.updated_at || null,
  };
}

/** Settings, or null when the automation tables (v1 + v2) are not set up (→ fail closed). */
async function getSettings() {
  const { data, error } = await supabase.from('prep365_automation_settings').select('*').eq('id', 'global').maybeSingle();
  if (error) { if (isMissingTable(error)) return null; throw new Error(error.message); }
  if (!data || !('audience' in data) || !('selected_recipients' in data)) return null;   // v2 migration not run
  return toSettings(data);
}

async function audit(action, details, actor) {
  await supabase.from('prep365_automation_audit').insert({
    action, details: details || {},
    actor_id: /^[0-9a-f-]{36}$/i.test(actor?.id || '') ? actor.id : null,
    actor_email: actor?.email || null,
  }).then(() => {}, () => {});
}

/**
 * Admin update. `patch` may contain testMode, audience, selectedRecipients
 * (keys 's:…' / 'p:…'), waitMinutes, dailyLimit, enabledReasons.
 * Audited, then queued jobs that are no longer allowed are removed.
 */
async function updateSettings(patch, actor) {
  const current = await getSettings();
  if (!current) throw err('Automation is not set up yet. Run supabase/migration_prep365_automation.sql and migration_prep365_automation_v2.sql in Supabase.', 503);
  const row = {};
  if (patch.testMode !== undefined) row.test_mode = Boolean(patch.testMode);
  if (patch.audience !== undefined) {
    if (!AUDIENCES.includes(patch.audience)) throw err('audience must be students, parents or both', 400);
    row.audience = patch.audience;
  }
  if (patch.selectedRecipients !== undefined) {
    if (!Array.isArray(patch.selectedRecipients)) throw err('selectedRecipients must be a list', 400);
    const keys = [...new Set(patch.selectedRecipients.map(String))];
    if (keys.some(k => !/^(s|p):.+/.test(k))) throw err('Each Test list entry must be a student (s:…) or parent (p:…) recipient', 400);
    row.selected_recipients = keys.slice(0, 5000);
  }
  if (patch.waitMinutes !== undefined) {
    const w = Number(patch.waitMinutes);
    if (!(w >= 60 && w <= 120)) throw err('Wait must be between 60 and 120 minutes', 400);
    row.wait_minutes = Math.round(w);
  }
  if (patch.dailyLimit !== undefined) {
    const d = Number(patch.dailyLimit);
    if (!(d >= 0 && d <= 1000)) throw err('Daily limit must be between 0 and 1000', 400);
    row.daily_limit = Math.round(d);
  }
  if (patch.enabledReasons !== undefined) row.enabled_reasons = (patch.enabledReasons || []).filter(x => ALL_REASONS.includes(x));
  if (!Object.keys(row).length) return current;
  row.updated_by = /^[0-9a-f-]{36}$/i.test(actor?.id || '') ? actor.id : null;
  row.updated_by_email = actor?.email || null;
  row.updated_at = new Date().toISOString();

  const { data, error } = await supabase.from('prep365_automation_settings').update(row).eq('id', 'global').select().single();
  if (error) throw new Error(error.message);
  const next = toSettings(data);

  const details = {};
  if (row.test_mode !== undefined && row.test_mode !== current.testMode) details.mode = row.test_mode ? 'test' : 'production';
  if (row.audience && row.audience !== current.audience) details.audience = row.audience;
  if (row.selected_recipients) {
    details.selectedStudents = row.selected_recipients.filter(k => keyType(k) === 'student').length;
    details.selectedParents = row.selected_recipients.filter(k => keyType(k) === 'parent').length;
  }
  if (row.wait_minutes) details.waitMinutes = row.wait_minutes;
  if (row.daily_limit !== undefined) details.dailyLimit = row.daily_limit;
  if (row.enabled_reasons) details.enabledReasons = row.enabled_reasons;
  const action = details.mode ? (details.mode === 'test' ? 'test_mode_on' : 'test_mode_off') : 'settings_updated';
  await audit(action, details, actor);
  logger.info(`[P365-AUTO] settings changed by ${actor?.email || actor?.id || 'unknown'}: ${JSON.stringify(details)}`);

  await reconcileQueued(next).catch(e => logger.warn('[P365-AUTO] reconcile failed: ' + e.message));
  // Act within seconds, not at the next scheduled check:
  //  Test Mode — someone was added, or Test Mode was switched on;
  //  Production — Test Mode was switched off, or the production audience changed.
  const added = (next.selectedRecipients || []).some(k => !current.selectedRecipients.includes(k));
  if (next.testMode && next.selectedRecipients.length && (added || details.mode === 'test')) runSoon('test-list:' + (actor?.email || 'admin'));
  if (!next.testMode && (details.mode === 'production' || details.audience)) runSoon('production:' + (actor?.email || 'admin'));
  return next;
}

/** Run a check in a few seconds (debounced); retried if a run is already in progress. */
let soonTimer = null;
function runSoon(trigger, delayMs = 5000) {
  if (process.env.PREP365_AUTOMATION === 'off') return;
  clearTimeout(soonTimer);
  soonTimer = setTimeout(async () => {
    const r = await runOnce({ sync: false, trigger }).catch(() => null);
    if (r?.skipped === 'already-running') runSoon(trigger, 15000);
  }, delayMs);
  if (soonTimer.unref) soonTimer.unref();
}

// ── Attention signatures ────────────────────────────────────────────────────
/**
 * What one student needs attention for. A new signature = genuinely new
 * attention (new reason, newly missed topics, a new Custom Prep period), which
 * allows another call after the 24 h limit. Day counters are left out on
 * purpose so "inactive 15 → 16 days" is not treated as new.
 */
function signatureOf(s, enabled) {
  const codes = R.codesOf(s, enabled);
  const parts = [codes.join(',')];
  for (const cp of s.customPrep || []) {
    if (codes.includes('MISSED_ASSIGNED_TOPICS') && Array.isArray(cp.missedTopics) && cp.missedTopics.length) {
      parts.push('mt:' + cp.missedTopics.map(t => (typeof t === 'string' ? t : (t.id || t.name || t.topic || JSON.stringify(t)))).sort().join('|'));
    }
    if (codes.includes('CUSTOM_PREP_BEHIND')) parts.push(`cp:${cp.planId || cp.planName || ''}:${cp.currentPeriod ?? ''}`);
  }
  return parts.join(';');
}
/** Parent signature = the pending work of every linked child who needs attention. */
function recipientSignature(rec, kids, enabled) {
  if (rec.type === 'student') return signatureOf(kids[0], enabled);
  return kids.map(k => `${k.student?.id}=${signatureOf(k, enabled)}`).sort().join('#');
}

// ── Storage helpers ─────────────────────────────────────────────────────────
async function selectAll(table, cols, build = q => q) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build(supabase.from(table).select(cols)).range(from, from + 999);
    if (error) throw new Error(`${table}: ${error.message}`);
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}
async function loadStates() {
  const map = new Map();
  for (const r of await selectAll('prep365_automation_students', '*')) map.set(String(r.student_id), r);
  return map;
}
async function saveStates(rows) {
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await supabase.from('prep365_automation_students').upsert(rows.slice(i, i + 500), { onConflict: 'student_id' });
    if (error) throw new Error('save states: ' + error.message);
  }
}
async function productionCallsToday(when = new Date()) {
  const { count, error } = await supabase.from('prep365_automation_calls')
    .select('id', { count: 'exact', head: true })
    .eq('call_day', today(when)).eq('mode', 'production').neq('outcome', 'cancelled');
  if (error) throw new Error(error.message);
  return count || 0;
}
/** Last automated call time per phone number inside the cooldown window. */
async function recentPhoneCalls(now, cooldownMs) {
  const since = new Date(now.getTime() - cooldownMs).toISOString();
  const rows = await selectAll('prep365_automation_calls', 'phone, queued_at, outcome, telnyx_call_id', q => q.gte('queued_at', since).neq('outcome', 'cancelled'));
  const map = new Map();
  // A call that never rang (provider refused it) doesn't count toward the 24-hour limit.
  for (const r of rows.filter(x => !(x.outcome === 'failed' && !x.telnyx_call_id))) if (r.phone && (!map.has(r.phone) || r.queued_at > map.get(r.phone))) map.set(r.phone, r.queued_at);
  return map;
}
async function loadOpenRequests(now) {
  const rows = await selectAll('prep365_automation_requests', '*', q => q.in('status', OPEN_REQUEST).order('received_at'));
  const map = new Map();
  const expired = [];
  for (const r of rows) {
    if (now - Date.parse(r.received_at) > REQUEST_TTL_MS) { expired.push(r.request_id); continue; }
    if (!map.has(r.recipient_key)) map.set(r.recipient_key, r);
  }
  if (expired.length) await supabase.from('prep365_automation_requests').update({ status: 'cancelled', reason: 'expired after 7 days', updated_at: now.toISOString() }).in('request_id', expired);
  return map;
}
async function setRequest(requestId, patch) {
  if (!requestId) return;
  await supabase.from('prep365_automation_requests').update({ ...patch, updated_at: new Date().toISOString() }).eq('request_id', requestId).then(() => {}, () => {});
}

/** Current recipients from the synced list (no Prep365 call). */
async function currentRecipients() {
  const store = await prep365Store.getStudents();
  const dnc = await prep365Calling.getDncPhones();          // throws → caller fails closed
  return R.buildRecipients(store.students || [], dnc);
}

// ── Main run ────────────────────────────────────────────────────────────────
/**
 * One automation pass. `sync: false` skips the Prep365 refresh (tests, and runs
 * triggered right after a sync); a failed sync aborts the run.
 */
async function runOnce({ sync = true, trigger = 'schedule', now: nowOverride = null, scope = null } = {}) {
  // `scope` (tests only): limit which existing state rows this run may mark resolved.
  if (running) return { skipped: 'already-running' };
  running = true;
  const startedAt = nowOverride ? new Date(nowOverride) : new Date();
  try {
    const settings = await getSettings();
    if (!settings) return finishRun({ ok: false, reason: 'not-set-up', startedAt, trigger });

    if (sync) {
      try { await prep365Svc.fetchCandidates(); }
      catch (e) { logger.warn('[P365-AUTO] Prep365 sync failed — no calls this run: ' + e.message); return finishRun({ ok: false, reason: 'sync-failed: ' + e.message, startedAt, trigger }); }
    }
    const now = startedAt;
    await reconcileStale(now).catch(e => logger.warn('[P365-AUTO] stale-call recovery failed: ' + e.message));
    const { students, parents } = await currentRecipients();
    const [states, live, requests, phoneCalls] = await Promise.all([
      loadStates(), prep365Calling.getRecipientCallState(), loadOpenRequests(now),
      recentPhoneCalls(now, settings.cooldownHours * 3600 * 1000),
    ]);
    const enabled = settings.enabledReasons;
    const selected = new Set(settings.selectedRecipients);
    const mode = settings.testMode ? 'test' : 'production';
    // Test Mode: an admin hand-picked these recipients, so no SMS wait — they are
    // checked and called right away. Production keeps the 2-hour recheck.
    const waitMs = mode === 'test' ? 0 : settings.waitMinutes * 60 * 1000;
    // Production: whoever already needed attention when Test Mode was switched off is
    // called right away; the 2-hour SMS wait applies to attention that starts later.
    let productionSince = 0;
    if (mode === 'production') {
      const { data: sw } = await supabase.from('prep365_automation_audit').select('created_at')
        .eq('action', 'test_mode_off').order('created_at', { ascending: false }).limit(1);
      productionSince = sw && sw[0] ? Date.parse(sw[0].created_at) + 5 * 60 * 1000 : 0;
    }
    const cooldownMs = settings.cooldownHours * 3600 * 1000;
    const iso = now.toISOString();

    const seen = new Set();
    const updates = [];
    const due = [];
    const counts = {
      synced: students.length, syncedParents: parents.length, studentsNeedingAttention: 0, parentsNeedingAttention: 0,
      inScope: 0, waiting: 0, due: 0, queued: 0, blocked: 0, cooldown: 0, deferred: 0, carriedOver: 0, resolved: 0,
    };

    for (const rec of [...students, ...parents]) {
      const kids = R.childrenNeedingAttention(rec, enabled);
      const req = requests.get(rec.key) || null;
      if (!kids.length) {
        if (req) await setRequest(req.request_id, { status: 'cancelled', reason: 'activity completed before the call' });
        continue;                                          // nothing pending → not part of this run
      }
      seen.add(rec.key);
      counts[rec.type === 'parent' ? 'parentsNeedingAttention' : 'studentsNeedingAttention']++;
      const sig = recipientSignature(rec, kids, enabled);
      const prev = states.get(rec.key);
      const newEpisode = !prev || prev.status === 'resolved' || prev.signature !== sig;
      const st = {
        student_id: rec.key,
        recipient_type: rec.type,
        display_name: rec.name,
        phone: rec.phone || null,
        linked_student_ids: kids.map(k => String(k.student?.id || '')),
        signature: sig,
        attention_since: newEpisode ? iso : (prev.attention_since || iso),
        last_seen_at: iso,
        last_called_at: prev?.last_called_at || null,
        last_called_signature: prev?.last_called_signature || null,
        last_lead_id: prev?.last_lead_id || null,
        last_mode: prev?.last_mode || null,
        resolved_at: newEpisode ? null : (prev?.resolved_at || null),
        status: 'waiting', status_detail: '',
        updated_at: iso,
      };
      const inScope = mode === 'test' ? selected.has(rec.key) : audienceAllows(settings.audience, rec.type);
      const recheckAt = Date.parse(st.attention_since) + waitMs;
      const sinceCall = st.last_called_at ? now - Date.parse(st.last_called_at) : Infinity;
      const phoneAt = rec.phone ? phoneCalls.get(rec.phone) : null;
      const sincePhone = phoneAt ? now - Date.parse(phoneAt) : Infinity;
      const liveStatus = live.get(rec.key)?.liveStatus;

      if (!inScope) {
        st.status = 'not_selected';
        st.status_detail = mode === 'test' ? 'Not on the Test list' : `Automation audience is ${settings.audience}`;
        if (req) await setRequest(req.request_id, { status: 'rejected', reason: st.status_detail });
      } else if (!rec.callable) {
        st.status = 'blocked'; st.status_detail = rec.blockedDetail || 'Not callable'; counts.blocked++;
        if (req) await setRequest(req.request_id, { status: 'rejected', reason: st.status_detail });
      } else if (liveStatus) {
        st.status = 'queued'; st.status_detail = `Already ${liveStatus}`; counts.queued++;
      } else if (prev && prev.status === 'dial_failed' && now - Date.parse(prev.updated_at) < DIAL_RETRY_MS) {
        st.status = 'dial_failed'; st.status_detail = prev.status_detail; st.updated_at = prev.updated_at;   // keep the retry clock
      } else if (prev && prev.status === 'queued' && sinceCall < 2 * 3600 * 1000) {
        st.status = 'queued'; st.status_detail = prev.status_detail || 'Queued'; counts.queued++;
      } else if (!req && now < recheckAt && !(mode === 'production' && Date.parse(st.attention_since) <= productionSince)) {
        st.status = 'waiting'; st.status_detail = `Rechecking at ${moment(recheckAt).tz(DAY_ZONE).format('h:mm A z')} (SMS wait)`; counts.waiting++;
      } else if (sinceCall < cooldownMs) {
        st.status = 'cooldown'; st.status_detail = `Called ${moment(st.last_called_at).from(now)} — 24-hour limit`; counts.cooldown++;
      } else if (sincePhone < cooldownMs) {
        st.status = 'cooldown'; st.status_detail = `This number got an automated call ${moment(phoneAt).from(now)} — 24-hour limit`; counts.cooldown++;
      } else if (!req && st.last_called_signature && st.last_called_signature === sig) {
        st.status = 'called'; st.status_detail = 'Already called for this — waiting for new activity';
      } else {
        const tz = req?.payload?.timeZone || req?.payload?.recipientTimezone || null;
        const win = checkContactWindow(rec.phone, now, tz);
        if (!win.ok) {
          st.status = 'deferred'; st.status_detail = `Outside calling hours (${win.localTimes.join(' / ')}) — will call from 8 AM local`; counts.deferred++;
          if (req && req.status !== 'deferred') await setRequest(req.request_id, { status: 'deferred', reason: st.status_detail });
        } else {
          st.status = 'due'; st.status_detail = req ? `Due — requested by Prep365 (${req.event_id})` : 'Due for an AI call';
          due.push({ rec, kids, st, req, zone: win.zones[0] });
        }
      }
      if (inScope) counts.inScope++;
      if (st.status === 'due') counts.due++;
      updates.push(st);
    }

    // Caught up before the call → resolved ("completed after reminder").
    for (const [key, prev] of states) {
      if (seen.has(key) || prev.status === 'resolved' || (scope && !scope(key))) continue;
      updates.push({ ...prev, status: 'resolved', status_detail: 'No longer needs attention', resolved_at: iso, updated_at: iso });
      counts.resolved++;
    }

    // Prep365 requests first, then oldest waiting — nobody is skipped forever.
    due.sort((a, b) => (Number(Boolean(b.req)) - Number(Boolean(a.req))) || (Date.parse(a.st.attention_since) - Date.parse(b.st.attention_since)));
    // One call per phone number per run (e.g. a parent who is also listed as a student's number).
    const phonesThisRun = new Set();
    let chosen = due.filter(d => {
      if (phonesThisRun.has(d.rec.phone)) { d.st.status = 'cooldown'; d.st.status_detail = 'Same number is being called in this run'; return false; }
      phonesThisRun.add(d.rec.phone); return true;
    });
    if (mode === 'production') {
      const used = await productionCallsToday(now);
      const remaining = Math.max(0, settings.dailyLimit - used);
      for (const { st } of chosen.slice(remaining)) { st.status_detail = `Daily limit reached (${settings.dailyLimit}/day) — carried to the next day`; counts.carriedOver++; }
      chosen = chosen.slice(0, remaining);
    }

    const placed = [];
    if (chosen.length && isDryRun()) {
      for (const { st } of chosen) st.status_detail = 'DRY RUN — would call now (PREP365_DRY_RUN=true)';
    } else if (chosen.length) {
      const campaignId = await prep365Calling.getPrep365CampaignId();
      const leadIds = [];
      for (const d of chosen) {
        const { rec, kids, st, req, zone } = d;
        // Ledger first: the unique (recipient, day) index blocks duplicates.
        const ledgerRow = {
          student_id: rec.key, mode, call_day: today(now), signature: st.signature,
          contact_type: rec.type, recipient_type: rec.type, recipient_name: rec.name,
          linked_student_ids: st.linked_student_ids, phone: rec.phone, time_zone: zone || null,
          reason_codes: [...new Set(kids.flatMap(k => R.codesOf(k, enabled)))],
          campaign_id: campaignId ? String(campaignId) : null, event_id: req?.event_id || null, outcome: 'queued',
          queued_at: iso,                                  // same clock as the 24 h / daily checks
        };
        let { data: led, error: ledErr } = await supabase.from('prep365_automation_calls').insert(ledgerRow).select('id').single();
        if (ledErr?.code === '23505') {
          // Today's slot exists. If that call was cancelled before dialing, reuse the slot
          // (only while it is still cancelled, so two servers can't both take it).
          const { data: reused } = await supabase.from('prep365_automation_calls')
            .update({ ...ledgerRow, lead_id: null, run_id: null, detail: '', failure_reason: null, telnyx_call_id: null, call_status: null,
              started_at: null, answered_at: null, ended_at: null, duration_seconds: null, recording_url: null, cost: null, updated_at: iso })
            .eq('student_id', rec.key).eq('call_day', today(now))
            .or('outcome.eq.cancelled,and(outcome.eq.failed,telnyx_call_id.is.null)')   // cancelled, or never rang
            .select('id');
          if (reused && reused.length) { led = reused[0]; ledErr = null; }
        }
        if (ledErr) {
          st.status = 'cooldown';
          st.status_detail = ledErr.code === '23505' ? 'Already called today' : 'Could not record call: ' + ledErr.message;
          continue;
        }
        try {
          const lead = await prep365Calling.upsertRecipientLead(rec, kids, campaignId, {
            prep365Automation: { mode, ledgerId: led.id, eventId: req?.event_id || null },
          });
          const leadId = String(lead._id || lead.id);
          leadIds.push(leadId);
          placed.push({ ledgerId: led.id, leadId, st, req });
          await supabase.from('prep365_automation_calls').update({ lead_id: leadId }).eq('id', led.id);
        } catch (e) {
          await supabase.from('prep365_automation_calls').update({ outcome: 'cancelled', detail: 'lead: ' + e.message, failure_reason: e.message }).eq('id', led.id);
          st.status_detail = 'Could not prepare call: ' + e.message;
        }
      }
      if (leadIds.length) {
        const run = await require('./bulkCallService').enqueue({
          leadIds, campaignId, counselor: 'automation',
          label: `Prep365 automation — ${mode === 'test' ? 'Test Mode' : 'Production'} (${leadIds.length})`,
          source: RUN_SOURCE,
        });
        const skippedLeads = new Set((run.skippedDetails || []).map(x => String(x.leadId)));
        for (const p of placed) {
          const skipped = skippedLeads.has(p.leadId);
          await supabase.from('prep365_automation_calls').update({
            run_id: run.runId || null, ...(skipped ? { outcome: 'cancelled', detail: 'queue skipped', failure_reason: 'queue skipped' } : {}),
          }).eq('id', p.ledgerId);
          if (skipped) { p.st.status_detail = 'Skipped by call queue'; continue; }
          Object.assign(p.st, {
            status: 'queued', status_detail: `Queued (${mode === 'test' ? 'Test Mode' : 'Production'})`,
            last_called_at: iso, last_called_signature: p.st.signature, last_lead_id: p.leadId, last_mode: mode,
          });
          if (p.req) await setRequest(p.req.request_id, { status: 'queued', reason: '', ledger_id: p.ledgerId });
          counts.queued++;
        }
      }
    }

    // Write only rows that changed (checks run every 2 minutes).
    const FIELDS = ['status', 'status_detail', 'signature', 'attention_since', 'last_called_at', 'last_called_signature', 'last_lead_id', 'last_mode', 'resolved_at', 'display_name', 'phone', 'recipient_type'];
    const same = (a, b) => (a == null && b == null) || (a != null && b != null && (Date.parse(a) && Date.parse(b) && /T\d/.test(String(a)) ? Date.parse(a) === Date.parse(b) : String(a) === String(b)));
    await saveStates(updates.filter(u => {
      const p = states.get(u.student_id);
      return !p || FIELDS.some(f => !same(u[f], p[f])) || JSON.stringify(u.linked_student_ids || []) !== JSON.stringify(p.linked_student_ids || []);
    }));
    const result = { ok: true, mode, audience: settings.audience, dryRun: isDryRun(), trigger, startedAt, counts, called: placed.length, selectedCount: selected.size };
    if (placed.length) logger.info(`[P365-AUTO] ${mode}: queued ${placed.length} call(s) — ${JSON.stringify(counts)}`);
    return finishRun(result);
  } catch (e) {
    logger.error('[P365-AUTO] run failed: ' + e.message);
    return finishRun({ ok: false, reason: e.message, startedAt, trigger });
  } finally {
    running = false;
  }
}

function finishRun(r) {
  lastRun = { ...r, finishedAt: new Date() };
  return lastRun;
}

// ── Guard used by bulkCallService right before dialing ──────────────────────
const leadKey = lead => {
  const q = lead.qualification || {};
  return q.prep365RecipientKey || (q.prep365StudentId ? 's:' + q.prep365StudentId : '');
};

/**
 * Re-validate a queued automated call against the CURRENT settings and data:
 * mode, Test list, audience, consent / Do-Not-Contact, verified parent link,
 * pending work, local calling hours. Parent calls are narrowed to the children
 * who still need attention (the lead object is updated in place before dialing).
 */
async function checkBeforeDial(lead) {
  try {
    const key = leadKey(lead);
    if (!key) return { ok: false, reason: 'not a Prep365 recipient' };
    const type = keyType(key);
    const settings = await getSettings();
    if (!settings) return { ok: false, reason: 'automation not set up' };
    if (settings.testMode && !settings.selectedRecipients.includes(key)) return { ok: false, reason: 'not on the Test list' };
    if (!settings.testMode && !audienceAllows(settings.audience, type)) return { ok: false, reason: `audience is ${settings.audience}` };
    if (['do-not-call', 'do-not-contact'].includes(lead.status)) return { ok: false, reason: 'Do-Not-Contact' };

    const { byKey } = await currentRecipients();
    const rec = byKey.get(key);
    if (!rec) return { ok: false, reason: type === 'parent' ? 'parent no longer linked to a student in Prep365' : 'student no longer in the Prep365 list' };
    if (!rec.callable) return { ok: false, reason: rec.blockedDetail || 'not callable' };
    if (rec.phone !== require('./bulkCallService').normalisePhone(lead.phone)) return { ok: false, reason: 'phone number changed in Prep365' };
    const kids = R.childrenNeedingAttention(rec, settings.enabledReasons);
    if (!kids.length) return { ok: false, reason: 'activity completed' };

    const q = lead.qualification || {};
    const win = checkContactWindow(lead.phone, new Date(), null);
    if (!win.ok) return { ok: false, reason: `outside calling hours (${win.localTimes.join(' / ')})` };

    if (type === 'parent') {
      const ids = kids.map(k => String(k.student?.id || ''));
      if (JSON.stringify(ids) !== JSON.stringify(q.prep365StudentIds || [])) {
        // Some children caught up (or a new one needs attention): talk only about current ones.
        const fresh = await prep365Calling.upsertRecipientLead(rec, kids, lead.campaign_id, { prep365Automation: q.prep365Automation || null });
        lead.qualification = fresh.qualification;
        lead.notes = fresh.notes;
        await supabase.from('prep365_automation_calls').update({ linked_student_ids: ids }).eq('lead_id', lead.id).eq('outcome', 'queued');
      }
    }
    await supabase.from('prep365_automation_calls').update({ outcome: 'calling', started_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('lead_id', lead.id).eq('outcome', 'queued');
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: 'recheck failed: ' + e.message };   // fail closed
  }
}

/** A queued automated call was dropped before dialing: free the day's slot and let it be re-evaluated. */
async function onCancelled(lead, reason) {
  // Found by the queue's lead id alone, so it works even if the lead row is gone.
  const leadId = String(lead?.id || lead?._id || '');
  if (!leadId) return;
  const nowIso = new Date().toISOString();
  const { data: rows } = await supabase.from('prep365_automation_calls')
    .update({ outcome: 'cancelled', detail: reason, failure_reason: reason, updated_at: nowIso })
    .eq('lead_id', leadId).in('outcome', ['queued', 'calling']).select('id, event_id, student_id');
  for (const r of rows || []) {
    if (r.event_id) await supabase.from('prep365_automation_requests').update({ status: /calling hours/.test(reason) ? 'deferred' : 'cancelled', reason, updated_at: nowIso }).eq('event_id', r.event_id);
  }
  const keys = [...new Set([...(rows || []).map(r => r.student_id), leadKey(lead || {})].filter(Boolean))];
  if (keys.length) await supabase.from('prep365_automation_students').update({
    status: 'cancelled', status_detail: 'Call cancelled before dialing: ' + reason, last_called_signature: null, last_called_at: null, updated_at: nowIso,
  }).in('student_id', keys);
}

/**
 * The provider refused to place an automated call (it never rang — e.g. account
 * blocked, invalid number). Recorded as failed; it does NOT use up the 24-hour
 * limit, and is retried after DIAL_RETRY_MS.
 */
const DIAL_RETRY_MS = 30 * 60 * 1000;
async function onDialFailed(lead, reason) {
  const leadId = String(lead?.id || lead?._id || '');
  if (!leadId) return;
  const nowIso = new Date().toISOString();
  const short = String(reason || 'call could not be placed').replace(/^Telnyx API Error:\s*/, '').slice(0, 300);
  const { data: rows } = await supabase.from('prep365_automation_calls')
    .update({ outcome: 'failed', failure_reason: 'not placed: ' + short, ended_at: nowIso, updated_at: nowIso })
    .eq('lead_id', leadId).in('outcome', ['queued', 'calling']).select('student_id, event_id');
  for (const r of rows || []) {
    if (r.event_id) await supabase.from('prep365_automation_requests').update({ status: 'failed', reason: short, updated_at: nowIso }).eq('event_id', r.event_id);
  }
  const keys = [...new Set([...(rows || []).map(r => r.student_id), leadKey(lead || {})].filter(Boolean))];
  if (keys.length) await supabase.from('prep365_automation_students').update({
    status: 'dial_failed', status_detail: `Call could not be placed (${short.slice(0, 120)}) — retrying in 30 min`,
    last_called_at: null, last_called_signature: null, updated_at: nowIso,
  }).in('student_id', keys);
  logger.warn(`[P365-AUTO] call not placed for ${keys.join(',')}: ${short}`);
}

/** Final Telnyx status for an automated call (status webhook). Idempotent: only the first terminal event counts. */
async function onCallTerminal(lead, attempt, info = {}) {
  try {
    if (!lead?.id && !lead?._id) return;
    const leadId = String(lead.id || lead._id);
    const { data: rows } = await supabase.from('prep365_automation_calls').select('id, event_id, student_id, started_at')
      .eq('lead_id', leadId).in('outcome', ['queued', 'calling']).order('queued_at', { ascending: false }).limit(1);
    const row = rows && rows[0];
    if (!row) return;
    const raw = String(info.status || attempt?.status || '').toLowerCase();
    const machine = /machine|fax|voicemail/i.test(info.answeredBy || '');
    const outcome = raw === 'completed' && !machine ? 'completed'
      : ['no-answer', 'no_answer', 'busy', 'canceled'].includes(raw) || machine ? 'no_answer'
      : 'failed';
    const dur = parseInt(info.duration, 10) || attempt?.duration || attempt?.durationSeconds || 0;
    const ended = new Date();
    const patch = {
      outcome, call_status: raw || null, telnyx_call_id: info.callId || attempt?.callSid || null,
      duration_seconds: dur, ended_at: ended.toISOString(), updated_at: ended.toISOString(),
      answered_at: outcome === 'completed' ? (attempt?.answeredAt || new Date(ended - dur * 1000).toISOString()) : null,
      recording_url: attempt?.recordingUrl || null,
      failure_reason: outcome === 'failed' ? (attempt?.error || raw || 'failed') : (machine ? 'voicemail' : null),
      started_at: row.started_at || attempt?.startTime || null,
    };
    // Guard on outcome again so a duplicate/out-of-order webhook can't overwrite the first result.
    const { data: upd } = await supabase.from('prep365_automation_calls').update(patch).eq('id', row.id).in('outcome', ['queued', 'calling']).select('id');
    if (!upd || !upd.length) return;
    if (row.event_id) await supabase.from('prep365_automation_requests').update({ status: outcome, reason: patch.failure_reason || '', updated_at: ended.toISOString() }).eq('event_id', row.event_id);
    await supabase.from('prep365_automation_students').update({
      status: 'called', status_detail: `Last automated call: ${outcome === 'completed' ? 'answered' : outcome.replace('_', ' ')}`, updated_at: ended.toISOString(),
    }).eq('student_id', row.student_id);
  } catch (e) {
    logger.warn('[P365-AUTO] could not record call outcome: ' + e.message);
  }
}

/**
 * Webhook recovery: a call still marked "calling" after 30 min missed its final
 * webhook. Take the result from the lead's call history, else mark it failed.
 */
async function reconcileStale(now = new Date()) {
  const cutoff = new Date(now.getTime() - 30 * 60000).toISOString();
  const { data: rows } = await supabase.from('prep365_automation_calls').select('id, lead_id, started_at')
    .eq('outcome', 'calling').lt('started_at', cutoff).limit(200);
  for (const r of rows || []) {
    const { data: lead } = await supabase.from('leads').select('id, call_attempts').eq('id', r.lead_id).maybeSingle();
    const att = (Array.isArray(lead?.call_attempts) ? lead.call_attempts : []).filter(a => !r.started_at || Date.parse(a.startTime || 0) >= Date.parse(r.started_at) - 120000).pop();
    const st = String(att?.status || '').toLowerCase();
    if (att && ['completed', 'no-answer', 'no_answer', 'busy', 'failed', 'canceled'].includes(st)) {
      await onCallTerminal({ id: r.lead_id }, att, { status: st === 'no_answer' ? 'no-answer' : st, duration: att.duration || att.durationSeconds, callId: att.callSid });
    } else {
      await supabase.from('prep365_automation_calls').update({ outcome: 'failed', failure_reason: 'no final call status received', ended_at: now.toISOString(), updated_at: now.toISOString() })
        .eq('id', r.id).eq('outcome', 'calling');
    }
  }
}

/** After a settings change: drop queued (not yet dialing) automated calls that are no longer allowed. */
async function reconcileQueued(settings) {
  const bulk = require('./bulkCallService');
  const runs = bulk.list().filter(r => r.source === RUN_SOURCE && (r.queued || 0) > 0);
  if (!runs.length) return 0;
  let dropped = 0;
  for (const r of runs) {
    const detail = bulk.getRun(r.runId);
    for (const j of (detail?.jobs || []).filter(j => j.state === 'queued')) {
      const { data: lead } = await supabase.from('leads').select('id, qualification').eq('id', j.leadId).maybeSingle();
      const key = lead ? leadKey(lead) : '';
      const allowed = key && (settings.testMode ? settings.selectedRecipients.includes(key) : audienceAllows(settings.audience, keyType(key)));
      if (!allowed && await bulk.cancelLead(j.leadId)) { dropped++; await onCancelled(lead || { id: j.leadId }, 'mode/selection changed'); }
    }
  }
  if (dropped) logger.info(`[P365-AUTO] reconcile: removed ${dropped} queued call(s) no longer allowed`);
  return dropped;
}

// ── Call requests from Prep365 (event IDs) ──────────────────────────────────
/**
 * Prep365 asks for a call. Validated against OUR synced data — the payload's
 * names, phones and links are never trusted on their own.
 * @returns {{ status: 'accepted'|'deferred'|'rejected', requestId, eventId, reason, recipientKey, duplicate? }}
 */
async function receiveRequest(body = {}) {
  const eventId = String(body.eventId || body.event_id || '').trim();
  if (!eventId || eventId.length > 200) throw err('eventId is required', 400);
  const { data: existing } = await supabase.from('prep365_automation_requests').select('*').eq('event_id', eventId).maybeSingle();
  if (existing) return { status: existing.status, requestId: existing.request_id, eventId, reason: existing.reason, recipientKey: existing.recipient_key, duplicate: true };

  const settings = await getSettings();
  if (!settings) throw err('Automation is not set up', 503);
  const type = String(body.recipientType || 'student').toLowerCase();
  const studentId = String(body.studentId || '').trim();
  let status = 'accepted', reason = '', key = null;

  const decide = async () => {
    if (!['student', 'parent'].includes(type)) return ['rejected', 'recipientType must be Student or Parent'];
    if (!studentId) return ['rejected', 'studentId is required'];
    const { byKey, parents } = await currentRecipients();
    const sRec = byKey.get('s:' + studentId);
    if (!sRec) return ['rejected', 'Student is not in the synced Prep365 list'];
    let rec = sRec;
    if (type === 'parent') {
      const norm = require('./bulkCallService').normalisePhone;
      const wantPhone = body.parentPhone ? norm(body.parentPhone) : null;
      const wantId = body.parentId ? String(body.parentId) : null;
      rec = parents.find(p => p.studentIds.includes(studentId) &&
        ((wantPhone && p.phone === wantPhone) || (wantId && p.profileIds.includes(wantId))));
      if (!rec) return ['rejected', 'Parent is not linked to this student in Prep365'];
      const linked = Array.isArray(body.linkedStudentIds) ? body.linkedStudentIds.map(String) : [];
      const unknown = linked.filter(id => !rec.studentIds.includes(id));
      if (unknown.length) return ['rejected', `Linked student(s) not verified for this parent: ${unknown.join(', ')}`];
    }
    key = rec.key;
    if (settings.testMode && !settings.selectedRecipients.includes(key)) return ['rejected', 'Test Mode: recipient is not on the Test list'];
    if (!settings.testMode && !audienceAllows(settings.audience, rec.type)) return ['rejected', `Automation audience is ${settings.audience}`];
    if (!rec.callable) return ['rejected', rec.blockedDetail];
    if (!R.childrenNeedingAttention(rec, settings.enabledReasons).length) return ['rejected', 'No pending activity for an enabled reason'];
    const win = checkContactWindow(rec.phone, new Date(), body.timeZone || body.recipientTimezone || null);
    if (!win.ok) return ['deferred', `Outside calling hours (${win.localTimes.join(' / ')}) — will call from 8 AM local`];
    return ['accepted', ''];
  };
  [status, reason] = await decide();

  const { data: row, error } = await supabase.from('prep365_automation_requests').insert({
    event_id: eventId, recipient_key: key, recipient_type: type, student_id: studentId || null, status, reason,
    payload: {
      recipientType: type, studentId, parentId: body.parentId || null, linkedStudentIds: body.linkedStudentIds || [],
      timeZone: body.timeZone || body.recipientTimezone || null, reason: body.reason || body.callingReason || null,
      activities: body.activities || body.incompleteActivities || null, deadline: body.deadline || null,
      campaignId: body.campaignId || null, reminderStage: body.reminderStage || null, source: body.source || body.sourceApplication || 'prep365',
    },
  }).select('request_id').single();
  if (error) {
    if (error.code === '23505') return receiveRequest(body);           // raced with a duplicate
    throw new Error(error.message);
  }
  logger.info(`[P365-AUTO] request ${eventId} (${type} ${studentId}) → ${status}${reason ? ': ' + reason : ''}`);
  if (status === 'accepted') runSoon('request:' + eventId, 3000);
  return { status, requestId: row.request_id, eventId, reason, recipientKey: key };
}

/** Results for Prep365 (pull): finished automated calls since `since`. */
async function getResults({ since = null, limit = 500 } = {}) {
  let q = supabase.from('prep365_automation_calls').select('*').in('outcome', ['completed', 'no_answer', 'failed', 'cancelled'])
    .order('updated_at', { ascending: true }).limit(Math.min(Number(limit) || 500, 1000));
  if (since) q = q.gt('updated_at', new Date(since).toISOString());
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  const eventIds = [...new Set((data || []).map(r => r.event_id).filter(Boolean))];
  const reqs = new Map();
  if (eventIds.length) {
    const { data: rr } = await supabase.from('prep365_automation_requests').select('event_id, request_id').in('event_id', eventIds);
    for (const r of rr || []) reqs.set(r.event_id, r.request_id);
  }
  return (data || []).map(r => ({
    eventId: r.event_id || null,
    requestId: r.event_id ? reqs.get(r.event_id) || null : null,
    callId: r.id,
    mode: r.mode,
    recipientType: r.recipient_type,
    recipientId: String(r.student_id).replace(/^s:/, ''),
    linkedStudentIds: r.linked_student_ids || [],
    telnyxCallId: r.telnyx_call_id || null,
    status: r.outcome,
    answered: r.outcome === 'completed',
    durationSeconds: r.duration_seconds || 0,
    recordingUrl: r.recording_url || null,
    failureReason: r.failure_reason || null,
    completedAt: r.ended_at || r.updated_at,
  }));
}

// ── Dashboard data ──────────────────────────────────────────────────────────
async function fillCosts(rows) {
  const need = rows.filter(r => r.telnyx_call_id && r.cost == null && ['completed', 'no_answer', 'failed'].includes(r.outcome));
  if (!need.length) return;
  const { data } = await supabase.from('call_billing').select('call_sid, twilio_price, currency').in('call_sid', need.map(r => r.telnyx_call_id));
  const bySid = new Map((data || []).filter(b => b.twilio_price != null).map(b => [b.call_sid, b]));
  for (const r of need) {
    const b = bySid.get(r.telnyx_call_id);
    if (!b) continue;
    r.cost = Math.abs(Number(b.twilio_price)); r.currency = b.currency || 'USD';
    await supabase.from('prep365_automation_calls').update({ cost: r.cost, currency: r.currency }).eq('id', r.id);
  }
}

async function getStatus() {
  const settings = await getSettings();
  if (!settings) return { setupRequired: true, message: 'Run supabase/migration_prep365_automation.sql and supabase/migration_prep365_automation_v2.sql in Supabase to enable automation.' };
  const [states, calls, auditRows, usedToday] = await Promise.all([
    loadStates(),
    supabase.from('prep365_automation_calls').select('*').gte('queued_at', moment().subtract(30, 'days').toISOString()).order('queued_at', { ascending: false }).limit(2000),
    supabase.from('prep365_automation_audit').select('action, details, actor_email, created_at').order('created_at', { ascending: false }).limit(15),
    productionCallsToday().catch(() => 0),
  ]);
  const rows = calls.data || [];
  await fillCosts(rows).catch(() => {});

  const totals = { queued: 0, calling: 0, completed: 0, no_answer: 0, failed: 0, cancelled: 0 };
  const perRecipient = new Map();
  let cost = 0, waitSum = 0, waitN = 0;
  for (const c of rows) {
    totals[c.outcome] = (totals[c.outcome] || 0) + 1;
    if (c.cost != null) cost += Number(c.cost) || 0;
    if (c.started_at) { waitSum += Date.parse(c.started_at) - Date.parse(c.queued_at); waitN++; }
    if (!perRecipient.has(c.student_id)) perRecipient.set(c.student_id, { outcome: c.outcome, at: c.queued_at, mode: c.mode, durationSeconds: c.duration_seconds || 0 });
  }
  // Gap between one call ending and the next one starting, inside the same queue run.
  const byRun = new Map();
  for (const c of rows) if (c.run_id && c.started_at) (byRun.get(c.run_id) || byRun.set(c.run_id, []).get(c.run_id)).push(c);
  let gapSum = 0, gapN = 0;
  for (const list of byRun.values()) {
    list.sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at));
    for (let i = 1; i < list.length; i++) {
      if (!list[i - 1].ended_at) continue;
      const g = Date.parse(list[i].started_at) - Date.parse(list[i - 1].ended_at);
      if (g >= 0 && g < 3600000) { gapSum += g; gapN++; }
    }
  }

  const recipients = {};
  let resolvedAfterReminder = 0, deferred = 0;
  for (const [key, st] of states) {
    if (st.status === 'resolved' && st.attention_since) resolvedAfterReminder++;
    if (st.status === 'deferred') deferred++;
    recipients[key] = {
      type: st.recipient_type || keyType(key), status: st.status, detail: st.status_detail,
      attentionSince: st.attention_since, lastCalledAt: st.last_called_at, lastCall: perRecipient.get(key) || null,
    };
  }
  const history = rows.slice(0, 300).map(c => ({
    id: c.id, at: c.queued_at, mode: c.mode, recipientType: c.recipient_type, recipientKey: c.student_id, name: c.recipient_name,
    linkedStudentIds: c.linked_student_ids || [], phone: c.phone, timeZone: c.time_zone, reasons: c.reason_codes || [],
    campaignId: c.campaign_id, eventId: c.event_id, status: c.outcome, telnyxStatus: c.call_status, telnyxCallId: c.telnyx_call_id,
    startedAt: c.started_at, answeredAt: c.answered_at, endedAt: c.ended_at, durationSeconds: c.duration_seconds,
    recordingUrl: c.recording_url, cost: c.cost, currency: c.currency, failureReason: c.failure_reason || c.detail || null, retryCount: c.retry_count || 0,
  }));
  return {
    settings, dryRun: isDryRun(), lastRun, usedToday, recipients, history,
    summary: {
      ...totals, deferred, resolvedAfterReminder,
      activeCalls: totals.calling, completedCalls: totals.completed + totals.no_answer + totals.failed,
      avgQueueWaitSec: waitN ? Math.round(waitSum / waitN / 1000) : null,
      avgGapSec: gapN ? Math.round(gapSum / gapN / 1000) : null,
      cost: Math.round(cost * 10000) / 10000,
    },
    audit: (auditRows.data || []).map(a => ({ action: a.action, details: a.details, by: a.actor_email, at: a.created_at })),
    reasonLabels: REASON_LABELS,
  };
}

// ── Scheduler ───────────────────────────────────────────────────────────────
// Checks run every 2 minutes so Test-list additions and mode changes are acted on
// quickly; the Prep365 list itself is re-synced only when it is 15+ minutes old.
const CHECK_EVERY_MS = 2 * 60 * 1000;
const SYNC_EVERY_MS = 15 * 60 * 1000;
let timer = null;
function syncDue() {
  const last = Date.parse(prep365Svc.getLastSync?.()?.timestamp || 0) || 0;
  return Date.now() - last >= SYNC_EVERY_MS;
}
function start() {
  if (timer) return;
  if (process.env.PREP365_AUTOMATION === 'off') { logger.info('[P365-AUTO] disabled by PREP365_AUTOMATION=off'); return; }
  timer = setInterval(() => runOnce({ sync: syncDue() }).catch(() => {}), CHECK_EVERY_MS);
  setTimeout(() => runOnce({ trigger: 'startup', sync: syncDue() }).catch(() => {}), 30 * 1000);
  logger.info(`[P365-AUTO] automation scheduler started — checks every 2 min, Prep365 sync every 15 min (dryRun=${isDryRun()})`);
}
function stop() { if (timer) clearInterval(timer); timer = null; }

module.exports = {
  RUN_SOURCE, ALL_REASONS, REASON_LABELS, AUDIENCES,
  getSettings, updateSettings, runOnce, getStatus, checkBeforeDial, onCancelled, onDialFailed, onCallTerminal, reconcileQueued,
  receiveRequest, getResults, signatureOf, start, stop,
};
