import type { Db } from "./db.js";
import { median } from "./deals.js";

// How an item's cheapest price has moved over a week: the median of the last
// day's cheapest prices against the median of the same day a week before.
// Medians, so one odd hour does not swing it.

const DAY_SECONDS = 24 * 60 * 60;
const WEEK_DAYS = 7;
// Snapshots the item must be listed in, in each day, for a figure.
const MIN_SNAPSHOTS = 6;

// Change as a fraction (-0.18 = 18% cheaper than a week ago); items without
// enough history are left out.
export function priceTrends(db: Db, houseId: number, itemIds: Iterable<number>): Map<number, number> {
  const ids = JSON.stringify([...new Set(itemIds)]);
  const latest = db
    .prepare<[number], { takenAt: number | null }>(
      `SELECT MAX(taken_at) AS takenAt FROM snapshots WHERE house_id = ? AND kind = 'commodities' AND status = 'ok'`,
    )
    .get(houseId)?.takenAt;
  const trends = new Map<number, number>();
  if (latest == null) return trends;

  const weekAgo = latest - WEEK_DAYS * DAY_SECONDS;
  // Commodities first; gear (sold one at a time) only for items with no commodity prices.
  const rows = db
    .prepare<
      { house: number; ids: string; from: number; split: number; weekEnd: number; latest: number },
      { itemId: number; recent: number; price: number }
    >(
      `
      WITH picked AS (
        SELECT id, taken_at > @split AS recent FROM snapshots
        WHERE house_id = @house AND kind = 'commodities' AND status = 'ok'
          AND ((taken_at > @from AND taken_at <= @weekEnd) OR (taken_at > @split AND taken_at <= @latest))
      )
      SELECT c.item_id AS itemId, p.recent, c.min_price AS price
      FROM picked p JOIN commodity_prices c ON c.snapshot_id = p.id
      WHERE c.item_id IN (SELECT value FROM json_each(@ids))
      UNION ALL
      SELECT i.item_id, p.recent, i.min_buyout
      FROM picked p JOIN item_prices i ON i.snapshot_id = p.id
      WHERE i.item_id IN (SELECT value FROM json_each(@ids))
        AND NOT EXISTS (SELECT 1 FROM commodity_prices c WHERE c.snapshot_id = p.id AND c.item_id = i.item_id)
    `,
    )
    .all({
      house: houseId,
      ids,
      from: weekAgo - DAY_SECONDS,
      weekEnd: weekAgo,
      split: latest - DAY_SECONDS,
      latest,
    });

  const prices = new Map<number, { recent: number[]; weekAgo: number[] }>();
  for (const row of rows) {
    let item = prices.get(row.itemId);
    if (!item) prices.set(row.itemId, (item = { recent: [], weekAgo: [] }));
    (row.recent ? item.recent : item.weekAgo).push(row.price);
  }
  for (const [itemId, { recent, weekAgo }] of prices) {
    if (recent.length < MIN_SNAPSHOTS || weekAgo.length < MIN_SNAPSHOTS) continue;
    trends.set(itemId, median(recent) / median(weekAgo) - 1);
  }
  return trends;
}
