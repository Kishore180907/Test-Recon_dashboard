/* Sanity checks on storage + bucketing. Run:  npm run check
 * Uses the bundled fixture and the local filesystem blob backend, so it needs
 * no Shopify credentials and no Netlify. */

process.env.MOCK_DATA = '1';
process.env.LOCAL_BLOBS = '1';
process.env.SHOPIFY_SHOP = process.env.SHOPIFY_SHOP || 'clb-xxiii.myshopify.com';
process.env.STORE_TIMEZONE = process.env.STORE_TIMEZONE || 'America/New_York';

import fs from 'node:fs/promises';
import path from 'node:path';

// Fresh store for every run.
await fs.rm(path.join(process.cwd(), '.blobs'), { recursive: true, force: true });

const { fetchOrdersPage } = await import('../lib/shopify.js');
const { fetchCampaignInsights, campaignKey } = await import('../lib/meta.js');
const {
  upsertOrders, readOrders, readPosTotals, monthsBetween,
  upsertMetaInsights, readMetaInsights,
  setWatermark, getWatermark, acquireLock, releaseLock, ORDERS,
} = await import('../lib/repo.js');
const { getJSON, setJSON } = await import('../lib/blobs.js');
const { buildPayload } = await import('../lib/payload.js');
const { isPOS, isDraft, isAssisted, isMarketingTouched, bucketOf, isEcommerceChannel, deviceLabel, isEbayOrder, isMobileAppChannel, hasOnlineTouchpoint, isDraftInvoiceLink,
  isOnlineAcquiredPOS, onlineToStoreEnabled, annotate } = await import('../lib/classify.js');
const { localDateOf } = await import('../lib/timezone.js');
const auth = await import('../lib/auth.js');

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  if (!ok) failures += 1;
};
const near = (a, b) => Math.abs(a - b) < 0.005;

/* ---- seed storage exactly the way the backfill does ---------------------- */
const page = await fetchOrdersPage({ q: '', after: null, pageSize: 250 });
const merged = await upsertOrders(page.orders);
await setWatermark({ lastSyncAt: Date.now(), lastSyncISO: new Date().toISOString(), by: 'test' });

check('fixture loaded', page.orders.length > 0, `${page.orders.length} orders`);
check('POS orders are collapsed, not stored whole', merged.pos > 0, `${merged.pos} POS`);
check('non-POS orders are stored whole', merged.nonPos > 0, `${merged.nonPos} non-POS`);

/* ---- idempotency: re-syncing the same page must not double anything ------ */
const before = await readPosTotals('2026-08-01', '2026-08-31');
await upsertOrders(page.orders);
const after = await readPosTotals('2026-08-01', '2026-08-31');
check('re-syncing the same orders does not double POS revenue',
  near(before.revenue, after.revenue), `${before.revenue.toFixed(2)} vs ${after.revenue.toFixed(2)}`);

const reread = await readOrders('2026-08-01', '2026-08-31');
check('re-syncing the same orders does not duplicate non-POS orders',
  reread.length === new Set(reread.map((o) => o.id)).size);

/* ---- multi-batch upsert: the backfill writes one page at a time ----------- */
// Regression guard: a stale read during the read-modify-write on a month shard
// silently drops everything the earlier pages added. Split the fixture into
// batches and assert every order survives.
{
  await fs.rm(path.join(process.cwd(), '.blobs', 'orders'), { recursive: true, force: true });
  const all = page.orders;
  const size = Math.ceil(all.length / 4);
  for (let i = 0; i < all.length; i += size) {
    await upsertOrders(all.slice(i, i + size));
  }
  const stored = await readOrders('2026-01-01', '2026-12-31');
  /* With the online-to-store rule OFF — which is how the store runs today —
   * every POS order collapses to a day total and nothing else is stored whole.
   * The flag-on behaviour has its own block further down. */
  const kept = all.filter((o) => !o.test && !isPOS(o));
  check('every order survives a page-by-page backfill',
    stored.length === kept.length, `${stored.length} stored vs ${kept.length} expected`);
  check('no POS order is stored whole while the rule is off',
    stored.every((s) => !isPOS(s)));

  const posAfter = await readPosTotals('2026-01-01', '2026-12-31');
  const posExpected = all.filter((o) => !o.test && isPOS(o))
    .reduce((sum, o) => sum + o.netPayment, 0);
  check('POS day-totals survive a page-by-page backfill',
    near(posAfter.revenue, posExpected), `${posAfter.revenue.toFixed(2)} vs ${posExpected.toFixed(2)}`);

  /* The fixture still carries the order that the rule WOULD promote. It has to
   * be in the POS figure while the rule is off, or switching the rule off is a
   * way to lose money rather than a way to stop reporting it. */
  const candidate = all.find((o) => o.orderNumber === '#27418');
  check('the online-to-store candidate is in the POS totals while the rule is off',
    candidate && posExpected >= candidate.netPayment, `$${candidate?.netPayment}`);
}

/* ---- Meta Ads insights ---------------------------------------------------- */
const adRows = await fetchCampaignInsights({ since: '2026-08-01', until: '2026-08-31' });
await upsertMetaInsights(adRows);
check('Meta insights load and store', adRows.length > 0, `${adRows.length} campaign-days`);

{
  const before = await readMetaInsights('2026-08-01', '2026-08-31');
  await upsertMetaInsights(adRows);
  const after = await readMetaInsights('2026-08-01', '2026-08-31');
  const sum = (list) => list.reduce((s, r) => s + r.spend, 0);
  // Meta revises recent days for ~72h, so every sync re-sends days already
  // stored. Keyed by date+campaign, a re-sync must overwrite, never accumulate.
  check('re-syncing the same Meta days overwrites instead of accumulating',
    before.length === after.length && near(sum(before), sum(after)),
    `${before.length}/${sum(before).toFixed(2)} vs ${after.length}/${sum(after).toFixed(2)}`);
}

check('Meta rows outside the range are filtered out',
  (await readMetaInsights('2026-08-11', '2026-08-12')).every((r) => r.date >= '2026-08-11' && r.date <= '2026-08-12'));

// The live account has campaign names with stray spaces the ad manager typed,
// and Shopify hands the same name back URL-encoded. Both must land on one key.
check('the join key survives spacing and encoding differences',
  campaignKey('CLB_Sales_LV_ P9 _40_07/16') === campaignKey('CLB_Sales_LV_+P9+_40_07%2F16'));
check('the join key matches the names seen identically on both sides',
  campaignKey('CLB_Broad_Catalog_AJ_06/19') === 'clb-broad-catalog-aj-06-19');
check('the join key keeps distinct campaigns distinct',
  campaignKey('CLB_Broad_Catalog_AJ_06/19') !== campaignKey('CLB_Broad_Catalog_AJ_07/31'));

/* ---- the payload ---------------------------------------------------------- */
const range = { start: '2026-08-11', end: '2026-08-17' };
const orders = await readOrders(range.start, range.end);
const posTotals = await readPosTotals(range.start, range.end);
const metaInsights = await readMetaInsights(range.start, range.end);

const ex = buildPayload({ orders, posTotals, metaInsights, ...range, exclusive: true });
const ov = buildPayload({ orders, posTotals, metaInsights, ...range, exclusive: false });

/* ---- the channel map moves money between tiles -----------------------------
 * End-to-end proof that the stamp works through buildPayload, not just in
 * bucketOf: the same orders, with and without the map, must shift revenue from
 * Draft into Ecommerce and leave the non-POS total untouched.
 * -------------------------------------------------------------------------- */
{
  const { SAMPLE_ORDER_CHANNELS } = await import('../fixtures/sample-channels.js');
  const withMap = buildPayload({
    orders, posTotals, metaInsights, ...range, exclusive: true,
    orderChannels: SAMPLE_ORDER_CHANNELS(),
  });

  /* Revenue leaves Draft. Where it lands depends on the order: a staff credit
   * note still wins, so a phone-written order credited to someone goes to
   * Assisted, not Ecommerce. In this fixture every mobile draft is credited,
   * which is representative — that is how the store actually works. */
  const leftDraft = ex.buckets.draft.revenue - withMap.buckets.draft.revenue;
  check('the channel map moves revenue out of Draft', leftDraft > 0, `−${leftDraft.toFixed(2)}`);

  const gained =
    (withMap.buckets.online.revenue - ex.buckets.online.revenue) +
    (withMap.buckets.assisted.revenue - ex.buckets.assisted.revenue);
  check('every dollar that leaves Draft lands in Ecommerce or Assisted',
    near(gained, leftDraft), `${gained.toFixed(2)} vs ${leftDraft.toFixed(2)}`);

check('the non-POS total is unchanged by reclassification',
    near(ex.totals.nonPosRevenue, withMap.totals.nonPosRevenue));

  /* The eBay fixture order, end to end. #27420 is a draft with both touchpoints
   * Direct, so without the eBay override it sits in Draft — the draft
   * attribution rule decides it before the credit note is ever consulted. With
   * the channel map stamping 'eBay' onto it, it must be in Ecommerce instead.
   * Its credit note is what proves the override is unconditional: the note
   * would otherwise make this an Assisted sale the moment any marketing touch
   * appeared in its journey. */
  {
    const find = (p) => {
      for (const k of ['online', 'assisted', 'draft']) {
        if (p.buckets[k].orders.some((o) => o.orderNumber === '#27420')) return k;
      }
      return null;
    };
    check('without the map the eBay order falls into Draft',
      find(ex) === 'draft', String(find(ex)));
    check('with the map the eBay order is Ecommerce',
      find(withMap) === 'online', String(find(withMap)));

    const row = withMap.buckets.online.orders.find((o) => o.orderNumber === '#27420');
    check('the eBay row names its channel', row?.salesChannel === 'eBay', String(row?.salesChannel));
    check('the eBay row carries no device label', row?.device == null, String(row?.device));
  }
  check('order counts move too',
    withMap.buckets.draft.orderCount < ex.buckets.draft.orderCount);

  // An uncredited mobile-app order with a real browse behind it must reach
  // Ecommerce, not Assisted — the fixture is all credited, so this is direct.
  check('an uncredited mobile-app draft with a browse reaches Ecommerce',
    bucketOf({ sourceName: 'shopify_draft_order', appName: 'Draft Orders', note: '',
      salesChannel: 'Shopify Mobile for iPhone',
      firstClickSource: 'Direct', lastClickSource: 'Direct',
      firstVisit: { landingPage: 'https://www.clb23.com/products/some-jacket' },
      lastVisit: { landingPage: 'https://www.clb23.com/cart' } }) === 'online');

  const all = ['online', 'assisted', 'draft'].flatMap((k) => withMap.buckets[k].orders);
  const phones = all.filter((o) => o.device === 'Shopify iPhone');
  check('mobile-app rows carry the device label', phones.length > 0, `${phones.length} rows`);

  /* A phone-written row MAY now sit in Draft — that is the point of the
   * online-touchpoint rule — but only when its journey shows no browse. */
  check('phone-written rows in Draft are the ones with no online touchpoint',
    withMap.buckets.draft.orders
      .filter((o) => o.device === 'Shopify iPhone')
      .every((o) => o.onlineTouchpoint === false));
  check('rows carry Shopify’s channel name',
    phones.every((o) => /^shopify mobile/i.test(o.salesChannel || '')));

  /* Without the map no order can be identified as phone-written, so nothing is
   * labelled "Shopify iPhone" and nothing moves out of Draft. Desk drafts still
   * read "Shopify desktop" — that label comes from being a draft at all, which
   * the Admin API does know. */
  const bare = ['online', 'assisted', 'draft'].flatMap((k) => ex.buckets[k].orders);
  check('no map means nothing is labelled as phone-written',
    bare.every((o) => o.device !== 'Shopify iPhone'));
  check('no map still labels desk-written drafts',
    ex.buckets.draft.orders.every((o) => o.device === 'Shopify desktop'));
}

/* ---- the Shopify/Meta join ------------------------------------------------ */
{
  const byKey = new Map(ex.campaigns.map((c) => [c.key, c]));

  check('a campaign on both sides is marked matched',
    byKey.get('clb-broad-catalog-aj-06-19')?.matched === true);

  check('a campaign Shopify saw but Meta never billed is not matched',
    byKey.get('clb-sale-signup-08-06')?.inShopify === true &&
    byKey.get('clb-sale-signup-08-06')?.inMeta === false);

  // The whole point of the join: Meta counts view-through and cross-device
  // purchases that never carry a utm back to the storefront, so they surface as
  // a campaign with Meta purchases and no Shopify orders.
  const metaOnly = byKey.get('clb-broad-catalog-500-07-24');
  check('a Meta-only campaign surfaces as an attribution gap',
    metaOnly?.inMeta === true && metaOnly?.inShopify === false && metaOnly.metaPurchases > 0,
    `gap ${metaOnly?.attributionGap}`);

  check('campaign spend totals match the stored rows',
    near(ex.ads.spend, metaInsights.reduce((s, r) => s + r.spend, 0)),
    `${ex.ads.spend.toFixed(2)}`);

  check('ROAS is purchase value over spend',
    near(ex.ads.roas, ex.ads.purchaseValue / ex.ads.spend));

  const allOrders = ['online', 'assisted', 'draft'].flatMap((k) => ex.buckets[k].orders);
  const backed = allOrders.filter((o) => o.adBacked);
  check('orders on a campaign Meta billed for are marked ad-backed',
    backed.length > 0 && backed.every((o) => o.adSpend > 0), `${backed.length} orders`);
  check('an order with no campaign is never marked ad-backed',
    allOrders.filter((o) => !o.campaign).every((o) => !o.adBacked));
}

// Without Meta data the payload must still build — the ad columns just go empty.
{
  const bare = buildPayload({ orders, posTotals, ...range });
  check('the payload builds with no Meta data at all',
    bare.ads.campaigns === 0 && bare.campaigns.every((c) => !c.inMeta));
  check('bucket totals are identical with and without Meta data',
    near(bare.totals.nonPosRevenue, ex.totals.nonPosRevenue));
}

const b = ex.buckets;
const sum = b.online.revenue + b.assisted.revenue + b.draft.revenue;

check('exclusive buckets sum to the non-POS total',
  near(sum, ex.totals.nonPosRevenue), `${sum.toFixed(2)} vs ${ex.totals.nonPosRevenue.toFixed(2)}`);

check('exclusive order counts sum to the non-POS count',
  b.online.orderCount + b.assisted.orderCount + b.draft.orderCount === ex.totals.nonPosOrders);

check('POS revenue is reported but kept out of the three panels',
  ex.totals.posRevenue > 0 && !near(ex.totals.allRevenue, ex.totals.nonPosRevenue));

const ids = new Set();
let dupes = 0;
for (const k of ['online', 'assisted', 'draft']) {
  for (const o of b[k].orders) { if (ids.has(o.id)) dupes += 1; ids.add(o.id); }
}
check('no order appears in two buckets in exclusive mode', dupes === 0, `${dupes} duplicates`);

/* With the online-to-store rule off, NO in-store sale reaches any of the three
 * panels — the original invariant, restored. The flag-on behaviour is asserted
 * in its own block below. */
{
  const posRows = (list) => list.filter((o) => /point of sale/i.test(o.channelName || ''));
  check('no POS order reaches any of the three panels',
    posRows([...b.online.orders, ...b.draft.orders, ...b.assisted.orders]).length === 0);
  check('no row claims to be online-acquired while the rule is off',
    [...b.online.orders, ...b.draft.orders, ...b.assisted.orders]
      .every((o) => o.onlineAcquiredPOS === false));
}

check('overlay assisted is a superset of exclusive assisted',
  ov.buckets.assisted.orderCount >= b.assisted.orderCount);

check('overlay total exceeds or equals the exclusive total',
  ov.buckets.online.revenue + ov.buckets.assisted.revenue + ov.buckets.draft.revenue
    >= ex.totals.nonPosRevenue - 0.005);

/* ---- range filtering ------------------------------------------------------ */
check('every returned order falls inside the requested range',
  orders.every((o) => {
    const d = localDateOf(o.createdAt);
    return d >= range.start && d <= range.end;
  }));

const narrow = await readOrders('2026-08-11', '2026-08-12');
check('a narrower range returns fewer or equal orders', narrow.length <= orders.length);

check('daily series days all fall inside the range',
  ex.daily.every((r) => r.day >= range.start && r.day <= range.end));

check('daily series totals match the bucket totals',
  near(ex.daily.reduce((s, r) => s + r.online + r.assisted + r.draft, 0), ex.totals.nonPosRevenue));

/* ---- month sharding ------------------------------------------------------- */
check('monthsBetween spans year boundaries',
  monthsBetween('2025-11-05', '2026-02-10').join(',') === '2025-11,2025-12,2026-01,2026-02');
check('monthsBetween handles a single month',
  monthsBetween('2026-08-01', '2026-08-31').join(',') === '2026-08');
check('a 90-day window touches at most 4 shards',
  monthsBetween('2026-05-23', '2026-08-20').length <= 4);

/* ---- storage metadata ----------------------------------------------------- */
check('watermark round-trips', Boolean((await getWatermark())?.lastSyncAt));

const first = await acquireLock('a');
const second = await acquireLock('b');
await releaseLock();
const third = await acquireLock('c');
await releaseLock();
check('the sync lock keeps two runs from overlapping', first && !second && third);

/* ---- the per-row day the channel breakdown buckets by ----------------------
 * Each drill-down row carries its own store-local day. The "Ecommerce by
 * channel" chart groups rows by it and draws them against the daily series, so
 * if the two ever disagreed a line would sit under the wrong date. Deriving the
 * day in the browser instead would use the VIEWER's timezone and do exactly
 * that for anyone outside America/New_York.
 * -------------------------------------------------------------------------- */
{
  const rows = ['online', 'assisted', 'draft'].flatMap((k) => ex.buckets[k].orders);

  check('every drill-down row carries a store-local day',
    rows.every((o) => /^\d{4}-\d{2}-\d{2}$/.test(o.day || '')));
  check('the row day matches the timezone helper the series uses',
    rows.every((o) => o.day === localDateOf(o.createdAt)));

  const dayTotals = new Map();
  for (const o of rows) dayTotals.set(o.day, (dayTotals.get(o.day) || 0) + o.netSale);

  check('row days all fall inside the requested range',
    [...dayTotals.keys()].every((d) => d >= range.start && d <= range.end));

  const mismatched = ex.daily.filter((d) =>
    !near(dayTotals.get(d.day) || 0, d.online + d.assisted + d.draft));
  check('every day in the series matches the rows filed under it',
    mismatched.length === 0,
    mismatched.map((d) => d.day).join(' ') || 'all days agree');

  const seriesTotal = ex.daily.reduce((t, d) => t + d.online + d.assisted + d.draft, 0);
  const rowTotal = [...dayTotals.values()].reduce((t, v) => t + v, 0);
  check('rows bucketed by their own day reproduce the daily series total',
    near(seriesTotal, rowTotal), `${rowTotal.toFixed(2)} vs ${seriesTotal.toFixed(2)}`);
}

/* ---- the Ecommerce channel breakdown --------------------------------------
 * The grouping behind the "Ecommerce by channel" chart. Folding, colour
 * assignment and the label fallbacks all have edges worth pinning: the eBay
 * fallback especially, since an eBay order carries no sales channel at all and
 * would otherwise be labelled with its app name, "Draft Orders".
 * -------------------------------------------------------------------------- */
{
  const { channelSeries, chLabel, CH_MAX_SERIES, CH_CAT } =
    await import('../public/channels.js');

  check('an eBay row is labelled eBay, not its "Draft Orders" app name',
    chLabel({ fromEbay: true, channelName: 'Draft Orders', salesChannel: null }) === 'eBay');
  check('a real sales channel is used as-is', chLabel({ salesChannel: 'Shop' }) === 'Shop');
  check('a bare Draft Orders app name is not passed off as a channel',
    chLabel({ channelName: 'Draft Orders' }) === 'Unattributed');
  check('a row with no channel at all is grouped, not dropped',
    chLabel({}) === 'Unattributed');

  const days = ['2026-08-11', '2026-08-12', '2026-08-13'];
  const rows = [];
  // 11 channels, descending order counts, so the fold is exercised.
  for (let c = 0; c < 11; c += 1) {
    for (let n = 0; n < 11 - c; n += 1) {
      rows.push({ day: days[n % days.length], netSale: 10 * (c + 1), salesChannel: `Ch${c}` });
    }
  }
  const byOrders = channelSeries(rows, days, 'orders');
  const byRevenue = channelSeries(rows, days, 'revenue');

  check('channels past the cap fold into one "Other" series',
    byOrders.length === CH_MAX_SERIES + 1, `${byOrders.length} series`);
  check('the fold names how many it swallowed',
    byOrders.some((c) => c.name === 'Other (4)'),
    byOrders.map((c) => c.name).join(', '));
  check('folding loses no orders',
    byOrders.reduce((t, c) => t + c.total, 0) === rows.length);
  check('folding loses no revenue',
    near(byRevenue.reduce((t, c) => t + c.total, 0),
      rows.reduce((t, r) => t + r.netSale, 0)));
  check('no series is ever given a ninth colour',
    byOrders.every((c) => CH_CAT.includes(c.color)));
  check('colours are never reused within one chart',
    new Set(byOrders.map((c) => c.color)).size === byOrders.length);

  /* The rule the Orders/Revenue toggle must not break: colour follows the
   * channel, never its rank. Compared per channel rather than by serialising
   * the map — the two arrays are deliberately ordered differently, so key
   * order says nothing about whether anything was repainted. */
  const colourOf = (list) => new Map(list.map((c) => [c.name, c.color]));
  const co = colourOf(byOrders), cr = colourOf(byRevenue);
  const repainted = [...co.entries()].filter(([n, col]) => cr.get(n) !== col);
  check('switching measure does not repaint a channel',
    repainted.length === 0,
    repainted.map(([n, col]) => `${n}: ${col} -> ${cr.get(n)}`).join(', ') || 'none repainted');
  check('switching measure keeps the same set of channels',
    co.size === cr.size && [...co.keys()].every((n) => cr.has(n)));
  check('switching measure reorders the draw list by the new measure',
    byRevenue[0].total >= byRevenue[byRevenue.length - 1].total);

  check('every series carries one point per day',
    byOrders.every((c) => c.points.length === days.length));
  check('per-day points sum to the series total',
    byOrders.every((c) => near(c.points.reduce((t, v) => t + v, 0), c.total)));
  check('rows outside the plotted days are excluded',
    channelSeries([{ day: '2020-01-01', netSale: 999, salesChannel: 'Ghost' }], days, 'orders')
      .length === 0);
  check('a single-day range still produces one point per series',
    channelSeries(rows, [days[0]], 'orders').every((c) => c.points.length === 1));
  check('an empty range yields no series', channelSeries(rows, [], 'orders').length === 0);

  // Against the real fixture, the breakdown must reconcile with the tile.
  const eco = ex.buckets.online.orders;
  const real = channelSeries(eco, ex.daily.map((d) => d.day), 'revenue');
  check('the channel breakdown reconciles with the Ecommerce tile',
    near(real.reduce((t, c) => t + c.total, 0), ex.buckets.online.revenue),
    `${real.reduce((t, c) => t + c.total, 0).toFixed(2)} vs ${ex.buckets.online.revenue.toFixed(2)}`);
  check('the fixture eBay order shows up under eBay, not Draft Orders',
    real.some((c) => c.name === 'eBay') && !real.some((c) => /draft/i.test(c.name)),
    real.map((c) => c.name).join(', '));
}

/* ---- sell-through by brand -------------------------------------------------
 * The panel's whole reason for existing is that ONE sell-through number is not
 * enough: the benchmark bands only fit the lifetime figure, and the windowed
 * one has to stay out of their way. These pin that apart, along with the
 * derived rates and the combination flags.
 * -------------------------------------------------------------------------- */
{
  const { shapeBrands, bandFor, flagsFor, windowStart, STR_BANDS, STR_WINDOWS,
          CAPITAL_AT_REST, SLOW_DAYS, HIGH_RETURN_RATE } =
    await import('../lib/sellthrough.js');
  const { SAMPLE_SELLTHROUGH } = await import('../fixtures/sample-sellthrough.js');

  // --- the bands -----------------------------------------------------------
  check('80% and over grades Excellent', bandFor(0.80).key === 'excellent');
  check('the sweet spot grades Healthy',
    bandFor(0.60).key === 'healthy' && bandFor(0.799).key === 'healthy');
  check('the luxury band starts at 40%',
    bandFor(0.40).key === 'luxury' && bandFor(0.599).key === 'luxury');
  check('below 40% grades as under benchmark', bandFor(0.399).key === 'watch');
  check('every band carries a label and an explanation',
    STR_BANDS.every((b) => b.label && b.note));
  check('a missing rate grades as nothing rather than as failing',
    bandFor(null) === null && bandFor(undefined) === null);

  // --- windows -------------------------------------------------------------
  check('a 30-day window ends on the day asked for',
    windowStart('2026-09-22', 30) === '2026-08-24', windowStart('2026-09-22', 30));
  check('a 1-day window is that same day', windowStart('2026-09-22', 1) === '2026-09-22');
  check('windows cross a month boundary correctly',
    windowStart('2026-03-01', 30) === '2026-01-31', windowStart('2026-03-01', 30));

  // --- shaping -------------------------------------------------------------
  const rep = SAMPLE_SELLTHROUGH('2026-09-22');
  const by = Object.fromEntries(rep.brands.map((b) => [b.brand, b]));

  check('every brand carries a lifetime rate and a band',
    rep.brands.every((b) => b.lifetimeRate != null && b.band));
  check('every brand carries a value for each window',
    rep.brands.every((b) => STR_WINDOWS.every((d) => b.windows[d] != null)));
  check('brands are ranked by capital on hand, not by rate',
    rep.brands[0].brand === 'Chrome Hearts', rep.brands[0].brand);

  /* The finding the panel is built around: over 30 days the rate collapses,
   * because a month of sales is small next to standing stock. If these ever
   * converged, grading the window against the bands would start to look
   * reasonable — and it is not. */
  const ch = by['Chrome Hearts'];
  check('lifetime and 30-day sell-through are far apart on deep stock',
    ch.lifetimeRate > 0.6 && ch.windows['30'].rate < 0.15,
    `lifetime ${(ch.lifetimeRate * 100).toFixed(1)}% vs 30d ${(ch.windows['30'].rate * 100).toFixed(1)}%`);
  check('the window rate is never used to set the band',
    ch.band === bandFor(ch.lifetimeRate).key && ch.band !== bandFor(ch.windows['30'].rate).key);

  // --- derived numbers -----------------------------------------------------
  check('return rate is reversals over gross',
    near(ch.returnRate, ch.reversals / ch.grossSales),
    `${(ch.returnRate * 100).toFixed(1)}%`);
  check('reversals are stored as a magnitude, not a negative',
    rep.brands.every((b) => b.reversals >= 0));
  check('a brand with no sales in the window has no return rate, not zero',
    rep.brands.every((b) => b.grossSales > 0 || b.returnRate === null));

  check('the store-wide rate is weighted by units, not a mean of percentages',
    near(rep.totals.lifetimeRate,
      rep.totals.unitsSoldLifetime / (rep.totals.unitsSoldLifetime + rep.totals.unitsOnHand)));
  {
    const meanOfPercents =
      rep.brands.reduce((t, b) => t + b.lifetimeRate, 0) / rep.brands.length;
    check('the weighted rate actually differs from the unweighted mean',
      !near(rep.totals.lifetimeRate, meanOfPercents),
      `${(rep.totals.lifetimeRate * 100).toFixed(1)}% vs ${(meanOfPercents * 100).toFixed(1)}%`);
  }
  check('capital on hand totals the brands',
    near(rep.totals.capitalOnHand,
      rep.brands.reduce((t, b) => t + b.capitalOnHand, 0)));

  // --- flags: the combinations --------------------------------------------
  check('deep stock plus slow movement flags stranded capital',
    flagsFor({ capitalOnHand: CAPITAL_AT_REST, daysRemaining: SLOW_DAYS, returnRate: 0 })
      .some((f) => f.key === 'capital-stranded'));
  check('big capital that is still moving is flagged as heavy, not stranded', (() => {
    const f = flagsFor({ capitalOnHand: CAPITAL_AT_REST, daysRemaining: 30, returnRate: 0 });
    return f.some((x) => x.key === 'capital-heavy') && !f.some((x) => x.key === 'capital-stranded');
  })());
  check('slow movement on a small book is flagged as slow, not as capital', (() => {
    const f = flagsFor({ capitalOnHand: 1000, daysRemaining: SLOW_DAYS + 1, returnRate: 0 });
    return f.some((x) => x.key === 'slow') && !f.some((x) => x.key.startsWith('capital'));
  })());
  check('capital and slow are never both claimed for one brand',
    rep.brands.every((b) => {
      const k = b.flags.map((f) => f.key);
      return !(k.includes('slow') && k.some((x) => x.startsWith('capital')));
    }));
  check('a high return rate is flagged',
    flagsFor({ capitalOnHand: 0, daysRemaining: 0, returnRate: HIGH_RETURN_RATE })
      .some((f) => f.key === 'returns'));
  check('selling out fast is flagged too',
    flagsFor({ capitalOnHand: 0, daysRemaining: 20, returnRate: 0, lifetimeRate: 0.9 })
      .some((f) => f.key === 'priced-under'));
  check('a brand with nothing notable carries no flags',
    flagsFor({ capitalOnHand: 1000, daysRemaining: 40, returnRate: 0.01, lifetimeRate: 0.7 })
      .length === 0);
  check('every flag explains itself',
    rep.brands.every((b) => b.flags.every((f) => f.label && f.detail)));

  /* Chrome Hearts is the case that motivated the panel: a respectable lifetime
   * rate, a bad return rate, and $1.69M sitting still. The percentage alone
   * would have said it was fine. */
  check('the healthy-looking brand with stranded capital is caught',
    ch.band === 'healthy'
      && ch.flags.some((f) => f.key === 'capital-stranded')
      && ch.flags.some((f) => f.key === 'returns'),
    ch.flags.map((f) => f.label).join(', '));

  // --- robustness ----------------------------------------------------------
  check('a blank vendor is named rather than dropped',
    rep.brands.some((b) => b.brand === 'No brand set'));
  check('shaping survives a completely empty report', (() => {
    const empty = shapeBrands({ lifetimeRows: [], windows: {}, salesRows: [], end: '2026-09-22' });
    return empty.brands.length === 0 && empty.totals.lifetimeRate === null;
  })());
  check('shaping survives missing window and sales data', (() => {
    const partial = shapeBrands({
      lifetimeRows: [{ product_vendor: 'X', ending_inventory_units: 10,
        inventory_units_sold: 30, sell_through_rate: 0.75,
        days_of_inventory_remaining: 12, ending_inventory_value: 500 }],
      end: '2026-09-22',
    });
    const b = partial.brands[0];
    return b.band === 'healthy' && b.returnRate === null && Object.keys(b.windows).length === 0;
  })());
}

/* ---- per-brand weekly trend ----------------------------------------------
 * The chart that opens when a brand row is clicked. Two things carry real risk
 * here: a vendor name reaching a ShopifyQL string literal, and the merge of two
 * separately-fetched timeseries onto the right weeks.
 * -------------------------------------------------------------------------- */
{
  const { escapeVendor, shapeTrend, NO_BRAND, TREND_DAYS } =
    await import('../lib/brandtrend.js');
  const { SAMPLE_TREND } = await import('../fixtures/sample-trend.js');
  const { SAMPLE_SELLTHROUGH: PANEL } = await import('../fixtures/sample-sellthrough.js');

  // --- injection ------------------------------------------------------------
  check('an ordinary brand name passes through untouched',
    escapeVendor('Chrome Hearts') === 'Chrome Hearts');
  check("an apostrophe is doubled, not stripped",
    escapeVendor("Levi's") === "Levi''s");
  check('a quote-and-clause injection is neutralised by doubling', (() => {
    // The shape that would close the literal and bolt on a second predicate.
    const evil = "x' OR product_vendor != '";
    const out = escapeVendor(evil);
    // Doubling must leave no lone quote that can terminate the literal.
    return out !== null && (out.match(/'/g) || []).length % 2 === 0;
  })());
  check('a newline in a brand name is refused', escapeVendor('a\nb') === null);
  check('a backslash in a brand name is refused', escapeVendor('a\\b') === null);
  check('a control character in a brand name is refused', escapeVendor('a\u0000b') === null);
  check('an empty or whitespace brand is refused',
    escapeVendor('') === null && escapeVendor('   ') === null && escapeVendor(null) === null);
  check('an absurdly long brand is refused', escapeVendor('x'.repeat(201)) === null);

  // --- merging --------------------------------------------------------------
  check('the two series merge by week, not by position', (() => {
    /* The sales series is deliberately missing the middle week — a brand that
     * shipped units but booked no revenue that week. Zipped by index, every
     * later sales figure would land one week early. */
    const t = shapeTrend({
      brand: 'T', end: '2026-09-21', since: '2026-06-24',
      invRows: [
        { week: '2026-09-07', ending_inventory_units: 10, inventory_units_sold: 2, sell_through_rate: 0.17 },
        { week: '2026-09-14', ending_inventory_units: 8, inventory_units_sold: 2, sell_through_rate: 0.2 },
        { week: '2026-09-21', ending_inventory_units: 5, inventory_units_sold: 3, sell_through_rate: 0.38 },
      ],
      salesRows: [
        { week: '2026-09-07', gross_sales: 200, net_sales: 200, sales_reversals: 0 },
        { week: '2026-09-21', gross_sales: 300, net_sales: 250, sales_reversals: -50 },
      ],
    });
    const byWeek = Object.fromEntries(t.weeks.map((w) => [w.week, w]));
    return t.weeks.length === 3
      && byWeek['2026-09-14'].netSales === 0
      && byWeek['2026-09-21'].netSales === 250;
  })());

  check('weeks come back in date order', (() => {
    const t = shapeTrend({
      brand: 'T', end: '2026-09-21',
      invRows: [
        { week: '2026-09-21', ending_inventory_units: 1, inventory_units_sold: 1 },
        { week: '2026-09-07', ending_inventory_units: 3, inventory_units_sold: 1 },
        { week: '2026-09-14', ending_inventory_units: 2, inventory_units_sold: 1 },
      ],
    });
    return t.weeks.map((w) => w.week).join(',') === '2026-09-07,2026-09-14,2026-09-21';
  })());

  check('reversals are stored as a magnitude, however Shopify signs them', (() => {
    const t = shapeTrend({
      brand: 'T', end: '2026-09-21',
      invRows: [{ week: '2026-09-21', ending_inventory_units: 1, inventory_units_sold: 1 }],
      salesRows: [{ week: '2026-09-21', gross_sales: 100, net_sales: 80, sales_reversals: -20 }],
    });
    return t.weeks[0].reversals === 20 && Math.abs(t.totals.returnRate - 0.2) < 1e-9;
  })());

  check('a brand that sold nothing reports no return rate rather than zero', (() => {
    const t = shapeTrend({
      brand: 'T', end: '2026-09-21',
      invRows: [{ week: '2026-09-21', ending_inventory_units: 40, inventory_units_sold: 0 }],
      salesRows: [],
    });
    return t.totals.returnRate === null && t.totals.unitsSold === 0;
  })());

  check('the stock endpoints come from the first and last week', (() => {
    const t = SAMPLE_TREND('Chrome Hearts');
    return t.totals.startOnHand === 684 && t.totals.endOnHand === 590;
  })());

  check('shaping survives no rows at all', (() => {
    const t = shapeTrend({ brand: 'T', end: '2026-09-21', invRows: null, salesRows: null });
    return t.weeks.length === 0 && t.totals.startOnHand === null && t.totals.returnRate === null;
  })());

  check('a row with no week key is skipped rather than keyed as blank', (() => {
    const t = shapeTrend({
      brand: 'T', end: '2026-09-21',
      invRows: [{ ending_inventory_units: 5, inventory_units_sold: 1 },
                { week: '2026-09-21', ending_inventory_units: 4, inventory_units_sold: 1 }],
    });
    return t.weeks.length === 1 && t.weeks[0].week === '2026-09-21';
  })());

  // --- the fixture ----------------------------------------------------------
  {
    const ch = SAMPLE_TREND('Chrome Hearts');
    check('the fixture holds a full quarter of weeks', ch.weeks.length === 14,
      `${ch.weeks.length} weeks`);
    check('the fixture reproduces the live units-sold total',
      ch.totals.unitsSold === 206, String(ch.totals.unitsSold));
    check('TREND_DAYS covers a quarter', TREND_DAYS === 90);

    /* The whole reason the chart plots two lines: the table's lifetime rate for
     * Chrome Hearts reads a comfortable 68.8%, while the stock behind it barely
     * moves. If these ever agree, the second line has stopped earning its place. */
    const sold = ch.totals.unitsSold;
    const stockFall = ch.totals.startOnHand - ch.totals.endOnHand;
    check('units sold and stock drawn-down are different stories',
      sold > 0 && stockFall > 0 && sold > stockFall,
      `${sold} sold vs ${stockFall} off the shelf`);
  }

  check('the blank-vendor group reports why it cannot be charted', (() => {
    const t = SAMPLE_TREND(NO_BRAND);
    return t.unavailable === 'no-vendor' && t.weeks.length === 0;
  })());

  check('every brand in the panel is clickable offline', (() => {
    // The fixture must answer for any brand, or the offline panel has rows that
    // open into an error nobody can reproduce without live credentials.
    return PANEL('2026-09-22').brands.every((b) => {
      const t = SAMPLE_TREND(b.brand);
      return b.brand === 'No brand set' ? t.unavailable === 'no-vendor' : t.weeks.length > 0;
    });
  })());
}

/* ---- classification -------------------------------------------------------
 * An independent restatement of the whole rule, written out longhand so it can
 * disagree with bucketOf() if either drifts. Order matters and mirrors
 * bucketOf: eBay first (unconditional), then the mobile app (yields to a credit
 * note), then the draft attribution split, then assisted.
 * -------------------------------------------------------------------------- */
const wantBucket = (o) => {
  /* An in-store sale to a first-time buyer who signed up on an earlier day is
   * credited to Assisted. Restated longhand, not by calling the library, so it
   * can disagree if either drifts. Sits above the eBay test because a POS sale
   * cannot be an eBay sale anyway and the order of the two never matters. */
  if (isPOS(o) && Number(o.customerOrders) === 1 && o.customerSince && o.createdAt
      && localDateOf(o.customerSince) < localDateOf(o.createdAt)) return 'assisted';
  if (isEbayOrder(o)) return 'online';
  /* The mobile-app override now needs evidence the customer actually came
   * through the site — restated longhand rather than by calling
   * hasOnlineTouchpoint, so this can disagree with it if either drifts. */
  const invoiceLink = (u) => /\/do\/[0-9a-z]{16,}/i.test(String(u ?? ''));
  const landings = [o?.firstVisit?.landingPage, o?.lastVisit?.landingPage].filter(Boolean);
  const online = isMarketingTouched(o)
    || (landings.length > 0 && landings.some((p) => !invoiceLink(p)));
  if (isMobileAppChannel(o) && online) return isAssisted(o) ? 'assisted' : 'online';
  if (isDraft(o)) return isMarketingTouched(o) ? 'assisted' : 'draft';
  return isAssisted(o) ? 'assisted' : 'online';
};

check('classifiers agree with the buckets', page.orders.every((o) => {
  if (isPOS(o)) return true;
  const found = ['online', 'assisted', 'draft'].find((k) =>
    b[k].orders.some((x) => x.id === o.id));
  return !found || found === wantBucket(o);
}));

check('a direct-only draft stays in Draft even with a credit note',
  bucketOf({ sourceName: 'shopify_draft_order', note: 'Credit: Ruby',
    firstClickSource: 'Direct', lastClickSource: 'Direct' }) === 'draft');

check('a marketing-touched draft moves to Assisted',
  bucketOf({ sourceName: 'shopify_draft_order', note: 'Credit: Ruby',
    firstClickSource: 'Direct', lastClickSource: 'facebook / paid_social' }) === 'assisted');

check('a draft touched by marketing on first click only moves to Assisted',
  bucketOf({ sourceName: 'shopify_draft_order', note: '',
    firstClickSource: 'Google', lastClickSource: 'Direct' }) === 'assisted');

check('a draft with no journey data stays in Draft',
  bucketOf({ sourceName: 'shopify_draft_order', note: '',
    firstClickSource: 'No journey data', lastClickSource: 'No journey data' }) === 'draft');

check('a non-draft order with a credit note is still Assisted',
  bucketOf({ sourceName: 'web', note: 'Credit to Erik',
    firstClickSource: 'Direct', lastClickSource: 'Direct' }) === 'assisted');

check('a plain web order stays Online',
  bucketOf({ sourceName: 'web', note: '',
    firstClickSource: 'facebook / paid_social', lastClickSource: 'Direct' }) === 'online');

check('the abbreviated "Cred:" note counts as a staff credit',
  isAssisted({ note: 'Cred: Alex', tags: [] }));

check('a draft order with a retail location is not treated as POS',
  !isPOS({ sourceName: 'shopify_draft_order', appName: 'Draft Orders',
    retailLocationName: 'Kenwood Towne Centre' }));

/* ---- mobile-app drafts belong to Ecommerce -------------------------------
 * The Admin API reports these identically to desk-written drafts. Only the
 * salesChannel stamp (from Shopify Analytics) tells them apart, and it must
 * move them out of Draft and into Ecommerce.
 * -------------------------------------------------------------------------- */
{
  const browsed = {
    firstVisit: { landingPage: 'https://www.clb23.com/products/chrome-hearts-tee' },
    lastVisit: { landingPage: 'https://shop.app/checkout/56857362521/do/a664ef0d044a24c146dbd3266dc2b429/en-us/shoppay' },
  };
  const mobileDraft = {
    sourceName: 'shopify_draft_order', appName: 'Draft Orders', note: '',
    salesChannel: 'Shopify Mobile for iPhone',
    firstClickSource: 'Direct', lastClickSource: 'Direct',
    ...browsed,
  };
  const deskDraft = { ...mobileDraft, salesChannel: 'Draft Orders' };
  const unknownDraft = { ...mobileDraft, salesChannel: '' };

  check('a mobile-app draft buckets to Ecommerce', bucketOf(mobileDraft) === 'online');
  check('a desk-written draft stays in Draft', bucketOf(deskDraft) === 'draft');
  check('a draft with no channel stamp keeps its old bucket',
    bucketOf(unknownDraft) === 'draft');

  check('the device label names the phone', deviceLabel(mobileDraft) === 'Shopify iPhone');
  check('the device label names the desktop', deviceLabel(deskDraft) === 'Shopify desktop');
  check('a storefront order gets no device label',
    deviceLabel({ sourceName: 'web', appName: 'Online Store', salesChannel: 'Online Store' }) === null);
  check('a POS order gets no device label',
    deviceLabel({ sourceName: 'pos', appName: 'Point of Sale', channelHandle: 'pos' }) === null);

  // A credit note still wins: a phone-written order someone is credited for is
  // an assisted sale, not a plain ecommerce one.
  check('a credited mobile-app draft still goes to Assisted',
    bucketOf({ ...mobileDraft, note: 'Credit: JR' }) === 'assisted');

  check('a mobile-app order is never POS',
    bucketOf({ ...mobileDraft, salesChannel: 'Shopify Mobile for Android' }) === 'online');
}

/* ---- date ranges -----------------------------------------------------------
 * The period-to-date presets and the comparison windows. All string
 * arithmetic, all store-local, and all of it easy to get subtly wrong at a
 * boundary nobody tests until January.
 * -------------------------------------------------------------------------- */
{
  const {
    periodToDate, comparisonRange, clampToCoverage, fullyCovered,
    pctChange, daysBetween, shiftDays: rShift, WEEK_STARTS_ON,
  } = await import('../public/ranges.js');

  // --- period to date -------------------------------------------------------
  check('weeks start on Monday, as Shopify reports them', WEEK_STARTS_ON === 1);

  /* 2026-10-02 is a Friday. Monday of that week is the 28th of September, so
   * week to date must cross the month boundary rather than stopping at the 1st. */
  check('week to date runs back to Monday, across a month boundary', (() => {
    const r = periodToDate('wtd', '2026-10-02');
    return r.start === '2026-09-28' && r.end === '2026-10-02';
  })());
  check('on the Monday itself, week to date is one day', (() => {
    const r = periodToDate('wtd', '2026-09-28');
    return r.start === '2026-09-28' && daysBetween(r.start, r.end) === 1;
  })());
  /* The Sunday is the trap: with Monday weeks it belongs to the week that
   * STARTED six days ago, not the one about to begin. */
  check('Sunday belongs to the week that is ending, not the next one', (() => {
    const r = periodToDate('wtd', '2026-10-04');   // a Sunday
    return r.start === '2026-09-28' && daysBetween(r.start, r.end) === 7;
  })());

  check('month to date starts on the first', (() => {
    const r = periodToDate('mtd', '2026-10-02');
    return r.start === '2026-10-01' && r.end === '2026-10-02';
  })());

  check('quarter to date starts on the quarter, not the month', (() => {
    const q4 = periodToDate('qtd', '2026-11-15');
    const q1 = periodToDate('qtd', '2026-02-02');
    const q3 = periodToDate('qtd', '2026-09-30');
    return q4.start === '2026-10-01' && q1.start === '2026-01-01' && q3.start === '2026-07-01';
  })());
  check('the first day of a quarter is a one-day quarter to date', (() => {
    const r = periodToDate('qtd', '2026-07-01');
    return r.start === '2026-07-01' && daysBetween(r.start, r.end) === 1;
  })());

  check('year to date starts on 1 January', (() => {
    const r = periodToDate('ytd', '2026-10-02');
    return r.start === '2026-01-01' && daysBetween(r.start, r.end) === 275;
  })());
  check('an unknown period returns nothing rather than a wrong range',
    periodToDate('decade', '2026-10-02') === null);

  // --- comparison windows ---------------------------------------------------
  check('previous period is the same length, ending the day before', (() => {
    const r = comparisonRange('prev_period', { start: '2026-09-25', end: '2026-10-02' });
    return r.end === '2026-09-24' && r.start === '2026-09-17'
      && daysBetween(r.start, r.end) === 8;
  })());
  check('previous period for a single day is the day before', (() => {
    const r = comparisonRange('prev_period', { start: '2026-10-02', end: '2026-10-02' });
    return r.start === '2026-10-01' && r.end === '2026-10-01';
  })());
  check('previous period never overlaps the range it compares', (() => {
    const range = { start: '2026-08-01', end: '2026-10-02' };
    const r = comparisonRange('prev_period', range);
    return r.end < range.start;
  })());

  check('previous year shifts the calendar year', (() => {
    const r = comparisonRange('prev_year', { start: '2026-09-25', end: '2026-10-02' });
    return r.start === '2025-09-25' && r.end === '2025-10-02';
  })());
  /* 2028 is a leap year, 2027 is not. Shifting 29 February back a year has to
   * land on the 28th; rolling into 1 March would silently compare the wrong
   * day and nobody would notice until four years later. */
  check('29 February folds back to the 28th, it does not roll into March',
    comparisonRange('prev_year', { start: '2028-02-29', end: '2028-02-29' }).start
      === '2027-02-28');

  check('match-day-of-week shifts 52 whole weeks', (() => {
    const r = comparisonRange('prev_year_dow', { start: '2026-09-25', end: '2026-10-02' });
    return r.start === '2025-09-26' && r.end === '2025-10-03';
  })());
  check('match-day-of-week really does preserve the weekday', (() => {
    const day = (s) => new Date(`${s}T12:00:00Z`).getUTCDay();
    const range = { start: '2026-09-25', end: '2026-10-02' };
    const r = comparisonRange('prev_year_dow', range);
    return day(r.start) === day(range.start) && day(r.end) === day(range.end);
  })());
  check('the plain previous year does NOT preserve the weekday', (() => {
    // Which is the whole reason both options exist.
    const day = (s) => new Date(`${s}T12:00:00Z`).getUTCDay();
    const range = { start: '2026-09-25', end: '2026-10-02' };
    const r = comparisonRange('prev_year', range);
    return day(r.start) !== day(range.start);
  })());

  check('no comparison means no window', (() => {
    const range = { start: '2026-09-25', end: '2026-10-02' };
    return comparisonRange('none', range) === null && comparisonRange(null, range) === null;
  })());
  check('custom passes the dates through, and refuses half of a pair', (() => {
    const range = { start: '2026-09-25', end: '2026-10-02' };
    const ok = comparisonRange('custom', range, { start: '2025-01-01', end: '2025-01-31' });
    const half = comparisonRange('custom', range, { start: '2025-01-01' });
    return ok.start === '2025-01-01' && ok.end === '2025-01-31' && half === null;
  })());

  // --- coverage -------------------------------------------------------------
  const coverage = { start: '2025-08-29', end: '2026-10-02' };
  check('a range inside the stored window is left alone', (() => {
    const r = clampToCoverage({ start: '2026-01-01', end: '2026-10-02' }, coverage);
    return r.start === '2026-01-01' && r.clamped === false;
  })());
  check('a range that starts too early is clamped and says so', (() => {
    const r = clampToCoverage({ start: '2024-01-01', end: '2026-10-02' }, coverage);
    return r.start === '2025-08-29' && r.clamped === true;
  })());
  check('a half-covered comparison is refused, not quietly shortened', (() => {
    // The failure this prevents: comparing a full month against eleven stored
    // days of it and reporting the missing twenty as a collapse in trade.
    const partly = { start: '2025-08-01', end: '2025-08-31' };
    return fullyCovered(partly, coverage) === false
      && clampToCoverage(partly, coverage).clamped === true;
  })());
  check('with no coverage known, everything is allowed', (() => {
    const r = { start: '2020-01-01', end: '2020-01-31' };
    return fullyCovered(r, null) === true && clampToCoverage(r, null).clamped === false;
  })());

  /* The headline reason the coverage window was widened: on 1 January, a
   * 90-day store cannot answer "previous year" for anything. */
  check('430 days of history covers a year-on-year comparison in January', (() => {
    const today = '2027-01-15';
    const cov = { start: rShift(today, -429), end: today };
    const r = comparisonRange('prev_year', { start: '2027-01-01', end: today });
    return fullyCovered(r, cov) === true;
  })());
  check('90 days of history could not', (() => {
    const today = '2027-01-15';
    const cov = { start: rShift(today, -89), end: today };
    const r = comparisonRange('prev_year', { start: '2027-01-01', end: today });
    return fullyCovered(r, cov) === false;
  })());

  // --- percentage change ----------------------------------------------------
  check('percentage change is signed and ordinary', (() => {
    return Math.abs(pctChange(150, 100) - 50) < 1e-9
      && Math.abs(pctChange(50, 100) + 50) < 1e-9
      && pctChange(100, 100) === 0;
  })());
  check('a zero baseline reports nothing rather than infinity',
    pctChange(500, 0) === null && pctChange(0, 0) === null);

  // --- day counting ---------------------------------------------------------
  check('day counts are inclusive', daysBetween('2026-10-01', '2026-10-01') === 1
    && daysBetween('2026-10-01', '2026-10-02') === 2);
  check('day counts cross a daylight-saving boundary without drifting', (() => {
    // US clocks go back on 2026-11-01. Counted as instants rather than
    // calendar days this comes out at 31.04 and rounds wrong.
    return daysBetween('2026-10-25', '2026-11-05') === 12;
  })());
}

/* ---- online -> store -------------------------------------------------------
 * Store rule, 2026-09-29, from order #28512: a customer who signed up online on
 * an earlier day and then made their FIRST ever purchase at the till is credited
 * to Assisted, not lost in the POS reference figure.
 *
 * Anchored on real shapes. The pass cases are #28512 (Klaviyo popup the evening
 * before, $3,700 the next afternoon) and #28373 (signed up the 18th, bought the
 * 22nd). The fail cases are the ones that make the rule worth having: #27890,
 * whose customer record was created FOURTEEN SECONDS before the sale, and
 * #27899, a regular with seventeen orders behind them.
 *
 * SWITCHED OFF for the store on 2026-10-09, as a temporary hold. These tests
 * still run, with the flag turned on for the length of the block, because the
 * rule is meant to come back and the evidence behind its thresholds — the
 * sampling that found 26 of 50 POS customers created at the till — is not
 * something anyone should have to rediscover. The off state is asserted at the
 * end of the block, and again wherever the rest of the suite touches POS.
 * -------------------------------------------------------------------------- */
{
  const pos = (over = {}) => ({
    sourceName: 'pos', appName: 'Point of Sale', channelHandle: 'pos', note: '', ...over,
  });

  /* The live case, kept in scope so the off-state assertions at the end of the
   * block can use the very same order the on-state ones do. */
  const live28512 = pos({ createdAt: '2026-09-29T18:03:49Z',
    customerSince: '2026-09-29T00:49:32Z', customerOrders: 1 });

  check('the rule is off by default — nothing in store opts into it',
    onlineToStoreEnabled() === false);
  check('and while it is off, #28512 is a plain POS sale',
    isOnlineAcquiredPOS(live28512) === false && bucketOf(live28512) === 'pos');
  check('nothing is labelled online-acquired while it is off',
    annotate(live28512).onlineAcquiredPOS === false
    && deviceLabel(live28512) === null);

  // Everything from here to the end of the block runs with the rule ON.
  const restore = process.env.ONLINE_TO_STORE;
  process.env.ONLINE_TO_STORE = '1';
  check('the flag reads live, so it can be switched without a redeploy',
    onlineToStoreEnabled() === true);

  // --- the two known live cases --------------------------------------------
  check('#28512 — Klaviyo signup the evening before, first purchase in store',
    isOnlineAcquiredPOS(pos({ createdAt: '2026-09-29T18:03:49Z',
      customerSince: '2026-09-29T00:49:32Z', customerOrders: 1 })) === true);
  check('#28373 — signed up four days earlier, first purchase in store',
    isOnlineAcquiredPOS(pos({ createdAt: '2026-09-22T15:53:21Z',
      customerSince: '2026-09-18T18:14:09Z', customerOrders: 1 })) === true);

  /* #28512 is the reason the comparison is in STORE time. The signup is
   * 00:49 UTC — already the 29th in UTC, still the evening of the 28th in New
   * York. Compared as raw timestamps it looks like a same-day till capture and
   * the case the rule exists for would be thrown away. */
  check('the day comparison is in store time, not UTC', (() => {
    const o = pos({ createdAt: '2026-09-29T18:03:49Z',
      customerSince: '2026-09-29T00:49:32Z', customerOrders: 1 });
    const naiveSameDay = o.customerSince.slice(0, 10) === o.createdAt.slice(0, 10);
    return naiveSameDay && isOnlineAcquiredPOS(o) === true;
  })());

  // --- the cases it must refuse --------------------------------------------
  check('#27890 — email keyed in at the till seconds before paying is not acquired',
    isOnlineAcquiredPOS(pos({ createdAt: '2026-09-01T17:00:45Z',
      customerSince: '2026-09-01T17:00:31Z', customerOrders: 1 })) === false);
  check('#27899 — a regular with seventeen orders is not acquired',
    isOnlineAcquiredPOS(pos({ createdAt: '2026-09-01T22:21:40Z',
      customerSince: '2024-11-22T20:10:50Z', customerOrders: 17 })) === false);
  check('a POS sale with no customer at all is not acquired',
    isOnlineAcquiredPOS(pos({ createdAt: '2026-09-23T15:57:51Z',
      customerSince: null, customerOrders: null })) === false);
  check('an online order is never online-acquired POS', (() => {
    const web = { sourceName: 'web', appName: 'Online Store', note: '',
      createdAt: '2026-09-29T18:03:49Z', customerSince: '2026-09-01T00:00:00Z',
      customerOrders: 1 };
    return isOnlineAcquiredPOS(web) === false && bucketOf(web) === 'online';
  })());

  // --- what it does to the bucket and the row -------------------------------
  {
    const o = pos({ createdAt: '2026-09-29T18:03:49Z',
      customerSince: '2026-09-29T00:49:32Z', customerOrders: 1 });
    check('it is credited to Assisted', bucketOf(o) === 'assisted');
    check('the row says where it was rung up', deviceLabel(o) === 'In store');
    check('a till-signup POS sale stays out of the panels',
      bucketOf(pos({ createdAt: '2026-09-01T17:00:45Z',
        customerSince: '2026-09-01T17:00:31Z', customerOrders: 1 })) === 'pos');
    check('POS still outranks the draft and assisted tests', (() => {
      // Same order with a staff credit note: already Assisted, still Assisted.
      const credited = { ...o, note: 'Credit: JR' };
      return bucketOf(credited) === 'assisted';
    })());
  }

  // --- orderIndex agrees with customerOrders --------------------------------
  check('Shopify’s own order index is accepted in place of the count',
    isOnlineAcquiredPOS(pos({ createdAt: '2026-09-29T18:03:49Z',
      customerSince: '2026-09-29T00:49:32Z', orderIndex: 1 })) === true);
  check('a second order is refused even when the index is present',
    isOnlineAcquiredPOS(pos({ createdAt: '2026-09-29T18:03:49Z',
      customerSince: '2026-09-01T00:00:00Z', orderIndex: 2, customerOrders: 2 })) === false);

  /* ---- storage, with the rule on -----------------------------------------
   * Promotion and eviction are the half of this feature that touches stored
   * data, so they are proved rather than assumed. The store is wiped, re-seeded
   * with the rule on, asserted, then wiped and re-seeded with it off again so
   * everything after this block sees the state the store actually runs in. */
  {
    await fs.rm(path.join(process.cwd(), '.blobs', 'orders'), { recursive: true, force: true });
    await upsertOrders(page.orders);

    const stored = await readOrders('2026-01-01', '2026-12-31');
    const promoted = page.orders.filter((o) => !o.test && isPOS(o) && isOnlineAcquiredPOS(o));
    const posExpected = page.orders
      .filter((o) => !o.test && isPOS(o) && !isOnlineAcquiredPOS(o))
      .reduce((s, o) => s + o.netPayment, 0);

    check('with the rule on, the qualifying POS sale is stored as a row',
      promoted.length > 0 && promoted.every((p) => stored.some((s) => s.id === p.id)),
      `${promoted.length} promoted`);

    const posOn = await readPosTotals('2026-01-01', '2026-12-31');
    check('and it has left the POS day totals, so nothing counts twice',
      near(posOn.revenue, posExpected), `${posOn.revenue.toFixed(2)}`);

    /* Migration guard, in the direction that actually bites. Before the rule
     * existed the sale WAS a day total, and nothing rebuilds history — so the
     * sync has to evict it when it promotes it. Written as the real sequence:
     * store it the old way, then re-sync. */
    {
      const one = promoted[0];
      const day = localDateOf(one.createdAt);
      const month = day.slice(0, 7);
      const shard = (await getJSON(ORDERS, `p/${month}`, { strong: true })) || {};
      const entries = { ...(shard[day]?.entries || {}), [one.id]: one.netPayment };
      const values = Object.values(entries);
      shard[day] = { entries, orders: values.length, revenue: values.reduce((s, v) => s + v, 0) };
      await setJSON(ORDERS, `p/${month}`, shard);

      check('a pre-rule sync really did leave it in the POS totals',
        near((await readPosTotals('2026-01-01', '2026-12-31')).revenue,
          posExpected + one.netPayment));

      await upsertOrders([one]);
      check('re-syncing evicts it from the POS totals, with no rebuild',
        near((await readPosTotals('2026-01-01', '2026-12-31')).revenue, posExpected));
    }

    /* ---- and back off again ------------------------------------------------
     * The reason switching the rule off needs a re-sync, proved rather than
     * asserted in a comment: the promoted sale is in no tile and no day total
     * until the sync writes it back. Money does not quietly vanish — but only
     * because something puts it back. */
    if (restore === undefined) delete process.env.ONLINE_TO_STORE;
    else process.env.ONLINE_TO_STORE = restore;

    const strandedPos = await readPosTotals('2026-01-01', '2026-12-31');
    const one = promoted[0];
    check('switching the rule off strands the promoted sale until a re-sync',
      near(strandedPos.revenue, posExpected)
      && bucketOf(one) === 'pos', `$${one.netPayment} in neither place`);

    await fs.rm(path.join(process.cwd(), '.blobs', 'orders'), { recursive: true, force: true });
    await upsertOrders(page.orders);
    const healed = await readPosTotals('2026-01-01', '2026-12-31');
    check('and a re-sync puts it back in the POS totals',
      near(healed.revenue, posExpected + one.netPayment),
      `${healed.revenue.toFixed(2)} vs ${(posExpected + one.netPayment).toFixed(2)}`);
  }
}

/* ---- the invoice-link-only rule -------------------------------------------
 * Store rule, 2026-09-28. Writing the invoice on a phone does not make the sale
 * ecommerce; the customer arriving through the site does. Anchored on the live
 * shape of order #28082 — one touchpoint, Direct, landing straight on the
 * invoice link — which sat in Ecommerce purely because of the staff device.
 * -------------------------------------------------------------------------- */
{
  const INVOICE = 'https://www.clb23.com/checkouts/do/cbc4d18e25de4dbb1231f6f087a9eb16/en-us';
  const SHOP_PAY = 'https://shop.app/checkout/56857362521/do/a664ef0d044a24c146dbd3266dc2b429/en-us/shoppay';

  const phone = (over = {}) => ({
    sourceName: 'shopify_draft_order', appName: 'Draft Orders', note: '',
    salesChannel: 'Shopify Mobile for iPhone',
    firstClickSource: 'Direct', lastClickSource: 'Direct',
    ...over,
  });
  const visits = (a, b = a) => ({ firstVisit: { landingPage: a }, lastVisit: { landingPage: b } });

  // --- what counts as an invoice link --------------------------------------
  check('the storefront invoice link is recognised', isDraftInvoiceLink(INVOICE));
  check('the Shop Pay invoice link is recognised', isDraftInvoiceLink(SHOP_PAY));
  check('a product page is not an invoice link',
    !isDraftInvoiceLink('https://www.clb23.com/products/chrome-hearts-1-roller-belt'));
  /* A collection could be named "do" and a product handle could contain it.
   * The token length is what keeps those out. */
  check('a path segment merely called "do" is not an invoice link',
    !isDraftInvoiceLink('https://www.clb23.com/collections/do'));
  check('a missing url is not an invoice link',
    !isDraftInvoiceLink(null) && !isDraftInvoiceLink(undefined) && !isDraftInvoiceLink(''));

  // --- the touchpoint test --------------------------------------------------
  check('the invoice link alone is not an online touchpoint',
    hasOnlineTouchpoint(phone(visits(INVOICE))) === false);
  check('no journey at all is not an online touchpoint',
    hasOnlineTouchpoint(phone({ firstClickSource: 'No journey data',
      lastClickSource: 'No journey data' })) === false);
  check('a storefront landing page is an online touchpoint',
    hasOnlineTouchpoint(phone(visits('https://www.clb23.com/collections/amiri'))) === true);
  check('browsing first and paying by invoice is still an online touchpoint',
    hasOnlineTouchpoint(phone(visits('https://www.clb23.com/', SHOP_PAY))) === true);
  check('a named source is an online touchpoint even when it lands on the invoice',
    hasOnlineTouchpoint(phone({ ...visits(INVOICE), firstClickSource: 'Instagram',
      lastClickSource: 'Instagram' })) === true);

  // --- what that does to the bucket ----------------------------------------
  check('#28082 — one direct touchpoint on the invoice link — is Draft',
    bucketOf(phone(visits(INVOICE))) === 'draft');
  check('the same order written at a desk is Draft too, as it always was',
    bucketOf(phone({ ...visits(INVOICE), salesChannel: 'Draft Orders' })) === 'draft');
  check('a phone-written draft with no journey at all is Draft',
    bucketOf(phone()) === 'draft');
  check('repeat opens of the same invoice are still Draft',
    bucketOf(phone({ ...visits(INVOICE), touchpoints: 4 })) === 'draft');

  /* The credit note does NOT rescue it into Assisted. That is not a new
   * behaviour: draft attribution has always decided before the credit note is
   * consulted, which is why a desk-written credited draft reads Draft. The
   * change makes phone-written ones behave the same way. */
  check('a credit note does not pull an invoice-only draft into Assisted',
    bucketOf(phone({ ...visits(INVOICE), note: 'Credit: JR' })) === 'draft');

  check('an invoice-only draft that Instagram drove stays in Ecommerce',
    bucketOf(phone({ ...visits(INVOICE), firstClickSource: 'Instagram',
      lastClickSource: 'Instagram' })) === 'online');

  /* eBay still outranks all of this — it is unconditional by store rule, and
   * eBay orders are exactly the shape this rule would otherwise catch: a
   * hand-written draft with no journey whatsoever. */
  check('eBay still beats the online-touchpoint rule',
    bucketOf(phone({ customerName: 'Ebay' })) === 'online');

  // A storefront sale is untouched: it was never a draft to begin with.
  check('a plain storefront order is unaffected',
    bucketOf({ sourceName: 'web', appName: 'Online Store', note: '',
      salesChannel: 'Online Store', firstClickSource: 'Direct',
      lastClickSource: 'Direct' }) === 'online');
}

/* ---- eBay is Ecommerce unconditionally ------------------------------------
 * Store rule: an eBay sale is an ecommerce sale regardless of anything else.
 * Stricter than the mobile-app rule directly above, which yields to a credit
 * note. The only thing that outranks eBay is POS.
 *
 * eBay was not selling through this store when the rule was written, so these
 * cover every field the channel could plausibly arrive in.
 * -------------------------------------------------------------------------- */
{
  const base = { note: '', firstClickSource: 'Direct', lastClickSource: 'Direct' };
  const viaChannel = { ...base, sourceName: '987654321', salesChannel: 'eBay' };

  /* The shape eBay ACTUALLY arrives in, copied from live orders #28113/#28114:
   * a hand-written draft against a customer named "Ebay", with every channel
   * field empty. This is the case the first version of the rule missed — it
   * only tested channel fields, so these fell straight into Draft. */
  const realWorld = {
    ...base,
    sourceName: 'shopify_draft_order',
    appName: 'Draft Orders',
    customerName: 'Ebay',
    salesChannel: 'Draft Orders', // what ShopifyQL reports for them
    firstClickSource: 'No journey data',
    lastClickSource: 'No journey data',
  };
  check('a hand-written eBay draft buckets to Ecommerce', bucketOf(realWorld) === 'online');
  check('the live eBay shape is recognised', isEbayOrder(realWorld));
  check('an eBay draft gets no device label', deviceLabel(realWorld) === null);
  check('an identical draft for any other customer stays in Draft',
    bucketOf({ ...realWorld, customerName: 'Marcus Webb' }) === 'draft');

  check('an eBay order buckets to Ecommerce', bucketOf(viaChannel) === 'online');
  check('eBay is recognised via customerName',
    bucketOf({ ...base, sourceName: 'web', customerName: 'Ebay' }) === 'online');

  // The two that matter: neither signal may pull eBay out of Ecommerce.
  check('a credited eBay order stays in Ecommerce',
    bucketOf({ ...viaChannel, note: 'Credit to Erik' }) === 'online');
  check('an eBay order recorded as a draft stays in Ecommerce',
    bucketOf({ ...viaChannel, sourceName: 'shopify_draft_order', appName: 'Draft Orders' }) === 'online');
  check('a marketing-touched eBay draft stays in Ecommerce',
    bucketOf({ ...viaChannel, sourceName: 'shopify_draft_order', appName: 'Draft Orders',
      lastClickSource: 'facebook / paid_social' }) === 'online');
  check('a credited eBay draft stays in Ecommerce',
    bucketOf({ ...viaChannel, sourceName: 'shopify_draft_order', appName: 'Draft Orders',
      note: 'Credit: JR' }) === 'online');

  // Whichever field carries it, the rule fires.
  for (const [field, value] of [
    ['salesChannel', 'eBay'],
    ['channelName', 'eBay Marketplace'],
    ['appName', 'Marketplace Connect - eBay'],
    ['channelHandle', 'ebay'],
    ['sourceName', 'ebay'],
  ]) {
    check(`eBay is recognised via ${field}`,
      bucketOf({ ...base, sourceName: 'web', [field]: value }) === 'online',
      `${value}`);
  }

  check('eBay is matched case-insensitively',
    bucketOf({ ...base, salesChannel: 'EBAY' }) === 'online');

  // Word-boundary matched, so an unrelated substring must not trigger it. Such
  // an order falls through to the ordinary rules — a credit note makes it
  // Assisted, which is what proves eBay's override did not fire.
  check('a lookalike substring does not count as eBay',
    bucketOf({ ...base, appName: 'Storebayside', note: 'Credit to Erik' }) === 'assisted');

  // POS still outranks eBay. Nothing should ever produce this combination, but
  // the ordering is worth pinning so a future edit cannot silently invert it.
  check('POS still outranks eBay',
    bucketOf({ ...base, sourceName: 'pos', appName: 'Point of Sale',
      channelHandle: 'pos', salesChannel: 'eBay' }) === 'pos');

  check('an eBay order gets no device label',
    deviceLabel({ ...viaChannel, sourceName: 'shopify_draft_order', appName: 'Draft Orders' }) === null);

  check('eBay counts as an ecommerce channel', isEcommerceChannel({ appName: 'eBay' }));
}

/* ---- ecommerce channel membership -----------------------------------------
 * Shapes below are copied from live August orders. The app-installed channels
 * (StockX, Marketplace Connect) carry a NUMERIC sourceName and a null channel
 * handle, which is exactly why the match is on app name — a sourceName or
 * handle test would drop them silently.
 * -------------------------------------------------------------------------- */
for (const [label, o] of [
  ['the web storefront',      { sourceName: 'web', appName: 'Online Store', channelHandle: 'web' }],
  ['the Shop app',            { sourceName: '3890849', appName: 'Shop', channelHandle: 'shop' }],
  ['StockX',                  { sourceName: '137182019585', appName: 'StockX', channelHandle: '' }],
  ['Marketplace Connect',     { sourceName: '294412976129', appName: 'Meta', channelHandle: '' }],
  ['Facebook & Instagram',    { sourceName: '111', appName: 'Facebook & Instagram', channelHandle: '' }],
  ['Shopify Mobile',          { sourceName: 'iphone', appName: 'Shopify Mobile for iPhone', channelHandle: '' }],
]) {
  check(`${label} counts as an ecommerce channel`, isEcommerceChannel(o));
}

check('POS is never an ecommerce channel',
  !isEcommerceChannel({ sourceName: 'pos', appName: 'Point of Sale', channelHandle: 'pos' }));

check('a StockX order buckets to Ecommerce, not lost',
  bucketOf({ sourceName: '137182019585', appName: 'StockX', note: '',
    firstClickSource: 'No journey data', lastClickSource: 'No journey data' }) === 'online');

check('a genuine POS order is still POS',
  isPOS({ sourceName: 'pos', appName: 'Point of Sale', channelHandle: 'pos',
    retailLocationName: 'Fairfield Commons' }));

/* ---- customer journey ----------------------------------------------------- */
{
  const { fetchOrderJourney } = await import('../lib/shopify.js');
  const { buildJourney, isPaidMoment, isInvoiceMoment, labelOf } =
    await import('../lib/journey.js');

  const draft = await fetchOrderJourney('gid://shopify/Order/900000000002');
  const j = buildJourney(draft.moments, draft);

  check('a journey loads for a single order', draft.moments.length > 0,
    `${draft.moments.length} sessions`);

  // The whole point: consecutive sessions from one source become one step.
  check('consecutive sessions from the same source collapse',
    j.summary.steps < j.summary.sessions, `${j.summary.sessions} -> ${j.summary.steps}`);

  const repeat = await fetchOrderJourney('gid://shopify/Order/900000000017');
  const rj = buildJourney(repeat.moments, repeat);
  check('a run of near-identical sessions collapses to one step with a count',
    rj.steps.some((s) => s.count >= 7), `max run ${Math.max(...rj.steps.map((s) => s.count))}`);

  // Only real sessions count. The purchase and the previous-order anchor are
  // events this app adds to the timeline, not things Shopify recorded as visits.
  const sessionSteps = (j2) => j2.steps.filter((s) => s.kind === 'visit' || s.kind === 'invoice');
  check('collapsing never loses a session',
    sessionSteps(rj).reduce((n, s) => n + s.count, 0) === repeat.moments.length);

  check('steps come back in chronological order',
    j.steps.every((s, i, a) => i === 0 || new Date(a[i - 1].from) <= new Date(s.from)));

  check('the purchase is the last step', j.steps[j.steps.length - 1].kind === 'purchase');

  // The case the drawer exists for: order #27005's endpoints are both Direct,
  // and a Google Ads click sits in the middle.
  check('a paid click hidden between the endpoints is flagged',
    j.summary.hiddenPaid === true && j.summary.paidTouch === true);
  check('the hidden campaign is named', j.summary.campaigns.includes('24053064435'));
  check('opening the draft invoice is recognised', j.summary.openedInvoice === true);

  // Free Google Shopping traffic must not be counted as advertising spend.
  check('the Google Shopping feed is marketing but not paid',
    isPaidMoment({ utmMedium: 'product_sync' }) === false &&
    isPaidMoment({ utmMedium: 'cpc' }) === true &&
    isPaidMoment({ utmMedium: 'paid_social' }) === true);

  check('a draft invoice landing page is detected',
    isInvoiceMoment({ landingPage: 'https://www.clb23.com/checkouts/do/abc/en-us' }) &&
    !isInvoiceMoment({ landingPage: 'https://www.clb23.com/checkouts/cn/abc/en-us' }));

  check('a bare direct visit is labelled Direct',
    labelOf({ source: 'direct' }) === 'Direct' &&
    labelOf({ source: 'an unknown source' }) === 'Direct');
  check('a URL in the source field is shown as a hostname',
    labelOf({ source: 'https://facebook.com/' }) === 'facebook.com');

  const plain = await fetchOrderJourney('gid://shopify/Order/900000000003');
  const pj = buildJourney(plain.moments, plain);
  check('a single-session order reports nothing hidden',
    pj.summary.hiddenPaid === false && pj.summary.hiddenMarketing === false &&
    pj.summary.steps === 1);

  check('an empty journey still builds', buildJourney([], {}).steps.length === 0);
  check('a journey with no order still builds', buildJourney(draft.moments).steps.length > 0);

  /* ---- repeat-customer context ---- */
  check('the previous order anchors the top of the timeline',
    j.steps[0].kind === 'previous' && j.steps[0].orderNumber === '#16008');
  check('the gap back to the previous order is measured',
    j.steps[0].gapDays > 300, `${j.steps[0].gapDays} days`);
  check('a long-dormant customer is flagged',
    j.customer.dormantDays >= 180 && j.customer.orders === 4);
  check('lifetime spend comes through', j.customer.spend === 50270);

  // The anchor must not be mistaken for a marketing touch or a session.
  check('the anchor is neither paid nor marketing',
    j.steps[0].paid === false && j.steps[0].marketing === false);
  check('the anchor is excluded from the session and step counts',
    j.summary.sessions === draft.moments.length &&
    j.summary.steps === j.steps.filter((s) => s.kind === 'visit' || s.kind === 'invoice').length);

  check('a first-time buyer gets no anchor and no dormancy',
    pj.steps[0].kind !== 'previous' && pj.customer.previousOrder === null &&
    pj.customer.dormantDays === null && pj.customer.orders === 1);
}

/* ---- auth ----------------------------------------------------------------- */
process.env.DASHBOARD_PASSWORD = 'test-password';
process.env.SESSION_SECRET = 'test-salt';
const token = await auth.issueToken();
check('a freshly issued session token verifies', await auth.verifyToken(token));
// Flip the final character to a guaranteed-different one. Replacing it with a
// fixed '0' was a no-op whenever the signature already ended in '0', which made
// this check pass or fail depending on the random token.
const tampered = token.slice(0, -1) + (token.endsWith('0') ? '1' : '0');
check('a tampered token is rejected', !(await auth.verifyToken(tampered)));
check('a token signed under a different password is rejected', await (async () => {
  process.env.DASHBOARD_PASSWORD = 'a-different-password';
  const bad = await auth.verifyToken(token);
  process.env.DASHBOARD_PASSWORD = 'test-password';
  return !bad;
})());
check('the right password is accepted', await auth.checkPassword('test-password'));
check('the wrong password is rejected', !(await auth.checkPassword('nope')));
check('an empty password is rejected', !(await auth.checkPassword('')));
check('cookies parse out of a multi-cookie header',
  auth.readCookie(`other=1; ${auth.COOKIE}=abc; more=2`) === 'abc');

/* ---- Shopify's channel report ---------------------------------------------
 * This is a REFERENCE figure, not a fourth bucket. The checks below pin the two
 * things that make it trustworthy: that Ecommerce means "every channel except
 * POS", and that the Shopify Mobile channel is present — that one channel is
 * the whole reason the report is fetched instead of derived from stored orders.
 * -------------------------------------------------------------------------- */
{
  const { fetchChannelSales } = await import('../lib/shopify.js');
  const rep = await fetchChannelSales('2026-08-01', '2026-08-31');

  check('the channel report loads', Boolean(rep?.channels?.length));

  const sumAll = rep.channels.reduce((s, c) => s + c.netSales, 0);
  check('ecommerce + draft + POS accounts for every channel',
    Math.abs(rep.ecommerce.netSales + rep.draft.netSales + rep.pos.netSales - sumAll) < 0.005,
    `${rep.ecommerce.netSales} + ${rep.draft.netSales} + ${rep.pos.netSales} vs ${sumAll}`);

  // The number the Shopify admin shows on its E-Commerce line. Draft Orders is
  // its own channel and sits outside it — including it would give 166,241.71.
  check('the ecommerce figure matches Shopify’s E-Commerce line',
    Math.abs(rep.ecommerce.netSales - 108124.65) < 0.005,
    `${rep.ecommerce.netSales.toFixed(2)}`);

  check('Draft Orders is reported apart from ecommerce',
    Math.abs(rep.draft.netSales - 58117.06) < 0.005);

  check('POS is reported apart from ecommerce',
    Math.abs(rep.pos.netSales - 218866.6) < 0.005);

  // The channel that cannot be derived from the Admin API. If this ever stops
  // appearing, the tile has lost the reason it exists.
  check('the Shopify Mobile channel is present',
    rep.channels.some((c) => /shopify mobile/i.test(c.channel)));

  /* ---- the Shopify Mobile tile's figures ----------------------------------
   * The tile renders straight off rep.mobile, so its exact shape is pinned.
   * Verified against the live store for August 2026: 17 orders, $56,636. */
  check('the mobile block reports the channel total',
    Math.abs(rep.mobile.netSales - 56636) < 0.005 && rep.mobile.orders === 17,
    `${rep.mobile.orders} orders / ${rep.mobile.netSales}`);

  check('the mobile block carries the channel name for the tile label',
    /^shopify mobile/i.test(rep.mobile.label), rep.mobile.label);

  check('the mobile block flags that the channel exists', rep.mobile.present === true);

  /* Shopify counts this channel INSIDE its E-Commerce line, so the tile is a
   * breakdown of that $108,124.65 — not a fourth number to add to it. It is
   * shown separately only because these orders land in the dashboard's Draft
   * bucket, which is the discrepancy people kept tripping over. */
  check('mobile is part of Shopify’s ecommerce figure, not additional to it',
    rep.mobile.netSales < rep.ecommerce.netSales,
    `${rep.mobile.netSales} inside ${rep.ecommerce.netSales}`);

  /* ---- per-order channels -------------------------------------------------
   * The correction that made the drill-down possible: ShopifyQL groups by
   * order_name as well as sales_channel, so the channel IS knowable per order —
   * including the phone-written drafts the Admin API cannot distinguish. */
  {
    const { fetchOrderChannels } = await import('../lib/shopify.js');
    const byOrder = await fetchOrderChannels('2026-08-01', '2026-08-31');

    check('per-order channels load', byOrder.size > 0, `${byOrder.size} orders`);

    check('a phone-written draft resolves to Shopify Mobile',
      /^shopify mobile/i.test(byOrder.get('#27790') || ''), byOrder.get('#27790'));

    check('a desk-written draft stays Draft Orders',
      byOrder.get('#27806') === 'Draft Orders');

    // Both are drafts to the Admin API. If these ever collapse to one value the
    // overlay has stopped doing its job.
    check('the two draft kinds are told apart',
      byOrder.get('#27790') !== byOrder.get('#27806'));

    check('storefront and marketplace orders keep their own channels',
      byOrder.get('#27739') === 'Online Store' &&
      byOrder.get('04-EEA1P1YY1V') === 'StockX');

    check('every mapped channel is a non-empty string',
      [...byOrder.values()].every((c) => typeof c === 'string' && c.length > 0));
  }

  check('mobile plus the other ecommerce channels equals the ecommerce total',
    Math.abs(
      rep.channels
        .filter((c) => !/^(point of sale|draft orders)/i.test(c.channel))
        .reduce((s, c) => s + c.netSales, 0) - rep.ecommerce.netSales,
    ) < 0.005);

  check('channels come back sorted by net sales',
    rep.channels.every((c, i, a) => i === 0 || a[i - 1].netSales >= c.netSales));
}

/* ---- shareable findings ---------------------------------------------------
 * A report is a frozen copy of a filtered view, sent to someone who has no
 * dashboard password. Three things have to hold or it is worse than nothing:
 * its figures must equal the dashboard's, its link must be the only way in,
 * and it must not leak a customer unless whoever sent it asked for that.
 * -------------------------------------------------------------------------- */
{
  const { encodeView, decodeView } = await import('../public/viewstate.js');

  // --- the URL state --------------------------------------------------------
  const full = {
    start: '2026-07-01', end: '2026-09-30', bucket: 'assisted',
    cmpMode: 'custom', cmpCustom: { start: '2025-07-01', end: '2025-09-30' },
  };
  check('a full view round-trips through the URL', (() => {
    const back = decodeView(`#${encodeView(full)}`);
    return back.start === full.start && back.end === full.end
      && back.bucket === 'assisted' && back.cmpMode === 'custom'
      && back.cmpCustom.start === '2025-07-01' && back.cmpCustom.end === '2025-09-30';
  })());

  check('no comparison writes nothing into the link', (() => {
    const q = encodeView({ start: '2026-08-01', end: '2026-08-07', cmpMode: 'none' });
    return q === 'start=2026-08-01&end=2026-08-07';
  })());

  /* A link is something a stranger can type. Every one of these used to be a
   * way to put a value the sender never chose in front of the next reader. */
  check('half a range is no range', (() => {
    const r = decodeView('#start=2026-08-01');
    return r.start === null && r.end === null;
  })());
  check('a backwards range is refused', decodeView('#start=2026-09-01&end=2026-08-01').start === null);
  check('an unknown bucket is dropped', decodeView('#bucket=../../etc').bucket === null);
  check('an unknown comparison mode is dropped', decodeView('#cmp=whatever').cmpMode === null);
  check('a custom comparison missing its dates is dropped', (() => {
    const r = decodeView('#start=2026-08-01&end=2026-08-07&cmp=custom&cs=2026-07-01');
    return r.cmpMode === 'custom' && r.cmpCustom === null;
  })());
  check('garbage in the hash does not throw', (() => {
    for (const h of ['', '#', '#=&&=', '#start', '#start=yesterday&end=soon']) decodeView(h);
    return true;
  })());

  // --- ids ------------------------------------------------------------------
  const rep = await import('../lib/report.js');
  const ids = new Set(Array.from({ length: 200 }, () => rep.newReportId()));
  check('report ids are 32 hex characters', [...ids].every((i) => /^[0-9a-f]{32}$/.test(i)));
  check('report ids do not repeat', ids.size === 200);
  /* The id becomes a storage key, so anything that is not exactly 32 hex
   * characters must be refused before a key is built from it. */
  check('only 32 lowercase hex characters are a valid id', (() => {
    const bad = ['', 'abc', 'A'.repeat(32), '../index', 'index',
      'f'.repeat(31), 'f'.repeat(33), `${'f'.repeat(31)}/`, 'f'.repeat(32) + '\n'];
    return bad.every((b) => !rep.validId(b)) && rep.validId('f'.repeat(32));
  })());

  // --- rows -----------------------------------------------------------------
  const { loadRange } = await import('../lib/snapshot.js');
  const live = await loadRange('2026-08-01', '2026-08-31');
  const sample = live.buckets.online.orders;
  check('the fixture range has orders to report on', sample.length > 0, `${sample.length}`);

  const named = sample.find((o) => o.customerName);
  const anon = rep.reportRows(sample);
  check('report rows carry no customer name by default',
    anon.every((r) => r.customerName === null));
  check('report rows carry a name when asked for one',
    !named || rep.reportRows(sample, { names: true }).some((r) => r.customerName === named.customerName));
  /* The admin URL is a link into Shopify, and lifetime spend and order index
   * describe the customer rather than the sale. None of it belongs behind a
   * link with no password, so the row is rebuilt rather than passed through. */
  check('report rows drop the admin link and the customer record', (() => {
    const keys = new Set(anon.flatMap((r) => Object.keys(r)));
    return !keys.has('adminUrl') && !keys.has('customerSpend')
      && !keys.has('customerOrders') && !keys.has('orderIndex') && !keys.has('lastClick');
  })());
  check('report rows stop at the row limit',
    rep.reportRows(sample, { limit: 3 }).length === Math.min(3, sample.length));

  /* The Channel column follows the dashboard's rule exactly: Shopify
   * Analytics' own channel where the cached map has it, the Admin API's
   * otherwise. A report that names the channel differently from the table it
   * was taken from is a report someone has to reconcile by hand. */
  check('report rows name the channel the way the dashboard does',
    sample.every((o, i) => anon[i].channel === (o.salesChannel || o.channelName || null)));
  check('a disagreement between the two channel sources is carried, not resolved', (() => {
    const split = sample.find((o) => o.salesChannel && o.channelName &&
      o.salesChannel.toLowerCase() !== o.channelName.toLowerCase());
    if (!split) return true;                       // nothing to test in this fixture
    const row = rep.reportRows([split])[0];
    return row.channel === split.salesChannel && row.channelAdmin === split.channelName;
  })());
  check('matching channel sources do not print a redundant second line',
    rep.reportRows(sample).every((r, i) => {
      const o = sample[i];
      const same = !o.salesChannel || !o.channelName ||
        o.salesChannel.toLowerCase() === o.channelName.toLowerCase();
      return same ? r.channelAdmin === null : true;
    }));

  // --- the snapshot ---------------------------------------------------------
  const snap = await rep.buildSnapshot({
    start: '2026-08-01', end: '2026-08-31', bucket: 'online',
    cmpMode: 'prev_period', title: 'August ecommerce', note: 'Line one.\n\nLine two.',
  });

  /* The whole promise of a report: the stakeholder sees what the dashboard
   * showed. Both paths go through loadRange() so they cannot drift, and this
   * is the check that notices if someone gives one of them its own copy. */
  check('a report\'s figures equal the dashboard\'s for the same range',
    near(snap.totals.nonPosRevenue, live.totals.nonPosRevenue)
    && near(snap.totals.posRevenue, live.totals.posRevenue)
    && snap.buckets.online.orderCount === live.buckets.online.orderCount
    && snap.buckets.assisted.orderCount === live.buckets.assisted.orderCount
    && snap.buckets.draft.orderCount === live.buckets.draft.orderCount,
    `${snap.totals.nonPosRevenue.toFixed(2)} vs ${live.totals.nonPosRevenue.toFixed(2)}`);

  check('the three buckets in a report still sum to its non-POS total',
    near(snap.buckets.online.revenue + snap.buckets.assisted.revenue + snap.buckets.draft.revenue,
      snap.totals.nonPosRevenue));

  check('the comparison window is resolved server-side from the mode', (() => {
    const c = snap.comparison;
    return c && c.mode === 'prev_period'
      && c.range.start === '2026-07-01' && c.range.end === '2026-07-31';
  })());

  /* The browser asks for a MODE, never two dates. Otherwise a report could
   * claim a baseline the live view would never compute, and the "Open live
   * view" link would contradict the page it sits on. */
  check('a comparison the browser invents is ignored', (() => {
    const q = encodeView(snap.view);
    const back = decodeView(`#${q}`);
    return back.cmpMode === 'prev_period' && back.cmpCustom === null;
  })());

  check('the stored view reopens the same filters', (() => {
    const back = decodeView(`#${encodeView(snap.view)}`);
    return back.start === '2026-08-01' && back.end === '2026-08-31' && back.bucket === 'online';
  })());

  /* Names off is the default AND has to be true of the whole document, not
   * just the rows — a name reaching the page through some other field would be
   * just as published. */
  check('no customer name appears anywhere in a names-off snapshot',
    !named || !JSON.stringify(snap).includes(named.customerName),
    named ? named.customerName : 'no named customer in fixture');

  const withNames = await rep.buildSnapshot({
    start: '2026-08-01', end: '2026-08-31', bucket: 'online', names: true,
  });
  check('a names-on snapshot is marked as one', withNames.includesNames === true);
  check('a report with no bucket in focus carries no rows', (() => {
    return snap.rows !== null;
  })() && (await rep.buildSnapshot({ start: '2026-08-01', end: '2026-08-31' })).rows === null);

  /* /api/data refuses a range outside the coverage window. A report must refuse
   * the same one — otherwise it would freeze a window whose "Open live view"
   * link lands on a 400. */
  check('a range outside stored history is refused with a 400', await (async () => {
    try {
      await rep.buildSnapshot({ start: '2019-01-01', end: '2019-01-31' });
      return false;
    } catch (err) { return err.status === 400; }
  })());
  check('a backwards range is refused', await (async () => {
    try {
      await rep.buildSnapshot({ start: '2026-08-31', end: '2026-08-01' });
      return false;
    } catch (err) { return err.status === 400; }
  })());

  // --- storage, and revoking ------------------------------------------------
  const saved = await rep.saveReport(snap);
  check('a saved report reads back by its id', (await rep.readReport(saved.id))?.title === 'August ecommerce');
  check('a saved report is listed', (await rep.listReports()).some((r) => r.id === saved.id));

  check('an unknown id reads as nothing', (await rep.readReport('a'.repeat(32))) === null);
  check('a malformed id never reaches storage', (await rep.readReport('../index')) === null);

  check('revoking a report works', await rep.revokeReport(saved.id));
  /* A revoked link and a wrong one must be indistinguishable. Telling them
   * apart would let someone holding a leaked id learn that it was once real. */
  check('a revoked report reads exactly like an unknown one',
    (await rep.readReport(saved.id)) === (await rep.readReport('b'.repeat(32))));
  check('a revoked report drops out of the list',
    !(await rep.listReports()).some((r) => r.id === saved.id));
  check('revoking something that was never there is not an error',
    (await rep.revokeReport('c'.repeat(32))) === false);

  // --- the page -------------------------------------------------------------
  const { renderReportPage, esc } = await import('../lib/reportpage.js');
  check('esc covers all five characters',
    esc('<a href="x">&\'</a>') === '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;',
    esc('<a href="x">&\'</a>'));

  const hostile = await rep.buildSnapshot({
    start: '2026-08-01', end: '2026-08-31', bucket: 'assisted',
    title: '<script>alert(1)</script>',
    note: 'Look: <img src=x onerror="alert(2)"> and "quotes" & \'apostrophes\'.',
  });
  const page = renderReportPage(hostile, { liveUrl: 'https://example.test/#start=2026-08-01&end=2026-08-31' });

  /* The page is a string this repo builds out of text a person typed. esc() is
   * the only thing standing between those two facts. */
  check('a title cannot smuggle a tag into the report page',
    !/<script/i.test(page) && page.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  check('a note cannot smuggle a tag or an attribute into the report page',
    !/<img/i.test(page) && page.includes('&lt;img src=x onerror=&quot;alert(2)&quot;&gt;'));
  check('quotes and ampersands in a note survive as text, not as markup',
    page.includes('&quot;quotes&quot;') && page.includes('&amp;') && page.includes('&#39;apostrophes&#39;'));

  /* No scripts and no third-party anything, so the page cannot be made to do
   * something other than show what was frozen into it — and still renders on a
   * phone with no network left. Checked on a page with no hostile text in it,
   * so an ESCAPED handler in someone's note cannot mask a real one. */
  const plain = renderReportPage(snap, {});
  check('the report page runs no JavaScript at all',
    !/<script/i.test(plain) && !/\son\w+\s*=/i.test(plain));
  check('the report page loads nothing from anywhere else',
    !/https?:/i.test(plain) && !/\ssrc=/i.test(plain) && !/<link/i.test(plain));

  check('the report page shows a Channel column', page.includes('<th>Channel</th>'));
  check('an older report with no channel field still renders', (() => {
    const legacy = JSON.parse(JSON.stringify(snap));
    for (const r of legacy.rows) { delete r.channel; delete r.channelAdmin; }
    return renderReportPage(legacy, {}).includes('<th>Channel</th>');
  })());

  check('the report page carries the live-view link', page.includes('Open live view'));
  check('the report page says when the figures were frozen',
    page.includes('These figures do not move'));

  /* The report chart is the dashboard's chart: stacked bars, one per day that
   * had orders, on the same rounded axis. A report that redraws the finding in
   * a different shape makes the recipient do translation work to agree it is
   * the same picture. */
  const oneDay = await rep.buildSnapshot({ start: '2026-08-14', end: '2026-08-14', bucket: 'online' });
  const dayPage = renderReportPage(oneDay, {});
  check('a one-day report still draws its day',
    !oneDay.daily.length || dayPage.includes('<rect'));
  check('the report chart stacks bars, like the dashboard',
    plain.includes('<rect') && !plain.includes('<polyline'));
  check('every bar in the report chart is inside the plot area', (() => {
    const bad = [...plain.matchAll(/<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"/g)]
      .filter(([, x, y, w, h]) =>
        Number(x) < 0 || Number(y) < 0 || Number(x) + Number(w) > 960 || Number(y) + Number(h) > 250.5);
    return bad.length === 0;
  })());

  check('a names-off report page does not contain a customer name',
    !named || !plain.includes(named.customerName));

  /* A bucket must be the same colour in both places. The report is meant to be
   * recognisable as the view it was taken from, and a swapped pair of swatches
   * undoes that more completely than a wrong number would. */
  check('the report colours each bucket the way the dashboard does', await (async () => {
    const fsSync = await import('node:fs');
    const css = fsSync.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
    const light = css.slice(css.indexOf(':root {'), css.indexOf(':root[data-theme="dark"]'));
    const page2 = renderReportPage(snap, {});
    return ['online', 'assisted', 'draft'].every((k) => {
      const hex = (light.match(new RegExp(`--series-${k}:\\s*(#[0-9a-f]{6})`, 'i')) || [])[1];
      return hex && page2.toLowerCase().includes(hex.toLowerCase());
    });
  })());
}

/* ---- the gate -------------------------------------------------------------
 * The report route is the one path served without a password, so what the gate
 * opens is now a security boundary rather than a convenience.
 * -------------------------------------------------------------------------- */
{
  process.env.DASHBOARD_PASSWORD = 'test-password';
  process.env.SESSION_SECRET = 'test-salt';
  delete process.env.ADMIN_KEY;

  const gate = (await import('../netlify/edge-functions/gate.js')).default;
  const ctx = { next: () => new Response('passed through', { status: 299 }) };
  const ask = async (path) =>
    (await gate(new Request(`https://example.test${path}`), ctx)).status;

  check('a report link opens without a password', (await ask('/r/' + 'f'.repeat(32))) === 299);
  check('the report route is open as a prefix, not one exact path',
    (await ask('/r/anything')) === 299);

  /* Everything else must still be shut. If one of these ever answers 299, the
   * password has stopped meaning anything. */
  check('the dashboard still needs a password', (await ask('/')) === 401);
  check('creating a report still needs a password', (await ask('/api/report')) === 401);
  check('the data endpoint still needs a password', (await ask('/api/data')) === 401);
  check('a path that merely starts with r is not open', (await ask('/report')) === 401);
  check('the report prefix cannot be climbed out of', (await ask('/r')) === 401);

  const withCookie = await gate(new Request('https://example.test/', {
    headers: { cookie: `${auth.COOKIE}=${await auth.issueToken()}` },
  }), ctx);
  check('a valid session still gets the dashboard', withCookie.status === 299);
}

/* ---- the budget report ----------------------------------------------------
 * Two halves, and the second is the one that matters. The first checks that a
 * touchpoint is read correctly; the second checks that no money goes missing
 * or gets counted twice on the way from an order to a recommendation.
 * -------------------------------------------------------------------------- */
{
  const B = await import('../lib/budget.js');

  const V = (o) => ({
    occurredAt: '2026-08-12T00:00:00Z', landingPage: null, referrerUrl: null,
    source: null, sourceType: null, sourceDescription: null,
    utmSource: null, utmMedium: null, utmCampaign: null, ...o,
  });

  // --- what counts as paid --------------------------------------------------
  /* The single most expensive mistake this file could make: a free click
   * mistaken for a bought one, which has the store paying for traffic it
   * already has. A plain google.com referral is reported and never budgeted. */
  check('an organic Google referral is not paid media', (() => {
    const c = B.classifyTouch(V({ referrerUrl: 'https://www.google.com/', source: 'Google' }));
    return c.platform === 'google' && c.paid === false;
  })());
  check('an organic Instagram referral is not paid media', (() => {
    const c = B.classifyTouch(V({ referrerUrl: 'https://instagram.com/', source: 'Instagram' }));
    return c.platform === 'meta' && c.paid === false;
  })());

  /* A click id is appended by the platform itself, so it is right even when
   * the tracking template is broken — which this store's Google template
   * currently is, shipping an unreplaced {campaignname} merge tag. */
  check('a gclid is paid Google, and carries its campaign id', (() => {
    const v = V({ landingPage: 'https://www.clb23.com/p?gclid=abc123&gad_campaignid=22334455' });
    const c = B.classifyTouch(v);
    const camp = B.campaignOf(v, c, new Map());
    return c.platform === 'google' && c.paid === true && camp.id === '22334455';
  })());
  check('a bare fbclid is paid Meta', (() => {
    const c = B.classifyTouch(V({ landingPage: 'https://www.clb23.com/x?fbclid=zz' }));
    return c.platform === 'meta' && c.paid === true;
  })());

  check('facebook / paid_social is paid Meta', (() => {
    const c = B.classifyTouch(V({ utmSource: 'facebook', utmMedium: 'paid_social' }));
    return c.platform === 'meta' && c.paid === true;
  })());
  check('google / cpc is paid Google', (() => {
    const c = B.classifyTouch(V({ utmSource: 'google', utmMedium: 'cpc' }));
    return c.platform === 'google' && c.paid === true;
  })());

  /* Email is the case that proves the rule: it converts, it belongs in the
   * totals, and no part of a Meta or Google budget should move because of it. */
  check('email earns nothing in a budget', (() => {
    const c = B.classifyTouch(V({ utmSource: 'klaviyo', utmMedium: 'email', utmCampaign: 'Aug drop' }));
    return c.platform === null && c.paid === false;
  })());
  check('utm_source=google with an email medium is still organic', (() => {
    const c = B.classifyTouch(V({ utmSource: 'google', utmMedium: 'email', utmCampaign: 'news' }));
    return c.platform === 'google' && c.paid === false;
  })());
  /* "leads" contains the letters of "ads". Matching the medium as a substring
   * rather than as tokens would have started budgeting against a mailing list. */
  check('a medium that merely contains a paid word is not paid',
    !B.hasPaidMedium('leads') && !B.hasPaidMedium('newsletter'));
  check('compound paid mediums are still paid',
    B.hasPaidMedium('paid_social') && B.hasPaidMedium('paid-social') && B.hasPaidMedium('retargeting'));

  // --- how an order divides -------------------------------------------------
  const twoEnds = {
    netPayment: 100,
    firstVisit: V({ utmSource: 'facebook', utmMedium: 'paid_social', utmCampaign: 'A' }),
    lastVisit: V({ occurredAt: '2026-08-14T00:00:00Z', source: 'direct' }),
  };
  check('two different touchpoints split the order 50/50', (() => {
    const parts = B.splitAmounts(twoEnds);
    return parts.length === 2 && parts[0].amount === 50 && parts[1].amount === 50;
  })());
  check('one visit on both ends takes the whole order', (() => {
    const v = V({ utmSource: 'facebook', utmMedium: 'paid_social' });
    const parts = B.splitAmounts({ netPayment: 100, firstVisit: v, lastVisit: { ...v } });
    return parts.length === 1 && parts[0].which === 'only' && parts[0].amount === 100;
  })());
  check('an order with no journey divides into nothing to credit',
    B.splitAmounts({ netPayment: 100, firstVisit: null, lastVisit: null }).length === 0);
  /* An odd number of cents cannot halve evenly. The last portion takes the
   * remainder so the two still add back to the order, because the check that
   * says no money went missing is worth more than a symmetrical split. */
  check('an odd-cent order still adds back to itself', (() => {
    const parts = B.splitAmounts({ ...twoEnds, netPayment: 100.01 });
    return parts[0].amount === 50.01 && parts[1].amount === 50
      && near(parts[0].amount + parts[1].amount, 100.01);
  })());

  // --- the recommendation ---------------------------------------------------
  check('with no current spend the target stands on its own', (() => {
    const r = B.recommend({ sales: 4000, spend: null, orders: 10, targetRoas: 4 });
    return r.weekly === 1000 && r.basis === 'target';
  })());
  /* A week is a small sample. The honest reaction to a good one is to lean in,
   * not to triple a budget off seven days of orders. */
  check('a rise is capped at +30% of what is being spent now', (() => {
    const r = B.recommend({ sales: 40000, spend: 500, orders: 20, targetRoas: 4, maxChange: 0.3 });
    return r.weekly === 650 && r.basis === 'capped-up';
  })());
  check('a fall is capped at −30% as well', (() => {
    const r = B.recommend({ sales: 400, spend: 500, orders: 20, targetRoas: 4, maxChange: 0.3 });
    return r.weekly === 350 && r.basis === 'capped-down';
  })());
  check('a target inside the cap is used as it is', (() => {
    const r = B.recommend({ sales: 2200, spend: 500, orders: 20, targetRoas: 4, maxChange: 0.3 });
    return r.weekly === 550 && r.basis === 'target';
  })());
  /* Switching a campaign off is a decision for a person. Spend with nothing to
   * show for it steps down; it never lands on zero by arithmetic. */
  check('spend with no sales steps down rather than to zero', (() => {
    const r = B.recommend({ sales: 0, spend: 500, orders: 0, targetRoas: 4, maxChange: 0.3 });
    return r.weekly === 350 && r.basis === 'step-down' && r.weekly > 0;
  })());
  /* ±30% of zero is zero, which would recommend never spending again on a
   * campaign that is merely paused — including one that is paused and still
   * selling, which is the row most worth seeing. */
  check('a paused campaign is not held at zero for ever', (() => {
    const r = B.recommend({ sales: 800, spend: 0, orders: 5, targetRoas: 4 });
    return r.weekly === 200 && r.basis === 'target';
  })());
  check('under three orders the row says low confidence',
    B.recommend({ sales: 900, spend: 200, orders: 2 }).confidence === 'low'
    && B.recommend({ sales: 900, spend: 200, orders: 3 }).confidence === 'ok');

  check('the forecast is just the weekly figure spread over the days', (() => {
    const f = B.forecast(700);
    return f[7] === 700 && f[14] === 1400 && f[30] === 3000;
  })());

  // --- on the fixtures ------------------------------------------------------
  const { fetchCampaignInsights: fetchMeta } = await import('../lib/meta.js');
  const allInsights = await fetchMeta({ since: '2026-06-01', until: '2026-08-17' });
  const win = { start: '2026-08-11', end: '2026-08-17', days: 7 };
  const report = B.buildBudgetReport({
    orders: page.orders.filter((o) => !isPOS(o)),
    metaInsights: allInsights,
    window: win,
    metaConnected: false,
    settings: B.budgetSettings({}),
  });
  const bt = report.totals;

  /* The one assertion that says no money went missing. Paid, organic Google,
   * organic Meta and direct/other partition the recorded total — every dollar
   * of every order lands in exactly one of them. */
  check('paid plus unpaid equals every dollar recorded',
    near(bt.paidMediaSales + bt.organicGoogle + bt.organicMeta + bt.directOther, bt.recordedSales),
    `${(bt.paidMediaSales + bt.organicGoogle + bt.organicMeta + bt.directOther).toFixed(2)} vs ${bt.recordedSales.toFixed(2)}`);

  check('the campaign rows sum to the paid-media total',
    near(report.campaigns.reduce((s, c) => s + c.attributedSales, 0), bt.paidMediaSales),
    `${bt.paidMediaSales.toFixed(2)}`);

  check('the two platform blocks sum to the paid-media total',
    near(report.platforms.meta.attributedSales + report.platforms.google.attributedSales,
      bt.paidMediaSales));

  check('the fixture week has paid media to report on', bt.paidMediaSales > 0,
    `$${bt.paidMediaSales.toFixed(2)} of $${bt.recordedSales.toFixed(2)}`);
  check('organic Google is reported but kept out of paid media',
    bt.organicGoogle > 0 && bt.organicGoogle < bt.recordedSales,
    `$${bt.organicGoogle.toFixed(2)}`);

  /* The join that makes the spend side meet the sales side. The campaign
   * reaches the storefront as a utm_campaign string and Meta reports it under
   * an id; campaignKey() is what makes the two agree. */
  check('CLB_Broad_Catalog_AJ_07/31 joins to its Meta campaign id', (() => {
    const row = report.campaigns.find((c) => /AJ_07\/31/.test(c.campaign));
    return row && row.campaignId === '120248465254210707' && row.attributedSales > 0 && row.spend > 0;
  })(), report.campaigns.find((c) => /AJ_07\/31/.test(c.campaign))?.campaignId);

  /* A campaign that took money and returned nothing exists only on the spend
   * side — no order points at it, so nothing in the order loop would create
   * its row. It is also the most useful row on the page. */
  check('a campaign that spent without selling still gets a row', (() => {
    const row = report.campaigns.find((c) => /500_07\/24/.test(c.campaign));
    return row && row.spend > 0 && row.attributedSales === 0 && row.recommendBasis === 'step-down';
  })());

  check('every campaign row names a platform the report can budget',
    report.campaigns.every((c) => c.platform === 'meta' || c.platform === 'google'));
  check('no campaign is credited more than the paid total',
    report.campaigns.every((c) => c.attributedSales <= bt.paidMediaSales + 0.005));

  /* The order list behind a campaign has to account for exactly the money the
   * row claims, or the expansion contradicts the row above it. */
  check('each campaign’s order list adds up to its attributed sales',
    report.campaigns.every((c) =>
      near(c.orderList.reduce((s, o) => s + o.credited, 0), c.attributedSales)));

  check('the window is seven complete days', (() => {
    const w = B.budgetWindow('2026-08-17');
    return w.start === '2026-08-11' && w.end === '2026-08-17' && w.days === 7;
  })());

  /* Google has no connector, so its spend is unknown unless someone types it
   * in. Unknown must not read as zero — zero would make every recommendation
   * a capped move away from nothing. */
  check('Google spend is unknown until the env var is set',
    report.platforms.google.spendKnown === false
    && report.platforms.google.currentWeeklySpend === null);
  check('setting GOOGLE_ADS_WEEKLY_SPEND makes it known', (() => {
    const r = B.buildBudgetReport({
      orders: page.orders.filter((o) => !isPOS(o)),
      metaInsights: allInsights, window: win, metaConnected: false,
      settings: B.budgetSettings({ GOOGLE_ADS_WEEKLY_SPEND: '250' }),
    });
    return r.platforms.google.spendKnown === true && r.platforms.google.currentWeeklySpend === 250;
  })());

  /* The estimate tile has to say which half of itself is measured and which is
   * a suggestion — "the next 30 days will cost $X" means something different
   * when half of X is a guess. */
  check('the estimate says where each half of it came from',
    report.estimate.basis === 'mixed'
    && report.estimate.knownPlatforms.join() === 'meta'
    && report.estimate.forecast[30] > report.estimate.forecast[7]);
}

/* ---- order notes ----------------------------------------------------------
 * The feature's one promise is that what people write here stays here. Most
 * of what follows is that promise, checked from several directions.
 * -------------------------------------------------------------------------- */
{
  const N = await import('../lib/notes.js');

  const gid = 'gid://shopify/Order/6227812352089';

  // --- the key, which is the only place an outside string reaches storage ---
  check('an order id reduces to its numeric tail', N.orderKey(gid) === '6227812352089');
  check('a bare numeric id is accepted', N.orderKey('123') === '123');
  /* This value arrives on a query string. Anything that is not digits must be
   * refused BEFORE a blob key is built from it, not sanitised afterwards. */
  check('nothing but digits can become a storage key',
    ['', null, undefined, 'n/../meta/watermark', 'gid://shopify/Order/../x', '12 34', '12a',
     'gid://shopify/Order/', '1'.repeat(33)].every((v) => N.orderKey(v) === null));
  check('an image id must be a uuid',
    !N.validImageId('../x') && !N.validImageId('') && !N.validImageId('x'.repeat(36))
    && N.validImageId('0191f2a4-3b5c-4d6e-8f90-1a2b3c4d5e6f'));

  // --- writing, reading, deleting ------------------------------------------
  check('an order with nothing written about it reads as empty',
    (await N.readNotes(gid)).notes.length === 0);

  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const img = await N.putImage({ contentType: 'image/png', data: png, width: 1, height: 1 });
  check('an image stores and comes back with its id', N.validImageId(img.id));
  const back = await N.readImage(img.id);
  check('an image round-trips byte for byte',
    back.data === png && back.contentType === 'image/png');
  check('an unknown image id reads as nothing', (await N.readImage('0191f2a4-3b5c-4d6e-8f90-ffffffffffff')) === null);
  check('a malformed image id never reaches storage', (await N.readImage('../../meta/watermark')) === null);

  const rec = await N.addNote(gid, {
    orderNumber: '#28512', text: 'Customer rang about sizing. Screenshot of the chat attached.',
    author: 'Kishore', images: [img],
  });
  check('a note saves against its order', rec.notes.length === 1 && rec.orderNumber === '#28512');
  check('a note keeps its author and its image',
    rec.notes[0].author === 'Kishore' && rec.notes[0].images[0].id === img.id);
  check('a saved note reads back', (await N.readNotes(gid)).notes.length === 1);

  /* A mis-click should not leave a row of blank notes behind. */
  check('a note with neither words nor a picture is refused', await (async () => {
    try { await N.addNote(gid, { text: '   ' }); return false; }
    catch (err) { return err.status === 400; }
  })());
  check('a note on a nonsense order id is refused', await (async () => {
    try { await N.addNote('not-an-order', { text: 'hello' }); return false; }
    catch (err) { return err.status === 400; }
  })());

  const long = await N.addNote(gid, { text: 'x'.repeat(9000) });
  check('an over-long note is trimmed to the cap',
    long.notes[1].text.length === N.MAX_TEXT);

  const edited = await N.editNote(gid, rec.notes[0].id, { text: 'Rang about sizing — resolved.' });
  check('a note can be rewritten', edited.notes[0].text === 'Rang about sizing — resolved.');
  check('rewriting stamps it as edited', edited.notes[0].updatedAt !== edited.notes[0].createdAt);
  check('editing a note that is not there says so',
    (await N.editNote(gid, '0191f2a4-3b5c-4d6e-8f90-ffffffffffff', { text: 'x' })) === null);

  /* An image nobody can reach from anywhere is a thing that sits in storage
   * for ever, because nobody will ever come back to clean it up. */
  check('deleting a note takes its screenshots with it', await (async () => {
    await N.deleteNote(gid, edited.notes[0].id);
    return (await N.readImage(img.id)) === null;
  })());
  check('the other notes on the order survive', (await N.readNotes(gid)).notes.length === 1);

  // --- the index the table badges from -------------------------------------
  const idx = await N.notesIndex();
  check('the index names every order that has a note', Boolean(idx[gid]));
  check('the index carries a count and a preview, not the notes',
    idx[gid].count === 1 && typeof idx[gid].preview === 'string'
    && idx[gid].preview.length <= 160 && !('notes' in idx[gid]));

  check('removing the last note drops the order from the index', await (async () => {
    const left = (await N.readNotes(gid)).notes[0];
    await N.deleteNote(gid, left.id);
    return !(await N.notesIndex())[gid];
  })());

  /* ---- THE PROMISE -------------------------------------------------------
   * "Only people with the dashboard password see these. They are never
   * included in a shared report." That sentence is printed above the box
   * people type into, so it had better be true. Checked three ways. */
  {
    const noteOnOrder = page.orders.find((o) => !isPOS(o) && o.netPayment > 0);
    await N.addNote(noteOnOrder.id, {
      orderNumber: noteOnOrder.orderNumber,
      text: 'SECRET-INTERNAL-REMARK-DO-NOT-SHARE',
      author: 'staff',
    });

    const rep = await import('../lib/report.js');
    const snap = await rep.buildSnapshot({
      start: '2026-08-11', end: '2026-08-17', bucket: 'online', names: true,
    });
    check('a report snapshot carries no note text',
      !JSON.stringify(snap).includes('SECRET-INTERNAL-REMARK-DO-NOT-SHARE'));

    const { renderReportPage } = await import('../lib/reportpage.js');
    check('a rendered report page carries no note text',
      !renderReportPage(snap, {}).includes('SECRET-INTERNAL-REMARK-DO-NOT-SHARE'));

    /* The strongest form of the check: report.js cannot leak notes because it
     * has no way to reach them. If somebody ever wires the two together, this
     * fails before the leak ships. */
    const fsSync = await import('node:fs');
    const reportSrc = fsSync.readFileSync(new URL('../lib/report.js', import.meta.url), 'utf8');
    const pageSrc = fsSync.readFileSync(new URL('../lib/reportpage.js', import.meta.url), 'utf8');
    check('the report code cannot even read a note',
      !/notes\.js/.test(reportSrc) && !/notes\.js/.test(pageSrc));

    const dataSrc = fsSync.readFileSync(new URL('../lib/payload.js', import.meta.url), 'utf8');
    check('notes are not in the dashboard payload either', !/notes\.js/.test(dataSrc));

    await N.deleteNote(noteOnOrder.id, (await N.readNotes(noteOnOrder.id)).notes[0].id);
  }

  check('only image types a browser actually produces are accepted', await (async () => {
    try { await N.putImage({ contentType: 'image/svg+xml', data: png }); return false; }
    catch (err) { return err.status === 415; }
  })());
  check('an oversized image is refused', await (async () => {
    try { await N.putImage({ contentType: 'image/png', data: png, bytes: N.MAX_IMAGE_BYTES + 1 }); return false; }
    catch (err) { return err.status === 413; }
  })());
}

/* ---- the running lifetime sell-through line -------------------------------
 * The chart behind the health cell. Its whole reason to exist is that it CAN
 * be graded by the benchmark bands, where the weekly rate Shopify reports
 * cannot — so the thing to pin is that it lands on the figure the table shows.
 * -------------------------------------------------------------------------- */
{
  const { runningLifetime, bandFor } = await import('../lib/sellthrough.js');

  /* Thirteen weeks that sold 10 units each, ending on 200 in stock. Lifetime
   * sold 500, so the quarter opened at 500−130=370 sold. */
  const weeks = Array.from({ length: 13 }, (_, i) => ({
    week: `2026-09-${String(7 + i * 7).padStart(2, '0')}`.slice(0, 10),
    unitsSold: 10,
    unitsOnHand: 330 - i * 10,
  }));
  const line = runningLifetime({ weeks, unitsSoldLifetime: 500, unitsOnHand: 200 });

  check('the line has one point per week', line.length === 13);

  /* THE anchor. The last point is the brand's current lifetime rate, which is
   * the number printed in the cell that opens this chart. If these two ever
   * disagree the chart is contradicting the row it came from. */
  check('the line ends on the brand’s own lifetime rate',
    near(line[line.length - 1].rate, 500 / (500 + 200)),
    `${line[line.length - 1].rate.toFixed(4)} vs ${(500 / 700).toFixed(4)}`);

  check('each week peels its own sales off the running total', (() => {
    return line[12].soldToDate === 500 && line[11].soldToDate === 490 && line[0].soldToDate === 380;
  })(), `${line[0].soldToDate} … ${line[12].soldToDate}`);

  /* A brand that is selling can only ever have sold a larger share of what it
   * stocked, so the line rises. That is what makes it readable as progress. */
  check('a brand that keeps selling climbs through the quarter',
    line.every((p, i) => i === 0 || p.rate >= line[i - 1].rate));

  check('the rate is sold over sold-plus-on-hand at that week',
    near(line[0].rate, 380 / (380 + 330)));

  /* The point of choosing this series over the weekly one: these values are in
   * the range the bands were written for. Shopify's weekly rate for the same
   * brand is a few per cent and would grade "below benchmark" every week. */
  check('the line sits where the benchmark bands can grade it',
    line.every((p) => bandFor(p.rate) != null)
    && bandFor(line[12].rate).key === 'healthy',
    bandFor(line[12].rate).key);

  // --- the edges ----------------------------------------------------------
  check('no weeks is no line', runningLifetime({ weeks: [], unitsSoldLifetime: 5, unitsOnHand: 5 }).length === 0);
  check('called with nothing at all it does not throw', runningLifetime().length === 0);

  /* Missing is not the same as bad. A running total that goes negative means
   * the lifetime figure and the weekly series disagree, and a fabricated 0%
   * would be graded "below benchmark" — a claim about the brand made out of a
   * gap in the data. */
  check('a series that outruns the lifetime total reports missing, not zero', (() => {
    const bad = runningLifetime({
      weeks: [{ week: '2026-09-07', unitsSold: 900, unitsOnHand: 10 },
              { week: '2026-09-14', unitsSold: 900, unitsOnHand: 10 }],
      unitsSoldLifetime: 100, unitsOnHand: 10,
    });
    return bad[0].rate === null && bandFor(bad[0].rate) === null;
  })());

  check('a brand with nothing sold and nothing on hand has no rate', (() => {
    const none = runningLifetime({
      weeks: [{ week: '2026-09-07', unitsSold: 0, unitsOnHand: 0 }],
      unitsSoldLifetime: 0, unitsOnHand: 0,
    });
    return none[0].rate === null;
  })());

  check('weeks arriving out of order are sorted before anything is peeled', (() => {
    const shuffled = [weeks[5], weeks[0], weeks[12], weeks[3]];
    const l = runningLifetime({ shuffled: 0, weeks: shuffled, unitsSoldLifetime: 500, unitsOnHand: 200 });
    return l.map((p) => p.week).join() === [weeks[0], weeks[3], weeks[5], weeks[12]].map((w) => w.week).join();
  })());

  /* Stock taken in mid-quarter is already in the week's ending inventory, so
   * the denominator rises on the week it arrived and the rate dips — which is
   * the truth about a brand that just took delivery, not a bug. */
  check('an intake mid-quarter shows as a dip, not a climb', (() => {
    const w = [
      { week: '2026-10-05', unitsSold: 10, unitsOnHand: 40 },
      { week: '2026-10-12', unitsSold: 10, unitsOnHand: 200 },   // 170 units arrived
      { week: '2026-10-19', unitsSold: 10, unitsOnHand: 190 },
    ];
    const l = runningLifetime({ weeks: w, unitsSoldLifetime: 100, unitsOnHand: 190 });
    return l[1].rate < l[0].rate;
  })(), 'intake dip');
}

/* ---- sell-through for a date range (comparison window) ------------------
 * Pins the channel split the Online / Draft / POS columns rest on, and that
 * the per-day series line up with the range's own days.
 * -------------------------------------------------------------------------- */
{
  const { shapeRange, channelBucket, dayList, rangeDays, MAX_RANGE_DAYS } =
    await import('../lib/sellrange.js');

  check('Point of Sale is POS and Draft Orders is Draft',
    channelBucket('Point of Sale') === 'pos' && channelBucket('Draft Orders') === 'draft');
  check('every other channel counts as Online, as the Ecommerce bucket does',
    ['Online Store', 'Shop', 'Shopify Mobile for iPhone', 'StockX', 'Facebook & Instagram', '']
      .every((c) => channelBucket(c) === 'online'));
  check('a range counts both of its end days', rangeDays('2026-12-01', '2026-12-01') === 1
    && dayList('2026-11-29', '2026-12-02').join() === '2026-11-29,2026-11-30,2026-12-01,2026-12-02');
  check('the range cap is about a quarter', MAX_RANGE_DAYS >= 90 && MAX_RANGE_DAYS <= 93);

  const r = shapeRange({
    start: '2026-12-01', end: '2026-12-03',
    invRows: [
      { product_vendor: 'Supreme', inventory_units_sold: '9', ending_inventory_units: '91', sell_through_rate: '0.09' },
      { product_vendor: 'Idle', inventory_units_sold: '0', ending_inventory_units: '10', sell_through_rate: '0.0' },
    ],
    channelRows: [
      { product_vendor: 'Supreme', sales_channel: 'Point of Sale', net_items_sold: '6' },
      { product_vendor: 'Supreme', sales_channel: 'Online Store', net_items_sold: '1' },
      { product_vendor: 'Supreme', sales_channel: 'Shop', net_items_sold: '1' },
      { product_vendor: 'Supreme', sales_channel: 'Draft Orders', net_items_sold: '1' },
    ],
    dailyRows: [
      { day: '2026-12-03', product_vendor: 'Supreme', inventory_units_sold: '5', ending_inventory_units: '91' },
      { day: '2026-12-01', product_vendor: 'Supreme', inventory_units_sold: '4', ending_inventory_units: '96' },
      { day: '2026-12-01', product_vendor: 'Idle', inventory_units_sold: '0', ending_inventory_units: '10' },
      { day: '2026-11-30', product_vendor: 'Supreme', inventory_units_sold: '99', ending_inventory_units: '0' },
    ],
  });
  const sup = r.brands.find((b) => b.brand === 'Supreme');
  check('channels add up per brand', sup.channels.pos === 6 && sup.channels.online === 2 && sup.channels.draft === 1,
    JSON.stringify(sup.channels));
  check('daily rows land on their own day, a missing day stays zero, out-of-range days are ignored',
    sup.sold.join() === '4,0,5', sup.sold.join());
  check('a brand that sold nothing carries no daily series but still counts its stock',
    r.brands.find((b) => b.brand === 'Idle').sold === null && r.totals.onHand === 101);
  check('the store rate is weighted by units', Math.abs(r.totals.rate - 9 / 110) < 1e-9, r.totals.rate);
}

/* ---- funnel --------------------------------------------------------------- */
{
  const { buildFunnel, stageOf, adClick, campaignName, cleanSpend, summarizeVisits } = await import('../lib/funnel.js');

  check('campaign names pick the stage', [
    ['meta', 'CLB_Remarketing_11/11', 'lower'], ['google', 'CLB_Sales_carousel', 'top'], ['google', 'CLB_LV_PMax_US', 'middle'],
    ['meta', 'CLB_CA_500Plus', 'top'], ['meta', 'Under500_Gifts', 'mix'], ['google', 'Retail_PMax | Store Visits', 'local'],
  ].every(([p, n, want]) => stageOf(p, n) === want));
  check('a free Instagram bio link is not an ad, even with fbclid',
    adClick({ utmSource: 'ig', utmMedium: 'social', landingPage: 'https://x.com/?fbclid=1' }) === null);
  check('a Google click id alone is an ad', adClick({ landingPage: 'https://x.com/?gclid=1&gad_campaignid=77' })?.c === '77');
  check('a Meta link without a launch date finds the campaign running that day',
    campaignName({ p: 'meta', c: 'ca_newcust', at: '2026-12-10T12:00:00Z' },
      { 'meta:1': 'CA_NewCust_11/30', 'meta:2': 'CA_NewCust_12/15' }) === 'CA_NewCust_11/30');

  const visit = (day, c) => ({ occurredAt: `2026-12-${day}T12:00:00Z`, landingPage: 'https://x.com/', source: 'Google',
    utmSource: c ? 'google' : null, utmMedium: c ? 'cpc' : null, utmCampaign: c || null });
  const order = (id, day, subtotal, orderIndex, visits, extra = {}) => ({
    id, orderNumber: id, createdAt: `2026-12-${day}T15:00:00Z`, subtotal, netPayment: subtotal, orderIndex,
    sourceName: 'web', appName: 'Online Store', financialStatus: 'PAID', tags: [], note: '', visits, ...extra });
  const orders = [
    order('a', '10', 100, 1, [visit('01', '11'), visit('05', '22'), visit('10')]), // last AD click wins, not last visit
    order('b', '10', 300, 2, [visit('10', '22')]),
    order('c', '10', 50, 3, [visit('10')]),
    order('d', '10', 70, 1, [visit('10')]),
    order('e', '10', 999, 1, [visit('10', '22')], { cancelledAt: '2026-12-11T00:00:00Z' }),
    order('f', '20', 500, 1, [visit('20', '22')]), // after the last day of known spend
  ];
  const r = buildFunnel({
    orders, journeys: Object.fromEntries(orders.map((o) => [o.id, summarizeVisits(o.visits)])),
    names: { 'google:11': 'X_Sales_carousel', 'google:22': 'X_Remarketing' },
    spend: [{ platform: 'google', date: '2026-12-10', id: '22', name: 'X_Remarketing', spend: 100 }],
    coverage: { google: { from: '2026-12-01', to: '2026-12-15' } },
  });
  const s = Object.fromEntries(r.stages.map((v) => [v.key, v]));
  check('an order goes to its last ad click', s.lower.orders === 3 && s.top.orders === 0, JSON.stringify(s.lower));
  check('new and repeat buyers are split inside a stage', s.lower.newOrders === 2 && s.lower.repeatRevenue === 300);
  check('a past buyer without an ad click is retention, a first order is not', s.retention.orders === 1 && s.none.orders === 1);
  check('cancelled orders are left out and counted', r.cancelled === 1 && r.total.revenue === 1020);
  check('return ignores days without known spend', s.lower.revenue === 900 && s.lower.roas === 4, s.lower.roas);
  check('return without the biggest order', s.lower.roasWithoutBiggest === 1);
  check('stages add up to the total', r.stages.reduce((n, v) => n + v.revenue, 0) === r.total.revenue);

  const refuses = (b) => { try { cleanSpend(b); return false; } catch { return true; } };
  const row = { date: '2026-12-01', id: '1', name: 'A', spend: 5 };
  const block = { platform: 'google', from: '2026-12-01', to: '2026-12-02' };
  check('a spend upload is checked', cleanSpend({ ...block, rows: [row] }).rows.length === 1
    && refuses({ ...block, rows: [{ ...row, spend: -1 }] }) && refuses({ ...block, rows: [{ ...row, date: '2026-11-30' }] })
    && refuses({ ...block, platform: 'tiktok', rows: [] }) && refuses({ ...block, rows: [{ ...row, spend: 'x' }] }));
}

/* ---- GraphQL documents ----------------------------------------------------
 * Every query in lib/ is a JS template literal, so a JS comment inside one
 * looks fine to Node, to esbuild and to every mocked test — and then Shopify
 * rejects the whole document with PARSE_ERROR at runtime. That is exactly how
 * the journey drawer shipped broken once. GraphQL comments start with #.
 * -------------------------------------------------------------------------- */
{
  const fsSync = await import('node:fs');
  const dir = new URL('../lib/', import.meta.url);
  let offenders = [];
  for (const f of fsSync.readdirSync(dir).filter((n) => n.endsWith('.js'))) {
    const src = fsSync.readFileSync(new URL(f, dir), 'utf8');
    for (const m of src.matchAll(/`([^`]*)`/g)) {
      const body = m[1];
      if (!/\b(query|mutation)\s+\w+\s*[({]/.test(body)) continue;
      if (/\/\*|\*\/|(^|\s)\/\//.test(body)) {
        offenders.push(`${f}:${src.slice(0, m.index).split('\n').length}`);
      }
    }
  }
  check('no GraphQL document carries a JS comment', offenders.length === 0,
    offenders.join(', '));
}

/* -------------------------------------------------------------------------- */
console.log(`\n${failures ? `${failures} FAILED` : 'All checks passed'}\n`);
process.exit(failures ? 1 : 0);
