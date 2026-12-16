/**
 * Prep365 call recipients: STUDENTS and PARENTS, built from the synced list.
 *
 * Student recipient  key 's:<student id>'  — the student's own phone only.
 * Parent recipient   key 'p:<E.164 phone>' (or 'p:id:<profile id>' with no phone)
 *   A parent is linked to a student ONLY because Prep365 lists that parent on the
 *   student's record. Entries for the same phone number (or the same Prep365
 *   profile id) on several students' records are one parent with several
 *   children, so they get one combined call. Names are never used to link anyone.
 *
 * Callable rules (both types): valid phone · not opted out · not Do-Not-Contact.
 * Parents additionally: at least one linked child who has not opted out, and the
 * number is not the linked child's own phone (then we can't know a parent answers).
 */
const { normalisePhone } = require('./bulkCallService');

const hasValue = v => v !== undefined && v !== null && String(v).trim() !== '';
const DAY_MS = 86400000;

/** Reason codes on a student, optionally limited to `enabled`. */
function codesOf(s, enabled = null) {
  const codes = [...new Set((s.reasons || []).map(r => r.code || r))];
  return (enabled ? codes.filter(c => enabled.includes(c)) : codes).sort();
}

function studentOptedOut(s) {
  const p365 = s.prep365CallStatus || s.callStatus || {};
  return Boolean((s.student || {}).optedOut) || p365.blockedReason === 'opted_out';
}

/**
 * The student's pending work in plain numbers (dashboard + scripts).
 * Daily/weekly split comes from each Custom Prep plan's schedule type.
 */
function studentAttention(s, now = Date.now()) {
  const act = s.activity || {};
  const plans = Array.isArray(s.customPrep) ? s.customPrep : [];
  const daily = [], weekly = [];
  const subjects = new Set();
  let oldestPendingDays = null;
  for (const p of plans) {
    const weeklyPlan = String(p.scheduleType || '').toLowerCase() === 'weekly';
    const periodMs = (weeklyPlan ? 7 : 1) * DAY_MS;
    const start = Date.parse(p.startedAt || '');
    for (const t of Array.isArray(p.missedTopics) ? p.missedTopics : []) {
      const item = typeof t === 'string' ? { topic: t } : t;
      (weeklyPlan ? weekly : daily).push({ topic: item.topic || '', subject: item.subject || '', period: item.period || '', plan: p.planName || '' });
      if (item.subject) subjects.add(item.subject);
      if (Number.isFinite(start) && Number.isFinite(item.periodIndex)) {
        const due = start + (item.periodIndex + 1) * periodMs;
        const d = Math.floor((now - due) / DAY_MS);
        if (d >= 0 && (oldestPendingDays === null || d > oldestPendingDays)) oldestPendingDays = d;
      }
    }
  }
  const customPrep = plans.map(p => ({
    planName: p.planName || 'Custom Prep plan',
    scheduleType: p.scheduleType || '',
    percentComplete: p.percentComplete ?? null,
    expectedPercentByNow: p.expectedPercentByNow ?? null,
    tasksBehind: p.tasksBehind ?? null,
    pastEndDate: Boolean(p.pastEndDate),
  }));
  return {
    reasonCodes: codesOf(s),
    subjects: [...subjects],
    missedDailyTopics: daily.length,
    missedWeeklyTopics: weekly.length,
    missedTopicSample: [...daily, ...weekly].slice(0, 6).map(t => t.topic).filter(Boolean),
    daysSinceLastTest: act.daysSinceLastTest ?? null,
    daysInactive: act.daysInactive ?? null,
    lastActiveAt: act.lastLoginAt || null,
    customPrep,
    customPrepIncomplete: customPrep.some(p => p.percentComplete !== null && p.percentComplete < 100),
    customPrepBehind: customPrep.some(p => p.percentComplete !== null && p.expectedPercentByNow !== null && p.percentComplete < p.expectedPercentByNow),
    daysOverdue: oldestPendingDays,
  };
}

function block(reason, detail) { return { callable: false, blockedReason: reason, blockedDetail: detail }; }
const OK = { callable: true, blockedReason: null, blockedDetail: '' };

/**
 * @param students  synced Prep365 students (raw or decorated)
 * @param dncPhones Set of normalised Do-Not-Contact numbers
 * @returns {{ students: object[], parents: object[], byKey: Map<string, object> }}
 */
function buildRecipients(students, dncPhones = new Set()) {
  const studentRecs = [];
  const parentMap = new Map();

  for (const s of students || []) {
    const st = s.student || {};
    const id = String(st.id || s.id || '');
    if (!id) continue;
    const phone = hasValue(st.phone) ? normalisePhone(st.phone) : null;
    const opted = studentOptedOut(s);
    let state = OK;
    if (!hasValue(st.phone)) state = block('no_phone', 'No student phone number in Prep365');
    else if (!phone) state = block('invalid_phone', 'Student phone number is not valid');
    else if (opted) state = block('opted_out', 'Student opted out of calls');
    else if (dncPhones.has(phone)) state = block('do_not_contact', 'Number is on the Do-Not-Contact list');
    studentRecs.push({
      key: 's:' + id, type: 'student', id, name: st.name || 'Student', email: st.email || '',
      phone, rawPhone: hasValue(st.phone) ? String(st.phone) : '', ...state,
      studentIds: [id], children: [s], studentOptedOut: opted,
    });

    (s.parents || []).forEach((p, i) => {
      const pPhone = hasValue(p.phone) ? normalisePhone(p.phone) : null;
      const key = pPhone ? 'p:' + pPhone : (p.profileId ? 'p:id:' + p.profileId : `p:none:${id}:${i}`);
      let rec = parentMap.get(key);
      if (!rec) {
        rec = {
          key, type: 'parent', id: p.profileId || null, profileIds: new Set(), names: new Set(),
          name: '', email: '', phone: pPhone, rawPhone: hasValue(p.phone) ? String(p.phone) : '',
          relationship: p.relationship || p.relation || null, optedOut: false, links: new Map(),
        };
        parentMap.set(key, rec);
      }
      if (p.profileId) rec.profileIds.add(String(p.profileId));
      if (hasValue(p.name)) { rec.names.add(String(p.name).trim()); rec.name = rec.name || String(p.name).trim(); }
      if (!rec.email && hasValue(p.email)) rec.email = String(p.email);
      if (!rec.relationship && (p.relationship || p.relation)) rec.relationship = p.relationship || p.relation;
      rec.optedOut = rec.optedOut || Boolean(p.optedOut);
      rec.links.set(id, s);                        // Prep365 says: this parent belongs to student `id`
    });
  }

  const parentRecs = [];
  for (const rec of parentMap.values()) {
    const children = [...rec.links.values()];
    const studentIds = [...rec.links.keys()];
    const eligibleChildren = children.filter(c => !studentOptedOut(c));
    const childOwnPhones = new Set(children.map(c => hasValue(c.student?.phone) ? normalisePhone(c.student.phone) : null).filter(Boolean));
    let state = OK;
    if (!hasValue(rec.rawPhone)) state = block('no_phone', 'No parent phone number in Prep365');
    else if (!rec.phone) state = block('invalid_phone', 'Parent phone number is not valid');
    else if (rec.optedOut) state = block('opted_out', 'Parent opted out of calls');
    else if (dncPhones.has(rec.phone)) state = block('do_not_contact', 'Number is on the Do-Not-Contact list');
    else if (childOwnPhones.has(rec.phone)) state = block('same_as_student', "Same number as the student's own phone — can't confirm a parent answers");
    else if (!eligibleChildren.length) state = block('opted_out', 'Linked student opted out of calls');
    parentRecs.push({
      key: rec.key, type: 'parent', id: rec.id, profileIds: [...rec.profileIds],
      name: rec.name || 'Parent', otherNames: [...rec.names].slice(1), email: rec.email,
      phone: rec.phone, rawPhone: rec.rawPhone, relationship: rec.relationship,
      ...state, studentIds, children, eligibleChildren,
    });
  }

  const byKey = new Map();
  for (const r of [...studentRecs, ...parentRecs]) byKey.set(r.key, r);
  return { students: studentRecs, parents: parentRecs, byKey };
}

/** Children of a recipient who need attention for an enabled reason (and may be discussed on a call). */
function childrenNeedingAttention(rec, enabled) {
  const pool = rec.type === 'parent' ? rec.eligibleChildren : rec.children;
  return (pool || []).filter(c => codesOf(c, enabled).length > 0);
}

// ── Progress tracking (engagement cycle) ────────────────────────────────────
const planKey = p => String(p.planId || p.planName || '');
const newer = (a, b) => Boolean(a) && (!b || Date.parse(a) > Date.parse(b));

/**
 * The individual things a student is behind on, e.g.
 *   'R:INACTIVE', 'R:NO_RECENT_TESTS', 'MT:<plan>:<period>:<topic>', 'CP:<plan>'.
 * Used to compare progress at the recheck with what triggered the call.
 */
function itemsOf(s, enabled = null) {
  const items = [];
  for (const c of codesOf(s, enabled)) {
    if (c === 'MISSED_ASSIGNED_TOPICS') {
      const topics = [];
      for (const p of s.customPrep || []) {
        for (const t of Array.isArray(p.missedTopics) ? p.missedTopics : []) {
          const it = typeof t === 'string' ? { topic: t } : (t || {});
          topics.push(`MT:${planKey(p)}:${it.periodIndex ?? ''}:${it.topic || ''}`);
        }
      }
      items.push(...(topics.length ? topics : ['R:MISSED_ASSIGNED_TOPICS']));
    } else if (c === 'CUSTOM_PREP_BEHIND') {
      const plans = (s.customPrep || []).filter(p => p.percentComplete != null && p.expectedPercentByNow != null && p.percentComplete < p.expectedPercentByNow);
      items.push(...(plans.length ? plans.map(p => 'CP:' + planKey(p)) : ['R:CUSTOM_PREP_BEHIND']));
    } else {
      items.push('R:' + c);
    }
  }
  return [...new Set(items)].sort();
}

/** What the student had done when the episode started (to measure improvement later). */
function progressBaseline(s) {
  const plans = {};
  for (const p of s.customPrep || []) plans[planKey(p)] = { completedTasks: p.completedTasks ?? null, tasksBehind: p.tasksBehind ?? null, percentComplete: p.percentComplete ?? null };
  return { lastLoginAt: s.activity?.lastLoginAt || null, lastTestAt: s.tests?.lastTestAt || null, plans };
}

/**
 * Items from `original` the student is STILL behind on. An item counts as
 * improved when Prep365 no longer flags it, or the student logged in / took a
 * test / completed Custom Prep tasks (and is less behind) since the baseline.
 */
function outstandingItems(original, s, enabled, baseline = {}) {
  const current = new Set(itemsOf(s, enabled));
  return (original || []).filter(it => {
    if (!current.has(it)) return false;
    if (it === 'R:INACTIVE' && newer(s.activity?.lastLoginAt, baseline.lastLoginAt)) return false;
    if (it === 'R:NO_RECENT_TESTS' && newer(s.tests?.lastTestAt, baseline.lastTestAt)) return false;
    if (it.startsWith('CP:')) {
      const p = (s.customPrep || []).find(x => planKey(x) === it.slice(3));
      const b = baseline.plans?.[it.slice(3)];
      if (p && b && b.completedTasks != null && (p.completedTasks ?? 0) > b.completedTasks && (p.tasksBehind ?? Infinity) < (b.tasksBehind ?? Infinity)) return false;
    }
    return true;
  });
}

/**
 * Facts for a parent escalation call about one child: what is still incomplete,
 * for how long, whether tests were attempted, whether Custom Prep is on track.
 */
function escalationFacts(s, { since = null, items = null } = {}, now = Date.now()) {
  const a = studentAttention(s, now);
  const sinceDays = since ? Math.max(1, Math.floor((now - Date.parse(since)) / DAY_MS)) : null;
  const list = items || itemsOf(s);
  const topics = list.filter(i => i.startsWith('MT:')).map(i => i.split(':').slice(3).join(':')).filter(Boolean);
  const plan = a.customPrep.find(p => p.percentComplete !== null) || null;
  return {
    studentId: String(s.student?.id || ''),
    studentName: s.student?.name || 'Student',
    missedTopicCount: topics.length,
    missedTopics: topics.slice(0, 5),
    daysPending: Math.max(a.daysOverdue ?? 0, sinceDays ?? 0, a.daysInactive ?? 0) || null,
    testsAttempted: since ? newer(s.tests?.lastTestAt, since) : (a.daysSinceLastTest != null && a.daysSinceLastTest <= 7),
    daysSinceLastTest: a.daysSinceLastTest,
    inactiveDays: list.includes('R:INACTIVE') ? a.daysInactive : null,
    customPrep: plan ? {
      planName: plan.planName, percentComplete: plan.percentComplete, expectedPercentByNow: plan.expectedPercentByNow,
      onTrack: plan.expectedPercentByNow == null || plan.percentComplete >= plan.expectedPercentByNow,
    } : null,
    reasonCodes: [...new Set(list.map(i => i.startsWith('R:') ? i.slice(2) : i.startsWith('MT:') ? 'MISSED_ASSIGNED_TOPICS' : 'CUSTOM_PREP_BEHIND'))],
  };
}

/** A verified IANA time zone from the Prep365 profile, if Prep365 ever sends one. */
function profileTimeZone(rec) {
  const s = rec?.type === 'student' ? rec.children?.[0]?.student : null;
  return (s && (s.timeZone || s.timezone)) || null;
}

/** Safe JSON for the dashboard (no raw Prep365 objects, no Sets). */
function toView(rec, now = Date.now()) {
  const kids = rec.children.map(c => ({
    id: String(c.student?.id || ''),
    name: c.student?.name || 'Student',
    reasons: (c.reasons || []).map(r => ({ code: r.code || r, label: r.label || r.code || r, detail: r.detail || '' })),
    attention: studentAttention(c, now),
    optedOut: studentOptedOut(c),
  }));
  return {
    key: rec.key, type: rec.type, id: rec.id, name: rec.name, email: rec.email,
    phone: rec.phone || rec.rawPhone || '', relationship: rec.relationship || null,
    callable: rec.callable, blockedReason: rec.blockedReason, blockedDetail: rec.blockedDetail,
    studentIds: rec.studentIds, children: kids,
  };
}

module.exports = {
  buildRecipients, childrenNeedingAttention, studentAttention, codesOf, studentOptedOut, toView,
  itemsOf, progressBaseline, outstandingItems, escalationFacts, profileTimeZone,
};
