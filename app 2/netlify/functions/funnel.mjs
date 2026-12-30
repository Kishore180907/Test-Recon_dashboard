/* GET  /api/funnel?start=&end=&scope=online|staff|all
 * POST /api/funnel   { blocks: [{platform, from, to, rows}], breakEven? }
 * -----------------------------------------------------------------------
 * GET reads storage only, never Shopify, Google or Meta.
 *
 * POST stores ad spend, because this app has no Google Ads connection. Real
 * spend must never go in the repo (it is public); it arrives here instead,
 * behind the same password gate as everything else: the page's session, or
 * the x-admin-key header for a job. Sending the same days again replaces them.
 */

import {
  readOrders, readJourneys, readSpend, replaceSpend, readMetaInsights,
  getSpendInfo, setSpendInfo, getOrderChannels,
} from '../../lib/repo.js';
import { buildFunnel, cleanSpend } from '../../lib/funnel.js';
import { rangeProblem } from '../../lib/snapshot.js';
import { metaConfigured } from '../../lib/meta.js';
import { coverageWindow } from '../../lib/sync.js';
import { daysAgoLocal } from '../../lib/timezone.js';
import { shiftDays } from '../../public/ranges.js';

const json = (code, body) =>
  new Response(JSON.stringify(body), {
    status: code,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

async function save(req) {
  let blocks;
  let breakEven;
  const info = await getSpendInfo();
  const coverage = { ...info.coverage };
  const yesterday = daysAgoLocal(1);
  try {
    const body = await req.json();
    breakEven = body.breakEven;
    if (breakEven != null && !(Number(breakEven) > 0)) throw new Error('breakEven must be above 0');
    if (!Array.isArray(body.blocks) || !body.blocks.length) throw new Error('blocks is empty');
    blocks = body.blocks.map(cleanSpend);
    for (const b of blocks) {
      // An unfinished day would read as a cheap one.
      if (b.to > yesterday) throw new Error(`only finished days, up to ${yesterday}`);
      const c = coverage[b.platform];
      // Coverage is one unbroken stretch; a hole in it would hide missing spend.
      if (c && (b.from > shiftDays(c.to, 1) || b.to < shiftDays(c.from, -1))) {
        throw new Error(`${b.platform} spend is stored for ${c.from} to ${c.to}; send days that touch it`);
      }
      coverage[b.platform] = {
        from: c && c.from < b.from ? c.from : b.from,
        to: c && c.to > b.to ? c.to : b.to,
        at: new Date().toISOString(),
      };
    }
  } catch (err) {
    return json(400, { error: String(err.message || err) });
  }

  const names = { ...info.names };
  for (const b of blocks) {
    await replaceSpend(b);
    for (const r of [...b.rows].sort((x, y) => x.date.localeCompare(y.date))) names[`${b.platform}:${r.id}`] = r.name;
  }
  await setSpendInfo({ names, coverage, breakEven: breakEven != null ? Number(breakEven) : info.breakEven ?? null });
  return json(200, { ok: true, rows: blocks.reduce((s, b) => s + b.rows.length, 0), coverage });
}

export default async (req) => {
  try {
    if (req.method === 'POST') return await save(req);

    const q = new URL(req.url).searchParams;
    const start = q.get('start') || '';
    const end = q.get('end') || '';
    const scope = q.get('scope') || 'online';
    if (!['online', 'staff', 'all'].includes(scope)) return json(400, { error: 'unknown scope' });
    const bad = rangeProblem(start, end);
    if (bad) return json(bad.status, bad.body);

    const [orders, journeys, channels, info, stored] = await Promise.all([
      readOrders(start, end), readJourneys(start, end), getOrderChannels(), getSpendInfo(), readSpend(start, end),
    ]);
    let spend = stored;
    const names = { ...info.names };
    const coverage = { ...info.coverage };

    // Once the Meta token is set, the sync's own rows replace uploaded ones.
    if (metaConfigured()) {
      const rows = (await readMetaInsights(start, end)).filter((r) => r.campaignId);
      spend = [
        ...stored.filter((r) => r.platform !== 'meta'),
        ...rows.map((r) => ({ platform: 'meta', date: r.date, id: r.campaignId, name: r.campaignName, spend: r.spend })),
      ];
      for (const r of rows) names[`meta:${r.campaignId}`] = r.campaignName;
      coverage.meta = { from: coverageWindow().start, to: daysAgoLocal(0) };
    }

    return json(200, {
      range: { start, end }, coverage, breakEven: info.breakEven ?? null,
      ...buildFunnel({ orders, channels: channels || {}, journeys, spend, names, coverage, scope }),
    });
  } catch (err) {
    return json(500, { error: String(err?.message || err) });
  }
};

export const config = { path: '/api/funnel' };
