/**
 * What Telnyx charges for ONE call and ONE SMS — straight from Telnyx Detail Records.
 *
 *   SMS  → record type "messaging": price per part, parts per message, carrier fee,
 *          grouped by destination country + sender type (US toll-free, India sender ID…).
 *          Telnyx charges per PART (a long text = 2+ parts) and also charges failed messages.
 *   Call → every component Telnyx bills for a call, summed per call session:
 *          call-control (minutes), sip-trunking (carrier minutes), amd (answering-machine
 *          detection), tts (Annie's voice, per character), stt (transcription, per minute),
 *          recording (per minute).
 *
 * Read-only (GET /v2/detail_records). Cached a few minutes per range.
 */
const axios = require('axios');
const logger = require('../logger');

const TELNYX_BASE = 'https://api.telnyx.com/v2';
const RANGES = ['today', 'yesterday', 'this_week', 'last_week', 'this_month', 'last_month'];
const CALL_TYPES = ['call-control', 'sip-trunking', 'amd', 'tts', 'stt', 'recording'];
const PAGE_SIZE = 100;
const MAX_PAGES = 30;
const CACHE_MS = 3 * 60000;
const cache = new Map();

const num = v => (v === null || v === undefined || v === '' || !isFinite(Number(v)) ? null : Number(v));
const abs = v => Math.abs(num(v) || 0);
const r6 = v => Math.round(v * 1e6) / 1e6;

const COMPONENT = {
  'call-control': { label: 'Call minutes (Telnyx Call Control)', unit: 'minute' },
  'sip-trunking': { label: 'Phone carrier minutes (outbound line)', unit: 'minute' },
  amd:            { label: 'Answering-machine detection (Premium)', unit: 'call' },
  tts:            { label: "Annie's voice (text-to-speech)", unit: 'character' },
  stt:            { label: 'Transcription (speech-to-text)', unit: 'minute' },
  recording:      { label: 'Call recording', unit: 'minute' },
};

async function fetchAll(recordType, range) {
  const key = process.env.TELNYX_API_KEY;
  if (!key) throw new Error('TELNYX_API_KEY is not set');
  const out = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await axios.get(`${TELNYX_BASE}/detail_records`, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      params: { 'filter[record_type]': recordType, 'filter[date_range]': range, 'page[number]': page, 'page[size]': PAGE_SIZE },
      timeout: 30000,
    });
    const data = res.data?.data || [];
    out.push(...data);
    const totalPages = res.data?.meta?.total_pages;
    if (data.length < PAGE_SIZE || (totalPages && page >= totalPages)) break;
  }
  return out;
}

/** Most frequent value (the "typical" rate). */
function mode(values) {
  const m = new Map();
  for (const v of values) if (v != null) m.set(v, (m.get(v) || 0) + 1);
  let best = null, n = 0;
  for (const [v, c] of m) if (c > n) { best = v; n = c; }
  return best;
}

const SENDER = { toll_free: 'Toll-free number', alphanumeric_id: 'Sender ID (name)', long_code: 'Local number (10DLC)', short_code: 'Short code' };

function smsSummary(rows) {
  const groups = new Map();
  let messages = 0, parts = 0, cost = 0, fees = 0, pending = 0;
  const failed = { count: 0, cost: 0 };
  for (const x of rows) {
    if (String(x.direction || 'outbound') !== 'outbound') continue;
    const c = abs(x.cost), f = abs(x.carrier_fee), p = num(x.parts) || 1;
    if (x.cost == null || x.cost === '') { pending++; continue; }   // not billed yet (still queued)
    messages++; parts += p; cost += c; fees += f;
    if (/fail|undeliver/i.test(x.status || '')) { failed.count++; failed.cost += c + f; }
    const country = String(x.country_code || '').toUpperCase() || '—';
    const sender = x.product_name || x.billing_type || 'other';
    const k = `${country}|${sender}`;
    if (!groups.has(k)) groups.set(k, { country, sender, senderLabel: SENDER[sender] || sender, messages: 0, parts: 0, cost: 0, carrierFees: 0, rates: [], failed: 0 });
    const g = groups.get(k);
    g.messages++; g.parts += p; g.cost += c; g.carrierFees += f; if (c > 0) g.rates.push(num(x.rate));
    if (/fail|undeliver/i.test(x.status || '')) g.failed++;
  }
  const out = [...groups.values()].map(g => ({
    country: g.country, sender: g.sender, senderLabel: g.senderLabel, messages: g.messages, parts: g.parts, failed: g.failed,
    pricePerPart: mode(g.rates),
    partsPerMessage: g.messages ? Math.round((g.parts / g.messages) * 100) / 100 : 0,
    carrierFeePerMessage: g.messages ? r6(g.carrierFees / g.messages) : 0,
    costPerMessage: g.messages ? r6((g.cost + g.carrierFees) / g.messages) : 0,
    total: r6(g.cost + g.carrierFees),
  })).sort((a, b) => b.total - a.total);
  return {
    messages, parts, pending, cost: r6(cost), carrierFees: r6(fees), total: r6(cost + fees),
    costPerMessage: messages ? r6((cost + fees) / messages) : 0,
    failedCharged: { count: failed.count, cost: r6(failed.cost) },
    groups: out,
  };
}

const sessionOf = x => x.telnyx_session_id || x.call_session_id || x.session_id || x.call_control_id || x.id;

function callSummary(byType) {
  const sessions = new Map();   // session → { cost, answered }
  const comps = [];
  for (const type of CALL_TYPES) {
    const rows = byType[type] || [];
    let total = 0, units = 0;
    const rates = [];
    for (const x of rows) {
      const c = abs(x.cost);
      total += c;
      if (c > 0) rates.push(num(x.rate));
      const u = type === 'amd' ? (num(x.invocations) || 1)
        : type === 'tts' ? (num(x.number_of_characters) || 0)
        : (num(x.billed_sec) || 0) / 60;
      units += u;
      const s = sessionOf(x);
      if (!sessions.has(s)) sessions.set(s, { cost: 0, answered: false, dialed: false, country: '', minutes: 0, carrier: 0 });
      const e = sessions.get(s);
      e.cost += c;
      const cc = String(x.country_iso || ({ 1: 'US', 91: 'IN' })[String(x.country_code)] || x.country_code || '').toUpperCase();
      if (!e.country && /^[A-Z]{2}$/.test(cc) && (type === 'call-control' || type === 'sip-trunking')) e.country = cc;
      if (type === 'call-control') e.minutes += (num(x.billed_sec) || 0) / 60;
      if (type === 'sip-trunking') e.carrier += c;
      if (type === 'call-control') { e.dialed = true; if ((num(x.call_sec) || num(x.billed_sec) || 0) > 0) e.answered = true; }
    }
    const typical = mode(rates);
    comps.push({ type, label: COMPONENT[type].label, unit: COMPONENT[type].unit, records: rows.length,
      rate: typical || (units > 0 && total > 0 ? r6(total / units) : null), units: Math.round(units * 100) / 100, total: r6(total) });
  }
  const dialed = [...sessions.values()].filter(s => s.dialed);
  const calls = dialed.length || sessions.size;
  const answered = dialed.filter(s => s.answered).length;
  const total = comps.reduce((s, c) => s + c.total, 0);
  for (const c of comps) c.perCall = calls ? r6(c.total / calls) : 0;
  const ans = dialed.filter(s => s.answered), un = dialed.filter(s => !s.answered);
  return {
    calls, answered, total: r6(total),
    costPerCall: calls ? r6(total / calls) : 0,
    costPerAnsweredCall: ans.length ? r6(ans.reduce((s, x) => s + x.cost, 0) / ans.length) : null,
    costPerUnansweredCall: un.length ? r6(un.reduce((s, x) => s + x.cost, 0) / un.length) : null,
    components: comps,
    byCountry: byCountry(dialed),
  };
}

function byCountry(dialed) {
  const m = new Map();
  for (const e of dialed) {
    const k = e.country || '—';
    if (!m.has(k)) m.set(k, { country: k, calls: 0, answered: 0, minutes: 0, carrier: 0, total: 0 });
    const g = m.get(k);
    g.calls++; if (e.answered) g.answered++; g.minutes += e.minutes; g.carrier += e.carrier; g.total += e.cost;
  }
  return [...m.values()].map(g => ({
    country: g.country, calls: g.calls, answered: g.answered, minutes: Math.round(g.minutes * 100) / 100, total: r6(g.total),
    costPerCall: g.calls ? r6(g.total / g.calls) : 0,
    costPerAnsweredCall: g.answered ? r6(g.total / g.answered) : null,
    carrierPerMinute: g.minutes ? r6(g.carrier / g.minutes) : null,
  })).sort((a, b) => b.total - a.total);
}

/** @param {string} range one of RANGES (Telnyx day boundaries, UTC). */
async function unitCosts(range = 'today', { fresh = false } = {}) {
  if (!RANGES.includes(range)) throw Object.assign(new Error(`range must be one of: ${RANGES.join(', ')}`), { status: 400 });
  const hit = cache.get(range);
  if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return hit.data;
  const errors = [];
  const get = t => fetchAll(t, range).catch(e => { errors.push(`${t}: ${e.response?.data?.errors?.[0]?.detail || e.message}`); return []; });
  const [sms, ...callRows] = await Promise.all([get('messaging'), ...CALL_TYPES.map(get)]);
  const byType = Object.fromEntries(CALL_TYPES.map((t, i) => [t, callRows[i]]));
  const data = {
    range, fetchedAt: new Date().toISOString(), timeZone: 'UTC',
    sms: smsSummary(sms), calls: callSummary(byType), errors,
  };
  data.itemizedTotal = r6(data.sms.total + data.calls.total);
  if (errors.length) logger.warn('[Telnyx unit costs] ' + errors.join('; '));
  cache.set(range, { at: Date.now(), data });
  return data;
}

module.exports = { unitCosts, RANGES, _internal: { smsSummary, callSummary } };
