import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { collectOnce } from "./collector.js";
import type { DataSource } from "./dataSource.js";
import { openDb } from "./db.js";
import { priceTrends } from "./trend.js";

const HOUR = 3600;

// One snapshot an hour: item 1 a commodity, item 2 gear, both priced by day.
async function dbWith(hours: number, priceOnDay: (day: number) => number) {
  const db = openDb(":memory:");
  for (let index = 0; index < hours; index++) {
    const price = priceOnDay(Math.floor(index / 24));
    const source: DataSource = {
      listHouses: async () => [],
      getItem: async () => null,
      fetchSnapshot: async () => ({
        houseId: 113,
        takenAt: 1000 * 24 * HOUR + index * HOUR,
        items: [{ id: 2 * index + 2, item: { id: 2 }, quantity: 1, buyout: price * 10, time_left: "LONG" }],
        commodities: [{ id: 2 * index + 1, item: { id: 1 }, quantity: 10, unit_price: price, time_left: "LONG" }],
      }),
    };
    await collectOnce({ db, source, rulesetId: 1, houseId: 113 });
  }
  return db;
}

describe("priceTrends", () => {
  it("compares the last day with the same day a week before", async () => {
    const db = await dbWith(9 * 24, (day) => (day === 8 ? 80 : day === 1 ? 100 : 500));
    const trends = priceTrends(db, 113, [1, 2]);
    assert.ok(Math.abs((trends.get(1) ?? 0) + 0.2) < 1e-9);
    assert.ok(Math.abs((trends.get(2) ?? 0) + 0.2) < 1e-9);
  });

  it("gives nothing without a week of history", async () => {
    const db = await dbWith(3 * 24, () => 100);
    assert.equal(priceTrends(db, 113, [1, 2]).size, 0);
  });
});
