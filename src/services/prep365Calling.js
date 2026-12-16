/**
 * Prep365 Student Check-ins — this app's own calling workflow.
 *
 * Eligibility (decided here, NOT by Prep365's test mode / cooldown):
 *   callable  = has a valid phone (student first, else a parent) AND
 *               not opted out (Prep365 student/parent flags) AND
 *               not Do-Not-Contact (any lead with that phone marked do-not-call /
 *               do-not-contact, which includes opt-outs said during our own calls).
 * Prep365's callStatus is kept as `prep365CallStatus` for information only.
 *
 * Calls are placed ONLY by startCalls(), which the admin triggers from the
 * Check-ins page (row "Call" or "Call selected" + confirm). Calls run through the
 * shared bulkCallService queue (four-ring timeout, sequential, Stop, history).
 */
const supabase = require('../db/supabase');
const logger = require('../logger');
const Lead = require('../models/Lead');
const prep365Store = require('./prep365StudentStore');
const bulkCallService = require('./bulkCallService');
const { PREP365_CAMPAIGN_ID } = require('../utils/prep365');

const DNC_STATUSES = ['do-not-call', 'do-not-contact'];
const RUN_SOURCE = 'prep365-checkins';

const normalisePhone = bulkCallService.normalisePhone;
const hasValue = v => v !== undefined && v !== null && String(v).trim() !== '';

/** Phones of every lead marked Do-Not-Contact (normalised). */
async function getDncPhones() {
  const { data, error } = await supabase.from('leads').select('phone').in('status', DNC_STATUSES);
  if (error) throw new Error('Could not load Do-Not-Contact list: ' + error.message);
  return new Set((data || []).map(r => normalisePhone(r.phone)).filter(Boolean));
}

/**
 * App eligibility for one synced student.
 * @returns {{callable:boolean, blockedReason:string|null, blockedDetail:string, contact:object|null}}
 */
function evaluate(s, dncPhones) {
  const st = s.student || {};
  const p365 = s.prep365CallStatus || s.callStatus || {};
  const studentOptedOut = Boolean(st.optedOut) || p365.blockedReason === 'opted_out';

  const candidates = [];
  if (hasValue(st.phone)) candidates.push({ type: 'student', name: st.name || 'Student', raw: st.phone, optedOut: studentOptedOut });
  for (const p of (s.parents || [])) {
    if (hasValue(p.phone)) candidates.push({ type: 'parent', name: p.name || 'Parent', raw: p.phone, optedOut: Boolean(p.optedOut) });
  }

  if (!candidates.length) return { callable: false, blockedReason: 'no_phone', blockedDetail: 'No student or parent phone number in Prep365', contact: null };
  if (studentOptedOut) return { callable: false, blockedReason: 'opted_out', blockedDetail: 'Student opted out of calls', contact: null };

  const valid = candidates.map(c => ({ ...c, phone: normalisePhone(c.raw) })).filter(c => c.phone);
  if (!valid.length) return { callable: false, blockedReason: 'invalid_phone', blockedDetail: 'Phone number on file is not a valid number', contact: null };

  const usable = valid.filter(c => !c.optedOut);
  if (!usable.length) return { callable: false, blockedReason: 'opted_out', blockedDetail: 'All contacts opted out of calls', contact: null };

  const allowed = usable.filter(c => !dncPhones.has(c.phone));
  if (!allowed.length) return { callable: false, blockedReason: 'do_not_contact', blockedDetail: 'Number is on the Do-Not-Contact list', contact: null };

  const c = allowed[0]; // student's own phone first, otherwise the first parent
  return { callable: true, blockedReason: null, blockedDetail: '', contact: { type: c.type, name: c.name, phone: c.phone } };
}

/** Latest local call state per Prep365 student (from leads this app created). */
async function getLocalCallState() {
  const { data, error } = await supabase.from('leads')
    .select('id, status, last_call_at, call_attempts, qualification')
    .eq('source', 'Prep365');
  if (error) return new Map();
  const map = new Map();
  for (const l of data || []) {
    const sid = l.qualification?.prep365StudentId;
    if (!sid) continue;
    // Calls to a parent recipient (Parents view / automation) belong to the parent, not this student's row.
    if (String(l.qualification?.prep365RecipientKey || '').startsWith('p:')) continue;
    const attempts = Array.isArray(l.call_attempts) ? l.call_attempts : [];
    const last = attempts[attempts.length - 1] || null;
    const prev = map.get(sid);
    if (prev && Date.parse(prev.lastCallAt || 0) >= Date.parse(l.last_call_at || 0)) continue;
    map.set(sid, {
      leadId: l.id,
      leadStatus: l.status,
      lastCallAt: l.last_call_at,
      lastCall: last ? {
        status: last.status, at: last.startTime, durationSeconds: last.duration || last.durationSeconds || 0,
        summary: last.aiSummary || last.summary || '', callSid: last.callSid || null,
      } : null,
      totalCalls: attempts.length,
    });
  }
  return map;
}

/**
 * Overlay app eligibility + local call state on the synced list.
 * Callable students first (stable: keeps Prep365 priority order inside each group).
 */
async function decorateStudents(students) {
  const [dnc, local] = await Promise.all([getDncPhones().catch(e => { logger.warn('[Prep365] ' + e.message); return new Set(); }), getLocalCallState()]);
  const out = students.map((s, i) => {
    const prep365CallStatus = s.prep365CallStatus || s.callStatus || {};
    const elig = evaluate({ ...s, prep365CallStatus }, dnc);
    const loc = local.get((s.student || {}).id);
    const live = loc && ['queued', 'calling'].includes(loc.leadStatus) ? loc.leadStatus : null;
    return {
      ...s,
      _order: i,
      prep365CallStatus,
      callStatus: {
        callable: elig.callable,
        blockedReason: elig.blockedReason,
        blockedDetail: elig.blockedDetail,
        contact: elig.contact,
        phonesToCall: elig.contact ? [elig.contact] : [],
        liveStatus: live,                                   // queued / calling right now
        lastCall: (loc && loc.lastCall) || prep365CallStatus.lastCall || null,
        totalCalls: (loc ? loc.totalCalls : 0) + (prep365CallStatus.totalCalls || 0),
        prep365Cooldown: Boolean(prep365CallStatus.inCooldown) || prep365CallStatus.blockedReason === 'cooldown',
      },
    };
  });
  out.sort((a, b) => (Number(b.callStatus.callable) - Number(a.callStatus.callable)) || (a._order - b._order));
  out.forEach(s => delete s._order);
  return out;
}

async function getPrep365CampaignId() {
  try {
    const { data } = await supabase.from('campaigns').select('id').eq('type', 'prep365-retention').limit(1);
    if (data && data[0]?.id) return data[0].id;
  } catch (_) {}
  return PREP365_CAMPAIGN_ID;
}

/**
 * Latest call state per RECIPIENT key ('s:<id>' / 'p:<phone>'), from leads
 * created for Students/Parents-view calls and the automation.
 */
async function getRecipientCallState() {
  const { data, error } = await supabase.from('leads')
    .select('id, status, last_call_at, call_attempts, qualification')
    .eq('source', 'Prep365');
  if (error) return new Map();
  const map = new Map();
  for (const l of data || []) {
    const q = l.qualification || {};
    const key = q.prep365RecipientKey || (q.prep365StudentId && q.prep365RecipientType !== 'parent' ? 's:' + q.prep365StudentId : null);
    if (!key) continue;
    const prev = map.get(key);
    if (prev && Date.parse(prev.lastCallAt || 0) >= Date.parse(l.last_call_at || 0)) continue;
    const attempts = Array.isArray(l.call_attempts) ? l.call_attempts : [];
    const last = attempts[attempts.length - 1] || null;
    map.set(key, {
      leadId: l.id, leadStatus: l.status, lastCallAt: l.last_call_at,
      liveStatus: ['queued', 'calling'].includes(l.status) ? l.status : null,
      lastCall: last ? { status: last.status, at: last.startTime, durationSeconds: last.duration || last.durationSeconds || 0 } : null,
      totalCalls: attempts.length,
    });
  }
  return map;
}

/** Create or update the lead that represents this student's call. */
async function upsertCallLead(s, contact, campaignId, extraQual = {}) {
  const st = s.student || {};
  const qual = {
    prep365StudentId: st.id,
    prep365StudentName: st.name,
    prep365RecipientType: contact.type,
    prep365TalkingPoints: s.talkingPoints || '',
    prep365Reasons: s.reasons || [],
    prep365Snapshot: { activity: s.activity || {}, tests: s.tests || {}, customPrep: s.customPrep || [] },
    prep365Student: st,
    ...extraQual,
  };
  const notes = s.talkingPoints || (s.reasons || []).map(r => r.label || r.code).join('; ');

  // Reuse this student's Prep365 lead for the same number and recipient type, if any.
  const { data: rows } = await supabase.from('leads').select('id, qualification')
    .eq('source', 'Prep365').eq('phone', contact.phone);
  const existing = (rows || []).find(r => r.qualification?.prep365StudentId === st.id &&
    (r.qualification?.prep365RecipientType || 'student') === contact.type) || null;

  if (existing) {
    const lead = await Lead.findById(existing.id);
    lead.fullName = contact.name;
    lead.campaignId = campaignId;
    lead.notes = notes;
    lead.qualification = { ...(lead.qualification || {}), ...qual };
    await lead.save();
    return lead;
  }
  return Lead.create({
    fullName: contact.name,
    phone: contact.phone,
    email: contact.type === 'student' ? (st.email || '') : ((s.parents || []).find(p => normalisePhone(p.phone) === contact.phone)?.email || ''),
    grade: st.grade || '',
    source: 'Prep365',
    status: 'new',
    courseInterest: 'Prep365 Check-in',
    notes,
    campaignId,
    qualification: qual,
  });
}

/** Facts about one child for a parent call (only what the script needs). */
function childForCall(c) {
  const st = c.student || {};
  return {
    id: String(st.id || ''), name: st.name || 'your child',
    reasons: c.reasons || [], talkingPoints: c.talkingPoints || '',
    snapshot: { activity: c.activity || {}, tests: c.tests || {}, customPrep: c.customPrep || [] },
  };
}

/**
 * Lead for a Students/Parents recipient (see prep365Recipients).
 *  student → that student's own phone, their own pending work.
 *  parent  → the parent's phone; `kids` = the linked children who need attention
 *            (one combined call, never children without pending work).
 */
async function upsertRecipientLead(rec, kids, campaignId, extraQual = {}) {
  if (!rec.phone) throw new Error('No valid phone number');
  if (rec.type === 'student') {
    return upsertCallLead(rec.children[0], { type: 'student', name: rec.name, phone: rec.phone }, campaignId,
      { prep365RecipientKey: rec.key, ...extraQual });
  }
  if (!kids || !kids.length) throw new Error('No linked student needs attention');
  // Two Prep365 records with the same name under one parent are almost always the
  // same child with duplicate accounts: speak about them once (reasons merged).
  const children = [];
  for (const c of kids.map(childForCall)) {
    const same = children.find(x => x.name.trim().toLowerCase() === c.name.trim().toLowerCase());
    if (!same) { children.push({ ...c, ids: [c.id] }); continue; }
    same.ids.push(c.id);
    const codes = new Set(same.reasons.map(r => r.code || r));
    same.reasons = [...same.reasons, ...c.reasons.filter(r => !codes.has(r.code || r))];
    if (!(same.snapshot.customPrep || []).length && (c.snapshot.customPrep || []).length) same.snapshot = c.snapshot;
    same.talkingPoints = same.talkingPoints || c.talkingPoints;
  }
  // Parent escalation: per-child facts (what is still incomplete, for how long, tests, Custom Prep).
  const escFacts = extraQual?.prep365Escalation?.children || [];
  for (const c of children) c.escalation = escFacts.find(f => c.ids.includes(String(f.studentId))) || null;
  const first = children[0];
  const qual = {
    prep365RecipientType: 'parent',
    prep365RecipientKey: rec.key,
    prep365ParentId: rec.id || null,
    prep365ParentName: rec.name,
    prep365StudentId: first.id,
    prep365StudentIds: kids.map(k => String(k.student?.id || '')),
    prep365StudentName: first.name,
    prep365Children: children,
    prep365TalkingPoints: children.map(c => c.talkingPoints).filter(Boolean).join(' '),
    prep365Reasons: children.length === 1 ? first.reasons : [],
    prep365Snapshot: children.length === 1 ? first.snapshot : {},
    prep365Student: null,
    ...extraQual,
  };
  const notes = qual.prep365TalkingPoints || children.map(c => `${c.name}: ${(c.reasons || []).map(r => r.label || r.code || r).join('; ')}`).join(' | ');

  const { data: rows } = await supabase.from('leads').select('id, qualification')
    .eq('source', 'Prep365').eq('phone', rec.phone);
  const existing = (rows || []).find(r => r.qualification?.prep365RecipientKey === rec.key) || null;
  if (existing) {
    const lead = await Lead.findById(existing.id);
    lead.fullName = rec.name;
    lead.campaignId = campaignId;
    lead.notes = notes;
    lead.qualification = { ...(lead.qualification || {}), ...qual };
    await lead.save();
    return lead;
  }
  return Lead.create({
    fullName: rec.name, phone: rec.phone, email: rec.email || '', grade: '',
    source: 'Prep365', status: 'new', courseInterest: 'Prep365 Check-in (parent)',
    notes, campaignId, qualification: qual,
  });
}

/**
 * Manual calls from the Students or Parents view: exactly the selected
 * recipients, each on its own phone number (a student is never swapped for a
 * parent or the other way round).
 */
async function startRecipientCalls({ recipientKeys, campaignId, user, dryRun }) {
  const keys = [...new Set((recipientKeys || []).map(String))];
  if (!keys.length) throw new Error('Select at least one recipient');
  const { buildRecipients, childrenNeedingAttention, codesOf } = require('./prep365Recipients');
  const store = await prep365Store.getStudents();
  const [dnc, live] = await Promise.all([getDncPhones(), getRecipientCallState()]);
  const { byKey } = buildRecipients(store.students || [], dnc);

  const skipped = [], toCall = [], seenPhones = new Set();
  for (const key of keys) {
    const rec = byKey.get(key);
    if (!rec) { skipped.push({ key, name: '', reason: 'Not in the synced list (sync again)' }); continue; }
    if (!rec.callable) { skipped.push({ key, name: rec.name, reason: rec.blockedDetail }); continue; }
    const ls = live.get(key)?.liveStatus;
    if (ls) { skipped.push({ key, name: rec.name, reason: `Already ${ls}` }); continue; }
    if (seenPhones.has(rec.phone)) { skipped.push({ key, name: rec.name, reason: 'Same number already in this batch' }); continue; }
    // Parents: only children with pending work are discussed; with none there is nothing to say.
    const kids = rec.type === 'parent' ? childrenNeedingAttention(rec, null) : rec.children;
    if (rec.type === 'parent' && !kids.length) { skipped.push({ key, name: rec.name, reason: 'No linked student needs attention' }); continue; }
    seenPhones.add(rec.phone);
    toCall.push({ rec, kids });
  }

  const finalCampaignId = campaignId || await getPrep365CampaignId();
  const plan = toCall.map(({ rec, kids }) => ({
    key: rec.key, type: rec.type, name: rec.name,
    children: rec.type === 'parent' ? kids.map(k => k.student?.name || 'Student') : [],
    reasons: [...new Set(kids.flatMap(k => codesOf(k)))],
  }));
  logger.info(`[Prep365] Manual recipient call by ${user || 'unknown'}: selected=${keys.length} toCall=${toCall.length} skipped=${skipped.length} dryRun=${Boolean(dryRun)}`);
  if (dryRun || !toCall.length) return { dryRun: Boolean(dryRun), queued: 0, plan, skipped, campaignId: finalCampaignId };

  const automation = require('./prep365Automation');
  const leadIds = [];
  const ledgerByLead = new Map();
  for (const { rec, kids } of toCall) {
    try {
      // Every call gets a call-history record (synced to Prep365), manual ones too.
      const ledgerId = await automation.recordManualCall({ rec, kids, campaignId: finalCampaignId, user }).catch(() => null);
      const lead = await upsertRecipientLead(rec, kids, finalCampaignId, {
        prep365Automation: ledgerId ? { mode: 'manual', ledgerId } : null, prep365Escalation: null, prep365Focus: null,
      });
      const leadId = String(lead._id || lead.id);
      leadIds.push(leadId);
      if (ledgerId) { ledgerByLead.set(leadId, ledgerId); await automation.attachLead(ledgerId, leadId); }
    } catch (err) {
      skipped.push({ key: rec.key, name: rec.name, reason: 'Could not prepare call: ' + err.message });
    }
  }
  if (!leadIds.length) return { dryRun: false, queued: 0, plan, skipped, campaignId: finalCampaignId };
  const run = await bulkCallService.enqueue({
    leadIds, campaignId: finalCampaignId, counselor: user || 'admin',
    label: `Prep365 ${toCall.every(t => t.rec.type === 'parent') ? 'Parents' : toCall.every(t => t.rec.type === 'student') ? 'Students' : 'Check-ins'} (${leadIds.length})`,
    source: RUN_SOURCE,
  });
  for (const d of run.skippedDetails || []) {
    skipped.push({ key: null, name: d.name, reason: d.reason });
    if (d.leadId && ledgerByLead.has(String(d.leadId))) await automation.cancelManual(ledgerByLead.get(String(d.leadId)), d.reason || 'queue skipped');
  }
  return { dryRun: false, queued: run.queued, runId: run.runId, run, plan, skipped, campaignId: finalCampaignId };
}

/**
 * Start calls for the students the admin selected.
 * @returns plan (dry run) or the bulk run summary, plus per-student skipped reasons.
 */
async function startCalls({ studentIds, campaignId, user, dryRun }) {
  const ids = [...new Set((studentIds || []).map(String))];
  if (!ids.length) throw new Error('Select at least one student');

  const store = await prep365Store.getStudents();
  const byId = new Map((store.students || []).map(s => [String((s.student || {}).id), s]));
  const decorated = await decorateStudents(ids.map(id => byId.get(id)).filter(Boolean));
  const decoratedById = new Map(decorated.map(s => [String(s.student.id), s]));

  const skipped = [];
  const toCall = [];
  const seenPhones = new Set();
  for (const id of ids) {
    const s = decoratedById.get(id);
    if (!s) { skipped.push({ studentId: id, name: '', reason: 'Not in the synced list (sync again)' }); continue; }
    const cs = s.callStatus;
    if (!cs.callable) { skipped.push({ studentId: id, name: s.student.name, reason: cs.blockedDetail }); continue; }
    if (cs.liveStatus) { skipped.push({ studentId: id, name: s.student.name, reason: `Already ${cs.liveStatus}` }); continue; }
    if (seenPhones.has(cs.contact.phone)) { skipped.push({ studentId: id, name: s.student.name, reason: 'Same number already in this batch (sibling)' }); continue; }
    seenPhones.add(cs.contact.phone);
    toCall.push(s);
  }

  const finalCampaignId = campaignId || await getPrep365CampaignId();
  const plan = toCall.map(s => ({ studentId: s.student.id, name: s.student.name, contactType: s.callStatus.contact.type, contactName: s.callStatus.contact.name }));

  logger.info(`[Prep365] Manual call requested by ${user || 'unknown'}: selected=${ids.length} toCall=${toCall.length} skipped=${skipped.length} dryRun=${Boolean(dryRun)}`);

  if (dryRun || !toCall.length) {
    return { dryRun: Boolean(dryRun), queued: 0, plan, skipped, campaignId: finalCampaignId };
  }

  const automation = require('./prep365Automation');
  const leadIds = [];
  const ledgerByLead = new Map();
  for (const s of toCall) {
    try {
      const c = s.callStatus.contact;
      const rec = { key: c.type === 'student' ? 's:' + s.student.id : 'p:' + c.phone, type: c.type, id: null, name: c.name, phone: c.phone };
      const ledgerId = await automation.recordManualCall({ rec, kids: [s], campaignId: finalCampaignId, user }).catch(() => null);
      const lead = await upsertCallLead(s, c, finalCampaignId, {
        prep365RecipientKey: rec.key, prep365Automation: ledgerId ? { mode: 'manual', ledgerId } : null, prep365Escalation: null, prep365Focus: null,
      });
      const leadId = String(lead._id || lead.id);
      leadIds.push(leadId);
      if (ledgerId) { ledgerByLead.set(leadId, ledgerId); await automation.attachLead(ledgerId, leadId); }
    } catch (err) {
      skipped.push({ studentId: s.student.id, name: s.student.name, reason: 'Could not prepare call: ' + err.message });
    }
  }
  if (!leadIds.length) return { dryRun: false, queued: 0, plan, skipped, campaignId: finalCampaignId };

  const run = await bulkCallService.enqueue({
    leadIds,
    campaignId: finalCampaignId,
    counselor: user || 'admin',
    label: `Prep365 Check-ins (${leadIds.length})`,
    source: RUN_SOURCE,
  });
  for (const d of run.skippedDetails || []) {
    skipped.push({ studentId: null, name: d.name, reason: d.reason });
    if (d.leadId && ledgerByLead.has(String(d.leadId))) await automation.cancelManual(ledgerByLead.get(String(d.leadId)), d.reason || 'queue skipped');
  }
  return { dryRun: false, queued: run.queued, runId: run.runId, run, plan, skipped, campaignId: finalCampaignId };
}

module.exports = {
  evaluate, decorateStudents, startCalls, startRecipientCalls, getDncPhones, upsertCallLead, upsertRecipientLead,
  getRecipientCallState, getPrep365CampaignId, RUN_SOURCE,
};
