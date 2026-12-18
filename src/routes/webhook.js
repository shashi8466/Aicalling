/**
 * Twilio Webhook Routes
 * ─────────────────────────────────────────────────────────
 * POST /webhook/call/start      – called when call connects
 * POST /webhook/call/respond    – every conversation turn
 * POST /webhook/call/slots      – offer available meeting slots
 * POST /webhook/call/book       – confirm slot choice & book
 * POST /webhook/call/status     – call lifecycle events
 * POST /webhook/call/recording  – recording ready
 */
const express        = require('express');
const router         = express.Router();
const OpenAI         = require('openai');
const Lead           = require('../models/Lead');
const CallbackRequest = require('../models/CallbackRequest');
const twilioSvc      = require('../services/twilioService');
const aiSvc          = require('../services/aiService');
const { detectMeetingFromTranscript } = aiSvc;
const calendarSvc    = require('../services/calendarService');
const livekitSvc     = require('../services/livekitService');
const emailSvc       = require('../services/emailService');
const sheetsSvc      = require('../services/sheetsService');
const { scoreLead, detectSentiment } = require('../services/leadScoring');
const campaignSvc    = require('../services/campaignService');
const campaignReg    = require('../campaigns/registry');
const twilioService = require('../services/twilioService');
const billingSvc     = require('../services/billingService');
const logger         = require('../logger');
const poller         = require('../jobs/emailCallbackPoller');
const cfg            = require('../config');

// In-memory conversation store  { leadId → { history, slots } }
const sessions = new Map();

// ── Parent Campaign Email Automation ──────────────────────────────────────────
// The 3 parent-notification campaigns always send a summary email to the parent
// after the call, whatever the outcome (answered / no-answer / busy / voicemail /
// failed / canceled).
const PARENT_CAMPAIGN_TYPES = ['parent-absent', 'parent-homework', 'parent-flt', 'sat-summer-challenge', 'custom-script'];
// Dedup guard so exactly one parent email is sent per call (keyed by CallSid).
const _parentEmailSent = new Set();
// messageId → { leadId, at } — correlates Brevo open/click events back to a lead.
const _emailMsgIndex = new Map();
function _recordEmailMessage(messageId, leadId) {
  if (!messageId) return;
  _emailMsgIndex.set(String(messageId), { leadId, at: Date.now() });
  if (_emailMsgIndex.size > 5000) {
    const oldest = [..._emailMsgIndex.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 1000);
    for (const [k] of oldest) _emailMsgIndex.delete(k);
  }
}

// Resolve a campaign TYPE from the call's campaignId (query param) or the lead.
async function _resolveCampaignType(campaignId, lead) {
  try {
    const cid = campaignId || (lead && lead.campaignId) || null;
    if (!cid) return null;
    const row = await campaignSvc.getById(cid);
    return row ? row.type : null;
  } catch (_) { return null; }
}

/**
 * Send the parent summary email exactly once per call and log the result to the
 * CRM (lead.emailsSent + the matching call attempt). Safe to call from every
 * terminal outcome — dedups on CallSid.
 */
async function _sendParentCampaignEmailOnce(lead, campaignType, outcome, callSid) {
  try {
    if (!lead || !PARENT_CAMPAIGN_TYPES.includes(campaignType)) return;
    const key = callSid || String(lead._id);
    if (_parentEmailSent.has(key)) return;
    _parentEmailSent.add(key); // reserve synchronously to prevent a double send

    const answered = outcome === 'completed';
    const result = await emailSvc.sendParentCampaignEmail(lead, { campaignType, answered });

    // Persist delivery status to the CRM (reload fresh to avoid stale overwrite).
    const fresh = (await Lead.findById(lead._id)) || lead;
    const campaignName = campaignReg.getCampaign(campaignType)?.name || campaignType;
    const sentAt = new Date().toISOString();
    fresh.emailsSent = fresh.emailsSent || [];
    fresh.emailsSent.push({
      type:        'parent-campaign',
      campaign:    campaignName,
      campaignType,
      outcome,
      callSid:     callSid || null,
      to:          result.to || fresh.parentEmail || fresh.email || '',
      sentAt,
      status:      result.ok ? 'sent' : 'failed',
      messageId:   result.messageId || null,
      openStatus:  false,
      clickStatus: false,
      ...(result.ok ? {} : { error: result.error }),
    });
    const attempt = (fresh.callAttempts || []).find(a => a.callSid === callSid);
    if (attempt) {
      attempt.campaign       = campaignName;
      attempt.emailStatus    = result.ok ? 'sent' : 'failed';
      attempt.emailSentAt    = sentAt;
      attempt.emailMessageId = result.messageId || null;
    }
    await fresh.save();

    if (result.ok && result.messageId) _recordEmailMessage(result.messageId, fresh._id);

    // Activity feed / live dashboards
    try {
      const crm = require('./crm');
      if (crm.broadcastUpdate) crm.broadcastUpdate('parent-email-sent',
        { leadId: fresh._id, campaign: campaignName, outcome, status: result.ok ? 'sent' : 'failed' });
    } catch (_) {}

    logger.info(`Parent email [${campaignType}/${outcome}] → ${result.to || 'n/a'}: ` +
      (result.ok ? `sent (${result.messageId})` : `FAILED ${result.error}`));
  } catch (e) {
    logger.error('_sendParentCampaignEmailOnce error', { msg: e.message });
  }
}

/**
 * After a non-parent call where the student actually spoke and no meeting was
 * booked: send the enrollment follow-up email now and queue the rest of the
 * follow-up sequence (its day-1 email is skipped — this one replaces it).
 * At most one post-call email per lead per 24h, so repeat calls don't spam.
 */
const _postCallSent = new Set();
async function _sendPostCallFollowUp(lead, callSid) {
  const key = callSid || String(lead._id);
  if (_postCallSent.has(key)) return;
  _postCallSent.add(key);

  const fresh = (await Lead.findById(lead._id)) || lead;
  // Prep365 students are paying customers — never send admissions sales emails or follow-ups
  if (fresh.source === 'Prep365' || fresh.campaignId === '4b6bb650-e951-4607-9624-02485f9f9d1c' || fresh.qualification?.prep365OutreachId) {
    logger.info(`Post-call admissions follow-up skipped for Prep365 student ${fresh.fullName}`);
    return;
  }
  if (['meeting-scheduled', 'enrolled', 'do-not-call', 'lost'].includes(fresh.status)) return;
  if (!fresh.email) return;

  const dayAgo = Date.now() - 24 * 3600 * 1000;
  const recent = (fresh.emailsSent || []).some(e =>
    e.type === 'post-call-followup' && e.status === 'sent' && Date.parse(e.sentAt) > dayAgo);
  if (recent) {
    logger.info(`Post-call follow-up skipped for ${fresh.fullName} — already sent in the last 24h`);
    return;
  }

  const result = await emailSvc.sendEnrollmentFollowup(fresh);
  fresh.emailsSent = fresh.emailsSent || [];
  fresh.emailsSent.push({
    type:      'post-call-followup',
    callSid:   callSid || null,
    to:        fresh.email,
    sentAt:    new Date().toISOString(),
    status:    result.ok ? 'sent' : 'failed',
    messageId: result.messageId || null,
    ...(result.ok ? {} : { error: result.error }),
  });
  await fresh.save();
  if (result.ok && result.messageId) _recordEmailMessage(result.messageId, fresh._id);

  const { scheduleFollowUps } = require('./crm');
  const queued = await scheduleFollowUps(fresh._id, { skip: ['email-day1'] });
  logger.info(`Post-call follow-up for ${fresh.fullName}: email ${result.ok ? 'sent' : 'FAILED ' + result.error}, ${queued.length} follow-ups queued`);
}

/**
 * Deterministically checks whether the caller's first reply confirms their identity.
 * Matches all accepted confirmation phrases regardless of case or minor punctuation.
 * @param {string} lowSpeech  - caller speech already lowercased
 * @param {string} firstName  - student's first name already lowercased
 * @returns {boolean}
 */
function isIdentityConfirmed(lowSpeech, firstName) {
  const s = lowSpeech.trim();

  // 1. Pure generic affirmations (exact or with light punctuation)
  if (/^(yes|yeah|yep|yup|correct|speaking|sure|absolutely|of course|that'?s? me|that is me|i am|it is|it'?s me|hello|hi|hey)[\.!,]?$/.test(s)) return true;

  // 2. Affirmation word at the start followed by anything
  if (/^(yes|yeah|yep|yup|sure|absolutely|of course|hello|hi|hey)\b/.test(s)) return true;

  // 3. Caller says ONLY their first name (very common: caller just says "Kumar")
  if (s === firstName || s === firstName + '.') return true;

  // 4. "I am" followed optionally by their name or nothing else significant
  if (/^i am\b/.test(s)) return true;

  // 5. "This is <name>" / "It's <name>" / "<name> speaking" patterns
  const namePatterns = [
    `yes i'?m ${firstName}`,
    `i am ${firstName}`,
    `this is ${firstName}`,
    `you'?re speaking with ${firstName}`,
    `you are speaking with ${firstName}`,
    `${firstName} speaking`,
    `${firstName} here`,
    `speaking with ${firstName}`,
    `it'?s ${firstName}`,
    `it is ${firstName}`,
  ];
  return namePatterns.some(p => s.includes(p));
}

/**
 * Detects program intent from caller speech.
 * Returns the detected program or null if not recognized.
 */
function detectProgramIntent(lowSpeech) {
  const s = lowSpeech.trim();
  // Match SAT, ACT, AP, College Admissions in any case/form
  if (/\bsat\b/.test(s)) return 'SAT';
  if (/\bact\b/.test(s)) return 'ACT';
  if (/\bap\b/.test(s)) return 'AP';
  if (/\b(college|admissions)\b/.test(s)) return 'College Admissions';
  return null;
}

// ── Helper to build the per-turn respond URL ──────────────────────────────────
function respondUrl(baseUrl, leadId) {
  // Use a relative path so Twilio automatically resolves it against the current hostname
  return `/webhook/call/respond?leadId=${leadId}`;
}
function slotsUrl(baseUrl, leadId) {
  return `/webhook/call/slots?leadId=${leadId}`;
}
function bookUrl(baseUrl, leadId) {
  return `/webhook/call/book?leadId=${leadId}`;
}

// ── STEP 1 – Call connects → speak immediately ────────────────────────────────
// With asyncAmd, this webhook fires the moment a human (or machine) answers.
// We don't wait for AMD — we start speaking right away.
// Machine detection result arrives separately at /webhook/call/amd.
router.post('/call/start', async (req, res) => {
  const { leadId } = req.query;
  res.type('text/xml');

  try {
    const lead = await Lead.findById(leadId);
    if (!lead) return res.send(twilioSvc.twimlHangup());

    const isFollowUp = req.query.followUp === '1';

    // ── Campaign resolution — 3-tier priority ──────────────────────────────────
    // 1. Query param set by dashboard when placing the call (works without DB)
    // 2. Lead's stored campaignId → DB lookup (works after SQL schema is applied)
    // 3. Registry default (Demo Test Follow-up) — always safe
    let campaignType = campaignReg.DEFAULT_TYPE;
    let campaignRow = null;
    let campaign = null;
    
    const qCampaignId = req.query.campaignId || null;
    if (qCampaignId) {
      // Check if it's a known built-in registry type (e.g. 'parent-homework', 'parent-absent', 'parent-flt')
      // These are NOT DB UUIDs — resolve directly from the registry.
      if (campaignReg.CAMPAIGNS[qCampaignId]) {
        campaignType = qCampaignId;
        // Load the built-in campaign's row so an admin-edited script applies.
        campaignRow = await campaignSvc.getDefaultByType(qCampaignId);
      } else {
        // Treat as a DB UUID — look up in campaigns table
        campaignRow = await campaignSvc.getById(qCampaignId);
        if (campaignRow) campaignType = campaignRow.type;
      }
    } else if (lead.campaignId) {
      campaignRow = await campaignSvc.getById(lead.campaignId);
      if (campaignRow) campaignType = campaignRow.type;
    }

    campaign = campaignReg.getCampaign(campaignType, campaignRow);
    logger.info(`Campaign resolved: ${campaignType} for lead ${lead.fullName}`);
    
    const lastAttempt = lead.callAttempts && lead.callAttempts.length > 0 ? lead.callAttempts[lead.callAttempts.length - 1] : null;
    const dbCampaignVars = lastAttempt && lastAttempt.campaignVars ? lastAttempt.campaignVars : {};

    const campaignVars = {
      ...dbCampaignVars,
      homeworkTopic: req.query.homeworkTopic,
      testName: req.query.testName,
      className: req.query.className,
      customScript: req.query.customScript || dbCampaignVars.customScript
    };

    const sessionObj = {
      history: [],
      turnCount: campaign.skipIdentityCheck ? 1 : 0,
      silenceCount: 0,
      isFollowUp,
      campaignType,
      campaign,
      campaignVars
    };
    sessions.set(leadId, sessionObj);

    // Asynchronously fetch available slots so the AI has them for scheduling.
    calendarSvc.getAvailableSlots(4, 30, 10).then(slots => {
      const activeSession = sessions.get(leadId);
      if (activeSession) {
        activeSession.slots = slots;
        sessions.set(leadId, activeSession);
      }
    }).catch(err => logger.error('Failed to pre-fetch slots', err));

    const studentFirst = lead.fullName.split(' ')[0];
    
    // Check if the campaign has a custom opener defined
    let opener = '';
    if (campaign.opener) {
      opener = campaign.opener(lead, isFollowUp, campaignVars);
    } else {
      opener = isFollowUp
        ? `Hi, this is Annie, your AI Assistant from Test Prep Pundits. May I please speak with ${studentFirst} or their parent?`
        : `Hi, this is Annie, your AI Assistant from Test Prep Pundits. Am I speaking with ${studentFirst}?`;
    }

    // ── Record opener in history so it appears in transcript ──────────────────
    sessionObj.history.push({ role: 'assistant', content: opener });
    sessions.set(leadId, sessionObj);

    // One-way announcement campaigns (e.g. 'student-flt-posted', custom scripts
    // without a question) speak the opener verbatim and hang up immediately —
    // no <Gather>, no waiting for a reply.
    const hangupAfterOpener = typeof campaign.hangupAfterOpener === 'function'
      ? campaign.hangupAfterOpener(campaignVars, lead)
      : campaign.hangupAfterOpener;
    if (hangupAfterOpener) {
      logger.info(`[CALL] One-way script for ${lead.fullName} — hanging up after opener`);
      sessions.delete(leadId);
      res.send(twilioSvc.twimlHangup(opener));
      return;
    }

    res.send(twilioSvc.twimlStart(opener, respondUrl(cfg.server.baseUrl, leadId)));
  } catch (err) {
    logger.error('webhook/start error', { msg: err.message });
    res.send(twilioSvc.twimlHangup());
  }
});


// ── ASYNC AMD CALLBACK – fires after machine detection completes ───────────────
// If it's a machine, hang up the live call and leave voicemail via a separate call.
router.post('/call/amd', async (req, res) => {
  res.sendStatus(200);
  const { leadId } = req.query;
  const { AnsweredBy, CallSid } = req.body;

  if (!AnsweredBy || !AnsweredBy.startsWith('machine')) return; // human — nothing to do

  try {
    const lead = await Lead.findById(leadId);
    if (!lead) return;

    logger.info(`AMD detected machine for ${lead.fullName} — hanging up live call`);

    // Hang up the in-progress call
    await require('../services/twilioService')._client()
      .calls(CallSid)
      .update({ status: 'completed' })
      .catch(() => {});

    await _markAttempt(lead, CallSid, 'voicemail');

    // Email: parent campaigns get the parent summary email; everyone else gets
    // the standard no-answer email.
    const campaignType = await _resolveCampaignType(req.query.campaignId, lead);
    if (PARENT_CAMPAIGN_TYPES.includes(campaignType)) {
      await _sendParentCampaignEmailOnce(lead, campaignType, 'voicemail', CallSid);
    } else {
      await emailSvc.sendNoAnswer(lead).catch(() => {});
    }

    // Capture Twilio billing for this (machine-answered) call.
    billingSvc.captureFromCall(CallSid, { lead, callStatus: 'voicemail' }).catch(() => {});
  } catch (err) {
    logger.error('AMD callback error', { msg: err.message });
  }
});

// ── STEP 2 – Conversation loop ─────────────────────────────────────────────────
router.post('/call/respond', async (req, res) => {
  const { leadId, noSpeech } = req.query;
  const speech = (req.body.SpeechResult || '').trim();
  res.type('text/xml');

  try {
    const lead    = await Lead.findById(leadId);
    if (!lead) return res.send(twilioSvc.twimlHangup());

    const session = sessions.get(leadId) || { history: [], turnCount: 0 };
    // The campaign chosen when the call was placed decides the script. Only when
    // no specific campaign was resolved do Prep365 students fall back to the
    // Prep365 check-in conversation.
    const explicitCampaign = session.campaignType && session.campaignType !== campaignReg.DEFAULT_TYPE;
    const isPrep365 = explicitCampaign
      ? (session.campaignType === 'prep365-retention' || session.campaign?.type === 'prep365-retention' || !!session.campaign?.isPrep365)
      : (lead.source === 'Prep365' || !!lead.qualification?.prep365OutreachId);

    // No speech detected — rephrase, then push to meeting slots. NEVER hang up on silence alone.
    if (!speech || noSpeech) {
      session.silenceCount = (session.silenceCount || 0) + 1;
      sessions.set(leadId, session);

      // Prep365 check-in calls: repeat once on silence, then close politely and hang up (under 60s)
      if (isPrep365) {
        if (session.silenceCount === 1) {
          const q = session.turnCount > 0 ? campaignReg.prep365StudentScript(lead)?.question : '';
          return res.send(twilioSvc.twimlRespond(
            q ? `Sorry, I didn't catch that. ${q}` : "I'm checking in on your Prep365 study plan. Could you log in today, and is anything blocking your study right now?",
            respondUrl(cfg.server.baseUrl, leadId)
          ));
        }
        _finalisePrep365Call(lead, session, req.body.CallSid, {
          summary: 'Prep365 check-in call completed. No response after repeated prompt.',
          status: 'completed',
          followUpRequested: false,
          optOut: false
        }).catch(() => {});
        return res.send(twilioSvc.twimlHangup(
          "Thank you for your time. Feel free to log in to Prep365 whenever you're ready. Have a wonderful day, goodbye!"
        ));
      }

      // Custom scripts never fall into the consultation pitch below — re-prompt
      // once, then the script is considered done and the call ends.
      const isCustomScript = (session.campaignType || session.campaign?.type) === 'custom-script';
      if (isCustomScript) {
        if (session.silenceCount === 1) {
          return res.send(twilioSvc.twimlRespond(
            "I'm sorry, I didn't quite catch that. Could you please repeat that?",
            respondUrl(cfg.server.baseUrl, leadId)
          ));
        }
        _finaliseCall(lead, session, req.body.CallSid, 'completed-custom-script').catch(err => {
          logger.error('Error finalising custom script call:', err);
        });
        return res.send(twilioSvc.twimlHangup('Thank you for your time. Have a wonderful day. Goodbye.'));
      }

      if (session.silenceCount === 1) {
        return res.send(twilioSvc.twimlRespond(
          "I'm sorry, I didn't quite catch that. Could you please repeat that?",
          respondUrl(cfg.server.baseUrl, leadId)
        ));
      }
      if (session.silenceCount === 2) {
        return res.send(twilioSvc.twimlRespond(
          "I apologize, the connection may not be clear. Could you please say that one more time?",
          respondUrl(cfg.server.baseUrl, leadId)
        ));
      }
      if (session.silenceCount === 3) {
        return res.send(twilioSvc.twimlRespond(
          "No problem. I'd love to help you learn more about our programs. We offer a free 10 to 15 minute consultation with one of our academic advisors who can answer all your questions and recommend the best study plan for you. Would you like me to schedule a free consultation for you?",
          respondUrl(cfg.server.baseUrl, leadId)
        ));
      }
      // 4th+ silence — offer slots directly instead of hanging up
      return res.send(twilioSvc.twimlStart(
        `I may be having trouble hearing you. Let me share some available times for a free consultation — I'll read them out and you can say the one that works for you.`,
        slotsUrl(cfg.server.baseUrl, leadId)
      ));
    }

    // Speech received — reset silence counter
    session.silenceCount = 0;
    const lowSpeech = speech.toLowerCase();

    // ── IDENTITY CONFIRMATION (Turn 0 only) — deterministic, no LLM needed ────
    // On the very first caller reply, check for any confirmed-identity phrase.
    // If matched, immediately deliver the scripted follow-up line.
    // If NOT matched, ask them to confirm identity before proceeding.
    if (session.turnCount === 0) {
      const studentFirst = lead.fullName.split(' ')[0].toLowerCase();
      const confirmed = isIdentityConfirmed(lowSpeech, studentFirst);
      const campaign  = session.campaign || campaignReg.getCampaign(campaignReg.DEFAULT_TYPE);
      if (confirmed) {
        session.history.push({ role: 'user', content: speech });
        // Campaign-specific opening line (Demo Test Follow-up = original wording).
        const followUp = campaign.turn0Line(lead, session.campaignVars);
        session.history.push({ role: 'assistant', content: followUp });
        session.turnCount++;
        sessions.set(leadId, session);
        // The business pitch is long (~30s). Enable barge-in so a "yes" spoken
        // during the pitch is captured instead of lost (which caused the
        // "I had a breath issue / say one more time" loop). Other campaigns
        // keep the original non-interruptible behavior.
        const bargeOpts = campaign?.type === 'business-partner' ? { bargeIn: true } : {};
        return res.send(twilioSvc.twimlRespond(followUp, respondUrl(cfg.server.baseUrl, leadId), bargeOpts));
      } else {
        // Identity not confirmed on first turn — ask them to clarify who they are
        session.identityConfirmAttempt = (session.identityConfirmAttempt || 0) + 1;
        sessions.set(leadId, session);
        if (session.identityConfirmAttempt === 1) {
          return res.send(twilioSvc.twimlRespond(
            `I'm sorry, I didn't quite catch that. Could you please confirm — am I speaking with ${lead.fullName.split(' ')[0]}?`,
            respondUrl(cfg.server.baseUrl, leadId)
          ));
        } else if (session.identityConfirmAttempt === 2) {
          return res.send(twilioSvc.twimlRespond(
            `I apologize for the confusion. Just to confirm — is this ${lead.fullName}?`,
            respondUrl(cfg.server.baseUrl, leadId)
          ));
        } else {
          // After 3 failed attempts, move forward anyway
          session.history.push({ role: 'user', content: speech });
          const followUp = (session.campaignType && session.campaignType !== campaignReg.DEFAULT_TYPE)
            ? `I understand. ${campaign.turn0Line(lead, session.campaignVars)}`
            : `I understand. I'm calling to help you learn more about our SAT, ACT, AP, and College Admissions programs. Which program are you interested in?`;
          session.history.push({ role: 'assistant', content: followUp });
          session.turnCount++;
          sessions.set(leadId, session);
          return res.send(twilioSvc.twimlRespond(followUp, respondUrl(cfg.server.baseUrl, leadId)));
        }
      }
    }

    // ── PREP365 RETENTION CAMPAIGN — dedicated handler ────────────────────────
    // Existing paying students — strictly study plan check-in under 60 seconds.
    // NEVER send empty speak payload, NEVER trigger admissions funnel/consultation logic.
    if (isPrep365) {
      session.history.push({ role: 'user', content: speech });
      session.turnCount++;
      sessions.set(leadId, session);

      // 1. Decline / Opt-out
      const optOutPhrases = /\b(don'?t call|stop calling|remove me|do not call|never call|take me off|opt out)\b/i;
      if (optOutPhrases.test(lowSpeech)) {
        lead.status = 'do-not-call';
        await lead.save();
        _finalisePrep365Call(lead, session, req.body.CallSid, {
          summary: `Caller requested to opt out of check-in calls (${speech}).`,
          status: 'completed',
          followUpRequested: false,
          optOut: true
        }).catch(() => {});
        return res.send(twilioSvc.twimlHangup(
          "Understood. I will update your account preferences so you won't receive these check-in calls. Take care and goodbye!"
        ));
      }

      // 2. Busy / Callback requested
      const busyPhrases = /\b(busy|call (me )?(back|later)|not a good time|another time|later|can'?t talk|in class|driving)\b/i;
      if (busyPhrases.test(lowSpeech)) {
        _finalisePrep365Call(lead, session, req.body.CallSid, {
          summary: `Student/parent was busy and requested a callback (${speech}).`,
          status: 'completed',
          followUpRequested: true,
          optOut: false
        }).catch(() => {});
        return res.send(twilioSvc.twimlHangup(
          "No problem at all! I'll make a note for our team to follow up with you at a better time. Have a great day, goodbye!"
        ));
      }

      // Student calls use the per-reason script's own sign-off.
      const p365Script = campaignReg.prep365StudentScript(lead);
      const signOff = p365Script ? `${p365Script.closing} Goodbye!` : 'Have a wonderful day, goodbye!';
      const who = p365Script ? 'Student' : 'Caller';

      // 3. Says it is already done → acknowledge and record for verification (never argue).
      const saysDone = /\b(already (did|done|do|completed?|finished|took|taken|submitted|attempted)|i (did|finished|completed|took|submitted) (it|them|that|those|the test|my)|(it'?s|they'?re|its|it is|they are|everything is|all) (already )?(done|completed|finished))\b/i.test(lowSpeech);
      // 4. Technical issue → record and flag for the support team.
      const techIssue = /\b(technical|tech issue|log ?in (issue|problem)|can'?t log ?in|cannot log ?in|unable to log ?in|password|not loading|won'?t (load|open|work)|doesn'?t (load|open|work)|not working|not opening|error|glitch|bug|crash|website|app (is|isn'?t|keeps))\b/i.test(lowSpeech);
      if (saysDone || techIssue) {
        const closingLine = techIssue
          ? `I'm sorry about that. I've recorded the technical issue, and our support team will follow up to help you. ${signOff}`
          : `Thank you for letting me know. I'll note that you've completed it so our team can verify it in Prep365. ${signOff}`;
        _finalisePrep365Call(lead, session, req.body.CallSid, {
          summary: techIssue
            ? `${who} reported a technical issue: "${speech}". Flagged for support follow-up.`
            : `${who} says the activity is already completed: "${speech}". Needs verification in Prep365.`,
          status: 'completed',
          followUpRequested: true,
          optOut: false
        }).catch(() => {});
        return res.send(twilioSvc.twimlHangup(closingLine));
      }

      // 5. Blocker vs. Confirmation
      const isBlocker = /\b(exam|test|school|sick|ill|busy|homework|hard|difficult|confused|stuck|cannot|can't|cant|problem|issue|time|no time)\b/i.test(lowSpeech);

      let closingLine = `Awesome! Good luck with your study session today. ${signOff}`;
      let summaryText = `${who} confirmed they will log in to Prep365 today (${speech}).`;

      if (isBlocker) {
        closingLine = `Thank you for letting me know. That makes complete sense. We will make a note of that. Try to log in whenever you get a break. ${signOff}`;
        summaryText = `${who} reported a study blocker: "${speech}". Annie encouraged logging in when available.`;
      } else if (/\b(no|nothing|none|nope|all good|no blocker|no blockers)\b/i.test(lowSpeech)) {
        closingLine = `Glad to hear that! Please log in to Prep365 today to continue your prep. ${signOff}`;
        summaryText = `${who} confirmed no study blockers and agreed to continue Prep365 study plan (${speech}).`;
      }

      _finalisePrep365Call(lead, session, req.body.CallSid, {
        summary: summaryText,
        status: 'completed',
        followUpRequested: false,
        optOut: false
      }).catch(() => {});
      return res.send(twilioSvc.twimlHangup(closingLine));
    }

    // ── PARENT NOTIFICATION CAMPAIGNS — dedicated handler (no meeting/slot logic) ──
    // parent-absent, parent-homework, parent-flt are pure notification calls.
    // They must NEVER enter the meeting booking / decline / slot machinery below.
    const PARENT_CAMPAIGN_TYPES = ['parent-absent', 'parent-homework', 'parent-flt', 'sat-summer-challenge', 'custom-script'];
    const isParentCampaign = PARENT_CAMPAIGN_TYPES.includes(session.campaignType) ||
                             PARENT_CAMPAIGN_TYPES.includes(session.campaign?.type);

    if (isParentCampaign) {
      const parentNoSignals = [
        'no', 'nope', 'no thank you', 'no thanks', 'nothing', 'nothing else',
        "that's all", "that's fine", "okay", "ok", "alright", "got it",
        "understood", "okay thank you", "okay thanks", "thank you", "thanks",
        "goodbye", "bye", "that is all", "no questions", "no more questions",
        "i'm fine", "i am fine", "i'm good", "i am good", "no other questions",
        "all good", "all set", "no i dont", "no i don't", "no i do not",
        "i'll take care of it", "i will take care of it", "i got it", "got it",
        "okay got it", "i understand", "ok thanks", "ok thank you", "sure", "okay sure"
      ];
      const cleanParentSpeech = lowSpeech.trim().replace(/[.,\/#!$%\^&\*;:{}=\-_`~()]/g, '');
      const parentSaidNo = parentNoSignals.some(p => {
        const cleanP = p.replace(/[.,\/#!$%\^&\*;:{}=\-_`~()]/g, '');
        return cleanParentSpeech === cleanP ||
               cleanParentSpeech.startsWith(cleanP + ' ') ||
               cleanParentSpeech.endsWith(' ' + cleanP) ||
               cleanParentSpeech === 'no';
      });

      // Custom scripts may ask a yes/no question, so "okay"/"sure" can't be
      // treated as a sign-off — the AI decides when that script is complete.
      const isCustom = (session.campaignType || session.campaign?.type) === 'custom-script';
      if (parentSaidNo && !isCustom) {
        // Parent has no questions — end call immediately with exact script
        _finaliseCall(lead, session, req.body.CallSid, 'completed-parent-notification').catch(err => {
          logger.error('Error finalising parent campaign call:', err);
        });
        return res.send(twilioSvc.twimlHangup(
          `Thank you for your time. Have a wonderful day. Goodbye.`
        ));
      }

      // Parent asked a question or said something else — route to AI with parent-only context
      session.history.push({ role: 'user', content: speech });
      session.turnCount++;
      sessions.set(leadId, session);

      const parentStream = aiSvc.streamChat({
        lead,
        history: session.history.slice(-10),
        userMessage: speech,
        systemOverride: aiSvc.buildSystem(lead, session.campaign, session.campaignVars)
      });

      session.activeStream = parentStream;
      sessions.set(leadId, session);

      const rParent = new (require('twilio').twiml.VoiceResponse)();
      rParent.redirect({ method: 'POST' }, `/webhook/call/continue?leadId=${leadId}&sentenceIndex=0`);
      return res.send(rParent.toString());
    }


    // The caller must clearly and unambiguously refuse.
    // Soft signals ("maybe", "let me think") are intentionally NOT here — we keep trying.
    const explicitDecline = [
      'not interested',
      'remove me',
      'do not call',
      "don't call",
      'stop calling',
      'never call',
      'take me off',
      "i'm not interested",
      "i am not interested",
    ];
    let meetingBooked = !!session.meetingBooked || lead.meetingStatus === 'Booked' || lead.status === 'meeting-scheduled' || !!(lead.meeting?.scheduledAt);
    const lastAssistantMsg = [...(session.history || [])].reverse().find(m => m.role === 'assistant')?.content?.toLowerCase() || '';
    const askedFinalQuestion = lastAssistantMsg.includes('any other questions') || lastAssistantMsg.includes('questions for me today') || lastAssistantMsg.includes('questions i can help you with');
    if (askedFinalQuestion) {
      meetingBooked = true;
    }

    // Allow call to end when meeting is booked AND caller signals they have no more questions.
    // This catches all natural "nothing else" phrases so the AI never falls back to [OFFER_MEETING].
    const noMoreQuestions = [
      'no', 'nope', 'nothing', 'nothing else', "that's all", 'no thanks',
      "i'm good", "i'm all set", "no, that's it", "that's okay", "no questions",
      'everything is clear', 'all good', 'all set', 'goodbye', 'bye',
      'thanks bye', 'all done', 'that is all', 'no more questions',
      'no more', 'i am good', 'i am all set', 'no thank you', 'no questions thank you',
      'no other questions', 'i do not have any other questions', 'no that is correct',
      'no i do not', "no i don't", 'no i dont', 'i dont have any', 'i do not have any',
      "that's it", 'thats it', 'none', 'no other', 'i don\'t have any other questions',
      'i dont have any other questions', 'no i am good', 'no i am fine', 'no im fine',
      'no im good', 'no i\'m fine', 'no i\'m good', 'no thanks goodbye', 'no thank you goodbye'
    ];
    const cleanSpeech = lowSpeech.trim().replace(/[.,\/#!$%\^&\*;:{}=\-_`~()]/g,"");
    const isNo = noMoreQuestions.some(p => {
      const cleanP = p.replace(/[.,\/#!$%\^&\*;:{}=\-_`~()]/g,"");
      return cleanSpeech === cleanP || 
             cleanSpeech.startsWith(cleanP + ' ') || 
             cleanSpeech.endsWith(' ' + cleanP) ||
             cleanSpeech.includes('no other questions') ||
             cleanSpeech.includes('dont have any') ||
             cleanSpeech.includes('do not have any') ||
             cleanSpeech === 'no' ||
             cleanSpeech === 'nope';
    });

    if (meetingBooked && isNo) {
      _finaliseCall(lead, session, req.body.CallSid, 'completed-after-booking').catch(err => {
        logger.error('Error finalising call in background:', err);
      });
      return res.send(twilioSvc.twimlHangup(
        `Thank you for your time. Have a wonderful day. Goodbye.`
      ));
    }

    // Explicit decline — try to rescue with meeting offer before accepting.
    // Only hang up after 2 hard declines WITH meeting already offered.
    if (explicitDecline.some(p => lowSpeech.includes(p))) {
      // Business Partner campaign: per the approved script, do NOT push —
      // thank the caller politely and end the call on the first clear decline.
      const isBusinessCampaign = session.campaignType === 'business-partner' || session.campaign?.type === 'business-partner';
      if (isBusinessCampaign && !meetingBooked) {
        _finaliseCall(lead, session, req.body.CallSid, 'ended-by-caller-decline').catch(err => {
          logger.error('Error finalising call in background (business decline):', err);
        });
        return res.send(twilioSvc.twimlHangup(
          `I completely understand. Thank you so much for your time. Have a great day!`
        ));
      }

      session.declineCount = (session.declineCount || 0) + 1;
      sessions.set(leadId, session);

      if (session.declineCount === 1) {
        // First decline → try to reframe and offer a no-obligation slot
        const studentFirst = lead.fullName.split(' ')[0];
        return res.send(twilioSvc.twimlStart(
          `I completely understand — and there's absolutely no pressure. Before I let you go, could I just share one or two available times for a completely free 10-minute chat? It's zero commitment and might answer a question or two you hadn't thought of.`,
          slotsUrl(cfg.server.baseUrl, leadId)
        ));
      }

      if (session.declineCount === 2) {
        // Second decline → one last gentle try
        return res.send(twilioSvc.twimlRespond(
          `I respect that completely. Just one last thought — if ${lead.fullName.split(' ')[0]}'s situation ever changes, we're always here. Could we at least send you some program information by email so you have it when the time is right?`,
          respondUrl(cfg.server.baseUrl, leadId)
        ));
      }

      // Third hard decline → accept and end gracefully
      _finaliseCall(lead, session, req.body.CallSid, 'ended-by-caller-decline').catch(err => {
        logger.error('Error finalising call in background (decline):', err);
      });
      return res.send(twilioSvc.twimlHangup(
        `Absolutely no problem. Thank you so much for your time and have a wonderful day!`
      ));
    }

    // Callback request — FIRST attempt converts to a slot offer; if they insist again, accept.
    // Skip if a meeting is already booked (then it's just chit-chat, let the AI handle it).
    const callbackPhrases = [
      'call me back', 'call back', 'callback', 'call me later', 'call later',
      'another time', 'some other time', 'reach me later', 'contact me later',
      'try me later', 'call again later',
    ];
    if (!meetingBooked && callbackPhrases.some(p => lowSpeech.includes(p))) {
      session.callbackCount = (session.callbackCount || 0) + 1;
      sessions.set(leadId, session);

      if (session.callbackCount === 1) {
        // First callback → make one attempt to lock in a slot now
        return res.send(twilioSvc.twimlStart(
          `Of course! Let me find a time that works so it's confirmed in both our calendars — that way you won't miss it.`,
          slotsUrl(cfg.server.baseUrl, leadId)
        ));
      }

      // Second+ callback after a scheduling attempt → accept gracefully and end
      _finaliseCall(lead, session, req.body.CallSid, 'ended-callback-requested').catch(err => {
        logger.error('Error finalising call in background (callback):', err);
      });
      return res.send(twilioSvc.twimlHangup(
        `Absolutely, I'll make a note to call you back. Thank you so much for your time, and have a wonderful day!`
      ));
    }

    // ── Caller asked us to repeat / said they couldn't hear ──────────────────
    // Without this, "can you say that again?" is sent to the LLM, which (per its
    // unclear-response rules) often ALSO asks to repeat → agent↔caller deadlock.
    // We instead re-speak our last real line, and after 2 such requests we stop
    // re-explaining and move the call forward to slot selection.
    const repeatRequest = /\b(repeat|say (that|it|this) again|again please|one more time|once more|come again|didn'?t (hear|catch|get)|couldn'?t hear|can you (say|repeat)|please (say|repeat)|pardon|what did you say|breath|broke up|cut(ting)? out|not clear)\b/i.test(lowSpeech);
    if (repeatRequest) {
      session.repeatCount = (session.repeatCount || 0) + 1;
      sessions.set(leadId, session);

      // After 2 repeat requests, stop parroting and push toward booking a slot.
      if (session.repeatCount >= 2 && !meetingBooked) {
        return res.send(twilioSvc.twimlStart(
          `No problem at all. Let me just share a couple of available times for a quick free consultation, and you can pick whatever works best for you.`,
          slotsUrl(cfg.server.baseUrl, leadId)
        ));
      }

      // Re-speak the last substantive agent line (stripping special tokens).
      const lastMeaningful = [...(session.history || [])].reverse()
        .find(m => m.role === 'assistant' && m.content && m.content.replace(/\[.*?\]/g, '').trim().length > 0);
      const repeatText = (lastMeaningful ? lastMeaningful.content.replace(/\[.*?\]/g, '').trim() : '') ||
        `Of course, no problem. Would you like to schedule a free consultation to learn more?`;
      return res.send(twilioSvc.twimlRespond(
        `Sure, let me repeat that. ${repeatText}`,
        respondUrl(cfg.server.baseUrl, leadId)
      ));
    }

    // Detect program intent on turn 1 (after identity confirmation, when answering program question)
    if (session.turnCount === 1) {
      const detectedProgram = detectProgramIntent(lowSpeech);
      if (detectedProgram) {
        logger.info(`Program intent detected: "${detectedProgram}" from speech: "${speech}"`);
      }
    }

    // ── Intercept affirmative responses immediately to schedule ─────────────
    const isAffirmative = /\b(yes|yeah|sure|okay|absolutely|sounds good|i'd like to|let's do it|i do|yep|yup|please|ok)\b/i.test(speech);
    if (!meetingBooked && isAffirmative) {
      const askedToSchedule = lastAssistantMsg.includes('schedule') || 
                              lastAssistantMsg.includes('consultation') ||
                              lastAssistantMsg.includes('time') ||
                              lastAssistantMsg.includes('learn more');
      if (askedToSchedule) {
        session.history.push({ role: 'user', content: speech });
        session.history.push({ role: 'assistant', content: '[OFFER_MEETING]' });
        session.turnCount++;
        sessions.set(leadId, session);
        const r = new (require('twilio').twiml.VoiceResponse)();
        r.redirect({ method: 'POST' }, slotsUrl(cfg.server.baseUrl, leadId));
        return res.send(r.toString());
      }
    }

    // Add user turn to history
    session.history.push({ role: 'user', content: speech });
    session.turnCount++;

    // Get AI response — stream response for low latency
    let stream;
    let baseSys = session.isFollowUp ? aiSvc.buildFollowUpSystem(lead) : aiSvc.buildSystem(lead, session.campaign, session.campaignVars);
    
    if (!session.meetingBooked && session.slots && session.slots.length) {
      const slotStrings = session.slots.map(s => `- ${s.displayTime}`).join('\n');
      baseSys += `\n\n[AVAILABLE SCHEDULING SLOTS]\nThese are the ONLY available times for a consultation. Do NOT propose or accept any other times. If they suggest another time, politely correct them and offer these options instead:\n${slotStrings}\nOnce they agree to one of these exact times, confirm it clearly and then immediately append [END_CALL]. Do NOT use [OFFER_MEETING].`;
    }

    stream = aiSvc.streamChat({
      lead,
      history: session.history.slice(-12),
      userMessage: speech,
      systemOverride: baseSys
    });

    session.activeStream = stream;
    sessions.set(leadId, session);

    // Redirect immediately to continue endpoint to fetch and speak the first sentence
    const r = new (require('twilio').twiml.VoiceResponse)();
    r.redirect({ method: 'POST' }, `/webhook/call/continue?leadId=${leadId}&sentenceIndex=0`);
    return res.send(r.toString());
  } catch (err) {
    logger.error('webhook/respond error', { msg: err.message });
    // Cap the error loop — repeated failures must never turn into an endless
    // "could you say that one more time?" cycle. After 2 errors, move to slots.
    const s = sessions.get(leadId) || {};
    s.errorCount = (s.errorCount || 0) + 1;
    sessions.set(leadId, s);
    if (s.errorCount >= 2 && !s.meetingBooked) {
      return res.send(twilioSvc.twimlStart(
        `I'm so sorry for the trouble. Let me share a couple of available times for a quick free consultation so we don't keep you waiting.`,
        slotsUrl(cfg.server.baseUrl, leadId)
      ));
    }
    res.send(twilioSvc.twimlRespond(
      "I'm sorry, I had a brief issue. Could you say that one more time?",
      respondUrl(cfg.server.baseUrl, leadId)
    ));
  }
});

// ── STEP 2.5 – Fetch and speak next sentence from stream (Low Latency) ───────
router.post('/call/continue', async (req, res) => {
  const { leadId, sentenceIndex } = req.query;
  res.type('text/xml');

  try {
    const lead = await Lead.findById(leadId);
    if (!lead) return res.send(twilioSvc.twimlHangup());

    const session = sessions.get(leadId);
    if (!session || !session.activeStream) {
      // Fallback: if no active stream, just listen
      return res.send(twilioSvc.twimlListen(respondUrl(cfg.server.baseUrl, leadId)));
    }

    const idx = parseInt(sentenceIndex, 10) || 0;
    const sentence = await session.activeStream.getSentence(idx);

    if (sentence) {
      // Clean special tokens
      let cleanSentence = sentence;
      const hasOffer = cleanSentence.includes('[OFFER_MEETING]');
      const hasEnd = cleanSentence.includes('[END_CALL]');
      cleanSentence = cleanSentence.replace('[OFFER_MEETING]', '').replace('[END_CALL]', '').trim();

      const r = new (require('twilio').twiml.VoiceResponse)();
      if (cleanSentence) {
        // Speak the clean sentence
        twilioSvc._speak(r, cleanSentence);
      }

      if (hasOffer) {
        // Clear stream, save history, transition to slots
        const fullText = session.activeStream.fullText.trim();
        session.history.push({ role: 'assistant', content: fullText });
        delete session.activeStream;
        sessions.set(leadId, session);

        // CRITICAL: If meeting is already booked, NEVER offer slots again.
        if (session.meetingBooked) {
          logger.warn(`[OFFER_MEETING] suppressed during stream — meeting already booked for ${lead.fullName}.`);
          r.redirect({ method: 'POST' }, `/webhook/call/continue?leadId=${leadId}&sentenceIndex=${idx + 1}`);
        } else {
          r.redirect({ method: 'POST' }, slotsUrl(cfg.server.baseUrl, leadId));
        }
        return res.send(r.toString());
      }

      if (hasEnd) {
        // Clear stream, finalize call, hang up (only if allowed)
        const fullText = session.activeStream.fullText.trim();
        session.history.push({ role: 'assistant', content: fullText });
        delete session.activeStream;
        sessions.set(leadId, session);

        // Parent notification campaigns are allowed to end without a meeting booked
        const PARENT_TYPES_CONT = ['parent-absent', 'parent-homework', 'parent-flt', 'sat-summer-challenge', 'custom-script'];
        const isParentCont = PARENT_TYPES_CONT.includes(session.campaignType) ||
                             PARENT_TYPES_CONT.includes(session.campaign?.type);

        if (session.meetingBooked || isParentCont) {
          _finaliseCall(lead, session, req.body.CallSid, isParentCont ? 'completed-parent-notification' : 'completed-after-booking').catch(err => {
            logger.error('Error finalising call in background (continue):', err);
          });
          r.hangup();
        } else {
          // Suppress [END_CALL] if no meeting yet — override and force slot offer
          logger.warn(`[END_CALL] suppressed during stream — meeting not booked for ${lead.fullName}. Forcing slot offering.`);
          r.redirect({ method: 'POST' }, slotsUrl(cfg.server.baseUrl, leadId));
        }
        return res.send(r.toString());
      }


      // Otherwise, redirect to the next sentence
      r.redirect({ method: 'POST' }, `/webhook/call/continue?leadId=${leadId}&sentenceIndex=${idx + 1}`);
      return res.send(r.toString());
    } else {
      // Stream finished! Save full reply to history
      const fullReply = session.activeStream.fullText.trim();
      session.history.push({ role: 'assistant', content: fullReply });
      delete session.activeStream;
      sessions.set(leadId, session);

      // Now listen for their next response
      return res.send(twilioSvc.twimlListen(respondUrl(cfg.server.baseUrl, leadId)));
    }
  } catch (err) {
    logger.error('continue endpoint error', err);
    return res.send(twilioSvc.twimlHangup());
  }
});

// ── STEP 3 – Offer available meeting slots ─────────────────────────────────────
router.post('/call/slots', async (req, res) => {
  const { leadId } = req.query;
  res.type('text/xml');

  try {
    const lead  = await Lead.findById(leadId);
    if (!lead) return res.send(twilioSvc.twimlHangup());

    const slots = await calendarSvc.getAvailableSlots(3);
    if (!slots.length) {
      return res.send(twilioSvc.twimlRespond(
        "I'm having trouble accessing our calendar right now. I'll have a counselor follow up with available times. Is email or a text message better for you?",
        respondUrl(cfg.server.baseUrl, leadId)
      ));
    }

    // Store slots in session for the booking step
    const session = sessions.get(leadId) || { history: [], turnCount: 0 };
    session.slots = slots;
    sessions.set(leadId, session);

    const bUrl = bookUrl(cfg.server.baseUrl, leadId);
    const studentFirst = lead.fullName.split(' ')[0];
    return res.send(twilioSvc.twimlOfferSlots(
      ``,
      slots,
      bUrl
    ));
  } catch (err) {
    logger.error('webhook/slots error', { msg: err.message });
    res.send(twilioSvc.twimlHangup("I'm having a technical issue. We'll follow up by email shortly."));
  }
});

// ── STEP 4 – Book the chosen slot ─────────────────────────────────────────────
router.post('/call/book', async (req, res) => {
  const { leadId, noSpeech } = req.query;
  const speech = (req.body.SpeechResult || '').toLowerCase();
  res.type('text/xml');

  try {
    const lead    = await Lead.findById(leadId);
    const session = sessions.get(leadId) || {};
    const slots   = session.slots || [];

    if (!lead || !slots.length) return res.send(twilioSvc.twimlHangup());

    // Determine which slot was chosen (supports options, ordinal numbers, time numbers like 3M/3PM, and natural variants)
    let chosen = null;
    const s = ' ' + speech + ' '; // pad for word boundary detection
    if      (/\b(first|one|1|1st|earlier|sooner)\b/i.test(s))                          chosen = slots[0];
    else if (/\b(second|two|2|2nd|later)\b/i.test(s))                              chosen = slots[1] || slots[0];
    else if (/\b(third|three|3|3rd|3m|3pm|3 pm|3:00)\b/i.test(s))                  chosen = slots[2] || slots[0];
    else if (/\b(fourth|four|4|4th|last)\b/i.test(s))                              chosen = slots[3] || slots[slots.length - 1];
    else if (/\b(today)\b/i.test(s)) chosen = slots.find(sl => sl.displayTime.toLowerCase().includes('today'));
    else if (/\b(tomorrow)\b/i.test(s)) chosen = slots.find(sl => sl.displayTime.toLowerCase().includes('tomorrow'));
    else if (/\b(yes|sure|ok|okay|works|good|sounds great|perfect)\b/i.test(s)) chosen = slots[0];

    // Smart time matcher: if caller said a specific hour/time like "3", "3m", "9am", "1pm", match against slot times
    if (!chosen) {
      for (const sl of slots) {
        const timeMatch = sl.displayTime.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
        if (timeMatch) {
          const hour = timeMatch[1];
          if (s.includes(`${hour}m`) || s.includes(`${hour}pm`) || s.includes(`${hour}am`) || s.includes(`${hour}:00`) || new RegExp(`\\b${hour}\\b`).test(s)) {
            chosen = sl;
            break;
          }
        }
      }
    }

    // Default fallback: if caller responded to slot prompt but pattern didn't match cleanly, choose first slot to ensure booking succeeds
    if (!chosen && !noSpeech && speech.length > 0) {
      logger.info(`Slot choice "${speech}" didn't match specific pattern — falling back to first slot ${slots[0].displayTime}`);
      chosen = slots[0];
    }

    // ── If caller says they want DIFFERENT times, offer fresh slots ───────
    const wantsDifferent = /\b(different|other|another|else|next|later than|earlier than|change|reschedule)\b/.test(s);
    if (!chosen && wantsDifferent) {
      // Fetch a NEW set of slots — skip the ones already offered, pull from later in the week
      const newSlots = await calendarSvc.getAvailableSlots(8);
      const offered  = new Set(slots.map(sl => sl.start));
      const fresh    = newSlots.filter(sl => !offered.has(sl.start)).slice(0, 4);

      if (fresh.length) {
        session.slots = fresh;
        sessions.set(leadId, session);
        return res.send(twilioSvc.twimlOfferSlots(
          `Of course! Let me find some different options for you.`,
          fresh,
          bookUrl(cfg.server.baseUrl, leadId)
        ));
      }
    }

    // ── If caller hesitates ("maybe", "I'll think") — keep pressing gently ──
    const isHesitant = /\b(maybe|think about|not sure|let me check|i'll get back|i need to)\b/.test(s);
    if (!chosen && isHesitant) {
      // Increment hesitation counter
      session.hesitationCount = (session.hesitationCount || 0) + 1;
      sessions.set(leadId, session);

      if (session.hesitationCount === 1) {
        return res.send(twilioSvc.twimlOfferSlots(
          `Totally understand. These are just tentative — you can always reschedule. Here are the options again.`,
          slots,
          bookUrl(cfg.server.baseUrl, leadId)
        ));
      }
      if (session.hesitationCount === 2) {
        // Offer to find any time at all
        return res.send(twilioSvc.twimlStart(
          `No worries. Just tell me roughly when works for you — morning, afternoon, or evening — and what day, and I'll find a slot.`,
          respondUrl(cfg.server.baseUrl, leadId)
        ));
      }
      // After 3+ hesitations, last-resort: just book the first slot tentatively
      chosen = slots[0];
    }

    // ── Still no choice → ask again WITHOUT hanging up ─────────────────
    if (!chosen) {
      const attempts = (session.slotAttempts || 0) + 1;
      session.slotAttempts = attempts;
      sessions.set(leadId, session);

      // On attempt 1: gentle re-ask with the same slots
      if (attempts <= 2) {
        return res.send(twilioSvc.twimlOfferSlots(
          `I'm sorry, I didn't quite catch that. Could you just say option one, option two, or option three?`,
          slots,
          bookUrl(cfg.server.baseUrl, leadId)
        ));
      }

      // On attempt 3+: ask them to describe the time they want in their own words
      if (attempts === 3) {
        return res.send(twilioSvc.twimlStart(
          `No worries — when would you like to chat? Just tell me a day and time that works, like "Friday afternoon" or "Tuesday morning".`,
          respondUrl(cfg.server.baseUrl, leadId)
        ));
      }

      // On attempt 4+: tentatively book the first slot, with permission to change
      chosen = slots[0];
      session.tentativeBooking = true;
    }

    // Book it — try calendar, but never crash the call if it fails
    let booking = null;
    let bookingError = null;
    try {
      booking = await calendarSvc.bookMeeting(lead, chosen);
      logger.info(`✅ Meeting booked for ${lead.fullName}: ${booking.scheduledAt} (calendar: ${booking.calendarUsed})`);
    } catch (err) {
      bookingError = err.message;
      logger.error(`❌ Meeting booking FAILED for ${lead.fullName}`, { msg: err.message });
    }

    const studentFirst = lead.fullName.split(' ')[0];

    if (booking) {
      // ── Booking succeeded ──
      const meetingService = require('../services/meetingService');
      await meetingService.createMeetingAndReminders(lead, {
        googleEventId: booking.googleEventId,
        meetLink:      booking.meetLink,
        hostMeetLink:  booking.hostMeetLink,
        roomName:      booking.roomName,
        scheduledAt:   booking.scheduledAt,
      });

      const { score } = scoreLead(lead);

      // 🔑 GOLDEN RULE: mark session so future turns know meeting is booked
      session.meetingBooked = true;
      sessions.set(leadId, session);

      setImmediate(async () => {
        try {
          const moment = require('moment-timezone');
          const scheduledET = moment(booking.scheduledAt).tz('America/New_York');
          await sheetsSvc.updateRow(lead.sheetRowIndex, {
            status:      'Meeting Scheduled',
            score,
            summary:     `Meeting booked for ${scheduledET.format('MMM Do [at] h:mm A z')}. Lead qualified.`,
            meetingDate: scheduledET.format('YYYY-MM-DD'),
            meetingTime: scheduledET.format('h:mm A z'),
            meetLink:    booking.meetLink || '',
          });
          await emailSvc.sendMeetingConfirmation(lead, session.campaignType);
        } catch (e) {
          logger.error('Post-booking tasks failed', { msg: e.message });
        }
      });

      // ── MEETING_BOOKED state: send a hardcoded confirmation — do NOT route through AI ──
      // This ensures the AI never falls back to [OFFER_MEETING] on this turn.
      // Wording is campaign-aware so it matches each campaign's approved script.
      const isBusinessCampaign = session.campaignType === 'business-partner' || session.campaign?.type === 'business-partner';
      const confirmMsg = isBusinessCampaign
        ? `Your Business Partnership consultation has been successfully scheduled. ` +
          `You'll receive a confirmation email shortly. ` +
          `Do you have any other questions for me today?`
        : `Your meeting has been successfully scheduled. ` +
          `You'll receive the meeting details by email shortly. ` +
          `Do you have any other questions I can help you with today?`;
      return res.send(twilioSvc.twimlRespond(
        confirmMsg,
        respondUrl(cfg.server.baseUrl, leadId)
      ));
    }

    // ── Booking failed but we still want a graceful call end ──
    // Save lead with intent-to-book status; counselor follows up manually
    lead.meeting = {
      scheduledAt: new Date(chosen.start),
      status:      'pending-manual',
    };
    lead.status      = 'qualified';
    lead.isQualified = true;
    const { score, category } = scoreLead(lead);
    lead.leadScore    = score;
    lead.leadCategory = category;
    await lead.save();

    // Mark session so call can end gracefully after this confirmation
    session.meetingBooked = true;
    sessions.set(leadId, session);

    setImmediate(async () => {
      try {
        await sheetsSvc.updateRow(lead.sheetRowIndex, {
          status:  'Pending Booking',
          score,
          summary: `Caller agreed to ${chosen.displayTime} — booking pending manual confirmation. Reason: ${bookingError}`,
        });
        // Send manual-follow-up email
        await emailSvc.sendMeetingConfirmation(lead, session.campaignType).catch(() => {});
      } catch (e) {
        logger.error('Manual-booking sheet update failed', { msg: e.message });
      }
    });

    const fallbackMsg =
      `Got it! Let's lock in ${chosen.displayTime}. ` +
      `Our team will send you the confirmation email with the meeting link within the next few minutes. ` +
      `Thanks so much, and have a great day!`;
    return res.send(twilioSvc.twimlBookingConfirm(fallbackMsg));

  } catch (err) {
    logger.error('webhook/book error', { msg: err.message, stack: err.stack?.split('\n').slice(0,3) });
    res.send(twilioSvc.twimlHangup(
      "Thank you so much! Our team will follow up shortly by email to confirm your consultation time. Have a great day!"
    ));
  }
});

// ── Call status updates ────────────────────────────────────────────────────────
router.post('/call/status', async (req, res) => {
  const { leadId } = req.query;
  const { CallStatus, CallDuration, CallSid } = req.body;
  res.sendStatus(200);

  // Free the bulk-queue slot first so the next student is dialed right away,
  // before the summaries/emails below (which take several seconds).
  const TERMINAL_CALL = ['completed', 'canceled', 'no-answer', 'busy', 'failed'];
  if (CallSid && TERMINAL_CALL.includes(CallStatus)) {
    require('../services/bulkCallService').onCallEnded(CallSid, CallStatus);
  }

  try {
    const lead = await Lead.findById(leadId);
    if (!lead) return;

    const attempt = lead.callAttempts.find(a => a.callSid === CallSid);
    if (attempt) {
      attempt.status   = CallStatus;
      attempt.duration = parseInt(CallDuration) || 0;
      attempt.endTime  = new Date();
    }

    // The call is over — clear the "calling" state immediately so the UI flips
    // back to "Call". Summaries/emails below can take several seconds.
    const TERMINAL = ['completed', 'canceled', 'no-answer', 'busy', 'failed'];
    if (TERMINAL.includes(CallStatus)) {
      if (lead.status === 'calling') lead.status = 'contacted';
      await lead.save();
      _notifyLeadUpdated(lead._id);
    }

    // ── Billing capture ──────────────────────────────────────────────────────
    // On any terminal call status, record the ACTUAL Twilio cost. Twilio's price
    // is usually not ready yet at this moment, so this creates/refreshes a
    // 'pending' row; billingPoller finalizes it once Twilio populates the price.
    // Fire-and-forget + idempotent (keyed on call_sid) — never blocks the webhook.
    const TERMINAL_STATUSES = ['completed', 'canceled', 'no-answer', 'busy', 'failed'];
    if (CallSid && TERMINAL_STATUSES.includes(CallStatus)) {
      billingSvc.captureFromCall(CallSid, { lead, callStatus: CallStatus }).catch(() => {});

      // ── Prep365 outcome reporting ──────────────────────────────────────────
      const isPrep365 = lead.source === 'Prep365' || lead.qualification?.prep365OutreachId || lead.campaignId === '4b6bb650-e951-4607-9624-02485f9f9d1c';
      // Automated (Test/Production) calls: record the final status in the automation call history.
      if (lead.qualification?.prep365Automation) {
        require('../services/prep365Automation').onCallTerminal(lead, attempt, {
          status: CallStatus, duration: CallDuration, callId: CallSid, answeredBy: req.body.AnsweredBy || '', voicemailLeft: req.body.VoicemailLeft === '1',
        }).catch(() => {});
      }
      const prep365OutreachId = lead.qualification?.prep365OutreachId || attempt?.prep365OutreachId;
      if (prep365OutreachId) {
        const prep365Svc = require('../services/prep365Service');
        const reachedMachine = /machine|fax|voicemail/i.test(req.body.AnsweredBy || '');
        let outcomeStatus = 'completed';
        let answeredBy = 'human';
        if (reachedMachine) {
          outcomeStatus = 'no_answer';
          answeredBy = 'voicemail';
        } else if (['no-answer', 'busy', 'canceled'].includes(CallStatus)) {
          outcomeStatus = 'no_answer';
          answeredBy = 'unknown';
        } else if (CallStatus === 'failed') {
          outcomeStatus = 'failed';
          answeredBy = 'unknown';
        } else if (CallStatus === 'completed') {
          outcomeStatus = 'completed';
          answeredBy = 'human';
        }

        const finalDur = parseInt(CallDuration) || attempt?.duration || 0;
        if (attempt) {
          attempt.duration = finalDur;
          attempt.durationSeconds = finalDur;
          attempt.answeredBy = answeredBy;
          attempt.status = outcomeStatus;
        }
        await lead.save();

        const outcomeText = attempt?.aiSummary || (outcomeStatus === 'completed' ? `Prep365 check-in call completed. Duration: ${finalDur}s` : `Call ${outcomeStatus}. Duration: ${finalDur}s`);
        prep365Svc.reportCallResult({
          outreachId: prep365OutreachId,
          callId: CallSid,
          status: outcomeStatus,
          outcome: outcomeText,
          summary: outcomeText,
          providerCallId: CallSid,
          durationSeconds: finalDur,
          answeredBy,
          transcript: attempt?.transcript || '',
          transcriptUrl: attempt?.transcriptUrl || null,
          recordingUrl: attempt?.recordingUrl || null,
          followUpRequested: Boolean(attempt?.followUpRequested || false),
          optOut: Boolean(lead.status === 'do-not-call' || attempt?.optOut),
          callbackUrl: lead.qualification?.prep365CallbackUrl,
          studentName: lead.qualification?.prep365StudentName || lead.fullName,
          studentEmail: lead.email,
          grade: lead.grade,
          recipientType: lead.qualification?.prep365RecipientType || 'student',
          recipientName: lead.fullName,
          phone: lead.phone,
          reasons: Array.isArray(lead.qualification?.prep365Reasons) ? lead.qualification.prep365Reasons.map(r => r.label || r.code).join('; ') : ''
        }).catch(err => logger.error('[Prep365] Failed to report call result', { msg: err.message }));
      }
      if (isPrep365) {
        sessions.delete(leadId);
        return; // Prep365 students are paying students — skip admissions emails, callbacks, follow-ups
      }
    }

    // Callback Request specific status management
    const cb = await CallbackRequest.findOne({ leadId: lead._id, status: 'Calling' });
    if (cb) {
      if (CallStatus === 'completed') {
        cb.status = 'Completed';
        cb.notes = `Call completed successfully. Duration: ${CallDuration}s.`;
        await cb.save();
      } else if (CallStatus === 'canceled') {
        cb.status = 'Cancelled';
        cb.notes = 'Call cancelled.';
        await cb.save();
      } else if (['no-answer', 'busy', 'failed'].includes(CallStatus)) {
        if (cb.retryCount === 1) {
          cb.status = 'Scheduled';
          cb.scheduledAt = new Date(Date.now() + 15 * 60 * 1000);
          lead.nextScheduledCall = cb.scheduledAt;
          cb.notes = 'First attempt unanswered. Retry scheduled in 15 minutes.';
          await cb.save();
          await lead.save();
        } else if (cb.retryCount === 2) {
          cb.status = 'Scheduled';
          cb.scheduledAt = new Date(Date.now() + 2 * 3600 * 1000);
          lead.nextScheduledCall = cb.scheduledAt;
          cb.notes = 'Second attempt unanswered. Retry scheduled in 2 hours.';
          await cb.save();
          await lead.save();
        } else {
          cb.status = 'No Answer';
          lead.nextScheduledCall = null;
          cb.notes = 'Third attempt unanswered. Callback request marked as No Answer.';
          await cb.save();
          await lead.save();

          // Send admin notification
          const subject = `⚠️ Missed Callback Request: ${lead.fullName}`;
          const content = `Callback request for student ${lead.fullName} (${lead.phone}) went unanswered 3 times and is now marked as No Answer (Missed).`;
          emailSvc.sendAdminNotification(subject, content).catch(() => {});
        }
      }
    }

    if (CallStatus === 'completed') {
      const session = sessions.get(leadId);
      const followUpEligible = !!session?.history?.some(m => m.role === 'user' && m.content?.trim())
        && session._endReason !== 'ended-by-caller-decline';
      if (session) {
        await _finaliseCall(lead, session, CallSid, 'completed');
        sessions.delete(leadId);
      } else {
        // No active session (server restarted, AMD hangup, or call ended
        // before any conversation turn). Still clear the "calling" status so
        // the lead never gets stuck — and persist the attempt update above.
        if (lead.status === 'calling') lead.status = 'contacted';
        await lead.save();
        logger.info(`Call completed for ${lead.fullName} with no active session — status reset to contacted`);
      }

      // Parent campaign: always send the parent summary email (answered variant).
      // Deduped on CallSid so an AMD-voicemail email already sent isn't overwritten.
      const _ct = await _resolveCampaignType(req.query.campaignId, lead);
      if (PARENT_CAMPAIGN_TYPES.includes(_ct)) {
        setImmediate(() => {
          _sendParentCampaignEmailOnce(lead, _ct, 'completed', CallSid).catch(e => logger.error('Parent email failed', e));
        });
      } else if (followUpEligible) {
        setImmediate(() => _sendPostCallFollowUp(lead, CallSid).catch(e => logger.error('Post-call follow-up failed', { msg: e.message })));
      }
    }

    if (CallStatus === 'canceled') {
      if (lead.status === 'calling') lead.status = 'contacted';
      sessions.delete(leadId);
      await lead.save();

      const _ct = await _resolveCampaignType(req.query.campaignId, lead);
      if (PARENT_CAMPAIGN_TYPES.includes(_ct)) {
        setImmediate(() => {
          _sendParentCampaignEmailOnce(lead, _ct, 'canceled', CallSid).catch(e => logger.error('Parent email failed', e));
        });
      }
    }

    if (['no-answer','busy','failed'].includes(CallStatus)) {
      sessions.delete(leadId);
      // The call happened — show the real outcome, not "queued" (which reads as
      // "still waiting to be called").
      lead.status = CallStatus === 'failed' ? 'failed' : 'no-answer';

      // Lost only after CALL_MAX_ATTEMPTS calls in a row went unanswered. A
      // lifetime count would also include answered calls and mark a student
      // Lost after a single miss.
      const UNREACHED = ['no-answer', 'busy', 'failed', 'voicemail'];
      let unreachedStreak = 0;
      for (const a of [...(lead.callAttempts || [])].reverse()) {
        if (!a.callSid && a.status === 'failed') continue; // never placed — not an attempt to reach them
        if (!UNREACHED.includes(a.status)) break;
        unreachedStreak++;
      }

      // Schedule retry if attempts remain
      if (unreachedStreak < cfg.call.maxAttempts) {
        const retryMs = cfg.call.retryDelayMinutes * 60 * 1000;
        lead.nextRetryAt = new Date(Date.now() + retryMs);
      } else {
        lead.status = 'lost';
      }

      await lead.save();
      _notifyLeadUpdated(lead._id);

      // Mark pending ai-call follow-up as failed
      const FollowUp = require('../models/FollowUp');
      const fu = await FollowUp.findOne({ leadId: lead._id, completed: false, result: 'ai-call-initiated' });
      if (fu) {
        fu.result = `ai-call-failed:${CallStatus}`;
        await fu.save();
      }

      // Email: parent campaigns always get the parent summary email (unable to
      // reach); other campaigns get the standard no-answer email.
      const _ct = await _resolveCampaignType(req.query.campaignId, lead);
      if (PARENT_CAMPAIGN_TYPES.includes(_ct)) {
        _sendParentCampaignEmailOnce(lead, _ct, CallStatus, CallSid).catch(() => {});
      } else {
        setImmediate(() => emailSvc.sendNoAnswer(lead).catch(() => {}));
      }

      // Update sheet
      setImmediate(() => sheetsSvc.updateRow(lead.sheetRowIndex, {
        status:  CallStatus === 'no-answer' ? 'No Answer' : 'Failed',
        score:   lead.leadScore,
        summary: `Call ${CallStatus} on attempt ${lead.totalCallAttempts}.`,
      }).catch(() => {}));
    }
  } catch (err) {
    logger.error('webhook/status error', { msg: err.message });
  }
});

// ── Recording ready ────────────────────────────────────────────────────────────
router.post('/call/recording', async (req, res) => {
  const { leadId } = req.query;
  const { RecordingUrl, RecordingSid, RecordingStatus, ErrorCode } = req.body;
  res.sendStatus(200);

  try {
    const lead = await Lead.findById(leadId);
    if (!lead) return;

    // Match by CallSid for accuracy; fall back to the last attempt
    const { CallSid: recCallSid } = req.body;
    let attempt = recCallSid
      ? lead.callAttempts.find(a => a.callSid === recCallSid)
      : null;
    if (!attempt && lead.callAttempts.length) {
      attempt = lead.callAttempts[lead.callAttempts.length - 1];
    }

    if (attempt) {
      if (RecordingStatus === 'failed' || RecordingStatus === 'absent') {
        attempt.recordingUrl = 'FAILED';
        attempt.recordingError = ErrorCode || 'Unknown Twilio Error';
        logger.error(`Recording failed for ${lead.fullName} (Status: ${RecordingStatus}, Error: ${ErrorCode})`);
      } else if (RecordingUrl) {
        attempt.recordingUrl = `${RecordingUrl}.mp3`;
        logger.info(`Recording saved for ${lead.fullName}: ${RecordingUrl}`);
      }
    }
    await lead.save();
  } catch (err) {
    logger.error('webhook/recording error', { msg: err.message });
  }
});

// ── Brevo email event webhook (delivered / opened / click) ────────────────────
// OPTIONAL: point Brevo → Transactional → Settings → Webhook at this URL to
// record open/click status on parent-campaign emails. Correlates via the
// in-memory messageId → lead index (best-effort; survives until restart).
router.post('/email/brevo', async (req, res) => {
  res.sendStatus(200);
  try {
    const events = Array.isArray(req.body?.items) ? req.body.items
                 : Array.isArray(req.body) ? req.body : [req.body];
    for (const ev of events) {
      if (!ev) continue;
      const msgId = ev['message-id'] || ev.messageId || ev.message_id;
      const type  = String(ev.event || ev.type || '').toLowerCase();
      if (!msgId) continue;
      const ref = _emailMsgIndex.get(String(msgId));
      if (!ref) continue;

      const lead = await Lead.findById(ref.leadId);
      if (!lead || !Array.isArray(lead.emailsSent)) continue;
      const entry = lead.emailsSent.find(e => e.messageId === msgId);
      if (!entry) continue;

      if (['opened', 'unique_opened', 'open'].includes(type))        entry.openStatus = true;
      if (['click', 'clicked'].includes(type))                       entry.clickStatus = true;
      if (['delivered'].includes(type))                              entry.deliveredStatus = true;
      if (['hard_bounce', 'soft_bounce', 'blocked', 'spam', 'invalid_email', 'error', 'deferred'].includes(type)) {
        entry.status = 'failed';
        entry.deliveryError = type;
      }
      await lead.save();
      try { require('./crm').broadcastUpdate('parent-email-event', { leadId: ref.leadId, event: type }); } catch (_) {}
    }
  } catch (err) {
    logger.error('webhook/email/brevo error', { msg: err.message });
  }
});

// ── Brevo Inbound Email Webhook ────────────────────────────────────────────
// Receives inbound parsed emails from Brevo
router.post('/email/inbound/brevo', async (req, res) => {
  res.sendStatus(200);
  try {
    const items = req.body.items || [req.body];
    for (const item of items) {
      if (!item) continue;
      const subject = item.Subject || '';
      const body = item.RawTextBody || item.RawHtmlBody || '';
      const fromEmail = item.From?.Address || item.from || '';
      const fromName = item.From?.Name || fromEmail.split('@')[0];

      if (fromEmail) {
        logger.info(`Received inbound email from ${fromEmail} via Brevo Webhook`);
        await poller.processEmail(subject, body, fromEmail, fromName, item);
      }
    }
  } catch (err) {
    logger.error('webhook/email/inbound/brevo error', { msg: err.message });
  }
});

// ── Internal: parse a verbally confirmed meeting time into a Date ────────────
/**
 * Given AI-extracted scheduledTime ("HH:MM") and scheduledDate ("today"/"tomorrow"/day name),
 * returns a Date object in ET, defaulting gracefully when parts are missing.
 */
function _parseMeetingTime(scheduledTime, scheduledDate) {
  const moment = require('moment-timezone');
  const TZ = 'America/New_York';
  const now = moment().tz(TZ);

  // Resolve the date part
  let base;
  if (!scheduledDate || scheduledDate === 'today') {
    base = now.clone();
  } else if (scheduledDate === 'tomorrow') {
    base = now.clone().add(1, 'day');
  } else {
    // Try to match a day name ("Monday", "Tuesday", etc.)
    const dayNames = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
    const targetDay = dayNames.indexOf(scheduledDate.toLowerCase());
    if (targetDay !== -1) {
      base = now.clone();
      const diff = (targetDay - now.day() + 7) % 7 || 7; // always future
      base.add(diff, 'days');
    } else {
      base = now.clone().add(1, 'day'); // safe fallback
    }
  }

  // Resolve the time part
  if (scheduledTime) {
    const timeMatch = scheduledTime.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
    if (timeMatch) {
      let hh = parseInt(timeMatch[1], 10);
      const mm = parseInt(timeMatch[2] || '0', 10);
      const ampm = (timeMatch[3] || '').toLowerCase();
      if (ampm === 'pm' && hh < 12) hh += 12;
      if (ampm === 'am' && hh === 12) hh = 0;
      base.hour(hh).minute(mm).second(0).millisecond(0);
    } else {
      // Fallback if parsing fails
      base.hour(11).minute(0).second(0).millisecond(0);
    }
  } else {
    // No time extracted — default to 11:00 AM
    base.hour(11).minute(0).second(0).millisecond(0);
  }

  // If the resolved time is in the past, push to the same time tomorrow
  if (base.isBefore(now)) {
    base.add(1, 'day');
  }

  return base.toDate();
}

// ── Internal: finalise a Prep365 check-in call ────────────────────────────────
async function _finalisePrep365Call(lead, session, callSid, { summary = '', status = 'completed', followUpRequested = false, optOut = false } = {}) {
  if (session?._finalised) return;
  if (session) { session._finalised = true; session._endReason = 'prep365-completed'; }
  try {
    const transcript = (session.history || [])
      .map(m => `${m.role === 'user' ? 'Caller' : 'Annie'}: ${m.content}`)
      .join('\n');

    lead.status = optOut ? 'do-not-call' : 'contacted';
    let attempt = callSid ? (lead.callAttempts || []).find(a => a.callSid === callSid) : null;
    if (!attempt && lead.callAttempts && lead.callAttempts.length) {
      attempt = lead.callAttempts[lead.callAttempts.length - 1];
    }
    if (attempt) {
      attempt.transcript = transcript;
      attempt.aiSummary = summary;
      attempt.status = status;
      attempt.followUpRequested = followUpRequested;
      attempt.optOut = optOut;
    }
    await lead.save();

    const outreachId = lead.qualification?.prep365OutreachId || attempt?.prep365OutreachId;
    if (outreachId) {
      const prep365Svc = require('../services/prep365Service');
      const durSec = attempt?.duration || 45;
      await prep365Svc.reportCallResult({
        outreachId,
        callId: callSid,
        status: status || 'completed',
        summary,
        outcome: summary,
        providerCallId: callSid,
        durationSeconds: durSec,
        answeredBy: 'human',
        transcript: transcript || attempt?.transcript || '',
        transcriptUrl: attempt?.transcriptUrl || null,
        recordingUrl: attempt?.recordingUrl || null,
        followUpRequested,
        optOut,
        callbackUrl: lead.qualification?.prep365CallbackUrl,
        studentName: lead.qualification?.prep365StudentName || lead.fullName,
        studentEmail: lead.email,
        grade: lead.grade,
        recipientType: lead.qualification?.prep365RecipientType || 'student',
        recipientName: lead.fullName,
        phone: lead.phone,
        reasons: Array.isArray(lead.qualification?.prep365Reasons) ? lead.qualification.prep365Reasons.map(r => r.label || r.code).join('; ') : ''
      });
    }
  } catch (err) {
    logger.error('Error finalising Prep365 call:', err);
  }
}

// ── Internal: finalise a completed call ───────────────────────────────────────
async function _finaliseCall(lead, session, callSid, reason) {
  // If this is a Prep365 student, strictly use Prep365 finalization
  const isPrep365 = lead.source === 'Prep365' || lead.campaignId === '4b6bb650-e951-4607-9624-02485f9f9d1c' || lead.qualification?.prep365OutreachId;
  if (isPrep365) {
    return _finalisePrep365Call(lead, session, callSid, { summary: `Prep365 check-in ${reason}`, status: 'completed' });
  }

  // Several paths end a call (AI [END_CALL] + Telnyx hangup status) — only the
  // first one summarises/saves, so the call isn't finalised twice.
  if (session?._finalised) return;
  if (session) { session._finalised = true; session._endReason = reason; }
  try {
    const transcript = (session.history || [])
      .map(m => `${m.role === 'user' ? 'Caller' : 'AI'}: ${m.content}`)
      .join('\n');

    const sentiment  = detectSentiment(transcript);
    const aiSummary  = transcript.length > 80
      ? await aiSvc.summariseCall(transcript, lead)
      : `Call ${reason}. No significant transcript.`;

    // Extract qualification data from transcript
    if (transcript.length > 80) {
      const qual = await aiSvc.extractQualification(transcript);
      lead.qualification = { ...(lead.qualification || {}), ...qual };
    }

    // ── POST-CALL MEETING RESCUE ──────────────────────────────────────────────
    // If the AI verbally confirmed a consultation during the call but the formal
    // /slots → /book pipeline was never triggered, the meeting record is missing.
    // We detect this and retroactively create the full meeting record here.
    const supabase = require('../db/supabase');
    const { data: sqlMeetings } = await supabase
      .from('meetings')
      .select('id, scheduled_at')
      .eq('lead_id', lead._id);

    // A meeting is already saved ONLY if there is an upcoming scheduled meeting in the meetings table
    const hasFutureSqlMeeting = sqlMeetings && sqlMeetings.some(m => new Date(m.scheduled_at) > new Date());
    const meetingAlreadySaved = !!hasFutureSqlMeeting;

    const lowerTranscript = transcript.toLowerCase();
    const hasConfirmationPhrase = 
      lowerTranscript.includes('successfully scheduled') ||
      lowerTranscript.includes('confirmed for') ||
      lowerTranscript.includes('booked you in') ||
      lowerTranscript.includes('all set for') ||
      lowerTranscript.includes('scheduled your free') ||
      lowerTranscript.includes('meeting has been successfully scheduled');

    if (!meetingAlreadySaved && (transcript.length > 80 || hasConfirmationPhrase)) {
      try {
        const campaign = session?.campaign || campaignReg.getCampaign(lead.campaignId, lead);
        const detection = await detectMeetingFromTranscript(transcript, lead, campaign);
        if (detection.booked || hasConfirmationPhrase) {
          logger.info(`✅ Post-call meeting rescue triggered for ${lead.fullName} — time: ${detection.rawTime || 'pre-existing'}`);

          // Parse the verbally confirmed time into a real Date (only reuse if it is in the future)
          let scheduledAt = (lead.meeting?.scheduledAt && new Date(lead.meeting.scheduledAt) > new Date())
            ? new Date(lead.meeting.scheduledAt) 
            : _parseMeetingTime(detection.scheduledTime, detection.scheduledDate);

          // Verify availability before booking (if busy, find next available)
          try {
            const calendarSvc = require('../services/calendarService');
            const moment = require('moment-timezone');
            const checkStart = moment(scheduledAt).tz('America/New_York');
            const checkEnd = checkStart.clone().add(30, 'minutes');
            
            const busy = await calendarSvc._getBusy(checkStart, checkEnd);
            const isBusy = busy.some(b => moment(b.start).isBefore(checkEnd) && moment(b.end).isAfter(checkStart));
            
            if (isBusy) {
              logger.warn(`Slot ${scheduledAt.toISOString()} was busy! Automatically finding the next available slot.`);
              const nextSlots = await calendarSvc.getAvailableSlots(1, 30, 10);
              if (nextSlots && nextSlots.length) {
                scheduledAt = new Date(nextSlots[0].start);
                logger.info(`Next available slot found: ${scheduledAt.toISOString()}`);
              }
            }
          } catch (e) {
            logger.error('Error verifying slot availability in rescue', e);
          }

          // Generate a unique LiveKit room name and meeting URL
          const roomName = (lead.meeting?.scheduledAt && new Date(lead.meeting.scheduledAt) > new Date())
            ? (lead.meeting.roomName || livekitSvc.generateRoomName(lead))
            : livekitSvc.generateRoomName(lead);

          const jitsiUrl = (lead.meeting?.scheduledAt && new Date(lead.meeting.scheduledAt) > new Date())
            ? (lead.meeting.meetLink || livekitSvc.generateMeetingUrl(roomName))
            : livekitSvc.generateMeetingUrl(roomName);

          // Save meeting on the lead and schedule reminders
          const meetingService = require('../services/meetingService');
          await meetingService.createMeetingAndReminders(lead, {
            meetLink:    jitsiUrl,
            roomName:    roomName,
            scheduledAt: scheduledAt,
          });

          logger.info(`📅 Meeting rescue: scheduled at ${scheduledAt.toISOString()} | link: ${jitsiUrl}`);

          // Fire post-booking tasks asynchronously — never crash _finaliseCall
          setImmediate(async () => {
            try {
              const moment = require('moment-timezone');
              const scheduledET = moment(scheduledAt).tz('America/New_York');
              await sheetsSvc.updateRow(lead.sheetRowIndex, {
                status:      'Meeting Scheduled',
                score:       lead.leadScore,
                summary:     `[Auto-rescued] Meeting confirmed for ${scheduledET.format('MMM Do [at] h:mm A z')}.`,
                meetingDate: scheduledET.format('YYYY-MM-DD'),
                meetingTime: scheduledET.format('h:mm A z'),
                meetLink:    jitsiUrl,
              });
              await emailSvc.sendMeetingConfirmation(lead, campaign?.type);
              logger.info(`✅ Post-call rescue tasks complete for ${lead.fullName}`);
            } catch (e) {
              logger.error('Post-call meeting rescue tasks failed', { msg: e.message });
            }
          });
        }
      } catch (rescueErr) {
        logger.error('Post-call meeting rescue error', { msg: rescueErr.message });
      }
    }
    // ── END POST-CALL MEETING RESCUE ──────────────────────────────────────────

    // Update or create call attempt record
    let attempt = callSid ? lead.callAttempts.find(a => a.callSid === callSid) : null;
    if (!attempt && lead.callAttempts.length) attempt = lead.callAttempts[lead.callAttempts.length - 1];
    if (attempt) {
      attempt.transcript = transcript;
      attempt.sentiment  = sentiment;
      attempt.aiSummary  = aiSummary;
      attempt.status     = 'completed';
    }

    // Recalculate score
    const { score, category } = scoreLead(lead);
    lead.leadScore    = score;
    lead.leadCategory = category;

    // --- PREVENT RACE CONDITION OVERWRITE ---
    // The /book endpoint might have run concurrently and saved the meeting.
    // We must fetch the latest DB state to ensure we don't erase the meeting.
    const freshLead = await Lead.findById(lead._id);
    const nowTime = new Date();
    const hasMeeting = (lead.meeting?.scheduledAt && new Date(lead.meeting.scheduledAt) > nowTime) || 
                       (freshLead?.meeting?.scheduledAt && new Date(freshLead.meeting.scheduledAt) > nowTime);

    if (hasMeeting) {
      lead.status = 'meeting-scheduled';
      lead.meetingStatus = 'Booked';
      lead.isQualified = true;
      if (freshLead && freshLead.meeting) {
        lead.meeting = freshLead.meeting;
      }
      
      // Send confirmation email asynchronously upon call finalization to guarantee delivery
      setImmediate(async () => {
        try {
          const campaign = session?.campaign || campaignReg.getCampaign(lead.campaignId, lead);
          await emailSvc.sendMeetingConfirmation(lead, campaign?.type);
          logger.info(`✅ Post-call finalization confirmation email dispatched for ${lead.fullName}`);
        } catch (e) {
          logger.error('Finalization email send failed', { msg: e.message });
        }
      });

      // Notify dashboards immediately
      try {
        const crmRouter = require('./crm');
        if (crmRouter.broadcastUpdate) {
          crmRouter.broadcastUpdate('meeting-booked', { leadId: lead._id });
        }
      } catch (sseErr) {
        logger.error('SSE update broadcast failed', sseErr);
      }
    } else if (lead.status === 'calling' || lead.status === 'contacted') {
      if (lead.status === 'calling') lead.status = 'contacted';
    }
    await lead.save();
    _notifyLeadUpdated(lead._id);

    // Update sheet
    await sheetsSvc.updateRow(lead.sheetRowIndex, {
      status:  lead.status,
      score,
      summary: aiSummary.slice(0, 500),
    });

    // Mark pending ai-call follow-up as completed
    const FollowUp = require('../models/FollowUp');
    const fu = await FollowUp.findOne({ leadId: lead._id, completed: false, result: 'ai-call-initiated' });
    if (fu) {
      fu.completed = true;
      fu.completedAt = new Date();
      fu.result = 'ai-call-completed';
      await fu.save();
    }

    logger.info(`Call finalised for ${lead.fullName} | score=${score} | sentiment=${sentiment}`);
  } catch (err) {
    logger.error('_finaliseCall error', { msg: err.message });
  }
}

// Push a live update so dashboards drop the "Stop Call" button right away
// instead of waiting for their 30s poll.
function _notifyLeadUpdated(leadId) {
  try {
    const crm = require('./crm');
    if (crm.broadcastUpdate) crm.broadcastUpdate('lead-updated', { leadId });
  } catch (e) {
    logger.error('SSE update broadcast failed', e);
  }
}

async function _markAttempt(lead, callSid, status) {
  lead.totalCallAttempts += 1;
  lead.callAttempts.push({
    attemptNumber: lead.totalCallAttempts,
    callSid,
    startTime: new Date(),
    endTime:   new Date(),
    status,
  });
  lead.lastCallAt = new Date();
  await lead.save();
}

module.exports = router;


