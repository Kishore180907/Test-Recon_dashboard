/* =============================================================================
 *  FUNNEL — spend, revenue and buyers per funnel stage
 *  ---------------------------------------------------------------------------
 *  Pure functions. netlify/functions/funnel.mjs does the reading.
 *
 *  Every non-POS order lands in exactly ONE stage:
 *    1. the last ad clicked in the 30 days before the order, looking at every
 *       visit and not only the first and last (see lib/journeys.js);
 *    2. no ad click, and the buyer has bought before  -> Retention;
 *    3. no ad click otherwise                         -> No ad click.
 *
 *  Revenue is PRODUCT sales: before tax and shipping, cancelled and refunded
 *  orders at zero. The tiles show net payment, so the two differ; the report
 *  carries both totals so the page can say by how much.
 * ========================================================================== */

import { annotate, isEbayOrder } from './classify.js';
import { campaignKey } from './meta.js';
import { hasPaidMedium, urlParams } from './budget.js';
import { localDateOf } from './timezone.js';

export const CLICK_WINDOW_DAYS = 30;

export const STAGES = [
  { key: 'top', label: 'Top of funnel', who: 'Ads shown to new people' },
  { key: 'mix', label: 'Top + middle', who: 'One campaign that targets both' },
  { key: 'middle', label: 'Middle of funnel', who: 'Searching a brand or product' },
  { key: 'lower', label: 'Lower funnel', who: 'Remarketing to site visitors' },
  { key: 'retention', label: 'Retention', who: 'Past buyers who came back without an ad' },
  { key: 'none', label: 'No ad click', who: 'First orders without an ad, plus eBay' },
  { key: 'local', label: 'Stores & pop-ups', who: 'Ads for store visits, not online sales' },
];

/* <<< EDIT HERE when a campaign sits in the wrong stage. First match wins.
 * Names are the only signal, so a new campaign needs one of these words. >>> */
const RULES = [
  [/retention|past.?buyer|win.?back/i, 'retention'],
  [/remarketing|retarget|(^|_)rmk/i, 'lower'],
  [/la pop|pop-?up|store visits|retail_pmax/i, 'local'],
  [/under500/i, 'mix'],
  [/sales_carousel|inf_lal|pmax_test/i, 'top'],
];

/** Unknown names fall back to what the platform mostly runs here: Meta
 *  prospects new people, Google answers people already searching. */
export function stageOf(platform, campaign) {
  const hit = RULES.find(([re]) => re.test(String(campaign || '')));
  return hit ? hit[1] : platform === 'meta' ? 'top' : 'middle';
}

/* ---- reading visits ------------------------------------------------------- */

const META = new Set(['facebook', 'fb', 'ig', 'instagram', 'meta', 'messenger']);

/** {p: platform, c: campaign as the link names it} for an ad click, else null.
 *  fbclid alone is NOT an ad: Instagram adds it to the free link in bio too. */
export function adClick(v) {
  if (!v) return null;
  const src = String(v.utmSource || '').toLowerCase();
  const c = String(v.utmCampaign || '').trim();
  if (META.has(src)) return hasPaidMedium(v.utmMedium) ? { p: 'meta', c } : null;
  const q = urlParams(v.landingPage);
  if (src === 'google' && /^\d+$/.test(c)) return { p: 'google', c };
  if (['gclid', 'gbraid', 'wbraid', 'gad_campaignid'].some((k) => q.has(k))) {
    return { p: 'google', c: q.get('gad_campaignid') || c };
  }
  return src === 'google' && hasPaidMedium(v.utmMedium) ? { p: 'google', c } : null;
}

/** The free channel behind an order with no ad click. */
function freeChannel(visits) {
  const t = visits.map((v) => `${v.source} ${v.sourceType} ${v.utmSource}`).join(' ').toLowerCase();
  if (/klaviyo|email/.test(t)) return 'Email';
  if (/google/.test(t)) return 'Google organic';
  if (/instagram|facebook|\big\b/.test(t)) return 'Social organic';
  return 'Direct / other';
}

/** The small record kept per order: its ad clicks, oldest first, and `via`. */
export function summarizeVisits(visits) {
  const vs = visits.filter((v) => v?.occurredAt)
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  const clicks = [];
  for (const v of vs) {
    const ad = adClick(v);
    if (ad) clicks.push({ at: v.occurredAt, ...ad });
  }
  return { clicks, via: freeChannel(vs) };
}

/* ---- campaign names ------------------------------------------------------- */

/**
 * The full campaign name behind what a link carries.
 *
 * Google links carry an id. Meta links carry an id, the name, or the name
 * without its launch date, which several relaunches can share: then the newest
 * one launched on or before the click wins.
 * `names` is { "google:123": "name", "meta:456": "name" }.
 */
const ALIAS = { 'clb-nyc-500plus-newcust': 'CLB_NYC_LI_CT_NJ_500Plus_NewCust' };

export function campaignName(click, names = {}) {
  const c = ALIAS[campaignKey(click.c)] || click.c;
  if (!c) return '(no campaign tag)';
  if (names[`${click.p}:${c}`]) return names[`${click.p}:${c}`];
  if (click.p !== 'meta') return c;
  const key = campaignKey(c);
  const all = Object.entries(names).filter(([k]) => k.startsWith('meta:')).map(([, n]) => n);
  const same = all.find((n) => campaignKey(n) === key);
  if (same) return same;
  const day = localDateOf(click.at).slice(5);
  const dated = all.map((n) => ({ n, k: campaignKey(n) }))
    .filter(({ k }) => k.startsWith(`${key}-`) && /^\d\d-\d\d$/.test(k.slice(key.length + 1)))
    .map(({ n, k }) => ({ n, d: k.slice(-5) }))
    .sort((a, b) => a.d.localeCompare(b.d));
  // ponytail: launch dates carry no year; a relaunch older than a year needs the id in the link.
  return (dated.filter((x) => x.d <= day).pop() || dated.pop())?.n || c;
}

/* ---- the report ----------------------------------------------------------- */

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const CHANNEL = { google: 'Google Ads', meta: 'Meta Ads' };

const tally = (label) => ({
  label, spend: 0, orders: 0, revenue: 0,
  newOrders: 0, newRevenue: 0, repeatOrders: 0, repeatRevenue: 0, unknownOrders: 0, unknownRevenue: 0,
  // Same figures, limited to days whose spend is known. Return is worked out
  // on these, or a missing day of spend would flatter it.
  kRevenue: 0, kNew: 0, kBiggest: 0,
});

/** 'new' | 'repeat' | 'unknown'. eBay buyers all share one customer record. */
export function buyerType(o) {
  if (isEbayOrder(o)) return 'unknown';
  if (o.orderIndex != null) return o.orderIndex > 1 ? 'repeat' : 'new';
  return o.customerOrders === 1 ? 'new' : 'unknown';
}

/**
 * @param orders    stored orders for the range
 * @param channels  order name -> Shopify sales channel, as /api/data uses it
 * @param journeys  { orderId: summarizeVisits() }
 * @param spend     [{ platform, date, id, name, spend }] for the range
 * @param names     see campaignName()
 * @param coverage  { google: {from,to}, meta: {from,to} }, days with known spend
 * @param scope     'online' (the Ecommerce tile) | 'staff' (Assisted + Draft) | 'all'
 */
export function buildFunnel({
  orders = [], channels = {}, journeys = {}, spend = [], names = {}, coverage = {}, scope = 'online',
}) {
  const stages = new Map(STAGES.map((s) => [s.key, { ...tally(s.label), key: s.key, who: s.who, channels: new Map() }]));
  const total = tally('Total');
  const paid = tally('Ads');
  const out = { cancelled: 0, netPayment: 0, partial: 0 };

  const path = (stage, channel, campaign) => {
    const s = stages.get(stage);
    if (!s.channels.has(channel)) s.channels.set(channel, { ...tally(channel), campaigns: new Map() });
    const c = s.channels.get(channel);
    if (campaign == null) return [s, c];
    const k = campaignKey(campaign);
    if (!c.campaigns.has(k)) c.campaigns.set(k, tally(campaign));
    return [s, c, c.campaigns.get(k)];
  };

  for (const raw of orders) {
    if (raw.test) continue;
    const o = annotate({ ...raw, salesChannel: channels[raw.orderNumber] || '' });
    if (o.bucket === 'pos') continue;
    if (scope !== 'all' && (o.bucket === 'online') !== (scope === 'online')) continue;
    out.netPayment += Number(o.netPayment) || 0;
    if (o.cancelledAt || /^(REFUNDED|VOIDED)$/.test(o.financialStatus)) { out.cancelled += 1; continue; }

    const full = journeys[o.id];
    if (!full && (o.touchpoints || 0) > 2) out.partial += 1;
    const j = full || summarizeVisits([o.firstVisit, o.lastVisit]);
    const t = Date.parse(o.createdAt);
    const click = j.clicks.filter((c) => {
      const at = Date.parse(c.at);
      return at <= t && at >= t - CLICK_WINDOW_DAYS * 864e5;
    }).pop();

    const who = buyerType(o);
    const amount = Number(o.subtotal) || 0;
    let rows;
    let known = false;
    if (click) {
      const name = campaignName(click, names);
      rows = [total, paid, ...path(stageOf(click.p, name), CHANNEL[click.p], name)];
      const day = localDateOf(o.createdAt);
      const cov = coverage[click.p];
      known = Boolean(cov && day >= cov.from && day <= cov.to);
    } else {
      rows = [total, ...path(who === 'repeat' ? 'retention' : 'none', isEbayOrder(o) ? 'eBay' : j.via)];
    }
    for (const r of rows) {
      r.orders += 1;
      r.revenue += amount;
      r[`${who}Orders`] += 1;
      r[`${who}Revenue`] += amount;
      if (known) {
        r.kRevenue += amount;
        r.kNew += who === 'new' ? 1 : 0;
        r.kBiggest = Math.max(r.kBiggest, amount);
      }
    }
  }

  for (const x of spend) {
    for (const r of [total, paid, ...path(stageOf(x.platform, x.name), CHANNEL[x.platform], x.name)]) r.spend += x.spend;
  }

  /* Ads run for every buyer, so spend cannot be divided against staff-written
   * orders alone: that view shows no return. */
  const finish = ({ kRevenue, kNew, kBiggest, ...r }) => {
    const ok = r.spend > 0 && scope !== 'staff';
    for (const k of ['spend', 'revenue', 'newRevenue', 'repeatRevenue', 'unknownRevenue']) r[k] = r2(r[k]);
    return {
      ...r,
      roas: ok ? r2(kRevenue / r.spend) : null,
      roasWithoutBiggest: ok && kBiggest > 0 ? r2((kRevenue - kBiggest) / r.spend) : null,
      costPerNew: ok && kNew ? r2(r.spend / kNew) : null,
    };
  };
  const byMoney = (a, b) => b.revenue - a.revenue || b.spend - a.spend;

  return {
    scope,
    total: { ...finish(total), roas: null, roasWithoutBiggest: null, costPerNew: null },
    paid: finish(paid),
    ...out,
    netPayment: r2(out.netPayment),
    stages: [...stages.values()].map((s) => ({
      ...finish(s),
      channels: [...s.channels.values()].map((c) => ({
        ...finish(c),
        campaigns: [...c.campaigns.values()].map(finish).sort(byMoney),
      })).sort(byMoney),
    })),
  };
}

/* ---- spend coming in ------------------------------------------------------ */

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Check one uploaded block. Returns the clean block or throws with a reason. */
export function cleanSpend(b) {
  if (!['google', 'meta'].includes(b?.platform)) throw new Error('platform must be google or meta');
  if (!DAY.test(b.from) || !DAY.test(b.to) || b.from > b.to) throw new Error('from and to must be days, in order');
  if (!Array.isArray(b.rows) || b.rows.length > 20000) throw new Error('rows must be a list of at most 20,000');
  const rows = b.rows.map((r) => {
    const spend = Number(r?.spend);
    if (!DAY.test(r?.date) || r.date < b.from || r.date > b.to) throw new Error(`a row is outside ${b.from} to ${b.to}`);
    if (!/^[\w-]{1,60}$/.test(String(r.id)) || !r.name || !Number.isFinite(spend) || spend < 0) throw new Error(`bad row on ${r.date}`);
    return { platform: b.platform, date: r.date, id: String(r.id), name: String(r.name).slice(0, 200), spend: r2(spend) };
  });
  return { platform: b.platform, from: b.from, to: b.to, rows };
}
