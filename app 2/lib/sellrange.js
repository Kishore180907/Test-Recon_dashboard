/* =============================================================================
 *  SELL-THROUGH FOR ANY DATE RANGE — the comparison window
 *  ---------------------------------------------------------------------------
 *  The 30/60/90 windows in lib/sellthrough.js always end on the page's end
 *  date. This answers the question they cannot: "how did these exact days do
 *  against those exact days?" One call covers one range; the page asks twice
 *  (range and comparison) and lines the answers up itself.
 *
 *  Per brand, for the range:
 *    rate        window sell-through, as Shopify computes it for that range
 *    unitsSold   inventory units sold
 *    channels    units sold split Online / Draft / POS (sales dataset,
 *                net_items_sold by sales_channel — verified live 2026-12-20)
 *    daily       units sold and ending stock per day, for the line chart and
 *                the heatmap
 *
 *  CHANNEL BUCKETS match lib/classify.js: Point of Sale is POS, Draft Orders
 *  is Draft, and every other channel (Online Store, Shop, Shopify Mobile,
 *  StockX, Facebook & Instagram, ...) is Online — the same "every digital
 *  channel" rule the Ecommerce bucket uses.
 * ========================================================================== */

import { gql } from './shopify.js';

const SHOPIFYQL = `
  query RangeSellThrough($q: String!) {
    shopifyqlQuery(query: $q) {
      tableData {
        columns { name dataType }
        rows
      }
      parseErrors
    }
  }
`;

/* ponytail: 92-day cap keeps the daily query (~232 brands x days rows) well
 * inside the 26s function timeout. Raise only after timing a longer pull. */
export const MAX_RANGE_DAYS = 92;
const DAY = 86400000;
const parse = (s) => Date.parse(`${s}T00:00:00Z`);
export const rangeDays = (start, end) => Math.round((parse(end) - parse(start)) / DAY) + 1;

export function dayList(start, end) {
  const out = [];
  for (let t = parse(start); t <= parse(end); t += DAY) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

export function channelBucket(name) {
  const n = String(name || '').toLowerCase();
  if (n === 'point of sale') return 'pos';
  if (n === 'draft orders') return 'draft';
  return 'online';
}

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const vendorOf = (r) => String(r?.product_vendor ?? '').trim() || 'No brand set';

async function ql(q, tag) {
  let data;
  try {
    data = await gql(SHOPIFYQL, { q });
  } catch (err) {
    console.log(`[sellrange] ${tag} failed: ${err.message}`);
    return null;
  }
  const res = data?.shopifyqlQuery;
  if (res?.parseErrors?.length) {
    console.log(`[sellrange] ${tag} parse error: ${JSON.stringify(res.parseErrors[0])}`);
    return null;
  }
  const rows = res?.tableData?.rows;
  return Array.isArray(rows) ? rows : null;
}

/**
 * @param {string} start YYYY-MM-DD (validated by the caller)
 * @param {string} end   YYYY-MM-DD
 * @returns {Promise<object|null>} null when ShopifyQL is unavailable.
 */
export async function fetchRangeSellThrough(start, end) {
  if (process.env.MOCK_DATA === '1') {
    const { SAMPLE_RANGE } = await import('../fixtures/sample-sellrange.js');
    return SAMPLE_RANGE(start, end);
  }

  const span = `SINCE ${start} UNTIL ${end}`;
  // Sequential: the analytics endpoint rate-limits (see lib/sellthrough.js).
  const invRows = await ql(
    `FROM inventory SHOW inventory_units_sold, ending_inventory_units, sell_through_rate ` +
    `GROUP BY product_vendor ${span} LIMIT 1000`, 'inventory');
  if (!invRows) return null;

  const channelRows = await ql(
    `FROM sales SHOW net_items_sold GROUP BY product_vendor, sales_channel ${span} LIMIT 5000`,
    'channels');

  const dailyRows = await ql(
    `FROM inventory SHOW inventory_units_sold, ending_inventory_units ` +
    `GROUP BY product_vendor TIMESERIES day ${span} LIMIT 30000`, 'daily');

  return shapeRange({ start, end, invRows, channelRows, dailyRows });
}

/** Pure merge, so the tests can drive it with fixed rows. */
export function shapeRange({ start, end, invRows, channelRows, dailyRows }) {
  const days = dayList(start, end);
  const idx = new Map(days.map((d, i) => [d, i]));
  const byVendor = new Map();

  const rowFor = (name) => {
    if (!byVendor.has(name)) {
      byVendor.set(name, {
        brand: name, rate: null, unitsSold: 0, onHand: 0,
        channels: { online: 0, draft: 0, pos: 0 },
        sold: new Array(days.length).fill(0),
        stock: new Array(days.length).fill(0),
      });
    }
    return byVendor.get(name);
  };

  for (const r of invRows || []) {
    const b = rowFor(vendorOf(r));
    b.unitsSold = num(r.inventory_units_sold);
    b.onHand = num(r.ending_inventory_units);
    b.rate = r.sell_through_rate == null || r.sell_through_rate === '' ? null : num(r.sell_through_rate);
  }

  for (const r of channelRows || []) {
    const b = rowFor(vendorOf(r));
    b.channels[channelBucket(r.sales_channel)] += num(r.net_items_sold);
  }

  for (const r of dailyRows || []) {
    const i = idx.get(String(r.day ?? '').slice(0, 10));
    if (i == null) continue;
    const b = rowFor(vendorOf(r));
    b.sold[i] = num(r.inventory_units_sold);
    b.stock[i] = num(r.ending_inventory_units);
  }

  const total = { sold: new Array(days.length).fill(0), stock: new Array(days.length).fill(0) };
  const brands = [];
  for (const b of byVendor.values()) {
    b.sold.forEach((v, i) => { total.sold[i] += v; total.stock[i] += b.stock[i]; });
    /* Daily arrays are dropped for brands that sold nothing in the range:
     * ~half the catalogue, and an all-zero line or heatmap row says nothing.
     * Their stock still counts toward the store total above. */
    const moved = b.sold.some((v) => v !== 0);
    brands.push(moved ? b : { ...b, sold: null, stock: null });
  }
  brands.sort((a, z) => z.unitsSold - a.unitsSold);

  const sum = (f) => brands.reduce((t, b) => t + f(b), 0);
  const unitsSold = sum((b) => b.unitsSold);
  const onHand = sum((b) => b.onHand);

  return {
    start, end, days, brands,
    totals: {
      unitsSold, onHand,
      // Weighted, not a mean of brand rates (same reasoning as shapeBrands).
      rate: unitsSold + onHand > 0 ? unitsSold / (unitsSold + onHand) : null,
      channels: {
        online: sum((b) => b.channels.online),
        draft: sum((b) => b.channels.draft),
        pos: sum((b) => b.channels.pos),
      },
      sold: total.sold,
      stock: total.stock,
    },
  };
}
