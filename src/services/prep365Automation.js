/**
 * Prep365 automated AI calls — continuous engagement cycle.
 *
 *   SMS + email first, call 2 minutes later (production):
 *     Prep365 detects the student/parent, sends SMS + email (T=0) and passes the call
 *     request (eventId + notification status/dispatch time) → we call at dispatch + 2 min
 *     (precise timer, fresh Prep365 data: activity done → cancelled; calling hours apply).
 *     Our engine places NO Day-1 calls of its own. For OUR follow-ups (Day-4 2nd call,
 *     parent call, retries) we first ask Prep365 (POST {PREP365_BASE_URL}/notify, eventId
 *     "ac:<recipient>:<stage>:<day>") to send SMS + email, and call 2 min after it confirms.
 *     SMS and email both failed → the call is held and recorded (PREP365_NOTIFY_FAIL_POLICY).
 *     Env: PREP365_DAY1_SOURCE=engine (old SMS window), PREP365_FOLLOWUP_NOTIFY=off.
 *
 *   Prep365 flags a student → follow-up timeline:
 *     Day 1   call the student about the pending activities (the ORIGINAL items +
 *             a Day-1 progress baseline are stored). No answer → next local day.
 *     Day 2–3 no calls.
 *     Day 4   (3 full days after the answered call) recheck the SAME items:
 *       progress (an item done, a test attempted, Custom Prep tasks done) → follow-up
 *         stops; leftover original items may start a new episode after 7 days
 *       no progress → 2nd student call → another 3 days → repeat. "Students, then
 *         parent": after the 2nd student call the verified linked parent is called
 *         (answered → recheck 3 days later, max `parent_max_calls`, then "needs counselor").
 *     A DIFFERENT pending activity never triggers/extends the follow-up; it is judged
 *     on its own as a new episode.
 *
 * Who may be called
 *   Test Mode ON  → only Test-list recipients (typed: a selected student never
 *                   means their parent, or the other way round). A student who is
 *                   NOT selected but whose parent IS → the parent is called directly.
 *                   Empty list = nobody. Test calls don't use the daily allowance.
 *                   Test Mode sees EVERY Prep365 student (/candidates?all=true), so active,
 *                   no-issue and newly registered students can be tested. A Test-list
 *                   student with nothing pending gets ONE "TEST check-in" announcement
 *                   (then the normal 2-day recheck → resolved); re-adding repeats it.
 *                   Episodes never carry between Test and Production (flow.mode).
 *   Production    → audience: 'students' (student calls only), 'both' (students,
 *                   then parent escalation), 'parents' (parents directly).
 *                   Max `daily_limit` production calls per US-Eastern day.
 *
 * Every call: 8 AM – before 11 PM local (US, DST-aware) / before 10 PM IST
 * (India), else deferred to the next window · opt-out / Do-Not-Contact · ledger
 * row first (unique per recipient·local day·attempt → no duplicates) · one job in
 * the shared sequential queue (4-ring timeout) · checkBeforeDial() right before
 * dialing · onCallTerminal() from the Telnyx webhook (idempotent).
 *
 * Call history: one authoritative record per call (prep365_automation_calls),
 * enriched with transcript + AI summary and pushed to Prep365 (idempotent by
 * callId, retried with backoff — never re-dials). Prep365 can also pull the
 * shared student/parent view from GET /api/prep365/automation/call-history.
 *
 * Fails closed: settings/tables missing (incl. migrations v2/v3), sync failure,
 * Test Mode with an empty list → no calls. PREP365_DRY_RUN=true → plans only.
 */
const supabase = require('../db/supabase');
const logger = require('../logger');
const prep365Svc = require('./prep365Service');
const prep365Store = require('./prep365StudentStore');
const prep365Calling = require('./prep365Calling');
const R = require('./prep365Recipients');
const CW = require('../utils/contactWindow');
const moment = require('moment-timezone');

const RUN_SOURCE = 'prep365-automation';
// Attention categories the admin selects; they decide the WHOLE automation scope
// (who is called, retried, rechecked and escalated). See prep365Recipients.CATEGORIES.
const ALL_REASONS = R.CATEGORIES;
const REASON_LABELS = { ...R.CATEGORY_LABELS, CUSTOM_PREP_BEHIND: 'Custom Prep behind', TEST_CHECKIN: 'TEST check-in (nothing pending)' };
const AUDIENCES = ['students', 'parents', 'both'];
const LIMIT_ZONE = 'America/New_York';            // production daily allowance counts in US-Eastern days
const OPEN_REQUEST = ['accepted', 'deferred'];
const REQUEST_TTL_MS = 7 * 86400000;
const DIAL_RETRY_MS = 30 * 60 * 1000;             // provider refused (never rang) → retry
const MAX_STUDENT_ROUNDS = 1000;                  // 'students' audience: keep following up until the work is done
const RECHECK_HOURS = 72;                         // Follow-up timeline: recheck after 3 FULL days (call Day 1 → recheck Day 4)
const STUDENT_CALLS_BEFORE_PARENT = 2;            // "Students, then parent": the parent is called only after the 2nd student call
const LEFTOVER_COOLDOWN_DAYS = 7;                 // progress → follow-up stops; leftover original activities can restart after 7 days
const STUDENT_CALLS_PER_DAY = 1;                  // Production hard rule: max ONE automated call per student per local day
const TEST_CALLS_PER_DAY = 100;                   // Test Mode: effectively no daily limit (Test-list recipients only)
const ACTIVE_STAGES = ['student_calling', 'monitoring', 'escalated', 'parent_monitoring', 'needs_counselor'];
const COUNTED = r => r.outcome !== 'cancelled' && !(r.outcome === 'failed' && !r.telnyx_call_id);   // attempts that rang or are in flight
// "SMS + email first (Prep365), our call exactly 2 minutes later."
const NOTIFY_LEAD_MS = 2 * 60000;
const NOTIFY_ASK_RETRY_MS = 15 * 60000;           // our follow-up: re-ask Prep365 if it hasn't confirmed the SMS + email
const NOTIFY_ASK_MAX = 3;                         // …then hold that follow-up call (recorded, never silently called)
const NOTIFY_SENT = /^(sent|delivered|queued|accepted|success|ok|dispatched)$/i;
const NOTIFY_FAILED = /^(failed|failure|error|undelivered|rejected|bounced)$/i;
// Production Day-1 calls come only from Prep365 requests (PREP365_DAY1_SOURCE=engine → old 2-hour SMS window).
const day1FromPrep365 = () => process.env.PREP365_DAY1_SOURCE !== 'engine';
// Production follow-ups first ask Prep365 to send SMS + email (PREP365_FOLLOWUP_NOTIFY=off → call directly).
const followUpNotify = () => process.env.PREP365_FOLLOWUP_NOTIFY !== 'off';
// Both SMS and email failed: 'hold' (default — no call, recorded) or 'call' (call anyway, recorded).
const notifyFailPolicy = () => (process.env.PREP365_NOTIFY_FAIL_POLICY === 'call' ? 'call' : 'hold');

let running = false;
let lastRun = null;

const isDryRun = () => process.env.PREP365_DRY_RUN === 'true';
const eastern = (when = new Date()) => moment(when).tz(LIMIT_ZONE);
const isMissingTable = e => e && (e.code === 'PGRST205' || e.code === '42P01' || /could not find the table|does not exist/i.test(e.message || ''));
const keyType = key => (String(key).startsWith('p:') ? 'parent' : 'student');
const err = (msg, status) => Object.assign(new Error(msg), { status });
const fmtLocal = (when, zone) => moment(when).tz(zone || LIMIT_ZONE).format('ddd h:mm A z');

// ── Settings ────────────────────────────────────────────────────────────────
function toSettings(row) {
  return {
    testMode: row.test_mode !== false,
    // Master switch (Test Mode ON / Production ON / both OFF). Stored in the legacy, otherwise
    // unused column student_attempts_per_day: 0 = automation OFF (no automated calls at all).
    automationOn: row.student_attempts_per_day !== 0,
    audience: AUDIENCES.includes(row.audience) ? row.audience : 'students',
    selectedRecipients: (row.selected_recipients || []).map(String),
    // Never configured → all categories (previous behaviour). An empty selection → nobody (fail closed).
    // Only the automatable categories can ever be active (see R.AUTOMATED_CATEGORIES).
    enabledReasons: (row.enabled_reasons == null ? [...R.AUTOMATED_CATEGORIES] : R.normaliseCategories(row.enabled_reasons))
      .filter(c => R.AUTOMATED_CATEGORIES.includes(c)),
    waitMinutes: row.wait_minutes || 120,
    dailyLimit: row.daily_limit ?? 100,
    retryMinutes: row.retry_minutes || 150,
    // Production: max ONE automated call per student per local day. Test Mode: no daily limit
    // (the admin can "Call again" a Test-list student as often as needed).
    studentAttemptsPerDay: row.test_mode !== false ? TEST_CALLS_PER_DAY : STUDENT_CALLS_PER_DAY,
    recheckHours: row.recheck_hours || 48,
    parentAttemptsPerDay: row.parent_attempts_per_day || 1,
    parentMaxCalls: row.parent_max_calls || 3,
    testFastTimers: Boolean(row.test_fast_timers),
    updatedBy: row.updated_by_email || null,
    updatedAt: row.updated_at || null,
  };
}

/** Settings, or null when the automation tables (v1 + v2 + v3) are not set up (→ fail closed). */
async function getSettings() {
  const { data, error } = await supabase.from('prep365_automation_settings').select('*').eq('id', 'global').maybeSingle();
  if (error) { if (isMissingTable(error)) return null; throw new Error(error.message); }
  if (!data || !('audience' in data) || !('selected_recipients' in data) || !('retry_minutes' in data)) return null;
  return toSettings(data);
}

/** Test Mode "fast timers" shrink the waits so a whole cycle can be tested in minutes. */
function timers(settings) {
  const fast = settings.testMode && settings.testFastTimers;
  return {
    fast,
    retryMs: fast ? 3 * 60000 : settings.retryMinutes * 60000,
    // No answer → the next call is on the student's NEXT local day (8 AM their time), after a fresh recheck.
    retryAt: (phone, now) => (fast ? new Date(now.getTime() + 3 * 60000) : CW.nextLocalMorning(phone, now)),
    recheckMs: fast ? 5 * 60000 : RECHECK_HOURS * 3600000,     // fixed: 3 full days (the recheck_hours setting is no longer used)
    parentRetryAt: (phone, now) => (fast ? new Date(now.getTime() + 5 * 60000) : CW.nextLocalMorning(phone, now)),
    parentPerDay: settings.testMode ? TEST_CALLS_PER_DAY : settings.parentAttemptsPerDay,
  };
}

// Who may be called (backend-enforced; the dashboard only displays this).
const studentAllowed = (settings, key) => (settings.testMode ? settings.selectedRecipients.includes(key) : ['students', 'both'].includes(settings.audience));
const parentAllowed = (settings, key) => (settings.testMode ? settings.selectedRecipients.includes(key) : ['parents', 'both'].includes(settings.audience));
/** Production: a parent call that exists only because each child has no (valid) phone — allowed for any audience. */
async function parentFallbackOk(settings, studentIds) {
  const ids = (studentIds || []).map(String).filter(Boolean);
  if (settings.testMode || !ids.length) return false;
  const states = await loadStates(ids.map(id => 's:' + id));
  return ids.every(id => { const s = states.get('s:' + id); return s && s.stage === 'escalated' && s.flow?.phoneFallback; });
}

async function audit(action, details, actor) {
  await supabase.from('prep365_automation_audit').insert({
    action, details: details || {},
    actor_id: /^[0-9a-f-]{36}$/i.test(actor?.id || '') ? actor.id : null,
    actor_email: actor?.email || null,
  }).then(() => {}, () => {});
}

const INT_FIELDS = {
  waitMinutes: ['wait_minutes', 60, 120, 'Wait must be between 60 and 120 minutes'],
  dailyLimit: ['daily_limit', 0, 1000, 'Daily limit must be between 0 and 1000'],
  retryMinutes: ['retry_minutes', 60, 240, 'Retry must be between 60 and 240 minutes'],
  recheckHours: ['recheck_hours', 24, 96, 'Progress recheck must be between 24 and 96 hours'],
  parentMaxCalls: ['parent_max_calls', 1, 10, 'Parent calls per escalation must be between 1 and 10'],
};

/**
 * Admin update. `patch` may contain testMode, audience, selectedRecipients
 * (keys 's:…' / 'p:…'), testFastTimers, and the INT_FIELDS above.
 * Audited; queued jobs that are no longer allowed are removed; people newly
 * added to the Test list get a fresh eligibility check within seconds.
 */
async function updateSettings(patch, actor) {
  const current = await getSettings();
  if (!current) throw err('Automation is not set up yet. Run supabase/migration_prep365_automation.sql, _v2.sql and _v3.sql in Supabase.', 503);
  const row = {};
  if (patch.testMode !== undefined) row.test_mode = Boolean(patch.testMode);
  if (patch.automationOn !== undefined) row.student_attempts_per_day = patch.automationOn ? 1 : 0;
  if (patch.testFastTimers !== undefined) row.test_fast_timers = Boolean(patch.testFastTimers);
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
  for (const [k, [col, min, max, msg]] of Object.entries(INT_FIELDS)) {
    if (patch[k] === undefined) continue;
    const v = Number(patch[k]);
    if (!(v >= min && v <= max)) throw err(msg, 400);
    row[col] = Math.round(v);
  }
  if (patch.enabledReasons !== undefined) {
    if (!Array.isArray(patch.enabledReasons)) throw err('enabledReasons must be a list of attention categories', 400);
    const unknown = patch.enabledReasons.filter(x => !ALL_REASONS.includes(x) && x !== 'CUSTOM_PREP_BEHIND');
    if (unknown.length) throw err('Unknown attention category: ' + unknown.join(', '), 400);
    const notAuto = R.normaliseCategories(patch.enabledReasons).filter(x => !R.AUTOMATED_CATEGORIES.includes(x));
    if (notAuto.length) throw err('Only Missed Daily Topics, Missed Weekly Topics, Custom Prep Incomplete and Custom Prep Behind Schedule can be automated (not: ' + notAuto.map(c => REASON_LABELS[c] || c).join(', ') + ')', 400);
    row.enabled_reasons = R.normaliseCategories(patch.enabledReasons);
  }
  if (!Object.keys(row).length) return current;
  row.updated_by = /^[0-9a-f-]{36}$/i.test(actor?.id || '') ? actor.id : null;
  row.updated_by_email = actor?.email || null;
  row.updated_at = new Date().toISOString();

  const { data, error } = await supabase.from('prep365_automation_settings').update(row).eq('id', 'global').select().single();
  if (error) throw new Error(error.message);
  const next = toSettings(data);

  const details = {};
  if (row.test_mode !== undefined && row.test_mode !== current.testMode) details.mode = row.test_mode ? 'test' : 'production';
  if (next.automationOn !== current.automationOn) details.automation = next.automationOn ? 'on' : 'off';
  if (row.audience && row.audience !== current.audience) details.audience = row.audience;
  const added = next.selectedRecipients.filter(k => !current.selectedRecipients.includes(k));
  const removed = current.selectedRecipients.filter(k => !next.selectedRecipients.includes(k));
  if (row.selected_recipients) {
    details.selectedStudents = row.selected_recipients.filter(k => keyType(k) === 'student').length;
    details.selectedParents = row.selected_recipients.filter(k => keyType(k) === 'parent').length;
    if (added.length) details.added = added.length;
    if (removed.length) details.removed = removed.length;
  }
  for (const [k, [col]] of Object.entries(INT_FIELDS)) if (row[col] !== undefined) details[k] = row[col];
  if (row.test_fast_timers !== undefined) details.testFastTimers = row.test_fast_timers;
  const categoriesChanged = row.enabled_reasons !== undefined && JSON.stringify([...row.enabled_reasons].sort()) !== JSON.stringify([...current.enabledReasons].sort());
  if (categoriesChanged) details.enabledReasons = row.enabled_reasons;
  // 'production_on' also starts the 5-minute grace before the first production call (see runOnce).
  const action = details.automation === 'off' ? 'automation_off'
    : !next.testMode && (details.mode === 'production' || details.automation === 'on') ? 'production_on'
    : details.mode === 'test' || (details.automation === 'on' && next.testMode) ? 'test_mode_on'
    : details.mode === 'production' ? 'test_mode_off' : 'settings_updated';
  await audit(action, details, actor);
  logger.info(`[P365-AUTO] settings changed by ${actor?.email || actor?.id || 'unknown'}: ${JSON.stringify(details)}`);

  // Re-added to the Test list → start a fresh check of their CURRENT activity
  // (the daily attempt limit still applies — it is counted from the call ledger).
  if (next.automationOn && next.testMode && added.length) await resetForRetest(added).catch(e => logger.warn('[P365-AUTO] reset failed: ' + e.message));
  await reconcileQueued(next).catch(e => logger.warn('[P365-AUTO] reconcile failed: ' + e.message));
  if (!next.automationOn) return next;
  if (next.testMode && next.selectedRecipients.length && (added.length || details.mode === 'test' || details.automation === 'on')) runSoon('test-list:' + (actor?.email || 'admin'), 2000);
  if (categoriesChanged && (!next.testMode || next.selectedRecipients.length)) runSoon('categories:' + (actor?.email || 'admin'), 2000);
  if (!next.testMode && (details.mode === 'production' || details.audience || details.automation === 'on')) runSoon('production:' + (actor?.email || 'admin'), 2000);
  return next;
}

/** Fresh episode for recipients just (re-)added to the Test list. */
async function resetForRetest(keys) {
  const studentKeys = keys.filter(k => keyType(k) === 'student');
  if (studentKeys.length) await supabase.from('prep365_automation_students').delete().in('student_id', studentKeys);
  const parentKeys = keys.filter(k => keyType(k) === 'parent');
  if (parentKeys.length) {
    await supabase.from('prep365_automation_students').update({ status: 'waiting', status_detail: 'Added to the Test list — checking now', updated_at: new Date().toISOString() })
      .in('student_id', parentKeys);
  }
}

/**
 * TEST MODE ONLY — "Call again": start a fresh episode for one Test-list student so the
 * automation calls them again within about a minute (same queue, same rules and calling
 * hours, no daily limit in Test Mode). Production never allows this.
 */
async function callAgain(key, actor) {
  const settings = await getSettings();
  if (!settings) throw err('Automation is not set up', 503);
  if (!settings.testMode || !settings.automationOn) throw err('"Call again" works only while Test Mode is ON', 403);
  key = String(key || '');
  if (keyType(key) !== 'student') throw err('Choose a student', 400);
  if (!settings.selectedRecipients.includes(key)) throw err('Add this student to the Test list first', 400);
  const { data: busy } = await supabase.from('prep365_automation_calls').select('id')
    .eq('student_id', key).in('outcome', ['queued', 'calling']).limit(1);
  if (busy && busy.length) throw err('A call to this student is already queued or in progress', 409);
  await resetForRetest([key]);
  await audit('test_call_again', { recipient: key }, actor);
  logger.info(`[P365-AUTO] Test Mode: ${actor?.email || 'admin'} asked to call ${key} again`);
  runSoon('call-again:' + key, 1500);
  return { ok: true };
}

/** Run a check in a few seconds (debounced); retried if a run is already in progress. */
let soonTimer = null;
function runSoon(trigger, delayMs = 5000) {
  if (process.env.PREP365_AUTOMATION === 'off') return;
  clearTimeout(soonTimer);
  soonTimer = setTimeout(async () => {
    const r = await runOnce({ sync: false, trigger }).catch(() => null);
    if (r?.skipped === 'already-running') runSoon(trigger, 10000);
  }, delayMs);
  if (soonTimer.unref) soonTimer.unref();
}

// ── Signatures (kept for the dashboard / results feed) ──────────────────────
function signatureOf(s, enabled) { return R.itemsOf(s, enabled).join(';'); }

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
async function loadStates(keys = null) {
  const map = new Map();
  const rows = keys ? (await supabase.from('prep365_automation_students').select('*').in('student_id', keys)).data || []
    : await selectAll('prep365_automation_students', '*');
  for (const r of rows) map.set(String(r.student_id), r);
  return map;
}
async function saveStates(rows) {
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await supabase.from('prep365_automation_students').upsert(rows.slice(i, i + 500), { onConflict: 'student_id' });
    if (error) throw new Error('save states: ' + error.message);
  }
}
async function productionCallsToday(when = new Date()) {
  const start = eastern(when).startOf('day').toISOString();
  const { count, error } = await supabase.from('prep365_automation_calls')
    .select('id', { count: 'exact', head: true })
    .eq('mode', 'production').gte('queued_at', start).neq('outcome', 'cancelled');
  if (error) throw new Error(error.message);
  return count || 0;
}
/** Attempts per recipient·local-day and per phone·local-day (last 3 days, automated calls). */
async function attemptCounts(now) {
  const since = new Date(now.getTime() - 3 * 86400000).toISOString();
  const rows = await selectAll('prep365_automation_calls', 'student_id, phone, call_day, outcome, telnyx_call_id, mode, attempt_no',
    q => q.gte('queued_at', since).in('mode', ['test', 'production']));
  const byKey = new Map(), byPhone = new Map(), usedNos = new Map(), inFlight = new Set();
  for (const r of rows) {
    if (r.outcome === 'queued' || r.outcome === 'calling') inFlight.add(r.student_id);
    if (!COUNTED(r)) continue;
    const k = `${r.student_id}|${r.call_day}`;
    byKey.set(k, (byKey.get(k) || 0) + 1);
    (usedNos.get(k) || usedNos.set(k, new Set()).get(k)).add(r.attempt_no || 1);
    if (r.phone) byPhone.set(`${r.phone}|${r.call_day}`, (byPhone.get(`${r.phone}|${r.call_day}`) || 0) + 1);
  }
  // Lowest attempt number not taken by a real attempt (a cancelled slot is reused).
  const nextNo = k => { const used = usedNos.get(k) || new Set(); let n = 1; while (used.has(n)) n++; return n; };
  return { byKey, byPhone, nextNo, inFlight };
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

// ── SMS + email first (Prep365), call 2 minutes later ───────────────────────
const validTime = v => { const t = v ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : null; };
const channelStatus = v => {
  const s = String((v && typeof v === 'object' ? v.status : v) || '').trim().toLowerCase();
  return s ? (NOTIFY_SENT.test(s) ? 'sent' : NOTIFY_FAILED.test(s) ? 'failed' : s) : null;
};
/**
 * What Prep365 reports about its SMS + email for one follow-up event.
 * Accepts { notification: { sms, email, dispatchedAt, callAt } } or flat smsStatus / emailStatus /
 * notifiedAt / callAt. The call is placed 2 minutes after the dispatch was initiated
 * (never earlier — an earlier callAt is moved to dispatch + 2 min).
 * @returns {{ reported, sms, email, dispatchedAt, callAt, sent, allFailed, errors }}
 */
function readNotification(body = {}, now = new Date()) {
  const n = body.notification || body.notifications || {};
  const sms = channelStatus(n.sms ?? n.smsStatus ?? body.smsStatus);
  const email = channelStatus(n.email ?? n.emailStatus ?? body.emailStatus);
  const nowMs = now.getTime();
  let dispatched = validTime(n.dispatchedAt || n.sentAt || n.notifiedAt || body.notifiedAt || body.notificationSentAt || body.dispatchedAt);
  const askedCall = validTime(n.callAt || body.callAt || body.scheduledCallAt);
  const reported = Boolean(sms || email || dispatched || askedCall);
  if (!reported) return { reported: false, sms: null, email: null, dispatchedAt: null, callAt: null, sent: false, allFailed: false, errors: '' };
  if (!dispatched || dispatched > nowMs) dispatched = Math.min(dispatched || nowMs, nowMs);
  const earliest = dispatched + NOTIFY_LEAD_MS;
  const callAt = Math.max(askedCall || earliest, earliest);
  const sent = sms === 'sent' || email === 'sent';
  const allFailed = !sent && (sms === 'failed' || email === 'failed');
  const errors = [n.smsError || body.smsError ? `SMS: ${n.smsError || body.smsError}` : '', n.emailError || body.emailError ? `Email: ${n.emailError || body.emailError}` : '']
    .filter(Boolean).join('; ').slice(0, 300);
  return { reported, sms, email, dispatchedAt: new Date(dispatched).toISOString(), callAt: new Date(callAt).toISOString(), sent, allFailed, errors };
}
/** Request status after the notification report: notify_failed (policy 'hold') or the given status. */
function notificationVerdict(n, status, reason) {
  if (!n.reported || !['accepted', 'deferred'].includes(status)) return [status, reason];
  const what = `SMS ${n.sms || 'not reported'}, email ${n.email || 'not reported'}`;
  if (n.allFailed) {
    if (notifyFailPolicy() === 'hold') return ['notify_failed', `SMS and email both failed (${what}${n.errors ? ' — ' + n.errors : ''}) — call held. Resend this eventId after a successful dispatch.`];
    return [status, `SMS and email both failed (${what}) — calling anyway (policy: call)`];
  }
  if (n.sms === 'failed' || n.email === 'failed') return [status, `${what} — call 2 minutes after the dispatch`];
  return [status, reason];
}
const notificationRecord = n => (n.reported ? { sms: n.sms, email: n.email, dispatchedAt: n.dispatchedAt, errors: n.errors || '' } : null);
/** The time a request may be called (null = right away). */
const callAtOf = req => validTime(req?.payload?.callAt);

/** Precise one-off runs (e.g. exactly 2 minutes after Prep365's SMS + email). */
const atTimers = new Map();
function scheduleAt(id, when, trigger) {
  if (process.env.PREP365_AUTOMATION === 'off' || !id) return;
  const ms = (validTime(when) || 0) - Date.now();
  if (ms <= 0) return runSoon(trigger, 1000);
  if (atTimers.has(id)) return;
  const fire = async () => {
    atTimers.delete(id);
    // Fresh Prep365 data at call time: a student who finished the activity is not called.
    const r = await runOnce({ sync: true, trigger }).catch(() => null);
    if (r?.skipped === 'already-running') { const t = setTimeout(fire, 3000); if (t.unref) t.unref(); atTimers.set(id, t); }
  };
  const t = setTimeout(fire, Math.min(ms + 500, 2 ** 31 - 1));
  if (t.unref) t.unref();
  atTimers.set(id, t);
}

/** Sends our "please send SMS + email" ask to Prep365. Replaceable in tests. */
let notifyTransport = async body => {
  const axios = require('axios');
  const url = process.env.PREP365_NOTIFY_URL || `${prep365Svc.baseUrl}/notify`;
  const key = prep365Svc.getApiKey();
  if (!key) throw new Error('PREP365_API_KEY is not configured');
  const res = await axios.post(url, body, { headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json' }, timeout: 15000 });
  return res.data || {};
};
/** Follow-up asks we sent to Prep365 (event ids "ac:…"), last 3 days. */
async function loadAsks(now) {
  const since = new Date(now.getTime() - 3 * 86400000).toISOString();
  const rows = await selectAll('prep365_automation_requests', '*', q => q.like('event_id', 'ac:%').gte('received_at', since));
  return new Map(rows.map(r => [r.event_id, r]));
}
/** Applies a notification report to a stored request row → { status, callAt }. */
async function applyNotification(row, n, nowIso) {
  const [status, reason] = notificationVerdict(n, 'accepted', '');
  const payload = { ...(row.payload || {}), notification: notificationRecord(n), callAt: status === 'accepted' ? n.callAt : null };
  await supabase.from('prep365_automation_requests').update({ status, reason, payload, updated_at: nowIso }).eq('request_id', row.request_id);
  if (status === 'accepted') scheduleAt(row.request_id, n.callAt, 'notified:' + row.event_id);
  return { status, reason, callAt: payload.callAt };
}

/**
 * Production call without a Prep365 request (our follow-up: 2nd student call, parent call,
 * retry): ask Prep365 to send the SMS + email first. The call is placed 2 minutes after
 * Prep365 confirms the dispatch (in the response, or later via POST /requests with the
 * same eventId). One eventId per recipient·stage·local day → no duplicate SMS / email.
 */
async function requestNotification(d, asks, now, mode, enabled) {
  const { rec, st, stage, day, kids } = d;
  const iso = now.toISOString();
  const eventId = `ac:${rec.key}:${stage}:${day}`;
  const ask = asks.get(eventId);
  const hold = detail => { st.status = 'notify_failed'; st.status_detail = detail; };
  const wait = detail => { st.status = 'waiting_notification'; st.status_detail = detail; };
  if (ask && ask.status === 'notify_failed') return hold(`Follow-up call held — ${ask.reason}`);
  if (ask && ask.status !== 'awaiting_notification') return wait(`Today's follow-up already handled (${ask.status})`);
  if (ask && now - Date.parse(ask.updated_at) < NOTIFY_ASK_RETRY_MS) {
    return wait(`Asked Prep365 to send SMS + email (${fmtLocal(ask.updated_at)}) — the call follows 2 minutes after they confirm`);
  }
  const asksSoFar = ask?.payload?.asks || 0;
  if (ask && asksSoFar >= NOTIFY_ASK_MAX) {
    const reason = `Prep365 did not confirm the SMS + email after ${asksSoFar} requests${ask.payload?.lastError ? ' (' + ask.payload.lastError + ')' : ''}`;
    await supabase.from('prep365_automation_requests').update({ status: 'notify_failed', reason, updated_at: iso }).eq('request_id', ask.request_id);
    asks.set(eventId, { ...ask, status: 'notify_failed', reason });
    return hold(`Follow-up call held — ${reason}`);
  }
  if (isDryRun()) return wait('DRY RUN — would ask Prep365 to send SMS + email, then call 2 minutes later');
  const parent = rec.type === 'parent';
  const linked = kids.map(k => String(k.student?.id || ''));
  const payload = { origin: 'ai-calling', mode, stage, asks: asksSoFar + 1, lastAskAt: iso, recipientType: rec.type, studentId: parent ? linked[0] : rec.id, linkedStudentIds: linked };
  let row = ask;
  if (row) {
    await supabase.from('prep365_automation_requests').update({ payload: { ...row.payload, ...payload }, updated_at: iso }).eq('request_id', row.request_id);
    row = { ...row, payload: { ...row.payload, ...payload }, updated_at: iso };
  } else {
    const { data, error } = await supabase.from('prep365_automation_requests').insert({
      event_id: eventId, recipient_key: rec.key, recipient_type: rec.type, student_id: payload.studentId, status: 'awaiting_notification',
      reason: 'Waiting for Prep365 to send SMS + email', payload, received_at: iso, updated_at: iso,
    }).select('*').single();
    if (error) return wait('Could not record the SMS + email request: ' + error.message);
    row = data;
  }
  asks.set(eventId, row);
  const cfg = require('../config');
  const body = {
    eventId, recipientType: parent ? 'Parent' : 'Student', studentId: payload.studentId, linkedStudentIds: linked,
    ...(parent ? { parentPhone: rec.phone, parentId: rec.profileIds?.[0] || null } : {}),
    reasonCodes: [...new Set(kids.flatMap(k => R.codesOf(k, enabled)))], stage, followUp: true, callDelaySeconds: NOTIFY_LEAD_MS / 1000,
    callbackUrl: `${String(cfg.server?.baseUrl || '').replace(/\/+$/, '')}/api/prep365/automation/requests`,
  };
  let res;
  try { res = await notifyTransport(body); } catch (e) {
    const msg = String(e.response?.status ? `HTTP ${e.response.status}` : e.message).slice(0, 200);
    await supabase.from('prep365_automation_requests').update({ payload: { ...row.payload, lastError: msg }, updated_at: iso }).eq('request_id', row.request_id);
    logger.warn(`[P365-AUTO] SMS + email request ${eventId} failed: ${msg}`);
    return wait(`Couldn't reach Prep365 to send SMS + email (${msg}) — retrying in 15 min`);
  }
  const n = readNotification(res || {}, now);
  if (!n.reported) return wait('Asked Prep365 to send SMS + email — the call follows 2 minutes after they confirm');
  const v = await applyNotification(row, n, iso);
  asks.set(eventId, { ...row, status: v.status, reason: v.reason });
  if (v.status === 'notify_failed') return hold(`Follow-up call held — ${v.reason}`);
  st.next_action_at = v.callAt;
  return wait(`Prep365 sent SMS + email — call at ${fmtLocal(v.callAt)}`);
}

/**
 * Current recipients.
 *  Production (default): Prep365's attention feed (synced list) — only students who need attention.
 *  Test Mode (`testMode: true`): EVERY Prep365 student (also active / no-issue / newly registered),
 *    so any authorised student can be put on the Test list. Calls still go only to the Test list.
 *    If that list can't be fetched, falls back to the attention feed.
 */
async function currentRecipients({ testMode = false } = {}) {
  const dnc = await prep365Calling.getDncPhones();          // throws → caller fails closed
  if (testMode) {
    try {
      const all = await prep365Svc.fetchAllStudents();
      return R.buildRecipients(all.students || [], dnc);
    } catch (e) {
      logger.warn('[P365-AUTO] all-students list unavailable, using the attention list: ' + e.message);
    }
  }
  const store = await prep365Store.getStudents();
  const feed = store.students || [];
  // Production: Prep365's attention feed skips recently contacted students, so a student in
  // an open follow-up (Day 4 recheck, 2nd call, parent) can be missing from it. Take their
  // CURRENT data from the all-students list so the follow-up is judged on real progress.
  const missingActive = new Set();
  try {
    const inFeed = new Set(feed.map(x => String(x.student?.id || '')));
    const active = [...(await loadStates()).values()].filter(st => (st.recipient_type || keyType(st.student_id)) === 'student'
      && ACTIVE_STAGES.includes(st.stage) && st.flow?.mode !== 'test' && !inFeed.has(String(st.student_id).slice(2)));
    if (active.length) {
      const want = new Set(active.map(st => String(st.student_id).slice(2)));
      let extra = [];
      try { extra = ((await prep365Svc.fetchAllStudents()).students || []).filter(x => want.has(String(x.student?.id || ''))); }
      catch (e) { logger.warn('[P365-AUTO] all-students list unavailable for open follow-ups: ' + e.message); }
      const got = new Set(extra.map(x => String(x.student?.id || '')));
      for (const id of want) if (!got.has(id)) missingActive.add('s:' + id);
      if (extra.length) return { ...R.buildRecipients([...feed, ...extra], dnc), missingActive };
    }
  } catch (e) { logger.warn('[P365-AUTO] open follow-up lookup failed: ' + e.message); }
  return { ...R.buildRecipients(feed, dnc), missingActive };
}

/** Progress since the Day-1 baseline on the ORIGINAL items (a topic done, a test taken, Custom Prep tasks done). */
function progressOn(flow, s, enabled) {
  const items = flow.items || [];
  const cur = new Set(R.itemsOf(s, enabled));
  const still = items.filter(i => cur.has(i));
  const notes = [];
  if (still.length < items.length) notes.push(`${items.length - still.length} of ${items.length} activit${items.length === 1 ? 'y' : 'ies'} completed`);
  const better = R.outstandingItems(still, s, enabled, flow.baseline || {});
  if (better.length < still.length) notes.push(`${still.length - better.length} improved`);
  const b = flow.baseline || {};
  const t = s.tests?.lastTestAt, bt = b.lastTestAt;
  if (t && (!bt || Date.parse(t) > Date.parse(bt))) notes.push('attempted a test');
  for (const p of s.customPrep || []) {
    const key = R.planKeyOf ? R.planKeyOf(p) : null;
    const bp = key ? b.plans?.[key] : null;
    if (bp && bp.completedTasks != null && (p.completedTasks ?? 0) > bp.completedTasks) { notes.push('Custom Prep tasks done'); break; }
  }
  return { progress: notes.length > 0, note: notes.join(', '), still };
}
/** Leftover original activities in their 7-day cooldown (after an improved follow-up), or null. */
function activeCooldown(flow, now) {
  const c = flow?.cooldown;
  return c && Array.isArray(c.items) && c.items.length && Date.parse(c.until) > now.getTime() ? c : null;
}

function freshFlow(s, enabled, iso) {
  return {
    items: R.itemsOf(s, enabled), baseline: R.progressBaseline(s), startedAt: iso, called: false,
    rounds: 0, roundAttempts: 0, nextAttemptAt: null, lastOutcome: null,
    escalatedAt: null, escalatedItems: [], direct: false, parentKeys: [], parentKey: null,
    parentAttempts: 0, parentAnswered: 0, nextParentAttemptAt: null, lastParentOutcome: null,
  };
}

/** A student's linked parents that could take an escalation call right now. */
function parentCandidates(studentId, parentsByStudent, settings) {
  return (parentsByStudent.get(studentId) || [])
    .filter(p => p.callable && p.eligibleChildren.some(c => String(c.student?.id) === studentId))
    .filter(p => (settings.testMode ? settings.selectedRecipients.includes(p.key) : true));
}

// ── Main run ────────────────────────────────────────────────────────────────
/**
 * One automation pass. `sync: false` skips the Prep365 refresh (tests, and runs
 * triggered right after a settings change); a failed sync aborts the run.
 * `scope` (tests only) limits which existing state rows the run may touch.
 */
async function runOnce({ sync = true, trigger = 'schedule', now: nowOverride = null, scope = null } = {}) {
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
    const iso = now.toISOString();
    await reconcileStale(now).catch(e => logger.warn('[P365-AUTO] stale-call recovery failed: ' + e.message));
    // OFF (Test Mode and Production both off): data refresh + bookkeeping only — never a call.
    if (!settings.automationOn) return finishRun({ ok: true, off: true, called: 0, reason: 'automation is OFF (Test Mode and Production are both off)', startedAt, trigger, counts: {} });
    const { students, parents, missingActive = new Set() } = await currentRecipients({ testMode: settings.testMode });
    const [states, live, requests, att, asks] = await Promise.all([
      loadStates(), prep365Calling.getRecipientCallState(), loadOpenRequests(now), attemptCounts(now),
      settings.testMode ? new Map() : loadAsks(now),
    ]);
    const T = timers(settings);
    const enabled = settings.enabledReasons;
    const mode = settings.testMode ? 'test' : 'production';
    // Production: Day-1 calls come only from Prep365 requests (SMS + email first, call 2 min later).
    const prep365Day1 = mode === 'production' && day1FromPrep365();
    const DAY1_WAIT = 'Waiting for Prep365 — it sends SMS + email first, then asks for our call 2 minutes later';
    /** A request whose call time (dispatch + 2 min) is still ahead → hold it, run exactly then. */
    const holdFor = (req, st, zone) => {
      const at = callAtOf(req);
      if (!at || at <= now.getTime()) return false;
      st.status = 'waiting_notification'; st.next_action_at = new Date(at).toISOString(); counts.waiting++;
      st.status_detail = `Prep365 sent SMS + email — call at ${fmtLocal(at, zone)} (2 minutes later)`;
      scheduleAt(req.request_id, st.next_action_at, 'notified:' + req.event_id);
      return true;
    };
    const waitMs = mode === 'test' ? 0 : settings.waitMinutes * 60000;
    let productionSince = 0;
    if (mode === 'production') {
      const { data: sw } = await supabase.from('prep365_automation_audit').select('created_at')
        .in('action', ['test_mode_off', 'production_on']).order('created_at', { ascending: false }).limit(1);
      productionSince = sw && sw[0] ? Date.parse(sw[0].created_at) + 5 * 60000 : 0;
    }
    const parentsByStudent = new Map();
    for (const p of parents) for (const id of p.studentIds) (parentsByStudent.get(id) || parentsByStudent.set(id, []).get(id)).push(p);

    const counts = {
      synced: students.length, syncedParents: parents.length, studentsNeedingAttention: 0, parentsNeedingAttention: 0,
      inScope: 0, waiting: 0, due: 0, queued: 0, blocked: 0, cooldown: 0, deferred: 0, carriedOver: 0, resolved: 0,
      monitoring: 0, escalated: 0, retryScheduled: 0, needsCounselor: 0,
    };
    const next = new Map();                 // key → new state row
    const due = [];
    const seen = new Set();

    /** Common gate before a recipient becomes "due". Returns null when due, else sets st. */
    const gate = (rec, st, perDay, tz) => {
      const day = CW.localDay(rec.phone, now, tz);
      const used = att.byKey.get(`${rec.key}|${day}`) || 0;
      const phoneUsed = rec.phone ? (att.byPhone.get(`${rec.phone}|${day}`) || 0) : 0;
      const win = CW.checkContactWindow(rec.phone, now, tz);
      if (!rec.callable) { st.status = 'blocked'; st.status_detail = rec.blockedDetail || 'Not callable'; counts.blocked++; return 'stop'; }
      if (!win.supported) { st.status = 'blocked'; st.status_detail = 'Automated calls are only placed to US and India numbers'; counts.blocked++; return 'stop'; }
      if (live.get(rec.key)?.liveStatus) { st.status = 'queued'; st.status_detail = `Already ${live.get(rec.key).liveStatus}`; counts.queued++; return 'stop'; }
      if (att.inFlight.has(rec.key)) { st.status = 'queued'; st.status_detail = 'A call is already queued / in progress'; counts.queued++; return 'stop'; }
      if (used >= perDay) { st.status = 'cooldown'; st.status_detail = `Daily limit reached (${used}/${perDay} attempts today, ${day}) — continues next local day`; counts.cooldown++; return 'stop'; }
      if (phoneUsed >= Math.max(settings.studentAttemptsPerDay, T.parentPerDay)) { st.status = 'cooldown'; st.status_detail = 'This number already had its automated calls today'; counts.cooldown++; return 'stop'; }
      if (!win.ok) {
        st.status = 'deferred'; counts.deferred++;
        st.status_detail = `Outside calling hours (${win.localTimes.join(' / ')}) — next window ${win.nextOpenAt ? fmtLocal(win.nextOpenAt, win.zones[0]) : 'tomorrow'}`;
        st.next_action_at = win.nextOpenAt ? win.nextOpenAt.toISOString() : st.next_action_at;
        return 'stop';
      }
      return { day, attemptNo: att.nextNo(`${rec.key}|${day}`), zone: win.zones[0] };
    };

    // ── Phase A: students ────────────────────────────────────────────────
    for (const rec of students) {
      const s = rec.children[0];
      const sid = rec.id;
      const stored = states.get(rec.key);
      // Strict mode separation: an episode started in Test Mode never continues in
      // Production (and the other way round) — the other mode starts fresh.
      const otherMode = stored && stored.flow?.mode && stored.flow.mode !== mode && ACTIVE_STAGES.includes(stored.stage);
      const prev = otherMode ? null : stored;
      const req = requests.get(rec.key) || null;
      const cur = R.itemsOf(s, enabled);
      const prevActive = prev && ACTIVE_STAGES.includes(prev.stage) && prev.flow && Array.isArray(prev.flow.items) && !prev.flow.testCheckin;

      // ── TEST MODE check-in: a Test-list student with nothing pending (active, up to
      // date, newly registered) still gets ONE announcement, so the flow can be tested
      // on real accounts. Never in Production. Re-adding to the Test list repeats it.
      const pendingCheckin = prev?.flow?.testCheckin && prev.stage === 'student_calling';
      const startCheckin = !prev || (!prev.flow?.called && !prev.flow?.testCheckin && !ACTIVE_STAGES.includes(prev.stage));
      if (!cur.length && mode === 'test' && !req && studentAllowed(settings, rec.key) && (pendingCheckin || startCheckin)) {
        seen.add(rec.key);
        const flow = pendingCheckin ? { ...prev.flow } : { ...freshFlow(s, enabled, iso), items: ['R:TEST_CHECKIN'], testCheckin: true, mode };
        const st = {
          student_id: rec.key, recipient_type: 'student', display_name: rec.name, phone: rec.phone || null,
          linked_student_ids: [sid], signature: 'TEST_CHECKIN',
          attention_since: pendingCheckin ? prev.attention_since : iso, last_seen_at: iso,
          last_called_at: prev?.last_called_at || null, last_called_signature: prev?.last_called_signature || null,
          last_lead_id: prev?.last_lead_id || null, last_mode: prev?.last_mode || null, resolved_at: null,
          status: 'waiting', status_detail: '', updated_at: iso,
          stage: 'student_calling', next_action_at: null, recheck_at: null, escalation_status: null, flow,
        };
        const tz = R.profileTimeZone(rec);
        if (flow.nextAttemptAt && Date.parse(flow.nextAttemptAt) > now.getTime()) {
          st.status = 'retry_scheduled'; st.next_action_at = flow.nextAttemptAt; counts.retryScheduled++;
          st.status_detail = `TEST check-in: no answer — next call ${fmtLocal(flow.nextAttemptAt, CW.checkContactWindow(rec.phone, now, tz).zones[0])}`;
        } else {
          const g = gate(rec, st, settings.studentAttemptsPerDay, tz);
          if (g !== 'stop') {
            st.status = 'due'; st.status_detail = 'Due — TEST check-in (nothing pending)';
            due.push({ rec, kids: [s], st, req: null, ...g, stage: flow.roundAttempts ? 'student_second' : 'student_first', testCheckin: true });
          }
        }
        counts.inScope++;
        next.set(rec.key, st);
        continue;
      }
      if (!cur.length && prev?.flow?.testCheckin && ACTIVE_STAGES.includes(prev.stage)) {
        // After the TEST check-in: keep the progress recheck, then resolve (still nothing pending).
        seen.add(rec.key);
        if (prev.stage === 'monitoring' && prev.recheck_at && Date.parse(prev.recheck_at) > now.getTime()) {
          counts.monitoring++;
          next.set(rec.key, { ...prev, status: 'monitoring', next_action_at: prev.recheck_at, status_detail: `TEST check-in delivered — progress recheck ${fmtLocal(prev.recheck_at)}` });
        } else {
          counts.resolved++;
          next.set(rec.key, resolvedRow(prev, iso, prev.stage === 'student_calling' ? 'TEST check-in stopped (not on the Test list / Test Mode off)' : 'TEST check-in — still up to date at the recheck; resolved'));
        }
        continue;
      }
      if (!cur.length) {
        if (req) await setRequest(req.request_id, { status: 'cancelled', reason: 'activity completed before the call' });
        const outOfScope = R.categoriesOf(s).length > 0;   // still behind, just not on a ticked category
        if (prevActive) {
          next.set(rec.key, resolvedRow(prev, iso, outOfScope ? 'Not in the selected automation categories — follow-ups stopped'
            : prev.flow.called ? 'Improved after the call — attention resolved' : 'Caught up before the call'));
          counts.resolved++;
        }
        if (prevActive || (prev && prev.status !== 'resolved')) seen.add(rec.key);
        continue;
      }
      seen.add(rec.key);
      // ── Follow-up timeline (Production; Test Mode uses the same rules) ──────────
      // Day 1 call about the ORIGINAL items → Day 2–3 no calls → Day 4 (3 full days) recheck
      // of those same items against the Day-1 baseline: progress → follow-up stops;
      // no progress → 2nd student call → another 3 days → repeat ("Students, then parent":
      // the parent is called after the 2nd student call). A DIFFERENT pending activity never
      // extends or triggers this follow-up — it is judged on its own as a new episode.
      const cool = activeCooldown(prev?.flow, now);
      let flow = prevActive ? { ...freshFlow(s, enabled, iso), ...prev.flow } : freshFlow(s, enabled, iso);
      flow.mode = mode;                                   // which mode this episode belongs to (see otherMode above)
      let stage = prevActive ? prev.stage : 'student_calling';
      let newEpisode = !prevActive;
      if (!flow.called) {
        // Not called yet: the episode is about what is pending now, minus leftovers in their 7-day cooldown.
        flow.items = cool ? cur.filter(i => !cool.items.includes(i)) : cur;
        flow.baseline = R.progressBaseline(s);
      }
      if (cool) flow.cooldown = cool;
      if (flow.called) {
        const pg = progressOn(flow, s, enabled);
        if (!pg.still.length) {
          // Everything the call was about is done; what is flagged now is genuinely new (judged separately).
          flow = { ...freshFlow(s, enabled, iso), mode, ...(cool ? { cooldown: cool } : {}) };
          if (cool) flow.items = flow.items.filter(i => !cool.items.includes(i));
          stage = 'student_calling'; newEpisode = true;
        } else if (pg.progress) {
          // Progress on the original activities → stop follow-up. Leftovers may restart after 7 days.
          const until = new Date(now.getTime() + LEFTOVER_COOLDOWN_DAYS * 86400000).toISOString();
          const items = [...new Set([...(cool?.items || []), ...pg.still])];
          next.set(rec.key, { ...resolvedRow(prev, iso, `Progress after the call (${pg.note}) — follow-up stopped`),
            signature: cur.join(';'), last_seen_at: iso, flow: { ...flow, cooldown: { items, until }, progressAt: iso, progressNote: pg.note } });
          counts.resolved++;
          continue;
        }
      }
      if (!flow.items.length) {
        // Only leftovers in their cooldown are pending → no new episode yet.
        if (prev) next.set(rec.key, { ...prev, status: 'cooldown', last_seen_at: iso, next_action_at: cool.until, updated_at: iso,
          status_detail: `Improved after the last call — remaining activities can be followed up again from ${fmtLocal(cool.until)}` });
        counts.cooldown++;
        continue;
      }
      counts.studentsNeedingAttention++;
      const outstanding = R.outstandingItems(flow.items, s, enabled, flow.baseline);
      const st = {
        student_id: rec.key, recipient_type: 'student', display_name: rec.name, phone: rec.phone || null,
        linked_student_ids: [sid], signature: cur.join(';'),
        attention_since: newEpisode ? iso : (prev.attention_since || iso), last_seen_at: iso,
        last_called_at: prev?.last_called_at || null, last_called_signature: prev?.last_called_signature || null,
        last_lead_id: prev?.last_lead_id || null, last_mode: prev?.last_mode || null, resolved_at: null,
        status: 'waiting', status_detail: '', updated_at: iso,
        stage, next_action_at: null, recheck_at: prevActive && !newEpisode ? prev.recheck_at : null,
        escalation_status: prevActive && !newEpisode ? prev.escalation_status : null, flow,
      };
      const tz = R.profileTimeZone(rec) || req?.payload?.timeZone || null;
      const sAllowed = studentAllowed(settings, rec.key);
      const cands = parentCandidates(sid, parentsByStudent, settings);
      // "Students only": automated calls go to the student alone — never to a parent.
      const parentPath = settings.audience === 'students' ? false
        : mode === 'test' ? cands.length > 0 : ['parents', 'both'].includes(settings.audience);
      const studentOut = rec.blockedReason === 'opted_out' || rec.blockedReason === 'do_not_contact';
      const noStudentPhone = rec.blockedReason === 'no_phone' || rec.blockedReason === 'invalid_phone';
      // `again` = re-escalation after a parent call: parent attempts keep counting toward parent_max_calls.
      const escalate = (direct, again = false) => {
        st.stage = 'escalated'; st.escalation_status = 'pending'; st.recheck_at = null;
        Object.assign(flow, { called: true, direct, escalatedAt: iso, escalatedItems: outstanding, nextParentAttemptAt: null });
        if (!again) flow.parentAttempts = 0;
      };
      // Day 1 waits: production → for Prep365's request (it sends SMS + email first);
      // PREP365_DAY1_SOURCE=engine → the old SMS window after attention_since.
      const inWait = prep365Day1 ? (!req && !flow.called)
        : !req && Date.parse(st.attention_since) + waitMs > now.getTime()
          && !(mode === 'production' && Date.parse(st.attention_since) <= productionSince);
      const waitText = prep365Day1 ? DAY1_WAIT : null;

      if (prev && prev.status === 'dial_failed' && now - Date.parse(prev.updated_at) < DIAL_RETRY_MS && st.stage !== 'escalated') {
        st.status = 'dial_failed'; st.status_detail = prev.status_detail; st.updated_at = prev.updated_at;
      } else if (st.stage === 'student_calling') {
        // Direct parent call (student not called): production "Parents only", or Test Mode with
        // the "Parents only" audience. Otherwise a parent is reached only through escalation.
        const directOk = parentPath && (mode === 'production' || settings.audience === 'parents');
        if (!sAllowed) {
          if (directOk && !studentOut && !inWait) escalate(true);
          else if (directOk && inWait) { st.status = 'waiting'; st.status_detail = waitText || `SMS window — parent call from ${fmtLocal(Date.parse(st.attention_since) + waitMs)}`; counts.waiting++; }
          else { st.status = 'not_selected'; st.status_detail = mode === 'test' ? 'Not on the Test list' : `Production calls: ${settings.audience}`; if (req) await setRequest(req.request_id, { status: 'rejected', reason: st.status_detail }); }
        } else if (req && holdFor(req, st, CW.checkContactWindow(rec.phone, now, tz).zones[0])) {
          // SMS + email sent by Prep365 — the call is placed exactly 2 minutes after the dispatch.
        } else if (noStudentPhone && cands.length && !inWait && !studentOut) {
          // No (valid) student phone, but a linked parent has one → remind through the parent
          // (any audience; at least one number is enough). Test Mode: the parent must be on the Test list.
          escalate(true);
          flow.phoneFallback = true;
        } else if (inWait && waitText) {
          st.status = 'waiting'; st.status_detail = waitText; counts.waiting++;
        } else if (inWait) {
          st.status = 'waiting'; st.status_detail = `Rechecking at ${fmtLocal(Date.parse(st.attention_since) + waitMs)} (SMS window)`; counts.waiting++;
          st.next_action_at = new Date(Date.parse(st.attention_since) + waitMs).toISOString();
        } else if (flow.nextAttemptAt && Date.parse(flow.nextAttemptAt) > now.getTime()) {
          st.status = 'retry_scheduled'; st.next_action_at = flow.nextAttemptAt; counts.retryScheduled++;
          st.status_detail = `No answer — next call ${fmtLocal(flow.nextAttemptAt, CW.checkContactWindow(rec.phone, now, tz).zones[0])} (after a fresh recheck)`;
        } else {
          const g = gate(rec, st, settings.studentAttemptsPerDay, tz);
          if (g !== 'stop') {
            const sStage = flow.roundAttempts ? 'student_second' : (flow.rounds ? 'student_recheck' : 'student_first');
            st.status = 'due'; st.status_detail = req ? (String(req.event_id).startsWith('ac:') ? 'Due — follow-up (Prep365 sent SMS + email)' : `Due — requested by Prep365 (${req.event_id})`) : ({ student_second: 'Due — call after no answer', student_recheck: 'Due — still behind after the progress recheck', student_first: 'Due — first call' })[sStage];
            due.push({ rec, kids: [s], st, req, ...g, stage: sStage });
          } else if (req && st.status === 'deferred' && req.status !== 'deferred') await setRequest(req.request_id, { status: 'deferred', reason: st.status_detail });
        }
      }
      if (st.stage === 'monitoring' || st.stage === 'parent_monitoring') {
        if (st.recheck_at && Date.parse(st.recheck_at) > now.getTime()) {
          st.status = 'monitoring'; st.next_action_at = st.recheck_at; counts.monitoring++;
          const why = flow.progressAt && (!flow.lastCallAt || flow.progressAt > flow.lastCallAt) ? flow.progressNote
            : st.stage === 'parent_monitoring' ? 'Parent informed' : `Student ${flow.lastOutcome === 'completed' ? 'reached' : 'not reached'}`;
          st.status_detail = `${why} — progress recheck ${fmtLocal(st.recheck_at)}`;
          // Day 2–3: no calls. A Prep365 request now is not dialed (the follow-up timeline decides).
          if (req) await setRequest(req.request_id, { status: 'cancelled', reason: `Follow-up already in progress — no calls until the progress recheck (${fmtLocal(st.recheck_at)})` });
        } else if (studentOut) {
          st.stage = 'needs_counselor'; st.escalation_status = 'cancelled';
        } else if (st.stage === 'parent_monitoring') {
          if (flow.parentAttempts < (flow.phoneFallback ? MAX_STUDENT_ROUNDS : settings.parentMaxCalls) && cands.length) escalate(flow.direct, true);
          else { st.stage = 'needs_counselor'; st.escalation_status = cands.length ? 'exhausted' : 'no_parent'; }
        } else if (parentPath && cands.length && (settings.audience === 'parents' || (flow.rounds || 0) >= STUDENT_CALLS_BEFORE_PARENT)) {
          escalate(false);
        } else if (mode === 'test' && parentPath === false && settings.audience !== 'students' && (parentsByStudent.get(sid) || []).some(p => p.callable)) {
          st.status = 'escalation_due'; st.escalation_status = 'waiting_test_list'; counts.escalated++;
          st.status_detail = 'Still behind after the recheck — add a linked parent to the Test list to test the parent call';
        } else if (['parents', 'both'].includes(settings.audience) && mode === 'production' && !cands.length) {
          st.stage = flow.rounds < MAX_STUDENT_ROUNDS && sAllowed ? 'student_calling' : 'needs_counselor';
          st.escalation_status = 'no_parent';
          if (st.stage === 'student_calling') Object.assign(flow, { roundAttempts: 0, nextAttemptAt: null });
        } else if (flow.rounds < MAX_STUDENT_ROUNDS && sAllowed) {
          st.stage = 'student_calling'; Object.assign(flow, { roundAttempts: 0, nextAttemptAt: null });
          st.status = 'due_next'; st.status_detail = 'No progress on the original activities after 3 days — 2nd student call';
        } else {
          st.stage = 'needs_counselor';
        }
      }
      if (st.stage === 'escalated') {
        flow.parentKeys = cands.map(p => p.key);
        flow.parentKey = cands.length ? cands[flow.parentAttempts % cands.length].key : null;
        const pr = flow.parentKey ? parents.find(p => p.key === flow.parentKey) : null;
        // Prep365 asked for the STUDENT but the call goes to the parent (no student phone):
        // the same request (SMS + email already sent) carries over — no second notification.
        if (req && pr && flow.phoneFallback && !requests.has(pr.key)) {
          requests.set(pr.key, { ...req, recipient_key: pr.key });
          await setRequest(req.request_id, { recipient_key: pr.key, reason: 'No student phone — calling the linked parent' });
        } else if (req && !flow.phoneFallback) {
          await setRequest(req.request_id, { status: 'cancelled', reason: 'Follow-up is with the parent now (after the 2nd student call)' });
        }
        if (studentOut) { st.stage = 'needs_counselor'; st.escalation_status = 'cancelled'; }
        else {
          st.status = 'escalated'; counts.escalated++;
          st.next_action_at = flow.nextParentAttemptAt || null;
          st.status_detail = !pr ? (mode === 'test' ? 'Escalated — add a linked parent to the Test list' : 'Escalated — no callable linked parent')
            : flow.nextParentAttemptAt && Date.parse(flow.nextParentAttemptAt) > now.getTime()
              ? `Parent ${pr.name} didn't answer — next try ${fmtLocal(flow.nextParentAttemptAt, CW.checkContactWindow(pr.phone, now).zones[0])}`
              : `${flow.direct ? 'Parent call' : 'Escalated to parent'} ${pr.name} — call due`;
          if (!pr) st.escalation_status = mode === 'test' ? 'waiting_test_list' : 'no_parent';
        }
      }
      if (st.stage === 'needs_counselor') {
        st.status = 'needs_counselor'; counts.needsCounselor++;
        st.status_detail = studentOut ? 'Student opted out / Do-Not-Contact — automatic follow-up stopped'
          : st.escalation_status === 'no_parent' ? 'Still behind — no callable linked parent; needs a counselor'
          : 'Still behind after the automatic follow-ups — needs a counselor';
      }
      if (sAllowed || parentPath) counts.inScope++;
      next.set(rec.key, st);
    }

    // ── Phase B: parents (escalations + direct parent calls) ─────────────
    for (const rec of parents) {
      const prev = states.get(rec.key);
      const req = requests.get(rec.key) || null;
      const kidsById = new Map(rec.eligibleChildren.map(c => [String(c.student?.id), c]));
      const escalatedKids = [];
      let nextTry = null;
      for (const id of rec.studentIds) {
        const cs = next.get('s:' + id);
        const child = kidsById.get(id);
        if (!cs || !child || cs.stage !== 'escalated' || cs.flow.parentKey !== rec.key) continue;
        escalatedKids.push(child);
        if (cs.flow.nextParentAttemptAt && (!nextTry || cs.flow.nextParentAttemptAt > nextTry)) nextTry = cs.flow.nextParentAttemptAt;
      }
      if (req && !escalatedKids.length) {
        for (const c of R.childrenNeedingAttention(rec, enabled)) escalatedKids.push(c);   // verified at request time
      }
      if (!escalatedKids.length) {
        if (req) await setRequest(req.request_id, { status: 'cancelled', reason: 'No linked child needs attention' });
        if (prev && !['resolved', 'idle'].includes(prev.status)) {
          next.set(rec.key, { ...prev, status: 'idle', status_detail: 'No linked child is escalated right now', updated_at: iso });
          seen.add(rec.key);
        } else if (prev) seen.add(rec.key);
        continue;
      }
      seen.add(rec.key);
      counts.parentsNeedingAttention++;
      const st = {
        student_id: rec.key, recipient_type: 'parent', display_name: rec.name, phone: rec.phone || null,
        linked_student_ids: escalatedKids.map(k => String(k.student?.id || '')),
        signature: escalatedKids.map(k => `${k.student?.id}=${R.itemsOf(k, enabled).join(',')}`).sort().join('#'),
        attention_since: prev?.attention_since && prev.status !== 'idle' ? prev.attention_since : iso, last_seen_at: iso,
        last_called_at: prev?.last_called_at || null, last_called_signature: prev?.last_called_signature || null,
        last_lead_id: prev?.last_lead_id || null, last_mode: prev?.last_mode || null, resolved_at: null,
        status: 'waiting', status_detail: '', updated_at: iso,
        stage: 'escalated', next_action_at: nextTry, recheck_at: null, escalation_status: 'pending', flow: prev?.flow || {},
      };
      const anyFollowUp = escalatedKids.some(k => (next.get('s:' + k.student?.id)?.flow?.parentAttempts || 0) > 0);
      // Production: a parent reached only because the child has no phone is allowed for any audience.
      const fallbackOnly = escalatedKids.length > 0 && escalatedKids.every(k => next.get('s:' + k.student?.id)?.flow?.phoneFallback);
      const pAllowed = parentAllowed(settings, rec.key) || (mode === 'production' && fallbackOnly);
      if (!pAllowed) {
        st.status = 'not_selected'; st.status_detail = mode === 'test' ? 'Not on the Test list' : `Production calls: ${settings.audience}`;
        if (req) await setRequest(req.request_id, { status: 'rejected', reason: st.status_detail });
      } else if (prev && prev.status === 'dial_failed' && now - Date.parse(prev.updated_at) < DIAL_RETRY_MS) {
        st.status = 'dial_failed'; st.status_detail = prev.status_detail; st.updated_at = prev.updated_at;
      } else if (req && holdFor(req, st, CW.checkContactWindow(rec.phone, now, req?.payload?.timeZone || null).zones[0])) {
        // SMS + email sent by Prep365 — the call is placed exactly 2 minutes after the dispatch.
      } else if (nextTry && Date.parse(nextTry) > now.getTime() && !req) {
        st.status = 'retry_scheduled'; counts.retryScheduled++;
        st.status_detail = `Didn't answer — next try ${fmtLocal(nextTry, CW.checkContactWindow(rec.phone, now).zones[0])}`;
      } else {
        const g = gate(rec, st, T.parentPerDay, req?.payload?.timeZone || null);
        if (g !== 'stop') {
          st.status = 'due'; st.status_detail = req ? (String(req.event_id).startsWith('ac:') ? 'Due — follow-up (Prep365 sent SMS + email)' : `Due — requested by Prep365 (${req.event_id})`) : (anyFollowUp ? 'Due — parent follow-up' : 'Due — parent call');
          due.push({ rec, kids: escalatedKids, st, req, ...g, stage: anyFollowUp ? 'parent_followup' : 'parent_escalation' });
        } else if (req && st.status === 'deferred' && req.status !== 'deferred') await setRequest(req.request_id, { status: 'deferred', reason: st.status_detail });
      }
      if (pAllowed) counts.inScope++;
      next.set(rec.key, st);
    }

    // Students who dropped out of the synced list / no longer flagged → resolved.
    for (const [key, prev] of states) {
      if (seen.has(key) || next.has(key) || prev.status === 'resolved' || (scope && !scope(key))) continue;
      if (missingActive.has(key)) continue;   // open follow-up, current data unavailable this run → keep as is
      next.set(key, resolvedRow(prev, iso, 'No longer needs attention'));
      counts.resolved++;
    }

    // Production: every call goes out 2 minutes after Prep365's SMS + email. Calls Prep365 asked
    // for (req) carry that; our own follow-ups first ask Prep365 to send them (no dial now).
    if (mode === 'production' && followUpNotify()) {
      for (let i = due.length - 1; i >= 0; i--) {
        if (due[i].req) continue;
        const [d] = due.splice(i, 1);
        await requestNotification(d, asks, now, mode, enabled);
        counts.waiting++;
      }
    }

    // Prep365 requests first, then parents being escalated, then oldest attention.
    due.sort((a, b) => (Number(Boolean(b.req)) - Number(Boolean(a.req)))
      || (Date.parse(a.st.attention_since) - Date.parse(b.st.attention_since)));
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
    counts.due = chosen.length;

    const placed = [];
    if (chosen.length && isDryRun()) {
      for (const { st } of chosen) st.status_detail = 'DRY RUN — would call now (PREP365_DRY_RUN=true)';
    } else if (chosen.length) {
      const campaignId = await prep365Calling.getPrep365CampaignId();
      const leadIds = [];
      for (const d of chosen) {
        const { rec, kids, st, req, day, attemptNo, zone, stage, testCheckin } = d;
        const children = kids.map(k => {
          const cs = next.get('s:' + k.student?.id);
          return R.escalationFacts(k, { since: cs?.flow?.startedAt || null, items: cs?.flow?.escalatedItems?.length ? cs.flow.escalatedItems : (cs?.flow?.items?.length ? cs.flow.items : R.itemsOf(k, enabled)) }, now.getTime());
        });
        const ledgerRow = {
          student_id: rec.key, mode, call_day: day, attempt_no: attemptNo, stage, signature: st.signature,
          contact_type: rec.type, recipient_type: rec.type, recipient_name: rec.name,
          linked_student_ids: kids.map(k => String(k.student?.id || '')), parent_id: rec.type === 'parent' ? (rec.id || rec.key) : null,
          children, phone: rec.phone, time_zone: zone || null,
          reason_codes: testCheckin ? ['TEST_CHECKIN'] : [...new Set(kids.flatMap(k => R.codesOf(k, enabled)))],
          campaign_id: campaignId ? String(campaignId) : null, event_id: req?.event_id || null, outcome: 'queued', queued_at: iso,
        };
        const led = await insertLedger(ledgerRow, iso);
        if (led.error) { st.status = 'cooldown'; st.status_detail = led.error; continue; }
        try {
          const lead = await prep365Calling.upsertRecipientLead(rec, kids, campaignId, {
            prep365Automation: { mode, ledgerId: led.id, eventId: req?.event_id || null, stage, attemptNo, round: next.get(rec.key)?.flow?.rounds || 0, ...(testCheckin ? { testCheckin: true } : {}) },
            prep365Focus: rec.type === 'student' ? (testCheckin ? ['TEST_CHECKIN'] : R.codesOf(kids[0], enabled)) : null,
            prep365Escalation: rec.type === 'parent' ? { stage, children } : null,
          });
          const leadId = String(lead._id || lead.id);
          leadIds.push(leadId);
          placed.push({ ledgerId: led.id, leadId, st, req, stage });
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
            status: 'queued', status_detail: `Queued — ${STAGE_LABELS[p.stage] || p.stage} (${mode === 'test' ? 'Test Mode' : 'Production'})`,
            last_called_at: iso, last_called_signature: p.st.signature, last_lead_id: p.leadId, last_mode: mode,
          });
          if (p.req) await setRequest(p.req.request_id, { status: 'queued', reason: '', ledger_id: p.ledgerId });
          counts.queued++;
        }
      }
    }

    // Write only rows that changed (checks run every 2 minutes).
    const FIELDS = ['status', 'status_detail', 'signature', 'attention_since', 'last_called_at', 'last_called_signature', 'last_lead_id', 'last_mode',
      'resolved_at', 'display_name', 'phone', 'recipient_type', 'stage', 'next_action_at', 'recheck_at', 'escalation_status'];
    const same = (a, b) => (a == null && b == null) || (a != null && b != null && (/T\d/.test(String(a)) && Date.parse(a) && Date.parse(b) ? Date.parse(a) === Date.parse(b) : String(a) === String(b)));
    const rows = [...next.values()].filter(u => !scope || scope(u.student_id))
      .filter(u => {
        const p = states.get(u.student_id);
        return !p || FIELDS.some(f => !same(u[f], p[f])) || JSON.stringify(u.linked_student_ids || []) !== JSON.stringify(p.linked_student_ids || [])
          || JSON.stringify(u.flow || {}) !== JSON.stringify(p.flow || {});
      });
    await saveStates(rows);
    const result = { ok: true, mode, audience: settings.audience, dryRun: isDryRun(), fastTimers: T.fast, trigger, startedAt, counts, called: placed.length, selectedCount: settings.selectedRecipients.length };
    if (placed.length) logger.info(`[P365-AUTO] ${mode}: queued ${placed.length} call(s) — ${JSON.stringify(counts)}`);
    return finishRun(result);
  } catch (e) {
    logger.error('[P365-AUTO] run failed: ' + e.message);
    return finishRun({ ok: false, reason: e.message, startedAt, trigger });
  } finally {
    running = false;
  }
}

function resolvedRow(prev, iso, detail) {
  return {
    ...prev, status: 'resolved', stage: 'resolved', status_detail: detail, resolved_at: iso, updated_at: iso,
    next_action_at: null, recheck_at: null,
    escalation_status: prev.stage === 'escalated' || prev.escalation_status === 'pending' ? 'cancelled' : prev.escalation_status,
  };
}

/** Insert the ledger row; on a unique conflict reuse that slot only if it was cancelled / never rang. */
async function insertLedger(row, iso) {
  let { data, error } = await supabase.from('prep365_automation_calls').insert(row).select('id').single();
  if (error?.code === '23505') {
    const { data: reused } = await supabase.from('prep365_automation_calls')
      .update({ ...row, lead_id: null, run_id: null, detail: '', failure_reason: null, telnyx_call_id: null, call_status: null,
        started_at: null, answered_at: null, ended_at: null, duration_seconds: null, recording_url: null, cost: null,
        transcript: null, ai_summary: null, sync_status: null, sync_attempts: 0, sync_error: null, updated_at: iso })
      .eq('student_id', row.student_id).eq('call_day', row.call_day).eq('attempt_no', row.attempt_no).in('mode', ['test', 'production'])
      .or('outcome.eq.cancelled,and(outcome.eq.failed,telnyx_call_id.is.null)')
      .select('id');
    if (reused && reused.length) return { id: reused[0].id };
    return { error: 'This attempt is already recorded for today' };
  }
  if (error) return { error: 'Could not record call: ' + error.message };
  return { id: data.id };
}

function finishRun(r) {
  lastRun = { ...r, finishedAt: new Date() };
  return lastRun;
}

const STAGE_LABELS = {
  student_first: 'Student — 1st call', student_second: 'Student — call after no answer', student_recheck: 'Student — call after progress recheck',
  parent_escalation: 'Parent escalation', parent_followup: 'Parent follow-up', manual: 'Manual call',
};

// ── Guard used by bulkCallService right before dialing ──────────────────────
const leadKey = lead => {
  const q = lead.qualification || {};
  return q.prep365RecipientKey || (q.prep365StudentId ? 's:' + q.prep365StudentId : '');
};

/**
 * Re-validate a queued automated call against the CURRENT settings and data:
 * mode, Test list, audience, consent / Do-Not-Contact, verified parent link,
 * pending work / escalation, local calling hours. Parent calls are narrowed to
 * the children who are still escalated (the lead is updated in place).
 */
async function checkBeforeDial(lead) {
  try {
    const key = leadKey(lead);
    if (!key) return { ok: false, reason: 'not a Prep365 recipient' };
    const type = keyType(key);
    const settings = await getSettings();
    if (!settings) return { ok: false, reason: 'automation not set up' };
    if (!settings.automationOn) return { ok: false, reason: 'automation is OFF' };
    if (type === 'student' && !studentAllowed(settings, key)) return { ok: false, reason: settings.testMode ? 'not on the Test list' : `production calls: ${settings.audience}` };
    if (type === 'parent' && !parentAllowed(settings, key) && !(await parentFallbackOk(settings, lead.qualification?.prep365StudentIds))) {
      return { ok: false, reason: settings.testMode ? 'not on the Test list' : `production calls: ${settings.audience}` };
    }
    if (['do-not-call', 'do-not-contact'].includes(lead.status)) return { ok: false, reason: 'Do-Not-Contact' };

    const { byKey } = await currentRecipients({ testMode: settings.testMode });
    const rec = byKey.get(key);
    if (!rec) return { ok: false, reason: type === 'parent' ? 'parent no longer linked to a student in Prep365' : 'student no longer in the Prep365 list' };
    if (!rec.callable) return { ok: false, reason: rec.blockedDetail || 'not callable' };
    if (rec.phone !== require('./bulkCallService').normalisePhone(lead.phone)) return { ok: false, reason: 'phone number changed in Prep365' };
    const q = lead.qualification || {};
    const auto = q.prep365Automation || {};

    let kids = R.childrenNeedingAttention(rec, settings.enabledReasons);
    if (type === 'student' && auto.testCheckin) {
      // TEST check-in (nothing pending): Test Mode only, still on the Test list (checked above), still due.
      if (!settings.testMode) return { ok: false, reason: 'TEST check-in — Test Mode is off' };
      const st = (await loadStates([key])).get(key);
      if (st && st.stage && st.stage !== 'student_calling') return { ok: false, reason: `no longer due (${st.stage})` };
    } else if (type === 'student') {
      if (!kids.length) return { ok: false, reason: 'activity completed' };
      const st = (await loadStates([key])).get(key);
      if (st && st.stage && st.stage !== 'student_calling') return { ok: false, reason: `no longer due (${st.stage})` };
      // Recheck right before dialing: the reminder mentions only what is still pending now —
      // and, in a follow-up, only the categories of the ORIGINAL activities (a different
      // pending activity is not part of this follow-up).
      let focus = R.codesOf(kids[0], settings.enabledReasons);
      const orig = st?.flow?.called && Array.isArray(st.flow.items) ? st.flow.items : null;
      if (orig) focus = focus.filter(c => R.itemsOf(kids[0], [c]).some(i => orig.includes(i)));
      if (!focus.length) return { ok: false, reason: 'activity completed' };
      const fresh = await prep365Calling.upsertRecipientLead(rec, kids, lead.campaign_id, { prep365Automation: auto, prep365Focus: focus, prep365Escalation: null });
      lead.qualification = fresh.qualification;
      lead.notes = fresh.notes;
      await supabase.from('prep365_automation_calls').update({ reason_codes: focus }).eq('lead_id', lead.id).eq('outcome', 'queued');
    } else {
      const ids = kids.map(k => String(k.student?.id || ''));
      const states = await loadStates(ids.map(id => 's:' + id));
      const escalated = kids.filter(k => {
        const cs = states.get('s:' + k.student?.id);
        return cs && cs.stage === 'escalated' && cs.flow?.parentKey === key;
      });
      if (!auto.eventId) kids = escalated;
      if (!kids.length) return { ok: false, reason: 'no linked child needs a parent call anymore' };
    }
    const win = CW.checkContactWindow(lead.phone, new Date(), R.profileTimeZone(rec));
    if (!win.ok) return { ok: false, reason: win.supported ? `outside calling hours (${win.localTimes.join(' / ')})` : 'country not supported' };

    if (type === 'parent') {
      const ids = kids.map(k => String(k.student?.id || ''));
      if (JSON.stringify(ids) !== JSON.stringify(q.prep365StudentIds || [])) {
        // Some children caught up: talk only about the ones still escalated.
        const states = await loadStates(ids.map(id => 's:' + id));
        const children = kids.map(k => {
          const cs = states.get('s:' + k.student?.id);
          return R.escalationFacts(k, { since: cs?.flow?.startedAt || null, items: cs?.flow?.escalatedItems?.length ? cs.flow.escalatedItems : (cs?.flow?.items?.length ? cs.flow.items : R.itemsOf(k, settings.enabledReasons)) });
        });
        const fresh = await prep365Calling.upsertRecipientLead(rec, kids, lead.campaign_id, { prep365Automation: auto, prep365Escalation: { stage: auto.stage, children } });
        lead.qualification = fresh.qualification;
        lead.notes = fresh.notes;
        await supabase.from('prep365_automation_calls').update({ linked_student_ids: ids, children }).eq('lead_id', lead.id).eq('outcome', 'queued');
      }
    }
    await supabase.from('prep365_automation_calls').update({ outcome: 'calling', started_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('lead_id', lead.id).eq('outcome', 'queued');
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: 'recheck failed: ' + e.message };   // fail closed
  }
}

/** A queued automated call was dropped before dialing: free the slot and let it be re-evaluated. */
async function onCancelled(lead, reason) {
  const leadId = String(lead?.id || lead?._id || '');
  if (!leadId) return;
  const nowIso = new Date().toISOString();
  const { data: rows } = await supabase.from('prep365_automation_calls')
    .update({ outcome: 'cancelled', detail: reason, failure_reason: reason, sync_status: 'skipped', updated_at: nowIso })
    .eq('lead_id', leadId).in('outcome', ['queued', 'calling']).select('id, event_id, student_id, mode');
  for (const r of rows || []) {
    if (r.event_id) await supabase.from('prep365_automation_requests').update({ status: /calling hours/.test(reason) ? 'deferred' : 'cancelled', reason, updated_at: nowIso }).eq('event_id', r.event_id);
  }
  const keys = [...new Set((rows || []).filter(r => r.mode !== 'manual').map(r => r.student_id).concat(lead?.qualification?.prep365Automation?.mode === 'manual' ? [] : [leadKey(lead || {})]).filter(Boolean))];
  if (keys.length) await supabase.from('prep365_automation_students').update({
    status: 'cancelled', status_detail: 'Call cancelled before dialing: ' + reason, last_called_signature: null, last_called_at: null, updated_at: nowIso,
  }).in('student_id', keys);
}

/**
 * An admin pressed Stop on an automated call (Live calls). A waiting call is
 * cancelled and the student is not called again today (next local morning,
 * after a fresh recheck). A live call is just noted — its final status comes
 * from the call webhook as usual.
 */
async function onAdminStop(leadId, { live = false, by = null } = {}) {
  const nowIso = new Date().toISOString();
  const note = `Stopped by admin${by ? ' (' + by + ')' : ''}`;
  if (live) {
    await supabase.from('prep365_automation_calls').update({ detail: note, updated_at: nowIso })
      .eq('lead_id', String(leadId)).in('outcome', ['queued', 'calling']);
    return;
  }
  const { data: rows } = await supabase.from('prep365_automation_calls')
    .update({ outcome: 'cancelled', detail: note, failure_reason: note, sync_status: 'skipped', updated_at: nowIso })
    .eq('lead_id', String(leadId)).in('outcome', ['queued', 'calling']).select('student_id, phone, mode');
  for (const r of rows || []) {
    if (r.mode === 'manual' || !String(r.student_id).startsWith('s:')) continue;
    const st = (await loadStates([r.student_id])).get(r.student_id);
    if (!st) continue;
    const at = CW.nextLocalMorning(r.phone || st.phone, new Date()).toISOString();
    await supabase.from('prep365_automation_students').update({
      flow: { ...(st.flow || {}), nextAttemptAt: at }, status: 'retry_scheduled', next_action_at: at,
      status_detail: `${note} — next call ${fmtLocal(at, st.time_zone)} (after a fresh recheck)`, updated_at: nowIso,
    }).eq('student_id', r.student_id);
  }
}

/** Live-calls details for queued / in-progress automated calls, by lead id. */
async function liveDetails(leadIds) {
  if (!leadIds.length) return new Map();
  const { data } = await supabase.from('prep365_automation_calls')
    .select('lead_id, recipient_name, recipient_type, mode, stage, reason_codes, outcome, phone')
    .in('lead_id', leadIds.map(String)).order('queued_at', { ascending: false }).limit(500);
  const m = new Map();
  for (const r of data || []) if (!m.has(String(r.lead_id))) m.set(String(r.lead_id), {
    name: r.recipient_name, recipientType: r.recipient_type, mode: r.mode, stage: r.stage,
    stageLabel: STAGE_LABELS[r.stage] || r.stage, reasons: (r.reason_codes || []).map(c => REASON_LABELS[c] || c),
  });
  return m;
}

/**
 * The provider refused to place a call (it never rang — e.g. account blocked).
 * Recorded as failed; it does NOT count as an attempt, and is retried after 30 min.
 */
async function onDialFailed(lead, reason) {
  const leadId = String(lead?.id || lead?._id || '');
  if (!leadId) return;
  const nowIso = new Date().toISOString();
  const short = String(reason || 'call could not be placed').replace(/^Telnyx API Error:\s*/, '').slice(0, 300);
  const { data: rows } = await supabase.from('prep365_automation_calls')
    .update({ outcome: 'failed', failure_reason: 'not placed: ' + short, ended_at: nowIso, updated_at: nowIso, sync_status: 'skipped' })
    .eq('lead_id', leadId).in('outcome', ['queued', 'calling']).select('student_id, event_id, mode');
  for (const r of rows || []) {
    if (r.event_id) await supabase.from('prep365_automation_requests').update({ status: 'failed', reason: short, updated_at: nowIso }).eq('event_id', r.event_id);
  }
  const keys = [...new Set((rows || []).filter(r => r.mode !== 'manual').map(r => r.student_id))];
  if (keys.length) await supabase.from('prep365_automation_students').update({
    status: 'dial_failed', status_detail: `Call could not be placed (${short.slice(0, 120)}) — retrying in 30 min`,
    last_called_at: null, last_called_signature: null, updated_at: nowIso,
  }).in('student_id', keys);
  logger.warn(`[P365-AUTO] call not placed for ${keys.join(',') || leadId}: ${short}`);
}

/**
 * Final Telnyx status for a recorded call (status webhook). Idempotent: only the
 * first terminal event counts. Advances the engagement cycle and queues the
 * Prep365 call-history sync.
 */
async function onCallTerminal(lead, attempt, info = {}) {
  try {
    if (!lead?.id && !lead?._id) return;
    const leadId = String(lead.id || lead._id);
    const { data: rows } = await supabase.from('prep365_automation_calls').select('*')
      .eq('lead_id', leadId).in('outcome', ['queued', 'calling']).order('queued_at', { ascending: false }).limit(1);
    const row = rows && rows[0];
    if (!row) return;
    const raw = String(info.status || attempt?.status || '').toLowerCase();
    const machine = /machine|fax|voicemail/i.test(info.answeredBy || '');
    const vmLeft = machine && Boolean(info.voicemailLeft);   // Annie left the reminder after the beep
    const outcome = raw === 'completed' && !machine ? 'completed'
      : ['no-answer', 'no_answer', 'busy', 'canceled'].includes(raw) || machine ? 'no_answer'
      : 'failed';
    const dur = parseInt(info.duration, 10) || attempt?.duration || attempt?.durationSeconds || 0;
    const ended = info.now ? new Date(info.now) : new Date();   // `now` is for tests only
    const callId = info.callId || attempt?.callSid || null;
    const patch = {
      outcome, call_status: raw || null, telnyx_call_id: callId,
      duration_seconds: dur, ended_at: ended.toISOString(), updated_at: ended.toISOString(),
      answered_at: outcome === 'completed' ? (attempt?.answeredAt || new Date(ended - dur * 1000).toISOString()) : null,
      answered_by: machine ? 'voicemail' : outcome === 'completed' ? 'human' : 'unknown',
      recording_url: row.recording_url || attempt?.recordingUrl || null,   // keep a stored copy if it arrived first
      failure_reason: outcome === 'failed' ? (attempt?.error || raw || 'failed') : (machine ? (vmLeft ? 'voicemail — reminder message left' : 'voicemail') : null),
      started_at: row.started_at || attempt?.startTime || null,
      // Give the call flow ~90 s to save the transcript / summary / recording, then sync.
      sync_status: callId ? 'pending' : 'skipped', sync_next_at: new Date(ended.getTime() + 90000).toISOString(), sync_attempts: 0,
    };
    Object.assign(patch, await announcementRecord(lead, outcome, machine, vmLeft));
    // Follow-up plan for this call (also shown in Prep365).
    let settings = null;
    if (row.mode !== 'manual') settings = await getSettings();
    if (settings) Object.assign(patch, followUpFor(row, outcome, settings, ended));
    const { data: upd } = await supabase.from('prep365_automation_calls').update(patch).eq('id', row.id).in('outcome', ['queued', 'calling']).select('id');
    if (!upd || !upd.length) return;                                     // a duplicate webhook already recorded it
    if (row.event_id) await supabase.from('prep365_automation_requests').update({ status: outcome, reason: patch.failure_reason || '', updated_at: ended.toISOString() }).eq('event_id', row.event_id);
    if (settings) await advanceCycle(row, outcome, settings, ended);
  } catch (e) {
    logger.warn('[P365-AUTO] could not record call outcome: ' + e.message);
  }
}

/**
 * One-way announcement calls have no conversation: the transcript is the
 * reminder Annie read, and the summary says what it covered.
 */
async function announcementRecord(lead, outcome, machine, vmLeft = false) {
  try {
    const reg = require('../campaigns/registry');
    let l = lead;
    if (!l?.qualification) {
      const { data } = await supabase.from('leads').select('id, full_name, phone, qualification').eq('id', String(lead.id || lead._id)).maybeSingle();
      l = data ? { fullName: data.full_name, phone: data.phone, qualification: data.qualification } : null;
    }
    if (!l || !reg.isPrep365Announcement(l)) return {};
    const a = reg.prep365Announcement(l);
    const delivered = outcome === 'completed' && !machine;
    if (vmLeft) {
      const vm = reg.prep365Voicemail(l);
      return {
        transcript: `Annie (voicemail): ${vm.text}`,
        ai_summary: `No answer — Annie left a voicemail reminder: ${vm.points.join('; ')}.`,
        key_points: vm.points, response: '', issues: [],
      };
    }
    return {
      transcript: delivered ? `Annie: ${a.text}` : '',
      ai_summary: delivered ? `One-way reminder delivered${a.followUp ? ' (follow-up)' : ''}: ${a.points.join('; ')}.`
        : machine ? 'Reached voicemail — the reminder was not delivered to the student.'
        : outcome === 'no_answer' ? 'No answer — reminder not delivered.' : 'Call failed — reminder not delivered.',
      key_points: a.points,
      response: delivered ? 'One-way announcement — no reply requested.' : '',
      issues: [],
    };
  } catch { return {}; }
}

function followUpFor(row, outcome, settings, now) {
  const T = timers(settings);
  if (row.recipient_type === 'student') {
    if (outcome !== 'completed') return { follow_up_required: true, follow_up_type: 'student_retry', next_follow_up_at: T.retryAt(row.phone, now).toISOString() };
    return { follow_up_required: true, follow_up_type: 'progress_recheck', next_follow_up_at: new Date(now.getTime() + T.recheckMs).toISOString() };
  }
  if (outcome === 'completed') return { follow_up_required: true, follow_up_type: 'progress_recheck', next_follow_up_at: new Date(now.getTime() + T.recheckMs).toISOString() };
  return { follow_up_required: true, follow_up_type: 'parent_retry', next_follow_up_at: T.parentRetryAt(row.phone, now).toISOString() };
}

/** Move the student(s) behind this call to the next step of the cycle. */
async function advanceCycle(row, outcome, settings, now) {
  const T = timers(settings);
  const nowIso = now.toISOString();
  const label = outcome === 'completed' ? 'answered' : outcome.replace('_', ' ');
  if (row.recipient_type === 'student') {
    const st = (await loadStates([row.student_id])).get(row.student_id);
    if (!st || !st.flow) return;
    const flow = { ...st.flow, called: true, lastOutcome: outcome, lastCallAt: nowIso, roundAttempts: (st.flow.roundAttempts || 0) + 1 };
    const patch = { flow, last_called_at: nowIso, updated_at: nowIso, status: 'called' };
    if (outcome === 'completed') {
      flow.rounds = (flow.rounds || 0) + 1; flow.nextAttemptAt = null;
      patch.stage = 'monitoring';
      patch.recheck_at = new Date(now.getTime() + T.recheckMs).toISOString();
      patch.next_action_at = patch.recheck_at;
      patch.status_detail = `Student call ${label} — progress recheck ${fmtLocal(patch.recheck_at)}`;
    } else {
      flow.nextAttemptAt = T.retryAt(row.phone, now).toISOString();
      patch.next_action_at = flow.nextAttemptAt;
      patch.status = 'retry_scheduled';
      patch.status_detail = `${outcome === 'failed' ? 'Call failed' : 'No answer'} — next call ${fmtLocal(flow.nextAttemptAt, row.time_zone)} (after a fresh recheck)`;
    }
    await supabase.from('prep365_automation_students').update(patch).eq('student_id', row.student_id);
    return;
  }
  // Parent call: every escalated child on the call moves on.
  const keys = (row.linked_student_ids || []).map(id => 's:' + id);
  const states = await loadStates(keys);
  for (const [key, st] of states) {
    if (st.stage !== 'escalated' || !st.flow) continue;
    const flow = { ...st.flow, lastParentOutcome: outcome, lastCallAt: nowIso, parentAttempts: (st.flow.parentAttempts || 0) + 1 };
    const patch = { flow, updated_at: nowIso };
    if (outcome === 'completed') {
      flow.parentAnswered = (flow.parentAnswered || 0) + 1; flow.nextParentAttemptAt = null;
      Object.assign(patch, { stage: 'parent_monitoring', escalation_status: 'parent_answered', status: 'monitoring',
        recheck_at: new Date(now.getTime() + T.recheckMs).toISOString() });
      patch.next_action_at = patch.recheck_at;
      patch.status_detail = `Parent informed — progress recheck ${fmtLocal(patch.recheck_at)}`;
    } else if (flow.parentAttempts >= (flow.phoneFallback ? MAX_STUDENT_ROUNDS : settings.parentMaxCalls)) {
      Object.assign(patch, { stage: 'needs_counselor', escalation_status: 'exhausted', status: 'needs_counselor', next_action_at: null,
        status_detail: `Parent not reached after ${flow.parentAttempts} attempts — needs a counselor` });
    } else {
      flow.nextParentAttemptAt = T.parentRetryAt(row.phone, now).toISOString();
      Object.assign(patch, { escalation_status: 'parent_no_answer', status: 'escalated', next_action_at: flow.nextParentAttemptAt,
        status_detail: `Parent didn't answer — next try ${fmtLocal(flow.nextParentAttemptAt, row.time_zone)}` });
    }
    await supabase.from('prep365_automation_students').update(patch).eq('student_id', key);
  }
  await supabase.from('prep365_automation_students').update({ status: 'called', status_detail: `Last call: ${label}`, last_called_at: nowIso, updated_at: nowIso })
    .eq('student_id', row.student_id);
}

/**
 * Webhook recovery: 'calling' > 30 min missed its final webhook (take the result
 * from the lead's call history, else failed); 'queued' > 6 h never left the queue.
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
      await supabase.from('prep365_automation_calls').update({ outcome: 'failed', failure_reason: 'no final call status received', ended_at: now.toISOString(), updated_at: now.toISOString(), sync_status: 'skipped' })
        .eq('id', r.id).eq('outcome', 'calling');
    }
  }
  const old = new Date(now.getTime() - 6 * 3600000).toISOString();
  const { data: stuck } = await supabase.from('prep365_automation_calls').select('id, lead_id').eq('outcome', 'queued').lt('queued_at', old).limit(200);
  const bulk = require('./bulkCallService');
  const liveLeads = new Set(bulk.list().flatMap(x => (bulk.getRun(x.runId)?.jobs || []).filter(j => ['queued', 'dialing', 'active'].includes(j.state)).map(j => String(j.leadId))));
  for (const r of stuck || []) {
    if (r.lead_id && liveLeads.has(String(r.lead_id))) continue;
    await supabase.from('prep365_automation_calls').update({ outcome: 'cancelled', failure_reason: 'never dialed (queue stopped)', sync_status: 'skipped', updated_at: now.toISOString() })
      .eq('id', r.id).eq('outcome', 'queued');
  }
}

/** After a settings change: drop queued (not yet dialing) automated calls that are no longer allowed. */
async function reconcileQueued(settings) {
  const bulk = require('./bulkCallService');
  const runs = bulk.list().filter(r => r.source === RUN_SOURCE && (r.queued || 0) > 0);
  if (!runs.length) return 0;
  let dropped = 0;
  let byKey = null;
  try { ({ byKey } = await currentRecipients({ testMode: settings.testMode })); } catch { byKey = null; }   // unknown data → only the mode/list check below
  for (const r of runs) {
    const detail = bulk.getRun(r.runId);
    for (const j of (detail?.jobs || []).filter(j => j.state === 'queued')) {
      const { data: lead } = await supabase.from('leads').select('id, qualification').eq('id', j.leadId).maybeSingle();
      const key = lead ? leadKey(lead) : '';
      let allowed = settings.automationOn !== false && key && (keyType(key) === 'parent'
        ? (parentAllowed(settings, key) || await parentFallbackOk(settings, lead?.qualification?.prep365StudentIds))
        : studentAllowed(settings, key));
      let why = settings.automationOn === false ? 'automation switched OFF' : 'mode/selection changed';
      if (allowed && byKey) {
        const rec = byKey.get(key);
        const ids = (lead.qualification?.prep365StudentIds || []).map(String);
        const kids = rec ? R.childrenNeedingAttention(rec, settings.enabledReasons).filter(k => keyType(key) === 'student' || ids.includes(String(k.student?.id))) : [];
        if (!kids.length) { allowed = false; why = 'no longer matches a selected attention category'; }
      }
      if (!allowed && await bulk.cancelLead(j.leadId)) { dropped++; await onCancelled(lead || { id: j.leadId }, why); }
    }
  }
  if (dropped) logger.info(`[P365-AUTO] reconcile: removed ${dropped} queued call(s) no longer allowed`);
  return dropped;
}

// ── Manual calls (Student Check-ins "Call" buttons) — recorded + synced too ──
/** Ledger row for a manual call; not limited by, and not part of, the automation cycle. */
async function recordManualCall({ rec, kids, campaignId, user }) {
  const now = new Date();
  const ids = (kids || []).map(k => String(k.student?.id || ''));
  const { data, error } = await supabase.from('prep365_automation_calls').insert({
    student_id: rec.key, mode: 'manual', call_day: CW.localDay(rec.phone, now), attempt_no: 1, stage: 'manual',
    contact_type: rec.type, recipient_type: rec.type, recipient_name: rec.name, linked_student_ids: ids,
    parent_id: rec.type === 'parent' ? (rec.id || rec.key) : null,
    children: (kids || []).map(k => R.escalationFacts(k, {}, now.getTime())),
    phone: rec.phone, time_zone: CW.checkContactWindow(rec.phone, now).zones[0] || null,
    reason_codes: [...new Set((kids || []).flatMap(k => R.codesOf(k)))],
    campaign_id: campaignId ? String(campaignId) : null, outcome: 'queued', queued_at: now.toISOString(),
    detail: user ? `manual call by ${user}` : 'manual call',
  }).select('id').single();
  if (error) { if (!isMissingTable(error)) logger.warn('[P365-AUTO] manual call record failed: ' + error.message); return null; }
  return data.id;
}
async function attachLead(ledgerId, leadId) {
  if (ledgerId && leadId) await supabase.from('prep365_automation_calls').update({ lead_id: String(leadId) }).eq('id', ledgerId);
}
/** Manual job never dialed (queue skipped it). */
async function cancelManual(ledgerId, reason) {
  if (ledgerId) await supabase.from('prep365_automation_calls').update({ outcome: 'cancelled', failure_reason: reason, sync_status: 'skipped' }).eq('id', ledgerId).eq('outcome', 'queued');
}

/** Recording arrived after the call (Telnyx): attach it and re-sync the same record. */
async function onRecording(callId, url) {
  if (!callId || !url) return;
  const { data } = await supabase.from('prep365_automation_calls').select('id, sync_status').eq('telnyx_call_id', callId).limit(1);
  const row = data && data[0];
  if (!row) return;
  // Telnyx links expire after ~10 minutes: keep our own copy and hand out a permanent link.
  const stored = await storeRecording(row.id, url).catch(e => { logger.warn('[P365-AUTO] recording copy failed: ' + e.message); return null; });
  await supabase.from('prep365_automation_calls').update({
    recording_url: stored || url, updated_at: new Date().toISOString(),
    ...(row.sync_status === 'synced' || row.sync_status === 'failed' ? { sync_status: 'pending', sync_next_at: new Date().toISOString(), sync_attempts: 0 } : {}),
  }).eq('id', row.id);
}

const recordingPath = id => `prep365-calls/${id}.mp3`;
/** Download the Telnyx recording now (its link is short-lived) into private storage. Returns the permanent link. */
async function storeRecording(id, url) {
  const axios = require('axios');
  const cfg = require('../config');
  const res = await axios.get(url, { responseType: 'arraybuffer', timeout: 60000 });
  const { error } = await supabase.storage.from(cfg.supabaseStorage.bucket)
    .upload(recordingPath(id), Buffer.from(res.data), { contentType: 'audio/mpeg', upsert: true });
  if (error) throw new Error(error.message);
  return `${String(cfg.server.baseUrl || '').replace(/\/$/, '')}/api/prep365/automation/calls/${id}/recording`;
}
/** Ask Telnyx for a call's finished recording (fresh download link), or null. */
async function fetchTelnyxRecordingUrl(callControlId) {
  const key = process.env.TELNYX_API_KEY;
  if (!key || !callControlId) return null;
  const axios = require('axios');
  const res = await axios.get('https://api.telnyx.com/v2/recordings', {
    params: { 'filter[call_control_id]': callControlId },
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' }, timeout: 20000,
  });
  const rec = (res.data?.data || []).find(r => r.status === 'completed' && (r.download_urls?.mp3 || r.download_urls?.wav));
  return rec ? (rec.download_urls.mp3 || rec.download_urls.wav) : null;
}
const isStoredRecording = url => /\/api\/prep365\/automation\/calls\/[^/]+\/recording(\?.*)?$/.test(String(url || ''));
/** Per-call signature for recording links (HMAC of the call id with the server's Prep365 key). */
function recordingSig(id) {
  const key = (process.env.PREP365_RECORDING_SECRET || process.env.PREP365_API_KEY || '').trim();
  if (!key || !/^[\w-]{1,64}$/.test(String(id))) return '';
  return require('crypto').createHmac('sha256', key).update('p365-recording:' + id).digest('hex').slice(0, 40);
}
function verifyRecordingSig(id, sig) {
  const want = recordingSig(id);
  if (!want || typeof sig !== 'string' || sig.length !== want.length) return false;
  return require('crypto').timingSafeEqual(Buffer.from(sig), Buffer.from(want));
}
/** The stored-recording link with its signature, so it plays without a key (Prep365 + dashboard). */
function signedRecordingUrl(r) {
  const url = r.recording_url;
  if (!url || !isStoredRecording(url)) return url || null;
  const sig = recordingSig(r.id);
  return sig ? url.replace(/\?.*$/, '') + '?sig=' + sig : url;
}
/**
 * Make sure an answered call has a permanent recording link before it goes to Prep365.
 * Covers a missed or failed recording webhook. Returns the patch (or {}).
 */
async function ensureRecording(row) {
  if (isStoredRecording(row.recording_url) || !row.telnyx_call_id || !row.answered_at) return {};
  try {
    const src = await fetchTelnyxRecordingUrl(row.telnyx_call_id);
    if (!src) return {};
    return { recording_url: await storeRecording(row.id, src) };
  } catch (e) {
    logger.warn(`[P365-SYNC] recording for call ${row.id} not stored yet: ${e.message}`);
    return {};
  }
}

/** The stored recording for one call record (stream), or null. */
async function getRecording(id) {
  const cfg = require('../config');
  const { data, error } = await supabase.storage.from(cfg.supabaseStorage.bucket).download(recordingPath(id));
  if (error || !data) return null;
  return Buffer.from(await data.arrayBuffer());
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
  const now = new Date();
  const note = readNotification(body, now);
  const { data: existing } = await supabase.from('prep365_automation_requests').select('*').eq('event_id', eventId).maybeSingle();
  // Our own follow-up ask ("ac:…"): Prep365 confirms its SMS + email → call 2 minutes after the dispatch.
  // A request held because SMS + email failed may be resent with the same eventId after a successful dispatch.
  if (existing && note.reported && ['awaiting_notification', 'notify_failed'].includes(existing.status)) {
    const v = await applyNotification(existing, note, now.toISOString());
    logger.info(`[P365-AUTO] request ${eventId}: SMS ${note.sms || '-'}, email ${note.email || '-'} → ${v.status}${v.callAt ? ' (call ' + v.callAt + ')' : ''}`);
    return { status: v.status, requestId: existing.request_id, eventId, reason: v.reason, recipientKey: existing.recipient_key, callAt: v.callAt };
  }
  if (existing) return { status: existing.status, requestId: existing.request_id, eventId, reason: existing.reason, recipientKey: existing.recipient_key, callAt: existing.payload?.callAt || null, duplicate: true };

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
    if (type === 'student' && !studentAllowed(settings, key)) return ['rejected', settings.testMode ? 'Test Mode: recipient is not on the Test list' : `Production calls: ${settings.audience}`];
    if (type === 'parent' && !parentAllowed(settings, key)) return ['rejected', settings.testMode ? 'Test Mode: recipient is not on the Test list' : `Production calls: ${settings.audience}`];
    let dial = rec;
    if (!rec.callable && type === 'student' && ['no_phone', 'invalid_phone'].includes(rec.blockedReason)) {
      // No (valid) student phone → the call goes to a callable linked parent (same request, no new SMS / email).
      dial = parents.find(p => p.studentIds.includes(studentId) && p.callable && (!settings.testMode || parentAllowed(settings, p.key))) || rec;
    }
    if (!dial.callable) return ['rejected', rec.blockedDetail];
    if (!R.childrenNeedingAttention(rec, settings.enabledReasons).length) return ['rejected', 'No pending activity for an enabled reason'];
    const st = (await loadStates([key])).get(key);
    if (st && ['monitoring', 'parent_monitoring'].includes(st.stage) && st.flow?.mode === (settings.testMode ? 'test' : 'production')
      && st.recheck_at && Date.parse(st.recheck_at) > Date.now()) {
      return ['rejected', `Follow-up already in progress — no calls until the progress recheck (${fmtLocal(st.recheck_at)})`];
    }
    const win = CW.checkContactWindow(dial.phone, new Date(), body.timeZone || body.recipientTimezone || null);
    if (!win.supported) return ['rejected', 'Automated calls are only placed to US and India numbers'];
    if (!win.ok) return ['deferred', `Outside calling hours (${win.localTimes.join(' / ')}) — will call in the next window`];
    return ['accepted', ''];
  };
  [status, reason] = await decide();
  [status, reason] = notificationVerdict(note, status, reason);
  const callAt = ['accepted', 'deferred'].includes(status) && note.reported ? note.callAt : null;

  const { data: row, error } = await supabase.from('prep365_automation_requests').insert({
    event_id: eventId, recipient_key: key, recipient_type: type, student_id: studentId || null, status, reason,
    payload: {
      notification: notificationRecord(note), callAt,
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
  if (status === 'accepted') {
    if (callAt && Date.parse(callAt) > Date.now()) scheduleAt(row.request_id, callAt, 'request:' + eventId);
    else runSoon('request:' + eventId, 3000);
  }
  return { status, requestId: row.request_id, eventId, reason, recipientKey: key, callAt };
}

// ── Call history (one authoritative record per call) ────────────────────────
const OUTCOME_LABEL = { completed: 'Answered', no_answer: 'No Answer', failed: 'Failed', cancelled: 'Cancelled', queued: 'Queued', calling: 'Calling' };

/**
 * The Prep365-facing call record. `forStudentId` limits the per-child details to
 * that child (a parent's call about two children shows only the right child in
 * each child's history).
 */
function toRecord(r, forStudentId = null) {
  const children = (Array.isArray(r.children) ? r.children : []).filter(c => !forStudentId || String(c.studentId) === String(forStudentId));
  const isParent = r.recipient_type === 'parent';
  const outcome = r.answered_by === 'voicemail' ? 'Voicemail' : (OUTCOME_LABEL[r.outcome] || r.outcome);
  return {
    callId: r.id,
    idempotencyKey: r.id,
    source: 'ai-calling',
    mode: r.mode,
    providerCallId: r.telnyx_call_id || null,
    eventId: r.event_id || null,
    studentId: forStudentId ? String(forStudentId) : String((r.linked_student_ids || [])[0] || ''),
    linkedStudentIds: r.linked_student_ids || [],
    studentName: children.map(c => c.studentName).join(', ') || (isParent ? '' : r.recipient_name),
    recipientType: isParent ? 'parent' : 'student',
    recipientId: isParent ? String(r.parent_id || '').replace(/^p:/, '') : String(r.student_id).replace(/^s:/, ''),
    recipientName: r.recipient_name || '',
    parentId: isParent ? String(r.parent_id || '').replace(/^p:/, '') : null,
    parentName: isParent ? (r.recipient_name || '') : null,
    calledAt: r.started_at || r.queued_at,
    endedAt: r.ended_at || null,
    timeZone: r.time_zone || null,
    stage: r.stage || null,
    stageLabel: STAGE_LABELS[r.stage] || r.stage || null,
    attemptNumber: r.attempt_no || 1,
    callingReason: (r.reason_codes || []).map(c => REASON_LABELS[c] || c).join('; '),
    reasons: (r.reason_codes || []).map(c => ({ code: c, label: REASON_LABELS[c] || c })),
    discussed: children.map(c => ({
      studentId: c.studentId, studentName: c.studentName, missedTopics: c.missedTopics || [], missedTopicCount: c.missedTopicCount || 0,
      daysPending: c.daysPending ?? null, testsAttempted: c.testsAttempted ?? null, daysSinceLastTest: c.daysSinceLastTest ?? null,
      customPrep: c.customPrep || null,
    })),
    status: r.outcome,
    outcome,
    answered: r.outcome === 'completed' && r.answered_by !== 'voicemail',
    answeredBy: r.answered_by || null,
    durationSeconds: r.duration_seconds || 0,
    transcript: r.transcript || '',
    summary: r.ai_summary || '',
    keyPoints: r.key_points || [],
    response: r.response || '',
    agreedToComplete: r.agreed_to_complete ?? null,
    issues: r.issues || [],
    optOut: Boolean(r.opted_out),
    followUpRequired: r.follow_up_required ?? null,
    followUpType: r.follow_up_type || null,
    nextFollowUpAt: r.next_follow_up_at || null,
    recordingUrl: signedRecordingUrl(r),
    failureReason: r.failure_reason || null,
    campaignId: r.campaign_id || null,
    // Legacy /call-results fields (so the existing Prep365 endpoint understands it)
    nextSteps: r.next_follow_up_at ? `${(r.follow_up_type || 'follow-up').replace(/_/g, ' ')} on ${new Date(r.next_follow_up_at).toISOString().slice(0, 10)}` : '',
    followUpRequested: Boolean(r.follow_up_required),
  };
}

/**
 * Shared call history for one student — calls to the student AND calls to their
 * parent about them. With parentPhone/parentId the parent must be a verified
 * linked parent of that student (403 otherwise). Never returns other students.
 */
async function getCallHistory({ studentId, parentPhone = null, parentId = null, since = null, limit = 200 } = {}) {
  const sid = String(studentId || '').trim();
  if (!sid) throw err('studentId is required', 400);
  if (parentPhone || parentId) {
    const { parents } = await currentRecipients();
    const norm = require('./bulkCallService').normalisePhone;
    const ph = parentPhone ? norm(parentPhone) : null;
    const ok = parents.some(p => p.studentIds.includes(sid) && ((ph && p.phone === ph) || (parentId && p.profileIds.includes(String(parentId)))));
    if (!ok) throw err('Parent is not linked to this student in Prep365', 403);
  }
  let q = supabase.from('prep365_automation_calls').select('*').contains('linked_student_ids', [sid])
    .neq('outcome', 'cancelled').order('queued_at', { ascending: false }).limit(Math.min(Number(limit) || 200, 500));
  if (since) q = q.gt('updated_at', new Date(since).toISOString());
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return { studentId: sid, calls: (data || []).map(r => toRecord(r, sid)) };
}

/** Results for Prep365 (pull): finished calls since `since`. */
async function getResults({ since = null, limit = 500 } = {}) {
  let q = supabase.from('prep365_automation_calls').select('*').in('outcome', ['completed', 'no_answer', 'failed', 'cancelled'])
    .order('updated_at', { ascending: true }).limit(Math.min(Number(limit) || 500, 1000));
  if (since) q = q.gt('updated_at', new Date(since).toISOString());
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return (data || []).map(r => ({ ...toRecord(r), recipientKey: r.student_id, completedAt: r.ended_at || r.updated_at, syncStatus: r.sync_status || null }));
}

async function getCall(id) {
  const { data, error } = await supabase.from('prep365_automation_calls').select('*').eq('id', id).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  return { ...toRecord(data), recipientKey: data.student_id, syncStatus: data.sync_status, syncError: data.sync_error, syncedAt: data.synced_at, syncAttempts: data.sync_attempts,
    queuedAt: data.queued_at, answeredAt: data.answered_at || null, cost: data.cost ?? null, ...(await scriptFor(data)) };
}

/**
 * What Annie says on this call (admin view only — not sent to Prep365).
 *  - Delivered announcement: the transcript IS the script (exact).
 *  - Otherwise rebuilt from the call's lead. It is exact while that lead's latest
 *    attempt is still this call; once the lead is reused for a later call it is
 *    rebuilt from newer data and flagged `scriptExact: false`.
 * Interactive calls (parents / manual) return the opening line; the transcript
 * holds the rest of the conversation.
 */
async function scriptFor(row) {
  const tr = String(row.transcript || '');
  if (/^Annie \(voicemail\): /.test(tr)) return { scriptKind: 'voicemail', script: tr.replace(/^Annie \(voicemail\):\s*/, ''), scriptExact: true };
  if (/^Annie: /.test(tr) && !/\n(Caller|User|Student|Parent):/i.test(tr)) {
    return { scriptKind: 'announcement', script: tr.replace(/^Annie:\s*/, ''), scriptExact: true };
  }
  try {
    if (!row.lead_id) return {};
    const { data: l } = await supabase.from('leads').select('full_name, phone, qualification, call_attempts').eq('id', row.lead_id).maybeSingle();
    if (!l) return {};
    const lead = { fullName: l.full_name, phone: l.phone, qualification: l.qualification || {} };
    const attempts = Array.isArray(l.call_attempts) ? l.call_attempts : [];
    const last = attempts[attempts.length - 1];
    const exact = ['queued', 'calling'].includes(row.outcome) || Boolean(row.telnyx_call_id && last?.callSid === row.telnyx_call_id);
    const reg = require('../campaigns/registry');
    if (reg.isPrep365Announcement(lead)) return { scriptKind: 'announcement', script: reg.prep365Announcement(lead).text, scriptExact: exact };
    const camp = reg.CAMPAIGNS['prep365-retention'];
    const opener = camp?.opener ? camp.opener(lead) : '';
    return opener ? { scriptKind: 'conversation', script: opener, scriptExact: exact } : {};
  } catch (e) {
    logger.warn('[P365-AUTO] could not rebuild call script: ' + e.message);
    return {};
  }
}

// ── Prep365 sync (push, idempotent, retried — never re-dials) ───────────────
let syncing = false;
const SYNC_BACKOFF_MIN = [1, 2, 5, 10, 30, 60, 120, 240, 360];
const SYNC_MAX_ATTEMPTS = 15;

/** Fill transcript + AI summary from the lead's call attempt (once). */
async function enrichFromCall(row) {
  if (row.ai_summary && row.transcript !== null) return {};
  const { data: lead } = await supabase.from('leads').select('id, status, full_name, call_attempts').eq('id', row.lead_id).maybeSingle();
  const attempt = (Array.isArray(lead?.call_attempts) ? lead.call_attempts : []).find(a => a.callSid === row.telnyx_call_id)
    || (Array.isArray(lead?.call_attempts) ? lead.call_attempts : []).filter(a => !row.started_at || Date.parse(a.startTime || 0) >= Date.parse(row.started_at) - 120000).pop();
  const transcript = String(attempt?.transcript || '');
  const patch = {
    transcript,
    recording_url: row.recording_url || attempt?.recordingUrl || null,
    opted_out: Boolean(attempt?.optOut || lead?.status === 'do-not-call'),
  };
  const answered = row.outcome === 'completed' && row.answered_by !== 'voicemail';
  let ai = null;
  if (answered && transcript.replace(/\s/g, '').length > 40) {
    ai = await require('./aiService').summarisePrep365Call(transcript, {
      recipientType: row.recipient_type, recipientName: row.recipient_name,
      students: (row.children || []).map(c => c.studentName), reasons: (row.reason_codes || []).map(c => REASON_LABELS[c] || c),
    }).catch(() => null);
  }
  const rule = String(attempt?.aiSummary || '');
  patch.ai_summary = ai?.summary || rule || (answered ? 'Call answered.' : row.outcome === 'no_answer' ? (row.answered_by === 'voicemail' ? 'Reached voicemail — no message discussion.' : 'No answer.') : `Call ${row.outcome}.`);
  patch.key_points = ai?.keyPoints || [];
  patch.response = ai?.response || (answered && transcript ? transcript.split('\n').filter(l => /^Caller:/.test(l)).map(l => l.replace(/^Caller:\s*/, '')).join(' ').slice(0, 500) : '');
  patch.agreed_to_complete = ai ? (ai.agreedToComplete ?? null) : null;
  patch.issues = ai?.issues || [];
  if (attempt?.followUpRequested) patch.follow_up_required = true;
  return patch;
}

async function postToPrep365(record) {
  const axios = require('axios');
  const key = prep365Svc.getApiKey();
  if (!key) throw new Error('PREP365_API_KEY is not configured');
  const url = process.env.PREP365_CALL_HISTORY_URL || `${prep365Svc.baseUrl}/call-results`;
  const res = await axios.post(url, record, {
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json', 'Idempotency-Key': record.idempotencyKey },
    timeout: 20000, validateStatus: () => true,
  });
  const refused = res.data && typeof res.data === 'object' && (res.data.success === false || res.data.ok === false);
  if (res.status >= 200 && res.status < 300 && !refused) return { status: res.status, body: res.data };
  const detail = res.data?.error || res.data?.message || (typeof res.data === 'string' ? res.data.slice(0, 200) : '');
  throw Object.assign(new Error(`Prep365 ${res.status}${detail ? ': ' + detail : ''}`), { status: res.status });
}

// ── Google Sheet call log ('Calls' tab) — one row per call, keyed by call id ──
const SHEET_FOLLOW = { student_retry: 'Call the student again', progress_recheck: 'Recheck progress', parent_retry: 'Call the parent again', parent_recheck: 'Recheck progress after the parent call' };
/** Signed link to the stored recording, for people opening the sheet (the API link needs a login). */
async function sheetRecordingLink(row) {
  if (!row.recording_url) return '';
  if (!isStoredRecording(row.recording_url)) return row.recording_url;
  try {
    const cfg = require('../config');
    const days = Math.max(1, Math.min(Number(process.env.PREP365_SHEET_RECORDING_DAYS) || 365, 3650));
    const { data, error } = await supabase.storage.from(cfg.supabaseStorage.bucket).createSignedUrl(recordingPath(row.id), days * 86400);
    if (error || !data?.signedUrl) return row.recording_url;
    return data.signedUrl;
  } catch { return row.recording_url; }
}

/** What the sheet's Summary / Full conversation columns say for this call. */
async function sheetTexts(row) {
  const answered = row.outcome === 'completed' && row.answered_by !== 'voicemail';
  const who = row.recipient_type === 'parent' ? 'Parent' : 'Student';
  const sc = await scriptFor(row).catch(() => ({}));
  const tr = String(row.transcript || '').trim();
  const points = (Array.isArray(row.key_points) ? row.key_points : []).filter(Boolean);
  const next = row.next_follow_up_at ? ` Next: ${(SHEET_FOLLOW[row.follow_up_type] || String(row.follow_up_type || 'follow-up').replace(/_/g, ' '))} on ${moment(row.next_follow_up_at).tz(row.time_zone || 'Asia/Kolkata').format('MMM D, h:mm A z')}.` : '';
  let summary;
  if (answered && sc.scriptKind === 'announcement') {
    summary = `${who} answered — Annie delivered the reminder${points.length ? ': ' + points.join('; ') : ''}. One-way announcement (no reply asked).`;
  } else if (answered) {
    summary = `${who} answered. ${row.ai_summary || ''}${row.response ? ` ${who} said: "${String(row.response).slice(0, 300)}"` : ''}${row.agreed_to_complete === true ? ' Agreed to complete the pending work.' : ''}${(row.issues || []).length ? ' Issues: ' + row.issues.join('; ') + '.' : ''}`;
  } else if (row.answered_by === 'voicemail' && sc.scriptKind === 'voicemail') {
    summary = `${who} did not answer — Annie left a voicemail reminder${points.length ? ': ' + points.join('; ') : ''}.`;
  } else if (row.answered_by === 'voicemail') {
    summary = `Reached voicemail — the reminder was not delivered to the ${who.toLowerCase()}.`;
  } else if (row.outcome === 'no_answer') {
    summary = `${who} did not answer — the reminder was not delivered.`;
  } else {
    summary = `Call failed${row.failure_reason ? ': ' + row.failure_reason : ''} — the reminder was not delivered.`;
  }
  if (row.opted_out) summary += ' Asked not to be called again (opted out).';
  summary = (summary + next).replace(/\s+/g, ' ').trim();
  let conversation = tr;
  if (!conversation && sc.script) conversation = `(${answered ? 'Annie said' : 'Not delivered — prepared reminder'}) Annie: ${sc.script}`;
  return { summary, conversation, nextSteps: next.trim() };
}

/** Write or update this call's row in the Google Sheet 'Calls' tab. Never throws. */
async function writeSheetRow(row) {
  if (process.env.PREP365_SHEET_LOG === 'off' || ['queued', 'calling', 'cancelled'].includes(row.outcome)) return false;
  try {
    const sheet = require('./prep365SheetService');
    const store = await require('./prep365StudentStore').getStudents().catch(() => null);
    const byId = new Map(((store && store.students) || []).map(s => [String(s.student?.id || ''), s.student || {}]));
    const kids = (row.linked_student_ids || []).map(id => byId.get(String(id))).filter(Boolean);
    const childNames = (Array.isArray(row.children) ? row.children : []).map(c => c.studentName).filter(Boolean);
    const { summary, conversation, nextSteps } = await sheetTexts(row);
    const status = row.answered_by === 'voicemail' ? 'Voicemail' : (OUTCOME_LABEL[row.outcome] || row.outcome);
    return await sheet.logCall({
      timestamp: row.started_at || row.queued_at,
      outreachId: row.id,
      studentName: childNames.join(', ') || kids.map(k => k.name).join(', ') || row.recipient_name || '',
      studentEmail: kids.map(k => k.email).filter(Boolean).join(', '),
      grade: kids.map(k => k.grade).filter(Boolean).join(', '),
      recipientType: row.recipient_type,
      recipientName: row.recipient_name || '',
      phone: row.phone ? "'" + row.phone : '',
      reasons: (row.reason_codes || []).map(c => REASON_LABELS[c] || c).join('; '),
      status: `${status}${row.mode ? ` (${row.mode === 'test' ? 'Test Mode' : row.mode === 'production' ? 'Production' : 'Manual'})` : ''}`,
      answeredBy: row.answered_by === 'voicemail' ? 'voicemail' : row.outcome === 'completed' ? (row.answered_by && row.answered_by !== 'unknown' ? row.answered_by : 'human') : 'No one (not answered)',
      durationSeconds: row.duration_seconds || 0,
      summary,
      nextSteps,
      followUpRequested: Boolean(row.follow_up_required),
      optOut: Boolean(row.opted_out),
      transcript: conversation,
      recordingUrl: await sheetRecordingLink(row),
    });
  } catch (e) {
    logger.warn(`[P365-SHEET] call ${row.id} not written to the sheet: ${e.message}`);
    return false;
  }
}

/** One-off: write every finished call of the last `days` days to the sheet (updates rows that exist). */
async function backfillSheet({ days = 60 } = {}) {
  const { data, error } = await supabase.from('prep365_automation_calls').select('*')
    .in('outcome', ['completed', 'no_answer', 'failed']).gte('queued_at', moment().subtract(days, 'days').toISOString()).order('queued_at');
  if (error) throw new Error(error.message);
  let written = 0;
  for (const row of data || []) if (await writeSheetRow(row)) written++;
  return { total: (data || []).length, written };
}

/** Push pending call records to Prep365. Safe to run on several servers (idempotent by callId). */
async function syncPending({ limit = 10, now = new Date() } = {}) {
  if (syncing || process.env.PREP365_CALL_SYNC === 'off') return { skipped: true };
  syncing = true;
  const out = { synced: 0, failed: 0, retried: 0 };
  try {
    const { data: rows, error } = await supabase.from('prep365_automation_calls').select('*')
      .eq('sync_status', 'pending').lte('sync_next_at', now.toISOString()).order('sync_next_at').limit(limit);
    if (error) { if (!isMissingTable(error) && !/column/.test(error.message)) logger.warn('[P365-SYNC] ' + error.message); return out; }
    for (const row of rows || []) {
      // Claim it for 5 minutes so a second server doesn't post it at the same time.
      const { data: claimed } = await supabase.from('prep365_automation_calls')
        .update({ sync_next_at: new Date(now.getTime() + 5 * 60000).toISOString() })
        .eq('id', row.id).eq('sync_status', 'pending').lte('sync_next_at', now.toISOString()).select('id');
      if (!claimed || !claimed.length) continue;
      try {
        const enrich = await enrichFromCall(row);
        Object.assign(row, enrich);
        Object.assign(enrich, await ensureRecording(row));
        if (Object.keys(enrich).length) { await supabase.from('prep365_automation_calls').update(enrich).eq('id', row.id); Object.assign(row, enrich); }
        // Google Sheet 'Calls' tab: written whether or not Prep365 accepts the record
        // (updated in place when the recording arrives later).
        await writeSheetRow(row);
        if (isDryRun()) {
          await supabase.from('prep365_automation_calls').update({ sync_status: 'skipped', sync_error: 'dry run — not sent to Prep365' }).eq('id', row.id);
          continue;
        }
        await postToPrep365(toRecord(row));
        await supabase.from('prep365_automation_calls').update({ sync_status: 'synced', synced_at: new Date().toISOString(), sync_error: null, sync_attempts: (row.sync_attempts || 0) + 1 }).eq('id', row.id);
        out.synced++;
      } catch (e) {
        const n = (row.sync_attempts || 0) + 1;
        const give = n >= SYNC_MAX_ATTEMPTS;
        const wait = SYNC_BACKOFF_MIN[Math.min(n - 1, SYNC_BACKOFF_MIN.length - 1)] * 60000;
        await supabase.from('prep365_automation_calls').update({
          sync_status: give ? 'failed' : 'pending', sync_attempts: n, sync_error: String(e.message).slice(0, 300),
          sync_next_at: new Date(Date.now() + wait).toISOString(),
        }).eq('id', row.id);
        give ? out.failed++ : out.retried++;
        // Keep every failure: sync_error is cleared once a later attempt succeeds.
        audit('call_sync_failed', { callId: row.id, studentId: row.student_id, attempt: n, gaveUp: give, error: String(e.message).slice(0, 300) });
        logger.warn(`[P365-SYNC] call ${row.id} not synced (attempt ${n}${give ? ', giving up' : ''}): ${e.message}`);
      }
    }
    return out;
  } finally {
    syncing = false;
  }
}

/** Admin "Retry sync" for failed records. */
async function retrySync(ids = null) {
  let q = supabase.from('prep365_automation_calls').update({ sync_status: 'pending', sync_attempts: 0, sync_next_at: new Date().toISOString() }).eq('sync_status', 'failed');
  if (Array.isArray(ids) && ids.length) q = q.in('id', ids);
  const { data, error } = await q.select('id');
  if (error) throw new Error(error.message);
  setTimeout(() => syncPending().catch(() => {}), 500);
  return (data || []).length;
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
  if (!settings) return { setupRequired: true, message: 'Run supabase/migration_prep365_automation.sql, _v2.sql and _v3.sql in Supabase to enable automation.' };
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
  const todayStart = eastern().startOf('day').valueOf();
  const sync = { synced: 0, pending: 0, failed: 0, skipped: 0 };
  const attemptsToday = { student_first: 0, student_second: 0, parent_escalation: 0, parent_followup: 0, manual: 0 };
  let cost = 0, waitSum = 0, waitN = 0;
  for (const c of rows) {
    totals[c.outcome] = (totals[c.outcome] || 0) + 1;
    if (c.sync_status) sync[c.sync_status] = (sync[c.sync_status] || 0) + 1;
    if (Date.parse(c.queued_at) >= todayStart && c.outcome !== 'cancelled' && c.stage) attemptsToday[c.stage] = (attemptsToday[c.stage] || 0) + 1;
    if (c.cost != null) cost += Number(c.cost) || 0;
    if (c.started_at) { waitSum += Date.parse(c.started_at) - Date.parse(c.queued_at); waitN++; }
    if (!perRecipient.has(c.student_id)) perRecipient.set(c.student_id, { outcome: c.outcome, at: c.queued_at, mode: c.mode, durationSeconds: c.duration_seconds || 0, stage: c.stage });
  }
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
  const cycle = { retryScheduled: 0, monitoring: 0, rechecksNext24h: 0, escalated: 0, parentFollowUps: 0, needsCounselor: 0, resolved: 0, waitingTestList: 0 };
  let resolvedAfterReminder = 0, deferred = 0;
  const in24h = Date.now() + 86400000;
  for (const [key, st] of states) {
    if (st.status === 'resolved' && st.attention_since) resolvedAfterReminder++;
    if (st.status === 'deferred') deferred++;
    if (st.recipient_type !== 'parent') {
      if (st.status === 'retry_scheduled') cycle.retryScheduled++;
      if (['monitoring', 'parent_monitoring'].includes(st.stage)) { cycle.monitoring++; if (st.recheck_at && Date.parse(st.recheck_at) <= in24h) cycle.rechecksNext24h++; }
      if (st.stage === 'escalated') { cycle.escalated++; if (st.escalation_status === 'parent_no_answer') cycle.parentFollowUps++; }
      if (st.stage === 'needs_counselor') cycle.needsCounselor++;
      if (st.stage === 'resolved') cycle.resolved++;
      if (st.escalation_status === 'waiting_test_list') cycle.waitingTestList++;
    }
    const f = st.flow || {};
    recipients[key] = {
      type: st.recipient_type || keyType(key), status: st.status, detail: st.status_detail,
      attentionSince: st.attention_since, lastCalledAt: st.last_called_at, lastCall: perRecipient.get(key) || null,
      stage: st.stage || null, nextActionAt: st.next_action_at || null, recheckAt: st.recheck_at || null, escalationStatus: st.escalation_status || null,
      roundAttempts: f.roundAttempts || 0, rounds: f.rounds || 0, parentAttempts: f.parentAttempts || 0, parentAnswered: f.parentAnswered || 0,
      parentKey: f.parentKey || null, outstanding: f.called ? (f.escalatedItems?.length ? f.escalatedItems.length : (f.items || []).length) : null,
    };
  }
  const history = rows.slice(0, 300).map(c => ({
    id: c.id, at: c.queued_at, mode: c.mode, recipientType: c.recipient_type, recipientKey: c.student_id, name: c.recipient_name,
    linkedStudentIds: c.linked_student_ids || [], children: (c.children || []).map(k => k.studentName), phone: c.phone, timeZone: c.time_zone,
    reasons: c.reason_codes || [], campaignId: c.campaign_id, eventId: c.event_id, status: c.outcome, telnyxStatus: c.call_status, telnyxCallId: c.telnyx_call_id,
    startedAt: c.started_at, answeredAt: c.answered_at, endedAt: c.ended_at, durationSeconds: c.duration_seconds, answeredBy: c.answered_by,
    recordingUrl: c.recording_url, cost: c.cost, currency: c.currency, failureReason: c.failure_reason || c.detail || null, retryCount: c.retry_count || 0,
    attemptNo: c.attempt_no || 1, stage: c.stage, summary: c.ai_summary || '', followUpType: c.follow_up_type, nextFollowUpAt: c.next_follow_up_at,
    syncStatus: c.sync_status || null, syncError: c.sync_error || null,
    hasTranscript: Boolean(c.transcript && String(c.transcript).trim()),
  }));
  return {
    settings, dryRun: isDryRun(), fastTimers: timers(settings).fast, lastRun, usedToday, recipients, history,
    summary: {
      ...totals, deferred, resolvedAfterReminder,
      activeCalls: totals.calling, completedCalls: totals.completed + totals.no_answer + totals.failed,
      avgQueueWaitSec: waitN ? Math.round(waitSum / waitN / 1000) : null,
      avgGapSec: gapN ? Math.round(gapSum / gapN / 1000) : null,
      cost: Math.round(cost * 10000) / 10000,
      attemptsToday, cycle, sync,
    },
    audit: (auditRows.data || []).map(a => ({ action: a.action, details: a.details, by: a.actor_email, at: a.created_at })),
    reasonLabels: REASON_LABELS,
    categories: ALL_REASONS.map(code => ({ code, label: REASON_LABELS[code], automated: R.AUTOMATED_CATEGORIES.includes(code) })),
    stageLabels: STAGE_LABELS,
  };
}

// ── Scheduler ───────────────────────────────────────────────────────────────
// Checks run every minute so Test-list additions, retries and rechecks happen on
// time; the Prep365 list itself is re-synced only when it is 15+ minutes old.
const CHECK_EVERY_MS = 60 * 1000;
const SYNC_EVERY_MS = 15 * 60 * 1000;
let timer = null, syncTimer = null;
function syncDue() {
  const last = Date.parse(prep365Svc.getLastSync?.()?.timestamp || 0) || 0;
  return Date.now() - last >= SYNC_EVERY_MS;
}
function start() {
  if (!syncTimer && process.env.PREP365_CALL_SYNC !== 'off') {
    syncTimer = setInterval(() => syncPending().catch(() => {}), 60 * 1000);
    if (syncTimer.unref) syncTimer.unref();
  }
  if (timer) return;
  if (process.env.PREP365_AUTOMATION === 'off') { logger.info('[P365-AUTO] disabled by PREP365_AUTOMATION=off'); return; }
  timer = setInterval(() => runOnce({ sync: syncDue() }).catch(() => {}), CHECK_EVERY_MS);
  setTimeout(() => runOnce({ trigger: 'startup', sync: syncDue() }).catch(() => {}), 30 * 1000);
  logger.info(`[P365-AUTO] automation scheduler started — checks every minute, Prep365 sync every 15 min (dryRun=${isDryRun()})`);
}
function stop() { if (timer) clearInterval(timer); if (syncTimer) clearInterval(syncTimer); timer = null; syncTimer = null; }

module.exports = {
  RUN_SOURCE, ALL_REASONS, REASON_LABELS, AUDIENCES, STAGE_LABELS,
  verifyRecordingSig, getSettings, updateSettings, callAgain, runOnce, getStatus, checkBeforeDial, onCancelled, onAdminStop, liveDetails, onDialFailed, onCallTerminal, reconcileQueued,
  receiveRequest, getResults, getCallHistory, getCall, syncPending, retrySync, toRecord, signatureOf,
  recordManualCall, attachLead, cancelManual, onRecording, getRecording, start, stop,
  backfillSheet,
  _internal: {   // offline tests only
    toSettings, timers, followUpFor, announcementRecord, ensureRecording, toRecord, postToPrep365, writeSheetRow, sheetTexts,
    readNotification, notificationVerdict, setNotifyTransport: fn => { notifyTransport = fn; },
  },
};
