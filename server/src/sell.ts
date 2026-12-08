import type { Db } from "./db.js";
import { hourlyPattern } from "./hours.js";
import { estimateSales } from "./liquidity.js";

// What to list an item at, and when. Undercutting the cheapest listing by a
// copper is the habit, but on busy items the cheapest few units are usually
// gone within the hour, so the price is set against what will still be there.

// Cheap units that usually sell within this long are priced past, not undercut.
const SKIP_SECONDS = 60 * 60;
// Never more than this above the cheapest listing.
const MAX_ABOVE = 0.1;
// Hours of the day judged together, and how much above the day's typical
// price they must be to be named. On live data (7 Dec 2026) Solid Stone, Gold
// Ore and Truesilver Ore were 8-11% dearer from about 07:00-13:00 UTC.
const WINDOW_HOURS = 3;
const MIN_PREMIUM = 0.02;

export interface Level {
  unitPrice: number;
  quantity: number;
}

// `ahead`: units that will still be cheaper than you.
export function listPrice(book: readonly Level[], soldPerDay: number | null): { listAt: number; ahead: number } | null {
  const first = book[0];
  if (!first) return null;
  const soonSold = ((soldPerDay ?? 0) * SKIP_SECONDS) / 86_400;
  const cap = first.unitPrice * (1 + MAX_ABOVE);
  let ahead = 0;
  let i = 0;
  while (i + 1 < book.length && ahead + book[i]!.quantity <= soonSold && book[i + 1]!.unitPrice <= cap) {
    ahead += book[i]!.quantity;
    i++;
  }
  return { listAt: Math.max(1, book[i]!.unitPrice - 1), ahead };
}

export interface DearHours {
  start: number; // hour of day, UTC
  hours: number;
  premium: number; // 0.08 = 8% above the day's typical price
}

// The dearest stretch of WINDOW_HOURS, wrapping past midnight. `ratios` holds
// each hour's price against the day's typical one (hours.ts).
export function dearestHours(ratios: readonly (number | null)[]): DearHours | null {
  if (ratios.length !== 24 || ratios.some((ratio) => ratio === null)) return null;
  let best: DearHours | null = null;
  for (let start = 0; start < 24; start++) {
    let sum = 0;
    for (let k = 0; k < WINDOW_HOURS; k++) sum += ratios[(start + k) % 24]!;
    const premium = sum / WINDOW_HOURS - 1;
    if (premium >= MIN_PREMIUM && premium > (best?.premium ?? -Infinity)) best = { start, hours: WINDOW_HOURS, premium };
  }
  return best;
}

export interface SellItem {
  itemId: number;
  name: string;
  quality: string | null;
  seen: boolean; // has an item page
  looted: number;
}

export interface SellAdvice extends SellItem {
  cheapest: number;
  listAt: number;
  ahead: number;
  soldPerDay: number | null;
  dearHours: DearHours | null; // only when the daily pattern repeats (hours.ts)
}

export interface Selling {
  items: SellAdvice[]; // most valuable loot first
  notListed: string[]; // names of loot with nothing listed now
}

export function sellAdvice(db: Db, houseId: number, items: readonly SellItem[]): Selling {
  const snapshot = db
    .prepare<[number], { id: number }>(
      `
      SELECT id FROM snapshots
      WHERE house_id = ? AND kind = 'commodities' AND status = 'ok'
      ORDER BY taken_at DESC LIMIT 1
    `,
    )
    .get(houseId);
  if (!snapshot) return { items: [], notListed: items.map((item) => item.name) };

  const levels = db.prepare<[number, number], Level>(
    "SELECT unit_price AS unitPrice, quantity FROM price_levels WHERE snapshot_id = ? AND item_id = ? ORDER BY level",
  );
  const sales = estimateSales(db, houseId).soldPerDay;
  const advice: SellAdvice[] = [];
  const notListed: string[] = [];
  for (const item of items) {
    const book = levels.all(snapshot.id, item.itemId);
    const soldPerDay = sales.get(item.itemId) ?? null;
    const price = listPrice(book, soldPerDay);
    if (!price) {
      notListed.push(item.name);
      continue;
    }
    const pattern = hourlyPattern(db, houseId, item.itemId);
    advice.push({
      ...item,
      cheapest: book[0]!.unitPrice,
      ...price,
      soldPerDay,
      dearHours: pattern.repeats ? dearestHours(pattern.hours.map((hour) => hour.ratio)) : null,
    });
  }
  advice.sort((a, b) => b.looted * b.listAt - a.looted * a.listAt || a.name.localeCompare(b.name));
  return { items: advice, notListed: notListed.sort() };
}
