/**
 * Telnyx account funds — live balance + daily money flow.
 *
 *  • fetchBalance()  → GET https://api.telnyx.com/v2/balance (cached 30 s)
 *  • snapshot()      → records the balance into 30-minute buckets kept in
 *                      billing_meta ('telnyx_balance_history'), so every day can
 *                      show: starting balance → money added → spent → remaining.
 *                      Called by the billing poller every 5 min and on page load.
 *  • account(opts)   → everything the Billing page's "Telnyx Account Funds" panel
 *                      needs: balance, per-day flow, where the money went
 *                      (call cost by campaign vs other Telnyx charges), forecast.
 *
 * Telnyx is the source of truth for the balance. Call costs come from
 * call_billing (reconciled with Telnyx Detail Records, or live estimates).
 * Anything the balance dropped by that is NOT a call we placed (number rental,
 * SMS, fees, estimate rounding) is reported as "Other Telnyx charges".
 */
const axios    = require('axios');
const supabase = require('../db/supabase');
const logger   = require('../logger');

const TELNYX_BASE  = 'https://api.telnyx.com/v2';
const META_KEY     = 'telnyx_balance_history';
const BUCKET_MS    = 30 * 60_000;       // 30-min buckets (works for +5:30 style offsets)
const KEEP_DAYS    = 45;
const CACHE_MS     = 30_000;
const LOW_BALANCE  = () => Number(process.env.TELNYX_LOW_BALANCE_USD || 5);
const EPS          = 0.005;

let _cache = null;          // { at, data }
let _snapLock = Promise.resolve();

const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const r2  = n => Math.round(n * 10000) / 10000;

async function fetchBalance({ fresh = false } = {}) {
  if (!fresh && _cache && Date.now() - _cache.at < CACHE_MS) return _cache.data;
  const key = process.env.TELNYX_API_KEY;
  if (!key) throw new Error('TELNYX_API_KEY is not set');
  const res = await axios.get(`${TELNYX_BASE}/balance`, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    timeout: 15_000,
  });
  const d = res.data?.data || {};
  const data = {
    balance:         num(d.balance),
    availableCredit: num(d.available_credit),
    creditLimit:     num(d.credit_limit),
    pending:         num(d.pending),
    frozen:          num(d.frozen),
    currency:        d.currency || 'USD',
    fetchedAt:       new Date().toISOString(),
  };
  _cache = { at: Date.now(), data };
  return data;
}

// ── history store (billing_meta, JSON text) ──────────────────────────────────
// { last: { t, balance }, buckets: [{ t, start, end, topup, samples }] }
async function loadHistory() {
  const { data, error } = await supabase.from('billing_meta').select('value').eq('key', META_KEY).maybeSingle();
  if (error) throw error;
  try { const h = data?.value ? JSON.parse(data.value) : null; if (h && Array.isArray(h.buckets)) return h; } catch (_) {}
  return { last: null, buckets: [] };
}
async function saveHistory(h) {
  const { error } = await supabase.from('billing_meta')
    .upsert({ key: META_KEY, value: JSON.stringify(h), updated_at: new Date().toISOString() }, { onConflict: 'key' });
  if (error) throw error;
}

/** Record the current balance. A rise between two samples counts as money added. */
function snapshot(bal) {
  _snapLock = _snapLock.then(async () => {
    try {
      const b = bal || await fetchBalance({ fresh: true });
      const now = Date.now();
      const h = await loadHistory();
      const prev = h.last ? num(h.last.balance) : b.balance;
      const t = new Date(Math.floor(now / BUCKET_MS) * BUCKET_MS).toISOString();
      let bucket = h.buckets[h.buckets.length - 1];
      if (!bucket || bucket.t !== t) {
        bucket = { t, start: r2(prev), end: r2(prev), topup: 0, samples: 0 };
        h.buckets.push(bucket);
      }
      const delta = b.balance - prev;
      if (delta > EPS) bucket.topup = r2(bucket.topup + delta);   // payment / credit added
      bucket.end = r2(b.balance);
      bucket.samples++;
      h.last = { t: new Date(now).toISOString(), balance: b.balance };
      if (!h.since) h.since = h.last.t;
      const cutoff = now - KEEP_DAYS * 86_400_000;
      h.buckets = h.buckets.filter(x => Date.parse(x.t) >= cutoff);
      await saveHistory(h);
      return h;
    } catch (e) {
      logger.warn(`Telnyx balance snapshot failed: ${e.message}`);
      return null;
    }
  });
  return _snapLock;
}

// Local calendar day for a timestamp, given the browser's getTimezoneOffset().
function dayKey(ms, tzOffset) {
  return new Date(ms - tzOffset * 60_000).toISOString().slice(0, 10);
}

async function callSpendSince(sinceIso) {
  const rows = [];
  for (let from = 0; from < 50_000; from += 1000) {
    const { data, error } = await supabase.from('call_billing')
      .select('cost_amount, created_at, campaign_name, campaign_type, call_status, billable_seconds, cost_type')
      .eq('provider', 'telnyx').gte('created_at', sinceIso)
      .order('created_at', { ascending: true }).range(from, from + 999);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return rows;
}

const CAMPAIGN_LABELS = { prep365: 'Prep365 Student Check-ins' };
function campaignOf(r) {
  return r.campaign_name || CAMPAIGN_LABELS[r.campaign_type] || r.campaign_type || 'Manual / Unassigned';
}

/**
 * Full account picture for the Billing page.
 * @param {{tzOffset?:number, days?:number}} opts
 */
async function account({ tzOffset = 0, days = 14 } = {}) {
  tzOffset = Math.max(-840, Math.min(840, Number(tzOffset) || 0));
  days = Math.max(1, Math.min(KEEP_DAYS, Number(days) || 14));

  let balance = null, balanceError = null;
  try { balance = await fetchBalance(); }
  catch (e) { balanceError = e.response?.data?.errors?.[0]?.detail || e.message; }

  let history = null;
  if (balance) history = await snapshot(balance);
  if (!history) { try { history = await loadHistory(); } catch (_) { history = { buckets: [] }; } }

  // Day list (most recent first), in the viewer's local time
  const now = Date.now();
  const todayKey = dayKey(now, tzOffset);
  const keys = [];
  for (let i = 0; i < days; i++) keys.push(dayKey(now - i * 86_400_000, tzOffset));
  const oldestKey = keys[keys.length - 1];
  const sinceMs = Date.parse(oldestKey + 'T00:00:00Z') + tzOffset * 60_000;

  const byDay = Object.fromEntries(keys.map(k => [k, {
    date: k, opening: null, closing: null, added: 0, balanceDrop: null,
    callSpend: 0, calls: 0, billableMinutes: 0, other: null, tracked: false, byCampaign: {},
  }]));

  // Balance flow from snapshots
  for (const b of history.buckets || []) {
    const k = dayKey(Date.parse(b.t), tzOffset);
    const d = byDay[k]; if (!d) continue;
    if (d.opening == null) d.opening = b.start;
    d.closing = b.end;
    d.added = r2(d.added + num(b.topup));
    d.tracked = true;
  }

  // Call spend from call_billing
  let spendError = null;
  const totals = { today: {}, week: {}, all: {} };
  try {
    const rows = await callSpendSince(new Date(sinceMs).toISOString());
    const weekCut = keys[Math.min(6, keys.length - 1)];
    for (const r of rows) {
      const k = dayKey(Date.parse(r.created_at), tzOffset);
      const d = byDay[k]; if (!d) continue;
      const cost = num(r.cost_amount);
      const camp = campaignOf(r);
      d.callSpend = r2(d.callSpend + cost);
      d.calls++;
      d.billableMinutes += Math.ceil(num(r.billable_seconds) / 60);
      d.byCampaign[camp] = r2((d.byCampaign[camp] || 0) + cost);
      const add = (bag) => { bag[camp] = bag[camp] || { cost: 0, calls: 0 }; bag[camp].cost = r2(bag[camp].cost + cost); bag[camp].calls++; };
      add(totals.all);
      if (k >= weekCut) add(totals.week);
      if (k === todayKey) add(totals.today);
    }
  } catch (e) { spendError = e.message; }

  for (const d of Object.values(byDay)) {
    if (d.tracked) {
      d.balanceDrop = r2(d.opening + d.added - d.closing);
      d.other = r2(Math.max(0, d.balanceDrop - d.callSpend));
    }
  }

  const list = keys.map(k => byDay[k]);
  const last7 = list.slice(0, 7);
  const spent7 = last7.reduce((s, d) => s + (d.tracked ? Math.max(d.balanceDrop, d.callSpend) : d.callSpend), 0);
  const calls7 = last7.reduce((s, d) => s + d.calls, 0);
  const avgDaily = spent7 / 7;
  const avgPerCall = calls7 ? last7.reduce((s, d) => s + d.callSpend, 0) / calls7 : null;
  const avail = balance ? balance.availableCredit : null;

  const toList = bag => Object.entries(bag).map(([name, v]) => ({ name, ...v })).sort((a, b) => b.cost - a.cost);

  return {
    balance, balanceError,
    currency: balance?.currency || 'USD',
    lowThreshold: LOW_BALANCE(),
    status: !balance ? 'unknown' : avail <= 0 ? 'blocked' : avail < LOW_BALANCE() ? 'low' : 'ok',
    trackingSince: history.since || null,
    today: byDay[todayKey],
    days: list,
    where: { today: toList(totals.today), week: toList(totals.week), period: toList(totals.all) },
    forecast: {
      avgDailySpend7d: r2(avgDaily),
      avgCostPerCall: avgPerCall != null ? r2(avgPerCall) : null,
      daysLeft: avail != null && avgDaily > 0 ? Math.max(0, Math.floor(avail / avgDaily)) : null,
      callsLeft: avail != null && avgPerCall ? Math.max(0, Math.floor(avail / avgPerCall)) : null,
    },
    spendError,
  };
}

module.exports = { fetchBalance, snapshot, account };
