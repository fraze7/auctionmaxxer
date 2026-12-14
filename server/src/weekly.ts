import { findCrafts } from "./crafts.js";
import type { Db } from "./db.js";
import { median } from "./deals.js";
import { lootTotals, pricedVisits, zoneRates } from "./nodes.js";
import { formatCopper, itemLink, postToDiscord, WEBHOOK_PATTERN } from "./notify.js";
import { CRAFT_PROFESSIONS } from "./professions/index.js";
import { canMake, loadSkills } from "./profile.js";
import { loadTrackRecord, type Outcome } from "./record.js";
import { loadSettings } from "./settings.js";
import { priceTrends } from "./trend.js";

// One Discord message a week: how the picks did, the biggest price moves among
// looted items and crafts, and gold per hour from the week's node runs.

const DAY_SECONDS = 24 * 60 * 60;
const WEEK_SECONDS = 7 * DAY_SECONDS;
// Mondays at 08:00 UTC, counted from the first one after 1 Jan 1970 (a Thursday).
const FIRST_DUE = 4 * DAY_SECONDS + 8 * 60 * 60;
// Sent late if the server was down, but not after this.
const MAX_LATE_SECONDS = DAY_SECONDS;

const MOVES_SHOWN = 4;
const ZONES_SHOWN = 4;
// Under this much mining a zone's rate is rough, as on the Nodes tab.
const ROUGH_SECONDS = 30 * 60;
// The same 10% that the Week column colours.
const MIN_MOVE = 0.1;
// Crafts have over a thousand products: only those that sell fast and are worth something.
const CRAFT_MIN_SOLD_PER_DAY = 100;
const CRAFT_MIN_PRICE = 10_000;

// The Monday 08:00 UTC whose summary is due now; null = none is.
export function dueWeekEnd(now: number): number | null {
  const weekEnd = now - ((now - FIRST_DUE) % WEEK_SECONDS);
  return now - weekEnd < MAX_LATE_SECONDS ? weekEnd : null;
}

interface Move {
  itemId: number;
  name: string;
  price: number;
  trend: number;
}

// Biggest first; halving counts the same as doubling.
function biggestMoves(moves: Move[]): Move[] {
  const size = (move: Move) => Math.abs(Math.log(1 + move.trend));
  return moves
    .filter((move) => Math.abs(move.trend) >= MIN_MOVE)
    .sort((a, b) => size(b) - size(a) || a.name.localeCompare(b.name))
    .slice(0, MOVES_SHOWN);
}

const percent = (fraction: number) => `${fraction > 0 ? "+" : ""}${Math.round(fraction * 100)}%`;
// Copper is noise once there is gold.
const price = (copper: number) => formatCopper(copper >= 10_000 ? copper - (copper % 100) : copper);
const dayMonth = (seconds: number) =>
  new Date(seconds * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

function picksLine(label: string, picks: Outcome[]): string | null {
  if (picks.length === 0) return null;
  const profit = (pick: Outcome) => pick.actualProfit ?? 0;
  const won = picks.filter((pick) => profit(pick) > 0).length / picks.length;
  const overall = picks.reduce((sum, p) => sum + profit(p), 0) / picks.reduce((sum, p) => sum + p.cost, 0);
  // In whole percent: median() rounds its result down to a whole number.
  const typical = median(picks.map((p) => Math.round((profit(p) / p.cost) * 100))) / 100;
  return (
    `• **${label}:** ${picks.length} picks, ${Math.round(won * 100)}% made money, ` +
    `${percent(overall)} overall, typical pick ${percent(typical)}`
  );
}

// null = nothing to report.
export function weeklySummary(db: Db, houseId: number, weekEnd: number, siteUrl?: string): string | null {
  const { ahCut } = loadSettings(db);
  const snapshot = db
    .prepare<[number], { id: number }>(`
      SELECT id FROM snapshots
      WHERE house_id = ? AND kind = 'commodities' AND status = 'ok'
      ORDER BY taken_at DESC LIMIT 1
    `)
    .get(houseId);
  if (!snapshot) return null;

  const sections: string[] = [];
  const addSection = (heading: string, lines: Array<string | null>) => {
    const filled = lines.filter((line) => line !== null);
    if (filled.length > 0) sections.push([`**${heading}**`, ...filled].join("\n"));
  };

  // A pick is judged a day later, so these are the picks judged this week.
  const picks = loadTrackRecord(db, houseId, ahCut, Infinity).recent.filter(
    (pick) =>
      pick.status === "judged" &&
      pick.takenAt >= weekEnd - WEEK_SECONDS - DAY_SECONDS &&
      pick.takenAt < weekEnd - DAY_SECONDS,
  );
  addSection("Picks, if bought as shown and sold a day later", [
    picksLine("Deals", picks.filter((pick) => pick.kind === "deal")),
    picksLine("Resets", picks.filter((pick) => pick.kind === "reset")),
  ]);

  const priceOf = db
    .prepare<[number, number], number>("SELECT min_price FROM commodity_prices WHERE snapshot_id = ? AND item_id = ?")
    .pluck();
  const moveOf = (itemId: number, name: string, trend: number | null | undefined): Move[] => {
    const now = priceOf.get(snapshot.id, itemId);
    return now === undefined || trend == null ? [] : [{ itemId, name, price: now, trend }];
  };
  const moveLine = (move: Move) =>
    `${move.trend > 0 ? "📈" : "📉"} ${itemLink(move.itemId, move.name, siteUrl)} ${percent(move.trend)}, now ${price(move.price)}`;

  const looted = lootTotals(db);
  const lootTrends = priceTrends(db, houseId, looted.map((item) => item.itemId));
  addSection(
    "Biggest price moves: what you loot",
    biggestMoves(looted.flatMap((item) => moveOf(item.itemId, item.name, lootTrends.get(item.itemId)))).map(moveLine),
  );

  const skills = loadSkills(db);
  const lootedIds = new Set(looted.map((item) => item.itemId));
  const products = new Map(
    findCrafts(db, houseId, CRAFT_PROFESSIONS, ahCut)
      .crafts.filter(
        (craft) =>
          craft.kind === "stack" &&
          (craft.soldPerDay ?? 0) >= CRAFT_MIN_SOLD_PER_DAY &&
          !lootedIds.has(craft.productId) &&
          canMake(skills, craft.profession.id, craft.skill),
      )
      .map((craft) => [craft.productId, craft]),
  );
  addSection(
    "Biggest price moves: crafts that sell fast",
    biggestMoves(
      [...products.values()]
        .flatMap((craft) => moveOf(craft.productId, craft.productName, craft.trend))
        .filter((move) => move.price >= CRAFT_MIN_PRICE),
    ).map(moveLine),
  );

  const visits = pricedVisits(db, snapshot.id, ahCut).filter(
    (visit) => visit.visitedAt >= weekEnd - WEEK_SECONDS && visit.visitedAt < weekEnd,
  );
  addSection(
    "Gold per hour from your node runs",
    zoneRates(visits)
      .slice(0, ZONES_SHOWN)
      .map(
        (zone) =>
          `• ${zone.zone}: **${price(zone.valuePerHour)}** over ${Math.round(zone.seconds / 60)} min` +
          (zone.seconds < ROUGH_SECONDS ? " (rough)" : ""),
      ),
  );

  if (sections.length === 0) return null;
  return [`🗓️ **Your week, ${dayMonth(weekEnd - WEEK_SECONDS)} to ${dayMonth(weekEnd)}**`, ...sections].join("\n\n");
}

export interface WeeklyOptions {
  db: Db;
  houseId: number;
  webhookUrl: string;
  siteUrl?: string | undefined;
  fetch?: typeof globalThis.fetch;
  now?: () => number; // Unix seconds; only tests pass this
}

// Sends the summary once, when it is due. Retried every run until Discord accepts it.
export async function sendWeeklySummary(options: WeeklyOptions): Promise<{ sent: boolean; error?: string }> {
  const { db, houseId, webhookUrl } = options;
  const now = (options.now ?? (() => Math.floor(Date.now() / 1000)))();
  const weekEnd = dueWeekEnd(now);
  if (weekEnd === null) return { sent: false };
  if (db.prepare("SELECT 1 FROM weekly_summaries WHERE house_id = ? AND week_end = ?").get(houseId, weekEnd)) {
    return { sent: false };
  }
  if (!WEBHOOK_PATTERN.test(webhookUrl)) return { sent: false, error: "the webhook address isn't a Discord webhook" };

  const content = weeklySummary(db, houseId, weekEnd, options.siteUrl?.replace(/\/+$/, ""));
  if (content === null) return { sent: false };
  const error = await postToDiscord(webhookUrl, content, options.fetch);
  if (error) return { sent: false, error };
  db.prepare("INSERT INTO weekly_summaries (house_id, week_end, sent_at) VALUES (?, ?, ?)").run(houseId, weekEnd, now);
  return { sent: true };
}
