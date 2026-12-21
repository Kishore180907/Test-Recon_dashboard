/* GET /api/sellthrough-range?start=YYYY-MM-DD&end=YYYY-MM-DD[&refresh=1]
 * -----------------------------------------------------------------------
 * Sell-through by brand for one arbitrary date range: rate, units sold split
 * Online / Draft / POS, and the per-day series behind the line chart and the
 * heatmap. The page calls it once for the range and once for the comparison
 * window. Three ShopifyQL queries, so cached like /api/sellthrough, and a
 * stale answer beats an error. See lib/sellrange.js.
 *
 * The edge gate has already checked the session cookie before this runs.
 */

import { fetchRangeSellThrough, rangeDays, MAX_RANGE_DAYS } from '../../lib/sellrange.js';
import { getSellRanges, setSellRanges } from '../../lib/repo.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TTL_MS = Number(process.env.SELLTHROUGH_TTL_MS) || 60 * 60 * 1000;

const json = (code, body) =>
  new Response(JSON.stringify(body), {
    status: code,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

export default async (req) => {
  const url = new URL(req.url);
  const start = url.searchParams.get('start') || '';
  const end = url.searchParams.get('end') || '';
  const force = url.searchParams.get('refresh') === '1';

  // Interpolated into ShopifyQL, so only plain ISO dates get through.
  if (!DATE_RE.test(start) || !DATE_RE.test(end)) {
    return json(400, { error: 'start and end must be YYYY-MM-DD' });
  }
  const n = rangeDays(start, end);
  if (!(n >= 1)) return json(400, { error: 'start must be on or before end' });
  if (n > MAX_RANGE_DAYS) return json(400, { error: `range is ${n} days; the most is ${MAX_RANGE_DAYS}` });

  const key = `${start}_${end}`;
  const cache = await getSellRanges().catch(() => []);
  const hit = cache.find((c) => c.key === key);

  if (!force && hit && Date.now() - (hit.at || 0) < TTL_MS) {
    return json(200, { available: true, cached: true, builtAt: hit.at, ...hit.report });
  }

  try {
    const report = await fetchRangeSellThrough(start, end);
    if (!report) return json(200, { available: false });

    const at = Date.now();
    try {
      await setSellRanges([{ key, at, report }, ...cache.filter((c) => c.key !== key)]);
    } catch (err) {
      console.log(`[sellrange] cache write skipped: ${err.message}`);
    }
    return json(200, { available: true, cached: false, builtAt: at, ...report });
  } catch (err) {
    if (hit?.report) {
      return json(200, { available: true, cached: true, stale: true, builtAt: hit.at, ...hit.report });
    }
    return json(502, { error: String(err?.message || err) });
  }
};

export const config = { path: '/api/sellthrough-range' };
