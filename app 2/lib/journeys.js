/* =============================================================================
 *  EVERY AD CLICK BEHIND AN ORDER
 *  ---------------------------------------------------------------------------
 *  The bulk sync stores only the first and last visit. On Nov 27 - Dec 26 2026
 *  that credited 27 of 240 orders to the wrong campaign, so the funnel needs
 *  the visits in between. They are read here a few orders at a time and boiled
 *  down to their ad clicks before storing.
 *
 *  Each sync does the orders that just changed, then walks back one month at a
 *  time through older ones until the whole coverage window is done.
 * ========================================================================== */

import { gql, visit } from './shopify.js';
import { summarizeVisits } from './funnel.js';
import { isPOS } from './classify.js';
import { localDateOf } from './timezone.js';
import { readOrders, readJourneys, upsertJourneys, getJourneySeed, setJourneySeed } from './repo.js';

const BATCH = 20;
const PER_SYNC = 100;

const QUERY = `
  query Visits($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Order {
        id
        customerJourneySummary {
          moments(first: 50) {
            nodes {
              occurredAt
              ... on CustomerVisit {
                landingPage source sourceType
                utmParameters { source medium campaign }
              }
            }
          }
        }
      }
    }
  }
`;

async function fetchInto(orders) {
  for (let i = 0; i < orders.length; i += BATCH) {
    const part = orders.slice(i, i + BATCH);
    const long = part.filter((o) => (o.touchpoints || 0) > 2);
    const extra = new Map();
    if (long.length && process.env.MOCK_DATA !== '1') {
      const data = await gql(QUERY, { ids: long.map((o) => o.id) });
      for (const n of data.nodes || []) {
        if (n) extra.set(n.id, (n.customerJourneySummary?.moments?.nodes || []).map(visit));
      }
    }
    await upsertJourneys(part.map((o) => ({
      id: o.id,
      month: localDateOf(o.createdAt).slice(0, 7),
      journey: summarizeVisits([o.firstVisit, ...(extra.get(o.id) || []), o.lastVisit]),
    })));
  }
}

const monthBefore = (m) => {
  const [y, n] = m.split('-').map(Number);
  return n === 1 ? `${y - 1}-12` : `${y}-${String(n - 1).padStart(2, '0')}`;
};

/** Never throws: the order dashboard must not depend on this. */
export async function syncJourneys({ changed = [], coverage }) {
  try {
    const fresh = changed.filter((o) => !o.test && !isPOS(o));
    await fetchInto(fresh);

    let month = (await getJourneySeed())?.month || coverage.end.slice(0, 7);
    let left = PER_SYNC - fresh.length;
    while (left > 0 && month >= coverage.start.slice(0, 7)) {
      const from = `${month}-01`;
      const to = `${month}-31`;
      const have = await readJourneys(from, to);
      const missing = (await readOrders(from, to)).filter((o) => !isPOS(o) && !have[o.id])
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      await fetchInto(missing.slice(0, left));
      left -= missing.length;
      if (left >= 0) month = monthBefore(month);
    }
    await setJourneySeed({ month });
    return { ok: true, changed: fresh.length, backTo: month };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}
