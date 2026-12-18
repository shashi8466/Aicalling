const express = require('express');
const router = express.Router();
const axios = require('axios');
const xml2js = require('xml2js');
const logger = require('../logger');
const qs = require('querystring');
const telnyxBilling = require('../services/telnyxBilling');

const TELNYX_API_KEY = process.env.TELNYX_API_KEY;

async function telnyxPost(path, payload) {
  try {
    const res = await axios.post(`https://api.telnyx.com/v2${path}`, payload, {
      headers: { 
        'Authorization': `Bearer ${TELNYX_API_KEY}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      }
    });
    return res;
  } catch (err) {
    const status = err.response?.status;
    const errorData = err.response?.data;
    logger.error(`[CALL] TTS/Telnyx API Error [${path}]: HTTP ${status || 'N/A'}`);
    if (errorData) {
      logger.error(`[CALL] Telnyx error payload: ${JSON.stringify(errorData)}`);
    } else {
      logger.error(`[CALL] Telnyx error message: ${err.message}`);
    }
    throw err;
  }
}

// In-memory state to track Call Control mapping to Lead ID and Campaign info
const activeCalls = new Map();
// Sessions that already hung up — stops late events from resurrecting state.
const endedCalls = new Set();

router.post('/', async (req, res) => {
  res.sendStatus(200); // Always ack Telnyx Webhook quickly
  const event = req.body?.data;
  if (!event) return;

  const eventType = event.event_type;
  const payload = event.payload;
  const callControlId = payload.call_control_id;
  const callSessionId = payload.call_session_id;
  const occurredAt = event.occurred_at;

  try {
    // Telnyx echoes client_state on every event, so state can be rebuilt if
    // call.initiated was missed (e.g. server restarted mid-call).
    if (endedCalls.has(callSessionId)) return;
    if (!activeCalls.has(callSessionId) && payload.client_state) {
      try {
        const state = JSON.parse(Buffer.from(payload.client_state, 'base64').toString('utf8'));
        activeCalls.set(callSessionId, state);
      } catch (e) {
        logger.warn(`[CALL] Could not decode client_state: ${e.message}`);
      }
    }

    const state = activeCalls.get(callSessionId);
    if (!state) return;

    if (eventType === 'call.initiated') {
      telnyxBilling.onInitiated({ callControlId, payload, occurredAt, state });
    } else if (eventType === 'call.answered') {
      state.answered = true;
      state.answeredAt = occurredAt || new Date().toISOString();
      telnyxBilling.onAnswered({ callControlId, occurredAt: state.answeredAt });
      logger.info(`[CALL] call.answered received for call_control_id=${callControlId}`);
      logger.info(`[CALL] campaign_type = ${state.params?.campaignId ? 'campaign' : 'custom'}`);
      logger.info(`[CALL] starting TTS via Twilio Flow`);
      
      // Start background speech transcription
      telnyxPost(`/calls/${callControlId}/actions/transcription_start`, {
        language: 'en'
      }).catch(e => logger.error(`[CALL] Failed to start transcription: ${e.message}`));

      // Start call recording
      telnyxPost(`/calls/${callControlId}/actions/record_start`, {
        format: 'mp3',
        channels: 'single',
        play_beep: false
      }).catch(e => logger.warn(`[CALL] Telnyx record_start warning: ${e.message}`));

      // Prep365 automated student announcements: wait briefly for answering-machine
      // detection, so a voicemail gets a message after the beep instead of Annie
      // talking over the greeting. People hear the reminder after <= AMD_WAIT_MS.
      const vmLead = await voicemailLeadFor(state);
      if (vmLead) {
        state.vmLead = vmLead;
        state.awaitAmd = true;
        if (state.amdResult) await onAmdResult(callControlId, state);
        else state.amdTimer = setTimeout(() => {
          if (!state.awaitAmd) return;
          state.awaitAmd = false;
          logger.info(`[CALL] No AMD result within ${AMD_WAIT_MS} ms — starting the reminder`);
          startFlow(callControlId, state);
        }, AMD_WAIT_MS);
      } else {
        // Trigger the start of the Twilio webhook flow
        await startFlow(callControlId, state);
      }

    } else if (eventType === 'call.machine.premium.detection.ended' || eventType === 'call.machine.detection.ended') {
      state.amdResult = payload.result || '';
      logger.info(`[CALL] AMD result for call_control_id=${callControlId}: ${state.amdResult}`);
      telnyxBilling.onAmd({ callControlId, result: state.amdResult });
      if (state.awaitAmd) await onAmdResult(callControlId, state);
    } else if (eventType === 'call.machine.premium.greeting.ended' || eventType === 'call.machine.greeting.ended') {
      logger.info(`[CALL] Voicemail greeting ended for call_control_id=${callControlId}: ${payload.result || ''}`);
      if (state.awaitBeep) await leaveVoicemail(callControlId, state);
    } else if (eventType === 'call.speak.started' || eventType === 'call.playback.started') {
      logger.info(`[CALL] TTS started for call_control_id=${callControlId}`);
    } else if (eventType === 'call.speak.ended' || eventType === 'call.playback.ended') {
      logger.info(`[CALL] TTS completed for call_control_id=${callControlId}`);
      
      if (state.isGathering) {
        // Wait for 5 seconds of silence before assuming they didn't speak
        state.gatherTimeout = setTimeout(() => {
          if (state.isGathering) {
            state.isGathering = false;
            logger.info(`[CALL] Silence timeout reached, sending empty speech`);
            driveTwilioFlow(callControlId, state, state.nextActionUrl, { SpeechResult: '' });
          }
        }, 5000);
      } else if (state.redirectUrl) {
        await driveTwilioFlow(callControlId, state, state.redirectUrl);
      } else if (state.hangupAfterSpeak) {
        logger.info(`[CALL] Hanging up after speak as requested by TwiML`);
        await hangupCall(callControlId);
      }
    } else if (eventType === 'call.transcription') {
      const isFinal = payload.transcription_data?.is_final;
      const transcript = payload.transcription_data?.transcript?.trim();
      
      if (isFinal && transcript && state.isGathering) {
        clearTimeout(state.gatherTimeout);
        state.isGathering = false;
        logger.info(`[CALL] Transcription received: "${transcript}"`);
        await driveTwilioFlow(callControlId, state, state.nextActionUrl, { SpeechResult: transcript });
      }
    } else if (eventType === 'call.recording.saved') {
      const recUrls = payload.recording_urls || payload.public_recording_urls || {};
      const recUrl = recUrls.mp3 || recUrls.wav || payload.download_urls?.mp3 || payload.download_urls?.wav;
      logger.info(`[CALL] Recording saved for call_control_id=${callControlId}: ${recUrl || 'n/a'}`);
      if (recUrl) {
        await handleRecordingSaved(callControlId, recUrl);
      }
    } else if (eventType === 'call.hangup' || eventType === 'call.completed') {
      activeCalls.delete(callSessionId);
      endedCalls.add(callSessionId);
      setTimeout(() => endedCalls.delete(callSessionId), 10 * 60 * 1000);
      if (state.gatherTimeout) clearTimeout(state.gatherTimeout);
      clearTimeout(state.amdTimer); clearTimeout(state.beepTimer);
      state.awaitAmd = false; state.awaitBeep = false;
      state.isGathering = false;
      state.ended = true;

      const callStatus = mapHangupStatus(payload.hangup_cause, state.answered);
      // Talk time runs from answer to hangup (ring time isn't billed).
      const answeredMs = Date.parse(state.answeredAt);
      const endMs = Date.parse(payload.end_time || occurredAt) || Date.now();
      const duration = answeredMs && endMs > answeredMs ? Math.round((endMs - answeredMs) / 1000) : 0;
      logger.info(`[CALL] Call ended for call_control_id=${callControlId} cause=${payload.hangup_cause || 'n/a'} → ${callStatus}`);

      telnyxBilling.onHangup({ callControlId, payload, occurredAt, state, callStatus });

      // A voicemail/fax pickup is still billed as answered, but for the lead it
      // counts as not reached — they get the no-answer email and a retry.
      const reachedMachine = /machine|fax|voicemail/i.test(state.amdResult || '');
      let answeredBy = 'human';
      let mappedStatus = callStatus;
      if (reachedMachine) {
        mappedStatus = 'no-answer';
        answeredBy = 'voicemail';
      } else if (callStatus === 'completed') {
        answeredBy = 'human';
      } else if (['no-answer', 'busy', 'canceled'].includes(callStatus)) {
        mappedStatus = 'no-answer';
        answeredBy = 'unknown';
      } else {
        mappedStatus = 'failed';
        answeredBy = 'unknown';
      }

      await driveTwilioFlow(callControlId, state, `/webhook/call/status`, {
        CallStatus: mappedStatus,
        CallDuration: String(duration),
        AnsweredBy: answeredBy,
        ...(state.voicemailLeft ? { VoicemailLeft: '1' } : {}),
      });
    }
  } catch (err) {
    logger.error('Telnyx Bridge error:', err);
  }
});

// ── Voicemail message for Prep365 student reminders ─────────────────────────
const AMD_WAIT_MS = Number(process.env.PREP365_AMD_WAIT_MS) || 4500;    // max wait for "human or machine?"
const BEEP_WAIT_MS = Number(process.env.PREP365_BEEP_WAIT_MS) || 25000; // max wait for the voicemail beep

/** The lead, if this call is an automated Prep365 student announcement (else null). */
async function voicemailLeadFor(state) {
  try {
    if (process.env.PREP365_VOICEMAIL === 'off') return null;
    const leadId = state.params?.leadId;
    if (!leadId) return null;
    const supabase = require('../db/supabase');
    const { data } = await supabase.from('leads').select('full_name, phone, qualification').eq('id', leadId).maybeSingle();
    if (!data) return null;
    const lead = { fullName: data.full_name, phone: data.phone, qualification: data.qualification || {} };
    return require('../campaigns/registry').isPrep365Announcement(lead) ? lead : null;
  } catch (e) {
    logger.warn(`[CALL] voicemail check failed: ${e.message}`);
    return null;
  }
}

function startFlow(callControlId, state) {
  if (state.flowStarted) return;
  state.flowStarted = true;
  clearTimeout(state.amdTimer);
  return driveTwilioFlow(callControlId, state, `/webhook/call/start`);
}

/** AMD answered while we were holding the reminder: person → reminder, machine → wait for the beep. */
async function onAmdResult(callControlId, state) {
  state.awaitAmd = false;
  clearTimeout(state.amdTimer);
  if (/^machine/i.test(state.amdResult || '')) {
    logger.info(`[CALL] Voicemail reached — waiting for the beep to leave the Prep365 reminder`);
    state.awaitBeep = true;
    state.beepTimer = setTimeout(() => leaveVoicemail(callControlId, state), BEEP_WAIT_MS);
    return;
  }
  await startFlow(callControlId, state);
}

/** Speak the short voicemail reminder, then hang up (see hangupAfterSpeak). */
async function leaveVoicemail(callControlId, state) {
  if (!state.awaitBeep || state.ended || state.flowStarted) return;
  state.awaitBeep = false;
  state.flowStarted = true;
  clearTimeout(state.beepTimer);
  let text = '';
  try { text = require('../campaigns/registry').prep365Voicemail(state.vmLead).text; } catch (e) { logger.warn(`[CALL] voicemail text failed: ${e.message}`); }
  if (!text) { await hangupCall(callControlId); return; }
  state.isGathering = false;
  state.redirectUrl = null;
  state.hangupAfterSpeak = true;
  state.voicemailLeft = true;
  logger.info(`[CALL] Leaving Prep365 voicemail for call_control_id=${callControlId}`);
  try {
    await telnyxPost(`/calls/${callControlId}/actions/speak`, { payload: toSsml(text), payload_type: 'ssml', voice: 'Polly.Joanna-Neural', language: 'en-US' });
  } catch (_) {
    try { await telnyxPost(`/calls/${callControlId}/actions/speak`, { payload: text, voice: 'Polly.Joanna-Neural', language: 'en-US' }); }
    catch (e) { state.voicemailLeft = false; await hangupCall(callControlId); }
  }
}

// A hangup can race with the caller hanging up first — Telnyx then rejects the
// command, which is harmless.
async function hangupCall(callControlId) {
  try {
    await telnyxPost(`/calls/${callControlId}/actions/hangup`, {});
  } catch (_) { /* call already ended */ }
}

// Translate Telnyx hangup_cause into the Twilio-style CallStatus that
// /webhook/call/status understands.
function mapHangupStatus(cause, answered) {
  if (answered) return 'completed';
  switch (cause) {
    case 'user_busy':
    case 'call_rejected':
      return 'busy';
    case 'timeout':
    case 'no_answer':
      return 'no-answer';
    case 'originator_cancel':
      return 'canceled';
    default:
      return 'failed';
  }
}

// Wrap text in SSML so acronyms are spelled out letter by letter — "SAT" is
// spoken "ess-ay-tee", never the word "sat". Upstream text may already have
// been rewritten to "S-A-T" / "S.A.T.", so all spellings are normalised.
function toSsml(text) {
  const escaped = text.trim()
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const spelled = escaped.replace(/\bS-A-T\b|\bS\.A\.T\b\.?|\bSAT\b/g,
    '<say-as interpret-as="characters">SAT</say-as>');
  return `<speak>${spelled}</speak>`;
}

async function driveTwilioFlow(callControlId, state, urlPath, twilioBody = {}) {
  // Once the call is gone, only the final status callback may still run.
  if (state.ended && !urlPath.startsWith('/webhook/call/status')) return;
  try {
    const port = process.env.PORT || 3000;
    
    // Add query parameters to the URL
    let fullUrl = `http://127.0.0.1:${port}${urlPath}`;
    if (!fullUrl.includes('?') && state.params) {
      const q = qs.stringify(state.params);
      if (q) fullUrl += `?${q}`;
    }

    const formData = qs.stringify({
      CallSid: callControlId,
      From: state.toPhone,
      To: process.env.TELNYX_PHONE_NUMBER,
      ...twilioBody
    });

    const res = await axios.post(fullUrl, formData, {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    });

    const twiml = res.data;
    
    // Some routes return 200 OK without XML, just ignore
    if (!twiml || typeof twiml !== 'string' || !twiml.trim().startsWith('<')) {
      return;
    }

    const parser = new xml2js.Parser({ explicitArray: false });
    const parsed = await parser.parseStringPromise(twiml);
    const responseNode = parsed.Response || {};

    let sayText = '';
    let gatherNode = null;
    let redirectUrl = null;
    let hangup = false;

    const extractText = (node) => {
      if (!node) return '';
      if (typeof node === 'string') return node;
      let text = '';
      if (node._) text += node._ + ' ';
      for (const [key, value] of Object.entries(node)) {
        if (key === '$' || key === '_') continue;
        if (Array.isArray(value)) {
          value.forEach(v => text += extractText(v) + ' ');
        } else {
          text += extractText(value) + ' ';
        }
      }
      return text.trim();
    };

    logger.info(`[CALL] Parsed TwiML Response`);

    let sayVoice = 'Polly.Joanna-Neural';
    let sayLanguage = 'en-US';

    if (responseNode.Say) {
      if (Array.isArray(responseNode.Say)) {
        sayText += responseNode.Say.map(extractText).join(' ');
        sayVoice = responseNode.Say[0]?.$?.voice || sayVoice;
      } else {
        sayText += extractText(responseNode.Say);
        sayVoice = responseNode.Say.$?.voice || sayVoice;
      }
    }
    
    if (responseNode.Gather) {
      gatherNode = responseNode.Gather;
      if (gatherNode.Say) {
        sayText += ' ' + extractText(gatherNode.Say);
        sayVoice = gatherNode.Say.$?.voice || sayVoice;
      }
    }
    
    sayText = sayText.trim();
    logger.info(`[CALL] Extracted speak payload: "${sayText}" with voice: ${sayVoice}`);

    if (responseNode.Redirect) {
      redirectUrl = typeof responseNode.Redirect === 'string' ? responseNode.Redirect : responseNode.Redirect._;
    }

    if (responseNode.Hangup !== undefined) {
      hangup = true;
    }

    state.nextActionUrl = gatherNode?.$?.action || null;
    state.redirectUrl = redirectUrl || null;
    state.isGathering = !!gatherNode;
    // If the XML wants to hang up after speaking, save that to state so we know to hang up on speak.ended
    state.hangupAfterSpeak = hangup && !gatherNode;

    if (sayText) {
      try {
        await telnyxPost(`/calls/${callControlId}/actions/speak`, {
          payload: toSsml(sayText),
          payload_type: 'ssml',
          voice: sayVoice,
          language: sayLanguage
        });
      } catch (e) {
        // SSML rejected — fall back to plain text so the call still speaks.
        await telnyxPost(`/calls/${callControlId}/actions/speak`, {
          payload: sayText.trim(),
          voice: sayVoice,
          language: sayLanguage
        });
      }
    } else if (redirectUrl) {
      logger.info(`[CALL] No speak payload, immediately following redirect to: ${redirectUrl}`);
      await driveTwilioFlow(callControlId, state, redirectUrl);
    } else if (hangup) {
      await hangupCall(callControlId);
    }
  } catch (err) {
    logger.error('driveTwilioFlow error:', err);
  }
}

async function handleRecordingSaved(callControlId, recUrl) {
  try {
    const Lead = require('../models/Lead');
    const prep365Svc = require('../services/prep365Service');
    // Prep365 call records (automated + manual): keep a permanent copy and re-sync.
    // Looked up by call id in the call ledger, so it never depends on finding the lead.
    require('../services/prep365Automation').onRecording(callControlId, recUrl)
      .catch(e => logger.warn(`[CALL] Prep365 recording attach failed: ${e.message}`));
    // Find the lead whose call_attempts contains this call. (Lead.findOne cannot match a
    // field inside the call_attempts array, so ask Postgres directly.)
    const supabase = require('../db/supabase');
    const { data: hit } = await supabase.from('leads').select('id')
      .filter('call_attempts', 'cs', JSON.stringify([{ callSid: callControlId }])).limit(1);
    const lead = hit && hit[0] ? await Lead.findById(hit[0].id) : null;
    if (!lead) { logger.warn(`[CALL] Recording saved but no lead has call ${callControlId}`); return; }
    const attempt = (lead.callAttempts || []).find(a => a.callSid === callControlId);
    if (attempt) {
      attempt.recordingUrl = recUrl;
      await lead.save();
    }
    const outreachId = lead.qualification?.prep365OutreachId || attempt?.prep365OutreachId;
    if (outreachId && (lead.source === 'Prep365' || lead.qualification?.prep365OutreachId)) {
      await prep365Svc.reportCallResult({
        outreachId,
        callId: callControlId,
        status: attempt?.status || 'completed',
        summary: attempt?.aiSummary || attempt?.summary || '',
        durationSeconds: attempt?.duration || 0,
        answeredBy: attempt?.answeredBy || 'human',
        recordingUrl: recUrl,
        transcriptUrl: attempt?.transcriptUrl || null,
        followUpRequested: Boolean(attempt?.followUpRequested),
        optOut: Boolean(attempt?.optOut || lead.status === 'do-not-call'),
        callbackUrl: lead.qualification?.prep365CallbackUrl
      });
    }
  } catch (e) {
    logger.warn('[CALL] handleRecordingSaved warning:', e.message);
  }
}

module.exports = router;
