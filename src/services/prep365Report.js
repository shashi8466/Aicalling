/**
 * Follow-up report for ONE student or ONE parent (to review, and to share with the parent).
 *
 *   Calls   → our call ledger (prep365_automation_calls): every automated / manual call to
 *             the recipient, and — for a student — calls to their parents about them; for a
 *             parent — calls to their children too. Recording (signed link), transcript,
 *             script, AI summary per call.
 *   SMS     → Telnyx message records for the phone numbers involved (all SMS sent to that
 *             number from our Telnyx account, whichever system sent them).
 *   Emails  → Prep365 sends them; we only know what Prep365 reports in its call requests
 *             (notification.email). Shown as "reported by Prep365".
 *   Status  → follow-up state (prep365_automation_students) + what the student is behind on
 *             right now (synced Prep365 data).
 *
 * Read-only. Admin only (route). Never returns another family's data: the recipient's own
 * links from Prep365 decide which students appear.
 */
const axios = require('axios');
const supabase = require('../db/supabase');
const logger = require('../logger');
const R = require('./prep365Recipients');

const SMS_PAGE = 100;
const SMS_MAX_PAGES = 5;
const DAY = 86400000;

const STAGE = {
  student_first: '1st call', student_second: 'Call after no answer', student_recheck: 'Follow-up call (after the 3-day recheck)',
  parent_escalation: 'Parent call', parent_followup: 'Parent follow-up call', manual: 'Manual call',
};
const STATE_LABEL = {
  student_calling: 'Calling the student', monitoring: 'Waiting for progress (rechecking)', escalated: 'Parent follow-up',
  parent_monitoring: 'Parent informed — rechecking progress', needs_counselor: 'Needs a counselor', resolved: 'Follow-up finished',
};

function parseRange(from, to) {
  const now = Date.now();
  const t = to ? Date.parse(to) : now;
  const f = from ? Date.parse(from) : t - 30 * DAY;
  if (!Number.isFinite(f) || !Number.isFinite(t) || f > t) throw Object.assign(new Error('Invalid date range'), { status: 400 });
  return { from: new Date(f).toISOString(), to: new Date(Math.min(t, now + DAY)).toISOString() };
}

async function recipients() {
  const svc = require('./prep365Service');
  let list;
  try { list = (await svc.fetchAllStudents()).students || []; }
  catch (_) { list = (await require('./prep365StudentStore').getStudents()).students || []; }
  const dnc = await require('./prep365Calling').getDncPhones().catch(() => new Set());
  return R.buildRecipients(list, dnc);
}

/** What the student is behind on right now, in plain words. */
function attentionOf(s) {
  const a = R.studentAttention(s);
  const lines = [];
  const daily = [], weekly = [];
  for (const p of s.customPrep || []) {
    const wk = String(p.scheduleType || '').toLowerCase() === 'weekly';
    for (const t of p.missedTopics || []) {
      const topic = typeof t === 'string' ? t : (t?.topic || '');
      if (topic) (wk ? weekly : daily).push(topic);
    }
  }
  if (daily.length) lines.push(`Missed ${daily.length} daily topic${daily.length === 1 ? '' : 's'}: ${daily.slice(0, 8).join(', ')}${daily.length > 8 ? '…' : ''}`);
  if (weekly.length) lines.push(`Missed ${weekly.length} weekly topic${weekly.length === 1 ? '' : 's'}: ${weekly.slice(0, 8).join(', ')}${weekly.length > 8 ? '…' : ''}`);
  for (const p of a.customPrep) {
    if (p.percentComplete == null) continue;
    const behind = p.expectedPercentByNow != null && p.percentComplete < p.expectedPercentByNow;
    if (p.percentComplete >= 100 && !behind) continue;
    lines.push(`Custom Prep “${p.planName}”: ${Math.round(p.percentComplete)}% done` +
      (p.expectedPercentByNow != null ? ` (should be ${Math.round(p.expectedPercentByNow)}% by now)` : '') +
      (p.tasksBehind ? ` · ${p.tasksBehind} task${p.tasksBehind === 1 ? '' : 's'} behind` : '') + (p.pastEndDate ? ' · past its end date' : ''));
  }
  if (a.daysSinceLastTest != null && a.daysSinceLastTest > 7) lines.push(`No test taken in ${a.daysSinceLastTest} days`);
  if (a.daysInactive != null && a.daysInactive >= 7) lines.push(`Not active on Prep365 for ${a.daysInactive} days`);
  const cats = R.categoriesOf(s).map(c => R.CATEGORY_LABELS[c] || c);
  return {
    needsAttention: cats.length > 0, categories: cats, lines,
    lastActiveAt: a.lastActiveAt, daysSinceLastTest: a.daysSinceLastTest, daysInactive: a.daysInactive,
    customPrep: a.customPrep, missedDailyTopics: daily.length, missedWeeklyTopics: weekly.length,
  };
}

async function smsTo(phones, range) {
  const key = process.env.TELNYX_API_KEY;
  if (!key || !phones.length) return { messages: [], error: key ? null : 'TELNYX_API_KEY is not set' };
  const out = [];
  let error = null;
  for (const { phone, who, name } of phones) {
    try {
      for (let page = 1; page <= SMS_MAX_PAGES; page++) {
        const res = await axios.get('https://api.telnyx.com/v2/detail_records', {
          headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
          params: { 'filter[record_type]': 'messaging', 'filter[cld]': phone, 'filter[created_at][gte]': range.from, 'filter[created_at][lte]': range.to,
            'page[number]': page, 'page[size]': SMS_PAGE },
          timeout: 20000,
        });
        const data = res.data?.data || [];
        for (const x of data) {
          if (x.cld && x.cld !== phone) continue;
          out.push({
            at: x.sent_at || x.created_at || x.completed_at, to: phone, who, name,
            direction: x.direction || 'outbound', status: x.status || '', parts: Number(x.parts) || 1,
            from: x.cli || '', cost: x.cost != null && x.cost !== '' ? Math.abs(Number(x.cost)) + Math.abs(Number(x.carrier_fee || 0)) : null,
          });
        }
        if (data.length < SMS_PAGE) break;
      }
    } catch (e) {
      error = e.response?.data?.errors?.[0]?.detail || e.message;
      logger.warn('[P365-REPORT] SMS lookup failed: ' + error);
    }
  }
  out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return { messages: out, error };
}

/**
 * @param {{ key: string, from?: string, to?: string }} opts  key = 's:<studentId>' or 'p:<E.164>'
 */
async function getFollowUpReport({ key, from = null, to = null } = {}) {
  key = String(key || '').trim();
  if (!/^[sp]:/.test(key)) throw Object.assign(new Error('key must be s:<studentId> or p:<phone>'), { status: 400 });
  const range = parseRange(from, to);
  const auto = require('./prep365Automation');
  const { byKey, parents } = await recipients();
  const rec = byKey.get(key);
  const isParent = key.startsWith('p:');

  // Who is in this report (the recipient's own Prep365 links only).
  let students = [], parentRecs = [];
  if (rec) {
    students = isParent ? rec.children : rec.children.slice(0, 1);
    parentRecs = isParent ? [rec] : parents.filter(p => p.studentIds.includes(rec.id));
  }
  const studentIds = students.map(s => String(s.student?.id || '')).filter(Boolean);
  if (!rec && !isParent) studentIds.push(key.slice(2));          // no longer in the Prep365 list — still show the history

  // Calls: to this recipient + about these students.
  const rows = new Map();
  const add = list => { for (const r of list || []) rows.set(r.id, r); };
  const base = () => supabase.from('prep365_automation_calls').select('*').gte('queued_at', range.from).lte('queued_at', range.to).order('queued_at', { ascending: false }).limit(500);
  add((await base().eq('student_id', key)).data);
  for (const sid of studentIds) add((await base().contains('linked_student_ids', [sid])).data);
  const all = [...rows.values()].sort((a, b) => Date.parse(b.queued_at) - Date.parse(a.queued_at));

  const calls = all.map(r => {
    const t = auto.toRecord(r);
    const tr = String(r.transcript || '');
    const vmLeft = /voicemail — reminder message left/.test(r.failure_reason || '') || /^Annie \(voicemail\):/.test(tr);
    const dialed = r.outcome !== 'cancelled' && !(r.outcome === 'failed' && !r.telnyx_call_id);
    return {
      id: r.id, at: r.started_at || r.queued_at, mode: r.mode, stage: r.stage, stageLabel: STAGE[r.stage] || r.stage || '',
      recipientKey: r.student_id, recipientType: r.recipient_type, recipientName: r.recipient_name, phone: r.phone,
      about: (r.children || []).map(c => c.studentName).filter(Boolean),
      status: r.outcome, answered: t.answered, voicemail: r.answered_by === 'voicemail', voicemailLeft: vmLeft, dialed,
      outcome: r.outcome === 'cancelled' ? 'Not placed' : vmLeft ? 'Voicemail left' : t.outcome,
      durationSeconds: r.duration_seconds || 0, summary: r.ai_summary || '', failureReason: r.failure_reason || '',
      transcript: tr, script: /^Annie( \(voicemail\))?: /.test(tr) ? tr.replace(/^Annie( \(voicemail\))?:\s*/, '') : '',
      reasons: t.reasons.map(x => x.label), recordingUrl: t.recordingUrl, nextFollowUpAt: r.next_follow_up_at || null,
      followUpType: r.follow_up_type || null, timeZone: r.time_zone || null,
    };
  });
  const placed = calls.filter(c => c.dialed);
  const callTotals = {
    made: placed.length,
    answered: placed.filter(c => c.answered).length,
    voicemail: placed.filter(c => c.voicemail).length,
    voicemailLeft: placed.filter(c => c.voicemailLeft).length,
    noAnswer: placed.filter(c => c.status === 'no_answer' && !c.voicemail).length,
    failed: placed.filter(c => c.status === 'failed').length,
    inProgress: placed.filter(c => ['queued', 'calling'].includes(c.status)).length,
    notPlaced: calls.length - placed.length,
    withRecording: placed.filter(c => c.recordingUrl).length,
    talkSeconds: placed.reduce((s, c) => s + (c.answered ? c.durationSeconds : 0), 0),
    toStudent: placed.filter(c => c.recipientType !== 'parent').length,
    toParent: placed.filter(c => c.recipientType === 'parent').length,
  };

  // SMS (Telnyx) to the numbers in this family.
  const phones = [];
  const seen = new Set();
  const addPhone = (phone, who, name) => { if (phone && !seen.has(phone)) { seen.add(phone); phones.push({ phone, who, name }); } };
  for (const s of students) { const p = byKey.get('s:' + s.student?.id)?.phone; addPhone(p, 'Student', s.student?.name || 'Student'); }
  for (const p of parentRecs) addPhone(p.phone, 'Parent', p.name);
  if (!rec && isParent) addPhone(key.slice(2), 'Parent', '');
  const sms = await smsTo(phones, range);
  const out = sms.messages.filter(m => m.direction === 'outbound');
  const smsTotals = {
    sent: out.length,
    delivered: out.filter(m => /deliver/i.test(m.status)).length,
    failed: out.filter(m => /fail|undeliver/i.test(m.status)).length,
    replies: sms.messages.length - out.length,
    toStudent: out.filter(m => m.who === 'Student').length,
    toParent: out.filter(m => m.who === 'Parent').length,
  };

  // Emails + SMS that Prep365 reported with its call requests.
  const keys = [key, ...studentIds.map(id => 's:' + id), ...parentRecs.map(p => p.key)];
  const { data: reqs } = await supabase.from('prep365_automation_requests').select('event_id, recipient_key, recipient_type, student_id, status, reason, payload, received_at')
    .in('recipient_key', [...new Set(keys)]).gte('received_at', range.from).lte('received_at', range.to).order('received_at', { ascending: false }).limit(500);
  const emails = [];
  for (const r of reqs || []) {
    const n = r.payload?.notification;
    if (!n || !n.email) continue;
    emails.push({ at: n.dispatchedAt || r.received_at, status: n.email, eventId: r.event_id, who: r.recipient_type === 'parent' ? 'Parent' : 'Student', error: n.errors || '' });
  }
  const emailTotals = { sent: emails.filter(e => e.status === 'sent').length, failed: emails.filter(e => e.status === 'failed').length, reported: emails.length };

  // Follow-up state + what each student is behind on now.
  const stateKeys = [...new Set([key, ...studentIds.map(id => 's:' + id)])];
  const { data: states } = await supabase.from('prep365_automation_students').select('*').in('student_id', stateKeys);
  const stateOf = k => (states || []).find(s => s.student_id === k) || null;
  const studentViews = (students.length ? students : studentIds.map(id => ({ student: { id, name: calls.find(c => c.about.length)?.about[0] || 'Student' } }))).map(s => {
    const id = String(s.student?.id || '');
    const st = stateOf('s:' + id);
    const mine = placed.filter(c => c.recipientKey === 's:' + id || (c.recipientType === 'parent' && (all.find(r => r.id === c.id)?.linked_student_ids || []).map(String).includes(id)));
    return {
      id, name: s.student?.name || 'Student', email: s.student?.email || '', phone: byKey.get('s:' + id)?.phone || '',
      grade: s.student?.grade || '', attention: s.customPrep || s.reasons ? attentionOf(s) : null,
      followUp: st ? {
        stage: st.stage, stageLabel: STATE_LABEL[st.stage] || st.stage || '', status: st.status, detail: st.status_detail || '',
        since: st.attention_since || null, nextActionAt: st.next_action_at || st.recheck_at || null, lastCalledAt: st.last_called_at || null,
        rounds: st.flow?.rounds || 0, parentAttempts: st.flow?.parentAttempts || 0,
      } : null,
      calls: { made: mine.length, answered: mine.filter(c => c.answered).length, lastAt: mine[0]?.at || null },
    };
  });

  const parentView = isParent ? (rec ? { key: rec.key, name: rec.name, phone: rec.phone || rec.rawPhone || '', email: rec.email || '', relationship: rec.relationship || null }
    : { key, name: calls.find(c => c.recipientKey === key)?.recipientName || 'Parent', phone: key.slice(2) }) : null;

  return {
    key, type: isParent ? 'parent' : 'student', range, generatedAt: new Date().toISOString(),
    inPrep365: Boolean(rec),
    recipient: isParent ? parentView : (studentViews[0] ? { key, name: studentViews[0].name, phone: studentViews[0].phone, email: studentViews[0].email } : { key, name: 'Student' }),
    parents: parentRecs.map(p => ({ key: p.key, name: p.name, phone: p.phone || p.rawPhone || '', relationship: p.relationship || null })),
    students: studentViews,
    totals: { calls: callTotals, sms: smsTotals, emails: emailTotals },
    calls, sms: sms.messages, smsError: sms.error, emails,
  };
}

module.exports = { getFollowUpReport, _internal: { attentionOf, parseRange } };
