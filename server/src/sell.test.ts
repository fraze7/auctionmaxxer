import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { collectOnce } from "./collector.js";
import type { DataSource } from "./dataSource.js";
import { openDb } from "./db.js";
import { dearestHours, listPrice, sellAdvice, type Level } from "./sell.js";

const book = (...levels: Array<[number, number]>): Level[] =>
  levels.map(([unitPrice, quantity]) => ({ unitPrice, quantity }));

describe("listPrice", () => {
  it("undercuts the cheapest listing by a copper when nothing is known about sales", () => {
    assert.deepEqual(listPrice(book([1000, 5], [1050, 10]), null), { listAt: 999, ahead: 0 });
  });

  it("prices past cheap units that usually sell within the hour", () => {
    // 480 a day = 20 an hour: the 15 at 1000c go, the 10 at 1010c would not all go.
    assert.deepEqual(listPrice(book([1000, 15], [1010, 10], [1020, 50]), 480), { listAt: 1009, ahead: 15 });
    // 24 an hour: 15 + 10 = 25 is more than an hour's sales, so it stops before 1020c.
    assert.deepEqual(listPrice(book([1000, 15], [1010, 10], [1020, 50]), 576), { listAt: 1009, ahead: 15 });
  });

  it("goes no more than 10% above the cheapest", () => {
    assert.deepEqual(listPrice(book([1000, 5], [1200, 5]), 10_000), { listAt: 999, ahead: 0 });
    assert.deepEqual(listPrice(book([1000, 5], [1100, 5], [1101, 5]), 10_000), { listAt: 1099, ahead: 5 });
  });

  it("stops at the last level when the whole book would sell within the hour", () => {
    assert.deepEqual(listPrice(book([1000, 2], [1010, 2]), 10_000), { listAt: 1009, ahead: 2 });
  });

  it("never lists below a copper, and gives nothing for an empty book", () => {
    assert.deepEqual(listPrice(book([1, 100]), null), { listAt: 1, ahead: 0 });
    assert.equal(listPrice([], 100), null);
  });
});

describe("dearestHours", () => {
  const flat = (): (number | null)[] => Array.from({ length: 24 }, () => 1);

  it("finds the dearest three hours, wrapping past midnight", () => {
    const ratios = flat();
    ratios[23] = 1.06;
    ratios[0] = 1.06;
    ratios[1] = 1.06;
    ratios[12] = 1.1;
    const dear = dearestHours(ratios)!;
    assert.deepEqual([dear.start, dear.hours], [23, 3]);
    assert.ok(Math.abs(dear.premium - 0.06) < 1e-9);
  });

  it("names nothing under 2% or with hours missing", () => {
    const small = flat();
    small[5] = 1.03;
    assert.equal(dearestHours(small), null);
    const missing = flat();
    missing[3] = null;
    missing[10] = 1.5;
    assert.equal(dearestHours(missing), null);
  });
});

describe("sellAdvice", () => {
  it("advises on what is listed, most valuable loot first, and names the rest", async () => {
    const db = openDb(":memory:");
    const source: DataSource = {
      listHouses: async () => [],
      getItem: async () => null,
      fetchSnapshot: async () => ({
        houseId: 113,
        takenAt: 1000,
        items: [],
        commodities: [
          { id: 1, item: { id: 10 }, quantity: 5, unit_price: 100, time_left: "LONG" },
          { id: 2, item: { id: 10 }, quantity: 5, unit_price: 120, time_left: "LONG" },
          { id: 3, item: { id: 20 }, quantity: 1, unit_price: 50_000, time_left: "LONG" },
        ],
      }),
    };
    await collectOnce({ db, source, rulesetId: 1, houseId: 113 });

    const loot = (itemId: number, name: string, looted: number) => ({ itemId, name, quality: null, seen: true, looted });
    const selling = sellAdvice(db, 113, [loot(10, "Ore", 40), loot(20, "Crystal", 1), loot(30, "Vitriol", 3)]);
    // An hour of history is too little for a sales rate, so both just undercut.
    assert.deepEqual(
      selling.items.map((item) => [item.name, item.cheapest, item.listAt, item.ahead, item.soldPerDay, item.dearHours]),
      [
        ["Crystal", 50_000, 49_999, 0, null, null],
        ["Ore", 100, 99, 0, null, null],
      ],
    );
    assert.deepEqual(selling.notListed, ["Vitriol"]);
  });

  it("names everything as not listed before the first snapshot", () => {
    const selling = sellAdvice(openDb(":memory:"), 113, [
      { itemId: 1, name: "Ore", quality: null, seen: false, looted: 2 },
    ]);
    assert.deepEqual(selling, { items: [], notListed: ["Ore"] });
  });
});
