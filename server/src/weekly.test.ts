import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { collectOnce } from "./collector.js";
import type { DataSource } from "./dataSource.js";
import { openDb } from "./db.js";
import { dueWeekEnd, sendWeeklySummary, weeklySummary } from "./weekly.js";

const HOUR = 3600;
const DAY = 24 * HOUR;
const MONDAY = Date.UTC(2026, 11, 14, 8) / 1000;
const WEBHOOK = "https://discord.com/api/webhooks/123/test-token";

// Nine days of hourly snapshots up to MONDAY. Item 1 doubles to 200c on the last day.
async function dbWithWeek() {
  const db = openDb(":memory:");
  for (let hour = 9 * 24 - 1; hour >= 0; hour--) {
    const source: DataSource = {
      listHouses: async () => [],
      getItem: async () => null,
      fetchSnapshot: async () => ({
        houseId: 113,
        takenAt: MONDAY - hour * HOUR,
        items: [],
        commodities: [
          { id: hour + 1, item: { id: 1 }, quantity: 10, unit_price: hour < 24 ? 200 : 100, time_left: "LONG" },
        ],
      }),
    };
    await collectOnce({ db, source, rulesetId: 1, houseId: 113 });
  }
  db.prepare("UPDATE items SET name = 'Dense Stone', status = 'ok' WHERE item_id = 1").run();

  // Selling 10 at 100c brings in 950c after the cut: one win (+90%), one loss (-5%).
  const pick = db.prepare(`
    INSERT INTO recommendations (house_id, kind, item_id, taken_at, units, cost, expected_profit)
    VALUES (113, 'deal', 1, ?, 10, ?, 100)
  `);
  pick.run(MONDAY - 4 * DAY, 500);
  pick.run(MONDAY - 5 * DAY, 1000);
  pick.run(MONDAY - 8 * DAY - HOUR, 1); // judged the week before
  pick.run(MONDAY - HOUR, 1); // not a day old yet

  const visit = db.prepare(`
    INSERT INTO node_visits (id, realm, character, visited_at, last_tap_at, kind, node, zone, taps)
    VALUES (@id, '', 'Test', @at, @at, 'mining', 'Vein', @zone, 1)
  `);
  const loot = db.prepare("INSERT INTO node_loot (visit_id, item_id, item_name, quantity) VALUES (?, 1, 'Dense Stone', 10)");
  for (const [id, at, zone] of [
    ["a", MONDAY - 2 * DAY, "Winterspring"],
    ["b", MONDAY - 2 * DAY + 600, "Winterspring"],
    ["c", MONDAY - 9 * DAY, "Felwood"], // the week before
    ["d", MONDAY - 9 * DAY + 600, "Felwood"],
  ] as const) {
    visit.run({ id, at, zone });
    loot.run(id);
  }
  return db;
}

describe("the weekly summary", () => {
  it("is due from Monday 08:00 UTC, for a day", () => {
    assert.equal(dueWeekEnd(MONDAY - 1), null);
    assert.equal(dueWeekEnd(MONDAY), MONDAY);
    assert.equal(dueWeekEnd(MONDAY + DAY - 1), MONDAY);
    assert.equal(dueWeekEnd(MONDAY + DAY), null);
  });

  it("reports the week's picks, price moves and node runs", async () => {
    const text = weeklySummary(await dbWithWeek(), 113, MONDAY, "https://site.test") ?? "";
    assert.match(text, /Your week, 7 Dec to 14 Dec/);
    assert.match(text, /\*\*Deals:\*\* 2 picks, 50% made money, \+27% overall, typical pick \+42%/);
    assert.doesNotMatch(text, /Resets/);
    assert.match(text, /\[\*\*Dense Stone\*\*\]\(<https:\/\/site\.test\/item\/1>\) \+100%, now 2s/);
    // 20 stone at 190c after the cut, in 20 minutes.
    assert.match(text, /Winterspring: \*\*1g 14s\*\* over 20 min \(rough\)/);
    assert.doesNotMatch(text, /Felwood/);
  });

  it("is sent once, and tried again if Discord refuses it", async () => {
    const db = await dbWithWeek();
    const statuses = [500, 204];
    let posts = 0;
    const send = (now: number) =>
      sendWeeklySummary({
        db,
        houseId: 113,
        webhookUrl: WEBHOOK,
        now: () => now,
        fetch: async () => new Response(null, { status: statuses[posts++] ?? 204 }),
      });
    assert.deepEqual(await send(MONDAY - HOUR), { sent: false });
    assert.deepEqual(await send(MONDAY + HOUR), { sent: false, error: "Discord answered 500" });
    assert.deepEqual(await send(MONDAY + 2 * HOUR), { sent: true });
    assert.deepEqual(await send(MONDAY + 3 * HOUR), { sent: false });
    assert.equal(posts, 2);
  });
});
