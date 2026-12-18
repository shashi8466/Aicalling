/**
 * Campaign Script Registry
 * ─────────────────────────────────────────────────────────────────────────
 * Canonical outbound-call scripts keyed by campaign TYPE.
 *
 * Every campaign type defines two pieces used by the live-call pipeline:
 *   • turn0Line(lead)      → the line spoken right after the caller confirms
 *                            their identity (webhook turn 0).
 *   • systemContext(lead)  → an extra framing block prepended to the AI system
 *                            prompt so the model steers the conversation toward
 *                            this campaign's goal.
 *
 * IMPORTANT — BACKWARD COMPATIBILITY:
 * The default campaign, `demo-test-followup`, returns the EXACT strings that
 * were previously hard-coded in the webhook + an EMPTY system context. This
 * guarantees the existing Demo Test Follow-up flow is byte-for-byte unchanged.
 * Any lead with no campaign (or an unknown type) falls back to this default.
 */

const DEFAULT_TYPE = 'demo-test-followup';

function firstName(lead) {
  return (lead.fullName || 'there').split(' ')[0];
}

// Custom scripts are pasted from emails/flyers — strip emoji and collapse line
// breaks so TTS reads the text cleanly, without changing the words.
function speakableScript(script) {
  return String(script || '')
    .replace(/[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}️‍]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// A custom script is a one-way announcement unless it ENDS by asking the
// caller something — only then does the call stay open for a reply.
// Rhetorical questions mid-script ("Why wait?") don't count.
function customScriptExpectsReply(script) {
  return /\?["'”’)\s]*$/.test(speakableScript(script));
}

// Parent calls about several children (Parents view / automation): one combined call.
function prep365ChildList(lead) {
  const kids = lead?.qualification?.prep365Children;
  return Array.isArray(kids) && kids.length > 1 ? kids : null;
}
function prep365ChildFirstNames(lead) {
  const kids = prep365ChildList(lead);
  if (!kids) return null;
  const names = kids.map(k => speakName(String(k.name || 'your child').split(' ')[0]));
  return names.length <= 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
const joinAnd = list => list.length <= 1 ? (list[0] || '') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;

/** "Rahul hasn't logged in for 13 days and has 5 assigned topics still unfinished. Priya hasn't taken …" */
function prep365MultiChildSummary(lead) {
  const kids = prep365ChildList(lead);
  if (!kids) return '';
  return kids.map(k => {
    const byCode = Object.fromEntries((k.reasons || []).map(r => [r.code || r, r]));
    const act = k.snapshot?.activity || {};
    const plan = (k.snapshot?.customPrep || [])[0] || {};
    const missed = /(\d+)\s+Custom Prep topic/i.exec(byCode.MISSED_ASSIGNED_TOPICS?.detail || '');
    const v = [];
    if (byCode.INACTIVE) v.push(act.daysInactive ? `hasn't logged in to Prep365 for ${act.daysInactive} days` : `hasn't logged in to Prep365 recently`);
    if (byCode.NO_RECENT_TESTS) v.push(act.daysSinceLastTest ? `hasn't taken a practice test in ${act.daysSinceLastTest} days` : `hasn't taken a practice test recently`);
    if (byCode.MISSED_ASSIGNED_TOPICS) v.push(missed ? `has ${missed[1]} assigned topics still unfinished` : 'has missed some assigned daily or weekly topics');
    if (byCode.CUSTOM_PREP_BEHIND) v.push(plan.percentComplete !== undefined && plan.expectedPercentByNow !== undefined
      ? `is behind on the Custom Prep plan, ${Math.round(plan.percentComplete)}% done when about ${Math.round(plan.expectedPercentByNow)}% was expected by now`
      : 'is behind on the Custom Prep plan');
    if (byCode.DECLINING_PERFORMANCE) v.push('has had recent test scores drop');
    const name = speakName(String(k.name || 'Your child').split(' ')[0]);
    return `${name} ${joinAnd(v.length ? v : ['has some pending study tasks'])}`;
  }).join('. ');
}

/**
 * Parent escalation (the student was already reminded and has not caught up):
 * "Rahul has missed 4 assigned topics, such as Linear Equations and Ratios, and
 *  hasn't attempted a practice test in 12 days, over the past 9 days".
 * Only children currently escalated are included. Returns null when not an escalation.
 */
function prep365EscalationParts(lead) {
  const q = lead?.qualification || {};
  if (q.prep365RecipientType !== 'parent' || !q.prep365Escalation) return null;
  const kids = (Array.isArray(q.prep365Children) ? q.prep365Children : []).filter(c => c.escalation);
  if (!kids.length) return null;
  return kids.map(c => {
    const e = c.escalation;
    const name = speakName(String(c.name || 'your child').split(' ')[0]);
    const bits = [];
    if (e.missedTopicCount) bits.push(`has missed ${e.missedTopicCount} assigned topic${e.missedTopicCount === 1 ? '' : 's'}${e.missedTopics?.length ? `, such as ${joinAnd(e.missedTopics.slice(0, 2))},` : ''}`);
    if (e.inactiveDays) bits.push(`hasn't logged in to Prep365 for ${e.inactiveDays} days`);
    if (e.decliningScores) bits.push('has had recent test scores drop');
    if (e.testsAttempted === false) bits.push(e.daysSinceLastTest ? `hasn't attempted a practice test in ${e.daysSinceLastTest} days` : `hasn't attempted the assigned tests`);
    if (e.customPrep && e.customPrep.onTrack === false && e.customPrep.percentComplete != null && e.customPrep.expectedPercentByNow != null) {
      bits.push(`is behind on the Custom Prep schedule, ${Math.round(e.customPrep.percentComplete)}% done when about ${Math.round(e.customPrep.expectedPercentByNow)}% was expected`);
    }
    return {
      name,
      text: `${name} ${joinAnd(bits.length ? bits : ['still has some pending activities'])}`.replace(/,\s*$/, '') + (e.daysPending ? `, pending for about ${e.daysPending} days` : ''),
      missedTopics: e.missedTopics?.length ? joinAnd(e.missedTopics.slice(0, 3)) : (e.missedTopicCount ? `${e.missedTopicCount} assigned topics` : 'some assigned topics'),
      daysPending: e.daysPending || '',
      pendingTests: e.testsAttempted === false ? 'the assigned practice tests' : (e.customPrep && e.customPrep.onTrack === false ? 'the Custom Prep activities on schedule' : 'all of the assigned activities'),
    };
  });
}

function getPrep365PendingPoints(lead, isParent = false) {
  if (isParent && prep365ChildList(lead)) return `I noticed that ${prep365MultiChildSummary(lead)}.`;
  const points = lead.qualification?.prep365TalkingPoints || lead.notes || '';
  const subj = isParent ? (lead.qualification?.prep365StudentName || lead.fullName || 'they') : 'you';
  const has = isParent ? 'has' : 'have';

  const items = [];
  if (/not taken a practice test in (\d+) days/i.test(points)) {
    const days = points.match(/not taken a practice test in (\d+) days/i)[1];
    items.push(`${subj} ${has}n't taken a practice test in ${days} days`);
  }
  if (/Custom Prep plan for (.+?) is (\d+%) done/i.test(points)) {
    const m = points.match(/Custom Prep plan for (.+?) is (\d+%) done/i);
    items.push(`${isParent ? `${subj}'s` : 'your'} Custom Prep plan for ${m[1]} is ${m[2]} done`);
  } else if (/Custom Prep plan is behind schedule/i.test(points)) {
    items.push(`${isParent ? `${subj}'s` : 'your'} Custom Prep plan is currently behind schedule`);
  }
  if (items.length === 0 && /unfinished assigned work/i.test(points)) {
    items.push(`${subj} ${has} unfinished study topics`);
  }

  if (items.length === 0) {
    return isParent
      ? `I noticed ${subj} ${has} pending study tasks and ${has}n't taken a practice test recently.`
      : `I noticed you have pending study tasks and haven't taken a practice test recently.`;
  }
  return `I noticed ${items.join(', and ')}.`;
}

// ── Student engagement scripts (one per reason) ─────────────────────────────
// The student hears the script for their MAIN reason, filled only with facts
// from their latest synced Prep365 data. A sentence whose fact is missing is
// dropped instead of guessed (never claim what Prep365 did not report).
const BRAND = 'Test Prep Pundits';
const STUDENT_SCRIPT_ORDER = [
  'MISSED_ASSIGNED_TOPICS',        // → 1 Missed daily topics / 2 Missed weekly topics
  'DAILY_TEST_NOT_ATTEMPTED',      // → 3 (needs Prep365 to send this code + testName)
  'WEEKLY_TEST_NOT_ATTEMPTED',     // → 4 (needs Prep365 to send this code + testName)
  'MISSED_ASSIGNMENT',             // → 5 (needs Prep365 to send this code + assignmentName)
  'CUSTOM_PREP_BEHIND',            // → 6 Custom Prep incomplete (plan ended) / 7 behind schedule
  'DECLINING_PERFORMANCE',         // → 10 Low test performance
  'INACTIVE',                      // → 8 Inactive on Prep365
  'NO_RECENT_TESTS',               // → 9 No recent test attempts
];

// Selected category → [Prep365 reason code, script variant], in priority order.
const FOCUS_SCRIPT = {
  MISSED_DAILY_TOPICS: ['MISSED_ASSIGNED_TOPICS', { schedule: 'daily' }],
  MISSED_WEEKLY_TOPICS: ['MISSED_ASSIGNED_TOPICS', { schedule: 'weekly' }],
  MISSED_ASSIGNED_TOPICS: ['MISSED_ASSIGNED_TOPICS', {}],
  DAILY_TEST_NOT_ATTEMPTED: ['DAILY_TEST_NOT_ATTEMPTED', {}],
  WEEKLY_TEST_NOT_ATTEMPTED: ['WEEKLY_TEST_NOT_ATTEMPTED', {}],
  MISSED_ASSIGNMENT: ['MISSED_ASSIGNMENT', {}],
  CUSTOM_PREP_INCOMPLETE: ['CUSTOM_PREP_BEHIND', { cp: 'incomplete' }],
  CUSTOM_PREP_BEHIND_SCHEDULE: ['CUSTOM_PREP_BEHIND', { cp: 'behind' }],
  DECLINING_PERFORMANCE: ['DECLINING_PERFORMANCE', {}],
  INACTIVE: ['INACTIVE', {}],
  NO_RECENT_TESTS: ['NO_RECENT_TESTS', {}],
};
const FOCUS_ORDER = Object.keys(FOCUS_SCRIPT);
const FOCUS_LABELS = {
  MISSED_DAILY_TOPICS: 'Missed daily topics', MISSED_WEEKLY_TOPICS: 'Missed weekly topics', MISSED_ASSIGNED_TOPICS: 'Missed assigned topics',
  DAILY_TEST_NOT_ATTEMPTED: 'Daily test not attempted', WEEKLY_TEST_NOT_ATTEMPTED: 'Weekly test not attempted',
  NO_RECENT_TESTS: 'No recent tests', CUSTOM_PREP_INCOMPLETE: 'Custom Prep incomplete', CUSTOM_PREP_BEHIND_SCHEDULE: 'Custom Prep behind schedule',
  INACTIVE: 'Inactive on Prep365', DECLINING_PERFORMANCE: 'Declining test performance',
};

function spokenDate(iso, lead) {
  const d = new Date(iso);
  if (!iso || isNaN(d)) return '';
  let tz = 'America/New_York';
  try { tz = require('../utils/contactWindow').zonesFor(lead?.phone)?.[0] || tz; } catch { /* default zone */ }
  try { return d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: tz }); }
  catch { return d.toLocaleDateString('en-US', { month: 'long', day: 'numeric' }); }
}
const subjectsOf = topics => joinAnd([...new Set(topics.map(t => t.subject).filter(Boolean))]).replace(/\s*&\s*/g, ' and ');
// Up to 3 names, or 2 when they are long (Custom Prep task titles can be whole sentences).
const fewNames = names => joinAnd(names.join(', ').length > 110 ? names.slice(0, 2) : names.slice(0, 3));
const pct = n => `${Math.round(Number(n))} percent`;

/** Missed topics, most recent first, unique by name. */
function recentMissed(plan) {
  const seen = new Set();
  return [...(plan?.missedTopics || [])]
    .sort((a, b) => (b.periodIndex ?? 0) - (a.periodIndex ?? 0))
    .filter(t => t?.topic && !seen.has(t.topic) && seen.add(t.topic));
}

function buildStudentScript(code, r, snap, lead, opts = {}) {
  const plans = Array.isArray(snap.customPrep) ? snap.customPrep : [];
  const act = snap.activity || {};
  const tests = snap.tests || {};
  switch (code) {
    case 'MISSED_ASSIGNED_TOPICS': {
      const pool = opts.schedule ? plans.filter(p => String(p.scheduleType || '').toLowerCase() === opts.schedule) : plans;
      const plan = [...pool].sort((a, b) => (b.missedTopics?.length || 0) - (a.missedTopics?.length || 0))[0];
      if (opts.schedule && !plan) return null;
      let topics = recentMissed(plan).slice(0, 3);
      if (!topics.length && !opts.schedule) {   // fall back to the names Prep365 listed in the reason
        const m = /including (.+)$/i.exec(r.detail || '');
        topics = m ? m[1].split(/,\s*/).slice(0, 3).map(topic => ({ topic })) : [];
      }
      if (!topics.length) return null;
      const names = fewNames(topics.map(t => t.topic));
      const subj = subjectsOf(topics);
      const forSubj = subj ? ` for ${subj}` : '';
      if (plan?.scheduleType === 'weekly') {
        return { key: 'missed_weekly_topics', title: 'Missed Weekly Topics', closing: 'Thank you!',
          body: `I'm calling because some of your assigned weekly topics are still pending in Prep365. Your pending topics include ${names}${forSubj}. Please make sure you complete these topics before your weekly schedule ends. Staying consistent every week will help you build a strong foundation for your exams. Are you facing any difficulty completing your weekly topics?` };
      }
      return { key: 'missed_daily_topics', title: 'Missed Daily Topics', closing: 'Thank you, and keep up the good work!',
        body: `I'm calling to remind you that you have some daily topics pending in your Prep365 learning schedule. You were assigned ${names}${forSubj}, but it looks like you haven't completed them yet. Please take some time today to complete these topics and stay on track with your preparation. Is there any difficulty accessing or completing these topics? I can help guide you.` };
    }
    case 'DAILY_TEST_NOT_ATTEMPTED': {
      if (!r.testName) return null;
      return { key: 'daily_test_not_attempted', title: 'Daily Test Not Attempted', closing: "We're here to help. Thank you!",
        body: `I noticed that you haven't attempted your assigned daily test on Prep365 yet. Your ${r.testName}${r.subject ? ` for ${r.subject}` : ''} is still pending. Please log in to Prep365 and complete the test today. Daily practice is important for understanding your progress and identifying areas where you need improvement. Is there any reason you haven't been able to take the test?` };
    }
    case 'WEEKLY_TEST_NOT_ATTEMPTED': {
      if (!r.testName) return null;
      return { key: 'weekly_test_not_attempted', title: 'Weekly Test Not Attempted', closing: 'Thank you!',
        body: `I'm calling to remind you that your assigned weekly test on Prep365 has not been attempted yet. Your pending test is ${r.testName}. Please complete it as soon as possible so that you can evaluate your understanding of this week's lessons. Regular weekly assessments will help you identify your strengths and improve your preparation. Do you need any assistance accessing the test?` };
    }
    case 'MISSED_ASSIGNMENT': {
      if (!r.assignmentName) return null;
      const due = r.deadline ? spokenDate(r.deadline, lead) : '';
      return { key: 'missed_assignment', title: 'Missed Assignments / Homework', closing: 'Thank you, and all the best!',
        body: `I'm calling to remind you that you have some assignments or homework pending in your Prep365 account. The pending assignment is ${r.assignmentName}${due ? `, with a deadline of ${due}` : ''}. Please log in and complete the assigned work ${due ? 'before the deadline' : 'as soon as possible'}. If you are having any difficulty understanding the assignment or accessing it, please let us know.` };
    }
    case 'CUSTOM_PREP_BEHIND': {
      const pool = opts.cp === 'incomplete' ? plans.filter(p => p.pastEndDate) : opts.cp === 'behind' ? plans.filter(p => !p.pastEndDate) : plans;
      const plan = [...pool].sort((a, b) => (b.tasksBehind || 0) - (a.tasksBehind || 0))[0];
      if (!plan) return null;
      if (plan.pastEndDate) {
        const missed = recentMissed(plan).slice(0, 3).map(t => t.topic);
        const left = Math.max(0, (plan.totalTasks || 0) - (plan.completedTasks || 0));
        const pending = missed.length ? fewNames(missed) : (left ? `${left} activities in your ${plan.planName || 'Custom Prep plan'}` : '');
        return { key: 'custom_prep_incomplete', title: 'Custom Prep Incomplete', closing: 'Thank you!',
          body: `I'm calling regarding your Custom Prep plan on Prep365. Some of your assigned preparation activities are still incomplete.${pending ? ` Your pending activities include ${pending}.` : ''} Please log in to Prep365 and complete these activities according to your assigned preparation plan. Following your Custom Prep schedule consistently is important for achieving your target score. Is anything preventing you from completing your assigned activities?` };
      }
      const count = plan.tasksBehind || Math.max(0, (plan.totalTasks || 0) - (plan.completedTasks || 0));
      const facts = [];
      if (count) facts.push(`You have ${count} ${count === 1 ? 'activity' : 'activities'} pending`);
      if (plan.percentComplete != null) facts.push(`your current progress is ${pct(plan.percentComplete)}`);
      let end = '';
      const start = Date.parse(plan.startedAt);
      if (!isNaN(start) && plan.totalPeriods > 0) {
        end = spokenDate(new Date(start + plan.totalPeriods * (plan.scheduleType === 'weekly' ? 7 : 1) * 86400000).toISOString(), lead);
      }
      return { key: 'custom_prep_behind', title: 'Custom Prep Behind Schedule', closing: "We're here to support you. Thank you!",
        body: `I noticed that your Custom Prep schedule is currently behind the planned timeline.${facts.length ? ` ${facts.join(', and ')}.` : ''}${end ? ` Your target completion date is ${end}.` : ''} Please review your pending activities and try to get back on schedule. If the current schedule is difficult to follow, let us know so that your preparation plan can be reviewed.` };
    }
    case 'DECLINING_PERFORMANCE': {
      let line = '';
      const latest = [...(tests.recent || [])].sort((a, b) => Date.parse(b.takenAt || 0) - Date.parse(a.takenAt || 0))[0];
      const avg = /is\s+([\d.]+)%[^\d]+([\d.]+)%/i.exec(r.detail || '');
      if (r.targetScore != null && latest?.scorePercent != null) line = `Your recent score was ${pct(latest.scorePercent)}, while your target is ${pct(r.targetScore)}.`;
      else if (avg) line = `Your recent test average is ${pct(avg[1])}, down from ${pct(avg[2])}.`;
      else if (latest?.scorePercent != null) line = `Your most recent score was ${pct(latest.scorePercent)}.`;
      const weak = Array.isArray(r.weakTopics) && r.weakTopics.length ? joinAnd(r.weakTopics.slice(0, 3)) : 'the questions you missed on your recent tests';
      return { key: 'low_test_performance', title: 'Low Test Performance', closing: 'Thank you, and keep working towards your goal!',
        body: `I'm calling to check in about your recent test performance on Prep365.${line ? ` ${line}` : ''} Don't worry. This is an opportunity to identify the topics that need more attention. We recommend reviewing ${weak} and completing the related practice questions. Consistent practice can help you improve your performance. Would you like any assistance with your preparation?` };
    }
    case 'INACTIVE': {
      const last = act.lastLoginAt ? spokenDate(act.lastLoginAt, lead) : '';
      const when = last ? ` Your last recorded activity was on ${last}.` : (act.daysInactive ? ` Your last recorded activity was about ${act.daysInactive} days ago.` : '');
      return { key: 'inactive', title: 'Student Inactive on Prep365', closing: 'Please let us know how we can help. Thank you!',
        body: `We noticed that you haven't been active on your Prep365 learning platform recently. We wanted to check whether everything is going well with your preparation.${when} Regular practice and consistent preparation are important for reaching your target score. Is there any reason you haven't been using Prep365 recently? Are you facing any technical issues or finding it difficult to follow your study schedule?` };
    }
    case 'NO_RECENT_TESTS': {
      const days = act.daysSinceLastTest || (/(\d+)\s*days?/i.exec(r.detail || '') || [])[1];
      return { key: 'no_recent_tests', title: 'No Recent Test Attempts', closing: 'Thank you!',
        body: `I noticed that you haven't attempted any tests on Prep365 ${days ? `during the last ${days} days` : 'recently'}. Taking regular practice tests is important for understanding your preparation level and improving your exam performance. Please visit Prep365 and attempt your next assigned test. If you need help finding the right test or accessing your assessments, let us know.` };
    }
    default: return null;
  }
}

/**
 * The engagement script for a STUDENT call: { key, title, opener, body, closing,
 * question, otherReasons }. Null for parent calls (they keep their own script).
 */
function prep365StudentScript(lead) {
  const q = lead?.qualification || {};
  if (q.prep365RecipientType === 'parent') return null;
  const reasons = Array.isArray(q.prep365Reasons) ? q.prep365Reasons : [];
  const byCode = Object.fromEntries(reasons.map(r => [r.code || r, typeof r === 'object' ? r : { code: r }]));
  const snap = q.prep365Snapshot || {};
  const first = speakName((q.prep365StudentName || lead.fullName || 'there').split(' ')[0]);
  // Automated calls carry the admin-selected categories this student matches
  // (prep365Focus): the script is chosen only from those, so Annie talks about
  // exactly the selected activities. Manual calls (no focus) use every reason.
  const focus = Array.isArray(q.prep365Focus) && q.prep365Focus.length ? q.prep365Focus : null;
  let picked = null;
  const order = focus ? FOCUS_ORDER.filter(c => focus.includes(c)) : STUDENT_SCRIPT_ORDER;
  for (const code of order) {
    const [raw, opts] = FOCUS_SCRIPT[code] || [code, {}];
    const r = byCode[raw] || (focus ? { code: raw } : null);
    if (!r) continue;
    picked = buildStudentScript(raw, r, snap, lead, opts);
    if (picked) { picked.code = code; break; }
  }
  if (!picked) {
    picked = { key: 'general', code: null, title: 'Study check-in', closing: 'Thank you!',
      body: `I'm calling for a quick check-in on your Prep365 learning schedule. ${getPrep365PendingPoints(lead, false)} Please log in to Prep365 today to continue your preparation. Is anything making it difficult to study right now?` };
  }
  const questions = picked.body.match(/[^.!?]*\?/g);
  return {
    ...picked,
    opener: `Hello! This is Annie, your AI assistant from ${BRAND}. Am I speaking with ${first}?`,
    turn0: `Thank you, ${first}! ${picked.body}`,
    question: questions ? questions[questions.length - 1].trim() : '',
    otherReasons: focus
      ? focus.filter(c => c !== picked.code).map(c => FOCUS_LABELS[c] || c)
      : reasons.filter(r => (r.code || r) !== picked.code).map(r => r.label || r.code || r),
  };
}

// ── One-way announcement (automated student calls) ─────────────────────────
// Automated Prep365 student calls are announcements: Annie reads ONE reminder
// covering every pending item in the selected categories, then hangs up. No
// questions, no identity check, no waiting for a reply.
const ANNOUNCE_CATS = ['MISSED_DAILY_TOPICS', 'MISSED_WEEKLY_TOPICS', 'MISSED_ASSIGNED_TOPICS', 'CUSTOM_PREP_INCOMPLETE', 'CUSTOM_PREP_BEHIND_SCHEDULE',
  'DAILY_TEST_NOT_ATTEMPTED', 'WEEKLY_TEST_NOT_ATTEMPTED', 'NO_RECENT_TESTS', 'INACTIVE', 'DECLINING_PERFORMANCE',
  'TEST_CHECKIN'];   // Test Mode only: a Test-list student with nothing pending

/** True for an automated (Test / Production) call to a STUDENT. Manual and parent calls stay interactive. */
function isPrep365Announcement(lead) {
  const q = lead?.qualification || {};
  return q.prep365RecipientType !== 'parent' && Boolean(q.prep365Automation) && q.prep365Automation.mode !== 'manual'
    && Array.isArray(q.prep365Focus) && q.prep365Focus.some(c => ANNOUNCE_CATS.includes(c));
}

/**
 * The announcement for one student: { text, points[] }. Mentions only the
 * categories the student matches among the selected ones (prep365Focus),
 * using their latest synced Prep365 data.
 */
function prep365Announcement(lead) {
  const q = lead?.qualification || {};
  const focus = new Set(Array.isArray(q.prep365Focus) ? q.prep365Focus : []);
  const snap = q.prep365Snapshot || {};
  const plans = Array.isArray(snap.customPrep) ? snap.customPrep : [];
  const first = speakName((q.prep365StudentName || lead.fullName || 'there').split(' ')[0]);
  const sched = p => String(p.scheduleType || '').toLowerCase();
  if (focus.has('TEST_CHECKIN')) {
    // Test Mode check-in for a student with nothing pending: their real Custom Prep status.
    const plan = plans.find(p => p.percentComplete != null) || null;
    const planLine = plan ? `Your Custom Prep plan${plan.planName ? `, ${plan.planName},` : ''} is ${pct(plan.percentComplete)} complete.` : '';
    const text = [
      `Hello ${first}! This is Annie, your AI assistant from ${BRAND}.`,
      'This is a test call from Prep365.',
      'Right now, your assigned Prep365 activities are up to date.',
      planLine,
      'Great work. Please keep following your preparation schedule.',
      `Thank you, ${first}. All the best with your preparation!`,
    ].filter(Boolean).join(' ');
    const points = ['TEST check-in — nothing pending'];
    if (plan) points.push(`Custom Prep: ${plan.planName || 'plan'} ${Math.round(plan.percentComplete)}% complete`);
    return { text, points, followUp: false, sentences: [planLine].filter(Boolean), testCheckin: true };
  }
  const topicsOf = list => { const seen = new Set(); return list.flatMap(p => recentMissed(p)).filter(t => !seen.has(t.topic) && seen.add(t.topic)); };
  const sentences = [], points = [];
  const topicLine = (kind, list) => {
    if (!list.length) return;
    const names = fewNames(list.slice(0, 2).map(t => t.topic));
    sentences.push(`You have missed ${list.length} ${kind ? kind + ' ' : ''}topic${list.length === 1 ? '' : 's'}, including ${names}.`);
    points.push(`Missed ${list.length} ${kind ? kind + ' ' : 'assigned '}topic${list.length === 1 ? '' : 's'} (${list.slice(0, 5).map(t => t.topic).join(', ')})`);
  };
  const daily = focus.has('MISSED_DAILY_TOPICS') || focus.has('MISSED_ASSIGNED_TOPICS') ? topicsOf(plans.filter(p => sched(p) === 'daily')) : [];
  const weekly = focus.has('MISSED_WEEKLY_TOPICS') || focus.has('MISSED_ASSIGNED_TOPICS') ? topicsOf(plans.filter(p => sched(p) === 'weekly')) : [];
  topicLine('daily', daily);
  topicLine('weekly', weekly);
  if (focus.has('MISSED_ASSIGNED_TOPICS')) topicLine('', topicsOf(plans.filter(p => !['daily', 'weekly'].includes(sched(p)))));
  if (focus.has('CUSTOM_PREP_INCOMPLETE')) {
    for (const p of plans.filter(x => x.pastEndDate && (x.percentComplete == null || x.percentComplete < 100)).slice(0, 1)) {
      const left = Math.max(0, (p.totalTasks || 0) - (p.completedTasks || 0));
      sentences.push(`Some activities in your Custom Prep plan are still incomplete${left ? `: ${left} ${left === 1 ? 'activity is' : 'activities are'} pending` : ''}.`);
      points.push(`Custom Prep incomplete: ${p.planName || 'plan'}${p.percentComplete != null ? ` (${Math.round(p.percentComplete)}% done)` : ''}${left ? `, ${left} pending` : ''}`);
    }
  }
  if (focus.has('CUSTOM_PREP_BEHIND_SCHEDULE')) {
    for (const p of plans.filter(x => !x.pastEndDate && x.percentComplete != null && x.expectedPercentByNow != null && x.percentComplete < x.expectedPercentByNow).slice(0, 1)) {
      sentences.push(`Your Custom Prep plan is behind schedule: it is ${pct(p.percentComplete)} complete, when about ${pct(p.expectedPercentByNow)} was expected by now.`);
      points.push(`Custom Prep behind schedule: ${p.planName || 'plan'} ${Math.round(p.percentComplete)}% done vs ~${Math.round(p.expectedPercentByNow)}% expected`);
    }
  }
  const act = snap.activity || {}, tests = snap.tests || {};
  const daysSince = iso => (iso ? Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 86400000)) : null);
  if (focus.has('DAILY_TEST_NOT_ATTEMPTED')) { sentences.push('You have not attempted your daily test yet.'); points.push('Daily test not attempted'); }
  if (focus.has('WEEKLY_TEST_NOT_ATTEMPTED')) { sentences.push('You have not attempted your weekly test yet.'); points.push('Weekly test not attempted'); }
  if (focus.has('NO_RECENT_TESTS')) {
    const d = act.daysSinceLastTest ?? daysSince(tests.lastTestAt);
    sentences.push(d ? `You have not taken a practice test in the last ${d} days.` : 'You have not taken a practice test recently.');
    points.push(d ? `No practice test in ${d} days` : 'No recent practice tests');
  }
  if (focus.has('INACTIVE')) {
    const d = act.daysInactive ?? daysSince(act.lastLoginAt);
    sentences.push(d ? `You have not logged in to Prep365 for ${d} days.` : 'You have not logged in to Prep365 recently.');
    points.push(d ? `Not logged in for ${d} days` : 'Inactive on Prep365');
  }
  if (focus.has('DECLINING_PERFORMANCE')) {
    const tr = tests.trend || {};
    const drop = tr.previousAvg != null && tr.recentAvg != null && tr.recentAvg < tr.previousAvg;
    sentences.push(drop ? `Your recent test scores have dropped, from about ${pct(tr.previousAvg)} to about ${pct(tr.recentAvg)}, so some extra practice will help.` : 'Your recent test scores have dropped a little, so some extra practice will help.');
    points.push(drop ? `Test scores dropped ~${Math.round(tr.previousAvg)}% → ~${Math.round(tr.recentAvg)}%` : 'Declining test scores');
  }
  if (!sentences.length) sentences.push('Some of your assigned activities are not completed yet.');
  const followUp = (q.prep365Automation?.round || 0) > 0;
  const assigned = ['MISSED_DAILY_TOPICS', 'MISSED_WEEKLY_TOPICS', 'MISSED_ASSIGNED_TOPICS', 'CUSTOM_PREP_INCOMPLETE', 'CUSTOM_PREP_BEHIND_SCHEDULE'].some(c => focus.has(c));
  const hasTopics = daily.length || weekly.length;
  const text = [
    `Hello ${first}! This is Annie, your AI assistant from ${BRAND}.`,
    assigned
      ? (followUp
        ? "I'm following up because some of your assigned activities in Prep365 are still pending."
        : "I'm calling because we noticed that some of your assigned activities in Prep365 are still pending.")
      : (followUp ? "I'm following up with a quick reminder about your Prep365 preparation." : "I'm calling with a quick reminder about your Prep365 preparation."),
    ...sentences,
    'Please log in to your Prep365 account and complete these activities according to your preparation schedule.',
    hasTopics ? 'Staying consistent with your daily and weekly preparation will help you stay on track.' : 'Staying consistent with your preparation is important for your progress.',
    'If you are facing any difficulties completing these activities, please let us know so we can help you.',
    `Thank you, ${first}. All the best with your preparation!`,
  ].join(' ');
  return { text, points, followUp, sentences };
}

/**
 * Short voicemail version of the announcement (left after the beep when the student
 * does not pick up). Same facts, fewer of them: at most the first two pending items.
 */
function prep365Voicemail(lead) {
  const a = prep365Announcement(lead);
  const q = lead?.qualification || {};
  const first = speakName((q.prep365StudentName || lead.fullName || 'there').split(' ')[0]);
  const text = a.testCheckin
    ? [`Hi ${first}, this is Annie, your AI assistant from ${BRAND}.`, 'This is a test call from Prep365.',
       'Your assigned Prep365 activities are up to date. Great work!', ...a.sentences,
       'All the best with your preparation. Goodbye!'].join(' ')
    : [`Hi ${first}, this is Annie, your AI assistant from ${BRAND}, with a quick reminder about your Prep365 preparation.`,
       ...a.sentences.slice(0, 2),
       'Please log in to your Prep365 account and complete these activities as soon as you can.',
       'If you need any help, please let us know. Thank you, and all the best with your preparation!'].join(' ');
  return { text, points: a.points };
}

// ── Campaign definitions ────────────────────────────────────────────────────
const CAMPAIGNS = {
  'prep365-retention': {
    type: 'prep365-retention',
    name: 'Prep365 Study Plan Check-in',
    program: 'Prep365',
    isPrep365: true,
    // Automated student calls: one-way announcement, then hang up (see isPrep365Announcement).
    hangupAfterOpener: (vars, lead) => isPrep365Announcement(lead),
    opener: (lead) => {
      if (isPrep365Announcement(lead)) return prep365Announcement(lead).text;
      const isParent = lead.qualification?.prep365RecipientType === 'parent';
      const studentFirst = prep365ChildFirstNames(lead) || (lead.qualification?.prep365StudentName || lead.fullName || 'there').split(' ')[0];
      const parentName = lead.parentName || lead.fullName || 'there';
      if (isParent) {
        return `Hello! This is Annie, your AI assistant from ${BRAND}. Am I speaking with ${parentName}, parent of ${studentFirst}?`;
      }
      return prep365StudentScript(lead).opener;
    },
    turn0Line: (lead) => {
      const isParent = lead.qualification?.prep365RecipientType === 'parent';
      const studentFirst = prep365ChildFirstNames(lead) || (lead.qualification?.prep365StudentName || lead.fullName || 'there').split(' ')[0];
      const pendingText = getPrep365PendingPoints(lead, isParent);
      const esc = isParent ? prep365EscalationParts(lead) : null;
      if (esc) {
        return `Thank you. I'm calling regarding ${studentFirst}. We previously sent a reminder about the pending activities in ${studentFirst}'s Prep365 account, but we noticed that some activities are still incomplete. ${esc.map(e => e.text).join('. ')}. We wanted to bring this to your attention and request your support in helping ${studentFirst} stay on track with their preparation. Is there any difficulty we can help with?`;
      }
      if (isParent) {
        return `Great! I'm calling for a quick check-in on ${studentFirst}'s SAT prep. ${pendingText} We want to help ${studentFirst} stay on track — could you encourage them to log in to Prep365 today to complete a topic or test? Also, is anything blocking their study right now?`;
      }
      return prep365StudentScript(lead).turn0;
    },
    systemContext: (lead) => {
      const points = lead.qualification?.prep365TalkingPoints || lead.notes || '';
      const isParent = lead.qualification?.prep365RecipientType === 'parent';
      const kids = prep365ChildFirstNames(lead) || speakName(lead.qualification?.prep365StudentName || '');
      const esc = isParent ? prep365EscalationParts(lead) : null;
      const who = isParent
        ? `You are speaking with a PARENT: ${lead.fullName}. Their child(ren) on this call: ${kids}.
Only discuss these children and only their pending Prep365 work below. Never mention any other student.${esc ? `
This is a FOLLOW-UP: the student was already reminded and the activities are still incomplete. Outstanding now:
${esc.map(e => '- ' + e.text).join('\n')}
Ask for the parent's support, listen for any difficulty, and note whether they will help the student complete the work.` : ''}`
        : `Student Name: ${lead.fullName}`;
      const script = isParent ? null : prep365StudentScript(lead);
      return `━━━ CAMPAIGN: PREP365 STUDY PLAN CHECK-IN ━━━
You are Annie, an AI assistant from ${BRAND}. Prep365 is the student's learning platform.
${who}${script ? `
Script for this call (${script.title}) — already delivered after the student confirmed: "${script.body}"
Sign-off to use: "${script.closing}"${script.otherReasons.length ? `
Other items Prep365 flagged (mention only if relevant): ${script.otherReasons.join('; ')}` : ''}` : ''}
${script ? '' : `Context & Talking Points:
${prep365ChildList(lead) ? prep365MultiChildSummary(lead) + '.' : points}`}

RULES:
- Address the caller by name. Speak naturally and politely; never blame, threaten or embarrass.
- Only state facts given above from the latest Prep365 data. Never claim an activity is incomplete beyond that.
- If they say the activity is already completed, acknowledge it and say it will be noted for verification.
- If they report a technical issue, acknowledge it and say it is recorded for the support team to follow up.
- Help only with information supported by the Prep365 data above.
- This is an existing student check-in, NOT a sales call. NEVER book or offer consultations, demo tests or packages.
- Keep answers under 2 sentences. When the conversation is complete, thank them, say goodbye and end the call.`;
    }
  },

  'custom-script': {
    type: 'custom-script',
    name: 'Custom Campaign',
    program: 'Multiple',
    skipIdentityCheck: true,
    // Speak the script verbatim and hang up the moment it finishes — no AI
    // turn afterwards. Only a script that asks a question keeps the call open.
    hangupAfterOpener: (vars) => !customScriptExpectsReply(vars?.customScript),
    opener: (lead, isFollowUp, vars) => speakableScript(vars?.customScript) || 'Hello.',
    voicemail: (lead, vars) => speakableScript(vars?.customScript) || 'Hello.',
    turn0Line: () => '',
    systemContext: (lead, vars) => {
      const script = vars?.customScript || '';
      return `━━━ CAMPAIGN: CUSTOM CAMPAIGN ━━━
You are an AI Assistant calling from Test Prep Pundits.
This is a custom campaign. The following is the exact script/instructions provided for this call:
"${script}"

INSTRUCTIONS:
- You have already spoken the script as the opening line, and it asked the caller a question.
- The script is the COMPLETE call. Only do what it explicitly instructs — no sales pitch, no extra questions, no unrelated information.
- Do NOT offer or book a consultation unless the script explicitly instructs you to; only then may you use [OFFER_MEETING].
- IMPORTANT: Once the script's instructions are fully completed, or if the user declines, you MUST append [END_CALL] to your response to hang up the call immediately. Do not leave the call hanging.
- Follow the tone and instructions provided in the custom script.`;
    }
  },

  // 1) EXISTING FLOW — must stay identical to prior hard-coded behaviour.
  'demo-test-followup': {
    type: 'demo-test-followup',
    name: 'Demo Test Follow-up',
    program: 'Multiple',
    turn0Line: (lead) =>
      `Great! I noticed that you recently completed a demo test with Test Prep Pundits. ` +
      `I'm calling to help you learn more about our SAT, ACT, AP, and College Admissions programs. ` +
      `Which program are you interested in?`,
    // Empty on purpose → AI system prompt is unchanged from the original.
    systemContext: () => '',
  },

  // 2) SAT Batch Promotion
  'sat-batch': {
    type: 'sat-batch',
    name: 'SAT Batch Promotion',
    program: 'SAT',
    turn0Line: (lead) =>
      `We're excited to let you know that we've launched a new SAT Preparation Batch, and for a limited time we're offering an exclusive 40% discount on enrollment. ` +
      `We're proud to have helped over 2,000 families and earned more than 300 five-star reviews from students and parents. ` +
      `Would you like to learn more about our SAT Preparation Program?`,
    systemContext: (lead) =>
`━━━ CAMPAIGN: SAT BATCH PROMOTION ━━━
This is an OUTREACH call inviting ${firstName(lead)} to join Test Prep Pundits's newly launched SAT Preparation Batch.

OPENING INTENT (already delivered): Announced the new SAT Batch with a 40% discount, cited 2,000+ families helped and 300+ five-star reviews, and asked if they'd like to learn more about the SAT Preparation Program.

If they say YES:
Say: "That's wonderful! I'd be happy to schedule a FREE 10–15 minute consultation with one of our SAT advisors. During the consultation, we'll explain the complete program, answer your questions, and help you create the right SAT preparation plan. When would you like to schedule this?" then [OFFER_MEETING]

After the meeting is booked, say:
"Perfect! Your consultation has been successfully scheduled. You'll receive the meeting details by email shortly. You can also visit www.testpreppundits.com to learn more."
Then follow the global post-booking instructions to ask if they have any questions.

GOAL: book a FREE 10–15 minute consultation with an SAT advisor.`
  },

  // 3) ACT Batch Promotion
  'act-batch': {
    type: 'act-batch',
    name: 'ACT Batch Promotion',
    program: 'ACT',
    turn0Line: (lead) =>
      `We're excited to let you know that we've launched a new ACT Preparation Batch, and for a limited time we're offering an exclusive 40% discount on enrollment. ` +
      `We're proud to have helped over 2,000 families and earned more than 300 five-star reviews from students and parents. ` +
      `Would you like to learn more about our ACT Preparation Program?`,
    systemContext: (lead) =>
`━━━ CAMPAIGN: ACT BATCH PROMOTION ━━━
This is an OUTREACH call inviting ${firstName(lead)} to join Test Prep Pundits's new ACT Preparation Batch.

OPENING INTENT (already delivered): Announced the new ACT Batch with a 40% discount, cited 2,000+ families helped and 300+ five-star reviews, and asked if they'd like to learn more about the ACT Preparation Program.

If they say YES:
Say: "That's wonderful! I'd be happy to schedule a FREE 10–15 minute consultation with one of our ACT advisors. During the consultation, we'll explain the complete program, answer your questions, and help you create the right ACT preparation plan. When would you like to schedule this?" then [OFFER_MEETING]

After the meeting is booked, say:
"Perfect! Your consultation has been successfully scheduled. You'll receive your meeting details by email shortly. For more information, visit www.testpreppundits.com."
Then follow the global post-booking instructions to ask if they have any questions.

GOAL: book a FREE 10–15 minute consultation with an ACT advisor.`
  },

  // 4) AP Course Promotion
  'ap-course': {
    type: 'ap-course',
    name: 'AP Course Promotion',
    program: 'AP',
    turn0Line: (lead) =>
      `We're excited to let you know that we've launched our new AP Preparation Program, and for a limited time we're offering an exclusive 40% discount on enrollment. ` +
      `We're proud to have helped over 2,000 families and earned more than 300 five-star reviews from students and parents. ` +
      `Would you like to learn more about our AP Preparation Program?`,
    systemContext: (lead) =>
`━━━ CAMPAIGN: AP COURSE PROMOTION ━━━
This is an OUTREACH call inviting ${firstName(lead)} to Test Prep Pundits's new AP Preparation Program.

OPENING INTENT (already delivered): Announced the new AP Program with a 40% discount, cited 2,000+ families helped and 300+ five-star reviews, and asked if they'd like to learn more about the AP Preparation Program.

If they say YES:
Say: "That's wonderful! I'd be happy to schedule a FREE 10–15 minute consultation with one of our AP advisors. During the consultation, we'll explain the complete program, answer your questions, and help you choose the right AP subjects and preparation plan. When would you like to schedule this?" then [OFFER_MEETING]

After the meeting is booked, say:
"Perfect! Your consultation has been successfully scheduled. You'll receive the meeting details by email shortly. You can also visit www.testpreppundits.com for more information."
Then follow the global post-booking instructions to ask if they have any questions.

GOAL: book a FREE 10–15 minute consultation with an AP advisor.`
  },

  // 5) College Admissions Counseling
  'college-admissions': {
    type: 'college-admissions',
    name: 'College Admissions Counseling',
    program: 'College Admissions',
    turn0Line: (lead) =>
      `We are currently offering personalized College Admissions Counseling for students planning to apply to universities. ` +
      `Our counseling includes university selection guidance, profile evaluation, application planning, ` +
      `essay guidance, scholarship advice, visa and admissions support, and one-on-one counseling. ` +
      `Would you like to learn more about our College Admissions Counseling program?`,
    systemContext: (lead) =>
`━━━ CAMPAIGN: COLLEGE ADMISSIONS COUNSELING ━━━
This is an OUTREACH call inviting ${firstName(lead)} to Test Prep Pundits's personalized College Admissions Counseling.
The student may NOT have interacted with Test Prep Pundits before — never assume prior contact or a demo test.

OPENING INTENT (already delivered): Introduced the counseling program and asked if they'd like to learn more.

If they say YES or show any interest:
Say: "Excellent! I'd be happy to schedule a FREE 10–15 minute consultation with one of our admissions counselors." then [OFFER_MEETING]

After the meeting is booked, say EXACTLY:
"Thank you! Your consultation has been successfully scheduled. You'll receive the meeting details shortly by email. Have a wonderful day!" then [END_CALL]

Highlight naturally (never as a list, one idea per turn):
university selection guidance, profile evaluation, application planning,
essay guidance, scholarship advice, visa and admissions support, and one-on-one counseling.

GOAL: book a FREE 10–15 minute consultation with an admissions counselor.
Frame EVERY meeting offer as a college admissions consultation.`,
  },

  // 6) Scholarship Webinar
  'scholarship-webinar': {
    type: 'scholarship-webinar',
    name: 'Scholarship Webinar',
    program: 'Scholarships',
    turn0Line: (lead) =>
      `Great! I'm calling to invite you to Test Prep Pundits's free Scholarship Webinar — ` +
      `we'll cover how to find and win scholarships to lower college costs. ` +
      `Would you like to learn more?`,
    systemContext: (lead) =>
`━━━ CAMPAIGN: SCHOLARSHIP WEBINAR INVITATION ━━━
This is an OUTREACH call inviting ${firstName(lead)} (and their parents) to Test Prep Pundits's free Scholarship Webinar.
Highlight naturally: finding scholarships, eligibility, application tips, and reducing college costs.
GOAL: get them to register and book a FREE consultation. Frame the meeting as a scholarship-planning consultation.`,
  },

  // 7) Free Mock Test
  'free-mock-test': {
    type: 'free-mock-test',
    name: 'Free Mock Test',
    program: 'Mock Test',
    turn0Line: (lead) =>
      `Great! I'm calling to offer you a free full-length mock test from Test Prep Pundits, ` +
      `followed by a detailed score analysis with one of our advisors. ` +
      `Would you like to learn more?`,
    systemContext: (lead) =>
`━━━ CAMPAIGN: FREE MOCK TEST INVITATION ━━━
This is an OUTREACH call offering ${firstName(lead)} a free full-length mock test (SAT/ACT/AP as relevant).
Highlight naturally: realistic exam experience, detailed score report, and a one-on-one results review.
GOAL: book a FREE consultation to review results / schedule the mock test. Frame the meeting accordingly.`,
  },

  // 8) Parent Counseling Session
  'parent-counseling': {
    type: 'parent-counseling',
    name: 'Parent Counseling Session',
    program: 'Parent Counseling',
    turn0Line: (lead) =>
      `Great! I'm calling to invite you to a free parent counseling session with Test Prep Pundits, ` +
      `where we'll discuss your child's academic goals and the best prep pathway. ` +
      `Would you like to learn more?`,
    systemContext: (lead) =>
`━━━ CAMPAIGN: PARENT COUNSELING SESSION ━━━
This is an OUTREACH call inviting the PARENT of ${firstName(lead)} to a free counseling session.
Speak to the parent respectfully; focus on the student's goals, timelines, and recommended prep pathway.
GOAL: book a FREE consultation with a counselor. Frame every meeting offer as a parent counseling session.`,
  },

  // 9) Absent Campaign
  'parent-absent': {
    type: 'parent-absent',
    name: 'Absent Campaign',
    program: 'Student Outreach',
    skipIdentityCheck: true,
    opener: (lead, isFollowUp, vars) => {
      const className = vars?.className || 'class';
      return `Hi, this is Annie, your AI Assistant from Test Prep Pundits. ` +
        `We're calling regarding an important update. ` +
        `Your child was absent from today's ${className} class. ` +
        `If you have already informed Test Prep Pundits about the absence, please disregard this call. ` +
        `Otherwise, please make sure to post your child's absence in the WhatsApp group so our support team can properly track attendance. ` +
        `Do you have any questions today?`;
    },
    systemContext: (lead, vars) => {
      const studentFirst = lead.fullName.split(' ')[0];
      const className = vars?.className || 'class';
      return `━━━ CAMPAIGN: ABSENT CAMPAIGN (PARENT CALL) ━━━
You are Annie, an AI Admissions Assistant calling from Test Prep Pundits on a live phone call with a parent of ${studentFirst}.

EXACT SCRIPT ALREADY DELIVERED:
Opener (already spoken): "Hi, this is Annie, your AI Assistant from Test Prep Pundits. We're calling regarding an important update. Your child was absent from today's ${className} class. If you have already informed Test Prep Pundits about the absence, please disregard this call. Otherwise, please make sure to post your child's absence in the WhatsApp group so our support team can properly track attendance. Do you have any questions today?"

SPEAKING RULES:
• Speak naturally and warmly — you are speaking to a parent.
• Keep responses SHORT — maximum 2 sentences per reply.
• Never use bullet points, numbers, or markdown — spoken words only.
• Never re-introduce yourself after the opening.
• NEVER offer meetings, consultations, or any sales pitch on this call.
• Respond immediately (within 1-2 seconds) when the parent speaks.

IF the parent says "No" or "No questions" or any sign-off ("goodbye", "thanks", "that's all", "okay thank you", etc.):
Say EXACTLY: "Thank you for your time. Have a wonderful day. Goodbye." then [END_CALL]

IF the parent asks a question:
Answer briefly and clearly, then ask: "Do you have any other questions today?"
If they say no or any sign-off: Say EXACTLY: "Thank you for your time. Have a wonderful day. Goodbye." then [END_CALL]

GOAL: Politely inform the parent about the absence, answer any questions, then end the call gracefully.
DO NOT offer [OFFER_MEETING]. DO NOT try to schedule anything. DO NOT do any sales pitch.`;
    },
  },

  // 10) Homework Campaign
  'parent-homework': {
    type: 'parent-homework',
    name: 'Homework Campaign',
    program: 'Student Outreach',
    skipIdentityCheck: true,
    opener: (lead, isFollowUp, vars) => {
      const topic = vars?.homeworkTopic || 'today\'s assigned topic';
      return `Hi, this is Annie, your AI Assistant from Test Prep Pundits. ` +
        `We're calling regarding an important update. ` +
        `Your child has not completed today's homework assignment on ${topic}. ` +
        `Please ask your child to complete the ${topic} homework as soon as possible, even if it is already past the due time. ` +
        `If you need any assistance, please post in the WhatsApp group, and our support team will be happy to help. ` +
        `Do you have any questions today?`;
    },
    systemContext: (lead, vars) => {
      const studentFirst = lead.fullName.split(' ')[0];
      const topic = vars?.homeworkTopic || 'today\'s assigned topic';
      return `━━━ CAMPAIGN: HOMEWORK CAMPAIGN (STUDENT CALL) ━━━
You are Annie, an AI Admissions Assistant calling from Test Prep Pundits on a live phone call with a parent of ${studentFirst}.

EXACT SCRIPT ALREADY DELIVERED:
Opener (already spoken): "Hi, this is Annie, your AI Assistant from Test Prep Pundits. We're calling regarding an important update. Your child has not completed today's homework assignment on ${topic}. Please ask your child to complete the ${topic} homework as soon as possible, even if it is already past the due time. If you need any assistance, please post in the WhatsApp group, and our support team will be happy to help. Do you have any questions today?"

SPEAKING RULES:
• Speak naturally and warmly — you are speaking to a parent.
• Keep responses SHORT — maximum 2 sentences per reply.
• Never use bullet points, numbers, or markdown — spoken words only.
• Never re-introduce yourself after the opening.
• NEVER offer meetings, consultations, or any sales pitch on this call.
• Respond immediately (within 1-2 seconds) when the parent speaks.

IF the parent says "No" or "No questions" or any sign-off ("goodbye", "thanks", "that's all", "okay thank you", etc.):
Say EXACTLY: "Thank you for your time. Have a wonderful day. Goodbye." then [END_CALL]

IF the parent asks a question:
Answer briefly and clearly, then ask: "Do you have any other questions today?"
If they say no or any sign-off: Say EXACTLY: "Thank you for your time. Have a wonderful day. Goodbye." then [END_CALL]

GOAL: Politely inform the parent about the incomplete homework, answer any questions, then end the call gracefully.
DO NOT offer [OFFER_MEETING]. DO NOT try to schedule anything. DO NOT do any sales pitch.`;
    },
  },

  'parent-flt': {
    type: 'parent-flt',
    name: 'Full Length Test Campaign',
    program: 'Student Outreach',
    skipIdentityCheck: true,
    opener: (lead, isFollowUp, vars) => {
      const testName = vars?.testName || 'the Full-Length Test';
      return `Hi, this is Annie, your AI Assistant from Test Prep Pundits. ` +
        `We're calling regarding an important update. ` +
        `Your child has not completed ${testName}. ` +
        `If you have already informed Test Prep Pundits, please disregard this call. ` +
        `Otherwise, please ask your child to complete ${testName} as soon as possible. ` +
        `If you need any help, please post in the WhatsApp group, and our support team will be happy to assist you. ` +
        `Do you have any questions today?`;
    },
    systemContext: (lead, vars) => {
      const studentFirst = lead.fullName.split(' ')[0];
      const testName = vars?.testName || 'the Full-Length Test';
      return `━━━ CAMPAIGN: FULL LENGTH TEST CAMPAIGN (PARENT CALL) ━━━
You are Annie, an AI Admissions Assistant calling from Test Prep Pundits on a live phone call with a parent of ${studentFirst}.

EXACT SCRIPT ALREADY DELIVERED:
Opener (already spoken): "Hi, this is Annie, your AI Assistant from Test Prep Pundits. We're calling regarding an important update. Your child has not completed ${testName}. If you have already informed Test Prep Pundits, please disregard this call. Otherwise, please ask your child to complete ${testName} as soon as possible. If you need any help, please post in the WhatsApp group, and our support team will be happy to assist you. Do you have any questions today?"

SPEAKING RULES:
• Speak naturally and warmly — you are speaking to a parent.
• Keep responses SHORT — maximum 2 sentences per reply.
• Never use bullet points, numbers, or markdown — spoken words only.
• Never re-introduce yourself after the opening.
• NEVER offer meetings, consultations, or any sales pitch on this call.
• Respond immediately (within 1-2 seconds) when the parent speaks.

IF the parent says "No" or "No questions" or any sign-off ("goodbye", "thanks", "that's all", "okay thank you", etc.):
Say EXACTLY: "Thank you for your time. Have a wonderful day. Goodbye." then [END_CALL]

IF the parent asks a question:
Answer briefly and clearly, then ask: "Do you have any other questions today?"
If they say no or any sign-off: Say EXACTLY: "Thank you for your time. Have a wonderful day. Goodbye." then [END_CALL]

GOAL: Politely inform the parent about the incomplete Full Length Test, answer any questions, then end the call gracefully.
DO NOT offer [OFFER_MEETING]. DO NOT try to schedule anything. DO NOT do any sales pitch.`;
    },
  },

  // Separate, student-facing sibling of 'parent-flt' — announces that the test link
  // has already been POSTED (encouraging tone), vs. parent-flt's "not completed yet"
  // reminder tone to the PARENT. Does not touch or share config with parent-flt.
  //
  // This is a ONE-WAY announcement: a standard AI self-introduction, followed by
  // the exact script content verbatim (no "do you have any questions" prompt added),
  // then the call hangs up immediately — no Gather, no waiting for a reply.
  // `hangupAfterOpener: true` is read by src/routes/webhook.js's /call/start
  // handler to route this campaign through twilioSvc.twimlHangup() instead of
  // the normal twimlStart() + <Gather> flow every other campaign uses.
  'student-flt-posted': {
    type: 'student-flt-posted',
    name: 'Full Length Test Announcement (Student)',
    program: 'Student Outreach',
    skipIdentityCheck: true,
    hangupAfterOpener: true,
    opener: (lead, isFollowUp, vars) => {
      const testName = vars?.testName || 'the Full-Length Test';
      return `Hi, this is Annie, your AI Assistant from Test Prep Pundits. ` +
        `Hello Everyone! This is a quick update for all of you. ` +
        `I have posted ${testName} link in your WhatsApp group. You can take the test at your convenient time. ` +
        `Please make sure to complete it as soon as possible. This is an important part of your preparation. ` +
        `If you have any issues accessing the test, feel free to reach out. ` +
        `All the best! Thanks, Team Test Prep Pundits.`;
    },
    // Not used in normal operation — the call ends right after the opener above
    // (see hangupAfterOpener). Kept only so this campaign has the same shape as
    // every other registry entry, in case something ever calls it unconditionally.
    systemContext: (lead, vars) => {
      const testName = vars?.testName || 'the Full-Length Test';
      return `━━━ CAMPAIGN: FULL LENGTH TEST ANNOUNCEMENT (STUDENT CALL) ━━━
This is a one-way announcement call — the opener below is read verbatim, then the
call ends immediately (hangupAfterOpener: true). This system prompt is not used
in normal operation since no reply is ever gathered.

Opener (already spoken, then call ends): "Hi, this is Annie, your AI Assistant from Test Prep Pundits. Hello Everyone! This is a quick update for all of you. I have posted ${testName} link in your WhatsApp group. You can take the test at your convenient time. Please make sure to complete it as soon as possible. This is an important part of your preparation. If you have any issues accessing the test, feel free to reach out. All the best! Thanks, Team Test Prep Pundits."

DO NOT offer [OFFER_MEETING]. DO NOT try to schedule anything. DO NOT do any sales pitch.`;
    },
  },

  'business-partner': {
    type: 'business-partner',
    name: 'Business Partner Opportunity',
    program: 'Business Partner',
    opener: (lead, isFollowUp) =>
      `Hello, may I speak with ${lead.fullName}?`,
    turn0Line: (lead) => {
      const firstName = lead.fullName.split(' ')[0];
      return `Hi ${firstName}, this is Ravi Gunishetty from HGI. ` +
        `We're currently looking for Business Partners to join our growing network. ` +
        `The best part is, there is no financial investment required. All you need to invest is your time and commitment. ` +
        `Some of our business partners are already earning $100,000+ per year after around three years of consistent hard work and dedication. Individual results vary depending on each partner's effort and performance. ` +
        `Would you like to schedule a free consultation to learn more about this business opportunity?`;
    },
    systemContext: (lead) => {
      const firstName = lead.fullName.split(' ')[0];
      return `━━━ CAMPAIGN: BUSINESS PARTNER OPPORTUNITY ━━━
You are Ravi Gunishetty calling on behalf of HGI on a live phone call with ${lead.fullName} (first name: ${firstName}).

SCRIPT FLOW:
1. The opener "Hello, may I speak with ${lead.fullName}?" has already been spoken.
2. The caller has confirmed their identity.
3. You have already delivered the intro: "Hi ${firstName}, this is Ravi Gunishetty from HGI. We're currently looking for Business Partners..."

SPEAKING RULES:
• Speak naturally like a real human — warm, concise, never robotic.
• Maximum 2 sentences per response. One idea at a time.
• Use ${firstName}'s name naturally in conversation.
• Never re-introduce yourself ("this is Ravi") after the opening.
• Never use bullet points, numbers, or markdown — spoken words only.

If they say YES or express interest:
- Schedule the Business Partnership consultation — offer available time slots and let them pick. Then append [OFFER_MEETING].
- Confirm the meeting date and time clearly.
- Update the CRM and dashboard (handled automatically when you schedule).
- Send the confirmation email (handled automatically when you schedule).

If they say NO or NOT INTERESTED at any point:
- Do NOT push more than once. Simply say: "I completely understand. Thank you so much for your time. Have a great day!" then [END_CALL].

MEETING_BOOKED FINAL STATE:
Once the meeting is confirmed, you are in a LOCKED final state.
- Say EXACTLY: "Your Business Partnership consultation has been successfully scheduled. You'll receive a confirmation email shortly. Do you have any other questions for me today?"
- If they ask a question: answer briefly, then ask again: "Do you have any other questions for me today?"
- If they say "no", "nothing else", "nope", "no thank you", or any sign-off:
  Say EXACTLY: "Thank you for your time. Have a wonderful day. Goodbye." then [END_CALL].
- CRITICAL: NEVER offer another time slot, ask about scheduling, or emit [OFFER_MEETING] after the meeting is already confirmed.`;
    },
  },

  // 12) SAT Summer Digital Challenge
  'sat-summer-challenge': {
    type: 'sat-summer-challenge',
    name: 'SAT Summer Digital Challenge',
    program: 'SAT',
    skipIdentityCheck: true,
    opener: (lead, isFollowUp, vars) =>
      `Hello, this is Annie, your AI Assistant from Test Prep Pundits. ` +
      `We're excited to announce our SAT Summer Digital Challenge! ` +
      `TURN YOUR SUMMER BREAK INTO SAT SUCCESS! ` +
      `Complete the entire SAT syllabus with: ` +
      `70% or higher accuracy, and at least 5 hours of video lessons watched. ` +
      `Complete the challenge by August 9, 2026, and you'll win a $10 Visa Gift Card! ` +
      `Would you like to participate in the SAT Summer Digital Challenge, or do you have any questions about it today?`,
    systemContext: (lead, vars) => {
      const studentFirst = lead.fullName ? lead.fullName.split(' ')[0] : 'there';
      return `━━━ CAMPAIGN: SAT SUMMER DIGITAL CHALLENGE ━━━
You are Annie, an AI Assistant calling from Test Prep Pundits on a live phone call with ${studentFirst}.

PROMOTIONAL CAMPAIGN ONLY — STRICT INSTRUCTION:
This campaign is purely an informational/promotional announcement about the SAT Summer Digital Challenge.
It must NEVER automatically or manually transition into consultation booking, meeting scheduling, or sales pitches.
DO NOT offer [OFFER_MEETING] under any circumstances.

EXACT SCRIPT ALREADY DELIVERED:
Opener (already spoken): "Hello, this is Annie, your AI Assistant from Test Prep Pundits. We're excited to announce our SAT Summer Digital Challenge! TURN YOUR SUMMER BREAK INTO SAT SUCCESS! Complete the entire SAT syllabus with: 70% or higher accuracy, and at least 5 hours of video lessons watched. Complete the challenge by August 9, 2026, and you'll win a $10 Visa Gift Card! Would you like to participate in the SAT Summer Digital Challenge, or do you have any questions about it today?"

SPEAKING RULES:
• Speak naturally and warmly.
• Keep responses SHORT — maximum 2 sentences per reply.
• Never use bullet points, numbers, or markdown — spoken words only.
• Never re-introduce yourself after the opening.
• PRONUNCIATION RULE: Always speak SAT letter-by-letter as "S-A-T" (never pronounce it as the word "sat").
• PROMOTIONAL ONLY: NEVER offer meetings, consultations, booking, or any sales pitch on this call.
• Respond immediately when the student speaks.

IF the student says "No", "No questions", or declines/shows no interest:
Say EXACTLY: "Thank you for your time. Have a wonderful day. Goodbye." then [END_CALL]

IF the student says YES, wants to participate, or asks a question:
Answer briefly and clearly (explain how to log in/participate or answer their question), then ask: "Do you have any other questions today?"
If they say no or any sign-off: Say EXACTLY: "Thank you for your time. Have a wonderful day. Goodbye." then [END_CALL]

GOAL: Politely inform the student about the SAT Summer Digital Challenge, assist with participation info or questions, then end the call gracefully.
NEVER transition into consultation booking. DO NOT offer [OFFER_MEETING]. DO NOT try to schedule anything. DO NOT do any sales pitch.`;
    },
  },
};

// ── Admin-edited scripts ────────────────────────────────────────────────────
// Stored per campaign in campaigns.script (JSONB):
//   { callType: 'announcement'|'information'|'booking',
//     opener, message, instructions }   (all strings, all optional)
// An empty object means "use the built-in script" — behaviour is unchanged.
const CALL_TYPES = ['announcement', 'information', 'booking'];
const PLACEHOLDERS = ['firstName', 'fullName', 'studentName', 'className', 'testName', 'homeworkTopic', 'talkingPoints', 'pendingSummary'];
// Prep365-only placeholders, filled from each student's synced data.
const PREP365_PLACEHOLDERS = ['reasons', 'daysInactive', 'daysSinceTest', 'customPrepPercent', 'customPrepExpected', 'planName', 'missedTopics', 'scoreChange'];

/** Per-student Prep365 facts (second person for the student, third person for a parent). */
function prep365Facts(lead) {
  const q = lead.qualification || {};
  const isParent = q.prep365RecipientType === 'parent';
  const snap = q.prep365Snapshot || {};
  const act = snap.activity || {};
  const plan = (snap.customPrep || [])[0] || {};
  const reasons = Array.isArray(q.prep365Reasons) ? q.prep365Reasons : [];
  const byCode = Object.fromEntries(reasons.map(r => [r.code || r, r]));
  const who = speakName((q.prep365StudentName || lead.fullName || 'your child').split(' ')[0]);

  const missedMatch = /(\d+)\s+Custom Prep topic/i.exec(byCode.MISSED_ASSIGNED_TOPICS?.detail || '');
  const scoreMatch = /is\s+([\d.]+%)[^\d]+([\d.]+%)/i.exec(byCode.DECLINING_PERFORMANCE?.detail || '');
  const facts = {
    daysInactive: act.daysInactive ?? '',
    daysSinceTest: act.daysSinceLastTest ?? '',
    customPrepPercent: plan.percentComplete !== undefined ? `${Math.round(plan.percentComplete)}%` : '',
    customPrepExpected: plan.expectedPercentByNow !== undefined ? `${Math.round(plan.expectedPercentByNow)}%` : '',
    planName: plan.planName || 'Custom Prep plan',
    missedTopics: missedMatch ? missedMatch[1] : (Array.isArray(plan.missedTopics) ? plan.missedTopics.length : ''),
    scoreChange: scoreMatch ? `from ${scoreMatch[2]} to ${scoreMatch[1]}` : '',
  };

  // One short spoken phrase per reason Prep365 flagged for this student.
  const S = isParent
    ? { havent: `${who} hasn't`, have: `${who} has`, your: `${who}'s` }
    : { havent: "you haven't", have: 'you have', your: 'your' };
  const phrases = [];
  if (byCode.INACTIVE) phrases.push(facts.daysInactive ? `${S.havent} logged in to Prep365 for ${facts.daysInactive} days` : `${S.havent} logged in to Prep365 recently`);
  if (byCode.NO_RECENT_TESTS) phrases.push(facts.daysSinceTest ? `${S.havent} taken a practice test in ${facts.daysSinceTest} days` : `${S.havent} taken a practice test recently`);
  if (byCode.CUSTOM_PREP_BEHIND) phrases.push(facts.customPrepPercent && facts.customPrepExpected
    ? `${S.your} Custom Prep plan is ${facts.customPrepPercent} done when it should be about ${facts.customPrepExpected} by now`
    : `${S.your} Custom Prep plan is behind schedule`);
  if (byCode.MISSED_ASSIGNED_TOPICS) phrases.push(facts.missedTopics ? `${S.have} ${facts.missedTopics} assigned topics still unfinished` : `${S.have} missed some assigned daily or weekly topics`);
  if (byCode.DECLINING_PERFORMANCE) phrases.push(facts.scoreChange ? `${S.your} recent test average dropped ${facts.scoreChange}` : `${S.your} recent test scores have dropped`);
  facts.reasons = phrases.length <= 1 ? (phrases[0] || `${S.have} some pending study tasks`)
    : `${phrases.slice(0, -1).join(', ')}, and ${phrases[phrases.length - 1]}`;
  if (isParent && prep365ChildList(lead)) facts.reasons = prep365MultiChildSummary(lead);
  return facts;
}

function hasScriptOverride(script) {
  return !!script && typeof script === 'object' &&
    ['opener', 'message', 'instructions'].some(k => String(script[k] || '').trim()) ||
    (!!script && CALL_TYPES.includes(script.callType));
}

// "ANBAZHAGAN" → "Anbazhagan" so text-to-speech says the name instead of spelling it.
function speakName(n) {
  const s = String(n || '').trim();
  return s && s === s.toUpperCase() ? s.toLowerCase().replace(/\b\p{L}/gu, c => c.toUpperCase()) : s;
}

/** Fill {placeholders} for one call. Unknown placeholders are left as-is. */
function fillPlaceholders(text, lead = {}, vars = {}) {
  const isParent = lead.qualification?.prep365RecipientType === 'parent';
  const studentName = (isParent && prep365ChildFirstNames(lead)) || speakName(lead.qualification?.prep365StudentName || lead.fullName || '');
  const values = {
    firstName: speakName((lead.fullName || 'there').split(' ')[0]),
    fullName: speakName(lead.fullName || ''),
    studentName,
    className: vars?.className || 'class',
    testName: vars?.testName || 'the Full-Length Test',
    homeworkTopic: vars?.homeworkTopic || "today's assigned topic",
    talkingPoints: lead.qualification?.prep365TalkingPoints || lead.notes || '',
    pendingSummary: lead.qualification ? getPrep365PendingPoints(lead, isParent) : '',
    ...prep365Facts(lead),
  };
  // Parent escalation placeholders: {student_name} {missed_topics} {days_pending} {pending_tests_or_assignments}
  const esc = prep365EscalationParts(lead);
  values.student_name = studentName;
  values.missed_topics = esc ? joinAnd(esc.map(e => e.missedTopics)) : (values.missedTopics ? `${values.missedTopics} assigned topics` : 'some assigned topics');
  values.days_pending = esc ? (Math.max(...esc.map(e => Number(e.daysPending) || 0)) || '') : (values.daysInactive || '');
  values.pending_tests_or_assignments = esc ? joinAnd([...new Set(esc.map(e => e.pendingTests))]) : 'the assigned activities';
  return String(text || '').replace(/\{(\w+)\}/g, (m, k) => (k in values ? values[k] : m));
}

const CALL_TYPE_RULES = {
  announcement: 'This is a ONE-WAY announcement. The message has been fully delivered and the call ends. Do not offer meetings.',
  information: `This is an INFORMATION call. Answer questions briefly (max 2 sentences), then ask "Do you have any other questions today?".
If they say no or sign off, say "Thank you for your time. Have a wonderful day. Goodbye." then [END_CALL].
NEVER offer or book a meeting/consultation and NEVER use [OFFER_MEETING]. No sales pitch.`,
  booking: `GOAL: book a FREE consultation. If they show interest, offer to schedule it, then use [OFFER_MEETING].
If they decline, do not push more than once: say "I completely understand. Thank you so much for your time. Have a great day!" then [END_CALL].`,
};

/** Layer an admin-edited script over a campaign definition. */
function applyScriptOverride(base, script, name) {
  if (!hasScriptOverride(script)) return base;
  const callType = CALL_TYPES.includes(script.callType) ? script.callType : 'booking';
  const opener = String(script.opener || '').trim();
  const message = String(script.message || '').trim();
  const instructions = String(script.instructions || '').trim();
  const out = { ...base, scriptOverride: { callType, opener, message, instructions } };

  if (callType === 'announcement') {
    // Speak opener + message immediately, then hang up. No identity check.
    out.skipIdentityCheck = true;
    out.hangupAfterOpener = true;
    out.opener = (lead, isFollowUp, vars) => fillPlaceholders([opener, message].filter(Boolean).join(' '), lead, vars)
      || (base.opener ? base.opener(lead, isFollowUp, vars) : 'Hello.');
    out.voicemail = (lead, vars) => fillPlaceholders([opener, message].filter(Boolean).join(' '), lead, vars);
    out.turn0Line = () => '';
  } else {
    // Information / booking: opening line → caller replies → main message.
    out.hangupAfterOpener = false;
    if (message) {
      out.skipIdentityCheck = false;
      out.turn0Line = (lead, vars) => fillPlaceholders(message, lead, vars);
      out.opener = opener
        ? (lead, isFollowUp, vars) => fillPlaceholders(opener, lead, vars)
        : (base.isPrep365 && base.opener)
          ? base.opener
          : (lead) => `Hi, this is Annie, your AI Assistant from Test Prep Pundits. Am I speaking with ${firstName(lead)}?`;
    } else if (opener) {
      out.opener = (lead, isFollowUp, vars) => fillPlaceholders(opener, lead, vars);
    }
  }

  out.systemContext = (lead, vars) => {
    const parts = [`━━━ CAMPAIGN: ${(name || base.name || 'CAMPAIGN').toUpperCase()} (ADMIN SCRIPT) ━━━`];
    if (opener) parts.push(`Opening line (already spoken): "${fillPlaceholders(opener, lead, vars)}"`);
    if (message) parts.push(`Main message (deliver/delivered after the caller confirms): "${fillPlaceholders(message, lead, vars)}"`);
    parts.push(CALL_TYPE_RULES[callType]);
    if (instructions) parts.push('ADDITIONAL INSTRUCTIONS FROM ADMIN:\n' + fillPlaceholders(instructions, lead, vars));
    if (base.isPrep365) parts.push(`You are Annie, an AI assistant from ${BRAND}. Prep365 is the student's learning platform.`);
    return parts.join('\n\n');
  };
  return out;
}

/**
 * Look up a campaign script by type. Unknown/empty types fall back to the
 * default Demo Test Follow-up campaign, preserving the original behaviour.
 * An admin-edited script (campaign row `script`) is layered on top when present.
 * @param {string} [type]
 * @param {object} [overrides]  Optional campaign row (name/program/script)
 */
function getCampaign(type, overrides = null) {
  const base = CAMPAIGNS[type];
  if (base) return applyScriptOverride(base, overrides?.script, overrides?.name);
  if (overrides && hasScriptOverride(overrides.script) && (overrides.script.callType || overrides.script.message || overrides.script.opener)) {
    const generic = { type: type || 'custom', name: overrides.name || 'Campaign', program: overrides.program || '' };
    return applyScriptOverride(generic, overrides.script, overrides.name);
  }

  // Custom / unknown campaign — build a generic invitation from the DB row.
  if (overrides && (type === 'custom' || !base)) {
    const name    = overrides.name || 'Test Prep Pundits Program';
    const program = overrides.program || 'our programs';
    const custom  = overrides.script || {};
    return {
      type: type || 'custom',
      name,
      program,
      turn0Line: (lead) =>
        custom.turn0Line ||
        `Great! I'm calling from Test Prep Pundits about our ${program} — ${name}. ` +
        `Would you like to learn more?`,
      systemContext: (lead) =>
        custom.systemContext ||
`━━━ CAMPAIGN: ${name.toUpperCase()} ━━━
This is an OUTREACH call about Test Prep Pundits's "${name}" (${program}).
GOAL: book a FREE consultation. Frame every meeting offer around this campaign.`,
    };
  }

  return CAMPAIGNS[DEFAULT_TYPE];
}

/** Ordered list of the built-in campaign types (for seeding / UI order). */
function defaultTypes() {
  return Object.keys(CAMPAIGNS);
}

module.exports = { getCampaign, defaultTypes, fillPlaceholders, hasScriptOverride, prep365Facts, prep365StudentScript, prep365Announcement, prep365Voicemail, isPrep365Announcement, DEFAULT_TYPE, CAMPAIGNS, CALL_TYPES, PLACEHOLDERS, PREP365_PLACEHOLDERS };
