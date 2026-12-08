import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { collectOnce } from "./collector.js";
import type { DataSource } from "./dataSource.js";
import { openDb } from "./db.js";
import type { Craft } from "./crafts.js";
import { saveProfile } from "./profile.js";
import { craftOptions, craftsUsing, dearestHours, listPrice, sellAdvice, type Level } from "./sell.js";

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
    const selling = sellAdvice(db, 113, 0.05, [loot(10, "Ore", 40), loot(20, "Crystal", 1), loot(30, "Vitriol", 3)]);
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
    const selling = sellAdvice(openDb(":memory:"), 113, 0.05, [
      { itemId: 1, name: "Ore", quality: null, seen: false, looted: 2 },
    ]);
    assert.deepEqual(selling, { items: [], notListed: ["Ore"] });
  });
});

describe("craftOptions", () => {
  // Only the fields craftOptions reads.
  const craft = (name: string, sale: number, materials: Array<[number, number, number]>) =>
    ({
      spellId: name.length,
      name,
      profession: { id: "blacksmithing", name: "Blacksmithing" },
      skill: 225,
      materials: materials.map(([itemId, quantity, unitCost]) => ({ itemId, quantity, unitCost })),
      cost: materials.reduce((sum, [, quantity, unitCost]) => sum + quantity * unitCost, 0),
      sale,
      saleTo: "auction",
      soldPerDay: 100,
    }) as unknown as Craft;

  it("gives each unit's worth through a craft, less the other materials, best first", () => {
    const STONE = 1;
    const options = craftOptions(STONE, 870, [
      craft("Sharpening", 1140, [[STONE, 1, 900]]),
      craft("Grinding", 4480, [[STONE, 4, 900]]), // 1,120 a stone
      craft("Weightstone", 1500, [[STONE, 1, 900], [2, 1, 400]]), // 1,100 a stone after the cloth
      craft("Unrelated", 9999, [[3, 1, 10]]),
    ]);
    assert.deepEqual(
      options.map((o) => [o.name, o.uses, o.perUnit, o.gain]),
      [
        ["Sharpening", 1, 1140, 270],
        ["Grinding", 4, 1120, 250],
        ["Weightstone", 1, 1100, 230],
      ],
    );
  });

  it("can show that selling as it is pays more", () => {
    assert.equal(craftOptions(1, 2000, [craft("Sharpening", 1140, [[1, 1, 900]])])[0]!.gain, -860);
  });
});

describe("craftsUsing", () => {
  const DENSE_STONE = 12365;
  const DENSE_SHARPENING = 12404;
  async function stoneDb() {
    const db = openDb(":memory:");
    const source: DataSource = {
      listHouses: async () => [],
      getItem: async () => null,
      fetchSnapshot: async () => ({
        houseId: 113,
        takenAt: 1000,
        items: [],
        commodities: [
          { id: 1, item: { id: DENSE_STONE }, quantity: 100, unit_price: 900, time_left: "LONG" },
          { id: 2, item: { id: DENSE_SHARPENING }, quantity: 100, unit_price: 1200, time_left: "LONG" },
        ],
      }),
    };
    await collectOnce({ db, source, rulesetId: 1, houseId: 113 });
    return db;
  }

  it("finds the crafts that use an item and compares them with selling it", async () => {
    const db = await stoneDb();
    const crafts = craftsUsing(db, 113, 0.05, new Set([DENSE_STONE]));
    const stone = { itemId: DENSE_STONE, name: "Dense Stone", quality: null, seen: true, looted: 10 };
    const [advice] = sellAdvice(db, 113, 0.05, [stone], crafts).items;
    // Sold as it is: 899c listed, 854c after the cut. As a sharpening stone: 1,200c listed, 1,140c after the cut.
    assert.equal(advice!.net, 854);
    const sharpening = advice!.crafts.find((o) => o.name === "Dense Sharpening Stone")!;
    assert.deepEqual(
      [sharpening.professionId, sharpening.profession, sharpening.perUnit, sharpening.gain],
      ["blacksmithing", "Blacksmithing", 1140, 286],
    );
  });

  it("includes crafts whatever the saved character, for the page to filter", async () => {
    const db = await stoneDb();
    saveProfile(db, { blacksmithing: 200 });
    const sharpening = craftsUsing(db, 113, 0.05, new Set([DENSE_STONE])).find((c) => c.name === "Dense Sharpening Stone");
    assert.deepEqual([sharpening?.profession.id, sharpening?.skill], ["blacksmithing", 225]);
  });
});
