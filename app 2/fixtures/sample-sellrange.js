/* =============================================================================
 *  Offline fixture for the comparison window. Run with MOCK_DATA=1.
 *
 *  Brands and stock come from the real sell-through fixture; the daily sales
 *  are a deterministic series derived from brand + date, so any two ranges
 *  differ the way real ones would and the same range always returns the same
 *  numbers. Channel shares mirror the live 90-day split (2026-12-20):
 *  POS ~72%, Online ~18%, Draft ~10%.
 * ========================================================================== */

import { shapeRange, dayList } from '../lib/sellrange.js';
import { SAMPLE_SELLTHROUGH } from './sample-sellthrough.js';

const hash = (s) => {
  let h = 2166136261;
  for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  h ^= h >>> 13; h = Math.imul(h, 0x5bd1e995); h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
};

export function SAMPLE_RANGE(start, end) {
  const days = dayList(start, end);
  const base = SAMPLE_SELLTHROUGH(end).brands;
  const invRows = [];
  const channelRows = [];
  const dailyRows = [];

  for (const b of base) {
    const v = b.brand === 'No brand set' ? '' : b.brand;
    const perDay = (b.windows['30']?.unitsSold || 0) / 30;
    let stock = b.unitsOnHand;
    const sold = days.map((d) => Math.round(perDay * 2 * hash(`${v}|${d}`)));
    // Walk backwards so the last day ends at today's stock.
    const stockByDay = [];
    for (let i = days.length - 1; i >= 0; i -= 1) {
      stockByDay[i] = stock;
      stock += sold[i];
    }
    days.forEach((d, i) => dailyRows.push({
      day: d, product_vendor: v,
      inventory_units_sold: sold[i], ending_inventory_units: stockByDay[i],
    }));
    const total = sold.reduce((t, x) => t + x, 0);
    const onHand = stockByDay[stockByDay.length - 1];
    invRows.push({
      product_vendor: v, inventory_units_sold: total, ending_inventory_units: onHand,
      sell_through_rate: total + onHand > 0 ? total / (total + onHand) : null,
    });
    const pos = Math.round(total * 0.72);
    const draft = Math.round(total * 0.10);
    channelRows.push(
      { product_vendor: v, sales_channel: 'Point of Sale', net_items_sold: pos },
      { product_vendor: v, sales_channel: 'Draft Orders', net_items_sold: draft },
      { product_vendor: v, sales_channel: 'Online Store', net_items_sold: total - pos - draft },
    );
  }

  return shapeRange({ start, end, invRows, channelRows, dailyRows });
}
