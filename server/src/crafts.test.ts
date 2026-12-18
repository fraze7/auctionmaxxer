import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { collectOnce } from "./collector.js";
import { findCrafts } from "./crafts.js";
import type { DataSource } from "./dataSource.js";
import { openDb } from "./db.js";
import type { Profession } from "./levelling.js";
import { CRAFT_PROFESSIONS } from "./professions/index.js";
import { SMELTING } from "./professions/mining.js";
import type { CommodityListing } from "./types.js";

// Items: 1 herb, 2 oil (made from 2 herbs), 3 potion (1 oil + 1 vial), 9 vendor vial (5c).
const TEST: Profession = {
  id: "test",
  name: "Test",
  recipes: [
    { spellId: 10, name: "Oil", learn: 1, yellow: 10, grey: 20, makes: { itemId: 2, quantity: 1 }, reagents: [{ itemId: 1, quantity: 2 }] },
    { spellId: 11, name: "Potion", learn: 5, yellow: 10, grey: 20, makes: { itemId: 3, quantity: 2 }, reagents: [{ itemId: 2, quantity: 1 }, { itemId: 9, quantity: 1 }] },
    { spellId: 12, name: "Enchant", learn: 5, yellow: 10, grey: 20, makes: { itemId: 0, quantity: 0 }, reagents: [{ itemId: 1, quantity: 1 }] },
    { spellId: 13, name: "Rare", learn: 5, yellow: 10, grey: 20, makes: { itemId: 3, quantity: 1 }, reagents: [{ itemId: 77, quantity: 1 }] },
  ],
  vendorPrices: { 9: 5 },
  itemNames: { 1: "Herb", 2: "Oil", 3: "Potion", 9: "Vial" },
};

async function dbWith(listings: Array<[number, number, number]>, gear: Array<[number, number]> = []) {
  const db = openDb(":memory:");
  let id = 1;
  const commodities: CommodityListing[] = listings.map(([itemId, unitPrice, quantity]) => ({
    id: id++,
    item: { id: itemId },
    quantity,
    unit_price: unitPrice,
    time_left: "LONG",
  }));
  const source: DataSource = {
    listHouses: async () => [],
    getItem: async () => null,
    fetchSnapshot: async () => ({
      houseId: 113,
      takenAt: 1000,
      items: gear.map(([itemId, buyout]) => ({ id: id++, item: { id: itemId }, quantity: 1, buyout, time_left: "LONG" as const })),
      commodities,
    }),
  };
  await collectOnce({ db, source, rulesetId: 1, houseId: 113 });
  return db;
}

describe("findCrafts", () => {
  it("counts a craft with a cooldown once", async () => {
    const tailor: Profession = {
      ...TEST,
      recipes: [{ spellId: 18560, name: "Mooncloth", learn: 1, yellow: 10, grey: 20, makes: { itemId: 3, quantity: 1 }, reagents: [{ itemId: 1, quantity: 2 }] }],
    };
    const db = await dbWith([[1, 10, 1000], [3, 100, 40]]);
    const [mooncloth] = findCrafts(db, 113, [tailor], 0.05).crafts;
    assert.deepEqual([mooncloth?.count, mooncloth?.heldBy, mooncloth?.totalProfit], [1, "cooldown", 75]);
  });

  it("includes Refined Deeprock Salt from the Salt Shaker, once per cooldown", async () => {
    const leatherworking = CRAFT_PROFESSIONS.filter((p) => p.id === "leatherworking");
    const db = await dbWith([[8150, 368, 2000], [15409, 430000, 400]]);
    const salt = findCrafts(db, 113, leatherworking, 0.05).crafts.find((craft) => craft.spellId === 19566);
    assert.deepEqual(
      [salt?.name, salt?.skill, salt?.count, salt?.heldBy, salt?.recipe.source, salt?.recipe.itemId, salt?.recipe.device],
      ["Refined Deeprock Salt", 250, 1, "cooldown", "device", 15846, "Salt Shaker"],
    );
    assert.equal(salt?.cost, 368);
  });

  it("includes a recipe whose plan binds on pickup, with where it drops", async () => {
    const blacksmithing = CRAFT_PROFESSIONS.filter((p) => p.id === "blacksmithing");
    const db = await dbWith([[7067, 10_000, 100], [12365, 1000, 100], [18262, 50_000, 100]]);
    const stone = findCrafts(db, 113, blacksmithing, 0.05).crafts.find((craft) => craft.spellId === 22757);
    assert.deepEqual(
      [stone?.productId, stone?.skill, stone?.cost, stone?.recipe.source, stone?.recipe.dropsIn],
      [18262, 300, 23_000, "drop", "Barrow Deeps, Hyjal"],
    );
  });

  it("buys a material that only a cooldown craft makes", async () => {
    const tailor: Profession = {
      ...TEST,
      recipes: [
        { spellId: 18560, name: "Mooncloth", learn: 1, yellow: 10, grey: 20, makes: { itemId: 2, quantity: 1 }, reagents: [{ itemId: 1, quantity: 1 }] },
        { spellId: 11, name: "Potion", learn: 5, yellow: 10, grey: 20, makes: { itemId: 3, quantity: 1 }, reagents: [{ itemId: 2, quantity: 1 }] },
      ],
    };
    const db = await dbWith([[1, 10, 1000], [2, 500, 100], [3, 2000, 100]]);
    const potion = findCrafts(db, 113, [tailor], 0.05).crafts.find((craft) => craft.spellId === 11);
    assert.deepEqual([potion?.materials[0]?.source, potion?.cost], ["auction", 500]);
  });

  it("shows a bought recipe only once it has been seen on the auction house, with its price", async () => {
    const withSources: Profession = {
      ...TEST,
      recipes: TEST.recipes.map((recipe) => ({ ...recipe, source: recipe.name === "Potion" ? "bought" : "trainer" })),
    };
    const market: Array<[number, number, number]> = [[1, 10, 100], [2, 50, 100], [3, 100, 40]];
    const unseen = await dbWith(market);
    assert.deepEqual(findCrafts(unseen, 113, [withSources], 0.05).crafts.map((c) => c.name), ["Oil"]);

    const seen = await dbWith(market, [[50, 450], [50, 300]]);
    seen.prepare("UPDATE items SET name = 'Recipe: Potion' WHERE item_id = 50").run();
    const crafts = findCrafts(seen, 113, [withSources], 0.05).crafts;
    assert.deepEqual(crafts.find((c) => c.name === "Potion")?.recipe, { source: "bought", itemId: 50, price: 300, listed: 2 });
    assert.deepEqual(crafts.find((c) => c.name === "Oil")?.recipe, { source: "trainer", itemId: null, price: null, listed: 0 });
  });

  it("prices gear from its cheapest listing, or a vendor when that pays more", async () => {
    const smith: Profession = {
      ...TEST,
      recipes: [
        { spellId: 20, name: "Helm", learn: 5, yellow: 10, grey: 20, makes: { itemId: 40, quantity: 1 }, reagents: [{ itemId: 1, quantity: 10 }] },
        { spellId: 21, name: "Boots", learn: 5, yellow: 10, grey: 20, makes: { itemId: 41, quantity: 1 }, reagents: [{ itemId: 1, quantity: 10 }] },
        { spellId: 22, name: "Belt", learn: 5, yellow: 10, grey: 20, makes: { itemId: 42, quantity: 1 }, reagents: [{ itemId: 1, quantity: 10 }] },
        { spellId: 23, name: "Cloak", learn: 5, yellow: 10, grey: 20, makes: { itemId: 43, quantity: 1 }, reagents: [{ itemId: 1, quantity: 10 }] },
        { spellId: 24, name: "Gloves", learn: 5, yellow: 10, grey: 20, makes: { itemId: 44, quantity: 1 }, reagents: [{ itemId: 1, quantity: 10 }] },
      ],
    };
    // Herb 10c. Helms listed from 500c; Boots from 120c, but a vendor pays 150c; no Belt listed or vendor price.
    // One Cloak listed at 9000c and a vendor pays 30c; one pair of Gloves listed, no vendor price.
    const db = await dbWith(
      [[1, 10, 1000]],
      [[40, 900], [40, 500], [40, 700], [41, 120], [41, 130], [41, 140], [43, 9000], [44, 9000]],
    );
    db.prepare("UPDATE items SET sell_price = ? WHERE item_id = ?").run(150, 41);
    db.prepare("UPDATE items SET sell_price = ? WHERE item_id = ?").run(30, 43);
    const { crafts } = findCrafts(db, 113, [smith], 0.05);

    assert.deepEqual(
      crafts.map((c) => [c.name, c.kind, c.cost, c.sale, c.saleTo, c.listed, c.count, c.totalProfit, c.soldPerDay]),
      [
        ["Helm", "gear", 100, 475, "auction", 3, 1, 375, null],
        ["Boots", "gear", 100, 150, "vendor", 3, 1, 50, null],
        // Too few listed to trust, so priced at the vendor; the Gloves have nowhere to sell.
        ["Cloak", "gear", 100, 30, "vendor", 1, 1, -70, null],
      ],
    );
  });

  it("prices a craft from its materials and the sale after the AH cut", async () => {
    // Herb 10c, Oil 50c to buy (20c to make), Potion sells at 100c.
    const db = await dbWith([[1, 10, 100], [2, 50, 100], [3, 100, 40]]);
    const { takenAt, crafts } = findCrafts(db, 113, [TEST], 0.05);

    assert.equal(takenAt, 1000);
    assert.deepEqual(
      crafts.map((c) => [c.name, c.cost, c.sale, c.profit, c.listed]),
      [
        ["Potion", 25, 190, 165, 40], // made oil 20 + vial 5; 2 x 100 less 5%
        ["Oil", 20, 47, 27, 100],
      ],
    );
    assert.deepEqual(
      crafts[0]?.materials.map((m) => [m.name, m.unitCost, m.source]),
      [
        ["Oil", 20, "crafted"],
        ["Vial", 5, "vendor"],
      ],
    );
  });

  it("buys a material when that is cheaper than making it", async () => {
    const db = await dbWith([[1, 10, 100], [2, 15, 100], [3, 100, 40]]);
    const potion = findCrafts(db, 113, [TEST], 0.05).crafts.find((c) => c.name === "Potion");
    assert.deepEqual([potion?.cost, potion?.materials[0]?.source], [20, "auction"]);
  });

  it("counts the crafts worth making as materials get dearer", async () => {
    // Oil sells at 100c (95c after the cut). Herbs: 6 at 10c, 4 at 40c, then 60c.
    // An Oil takes 2 herbs: 20c, 20c, 20c, then 80c, 80c, then 120c.
    const db = await dbWith([[1, 10, 6], [1, 40, 4], [1, 60, 100], [2, 100, 50]]);
    const oil = findCrafts(db, 113, [TEST], 0.05).crafts.find((c) => c.name === "Oil");

    assert.deepEqual(
      [oil?.count, oil?.totalCost, oil?.totalProfit, oil?.limited, oil?.heldBy],
      [5, 220, 5 * 95 - 220, false, "materials"],
    );
  });

  it("prices exactly the number of crafts asked for, or as many as the market allows", async () => {
    const db = await dbWith([[1, 10, 6], [1, 40, 4], [2, 100, 50]]);
    const oil = (wanted: number) => findCrafts(db, 113, [TEST], 0.05, wanted).crafts.find((c) => c.name === "Oil");

    assert.deepEqual([oil(2)?.count, oil(2)?.totalCost, oil(2)?.limited], [2, 40, false]);
    // Only 10 herbs are listed: enough for 5.
    assert.deepEqual([oil(8)?.count, oil(8)?.totalCost, oil(8)?.limited], [5, 220, true]);
  });

  it("sells to a vendor when it pays more, with no limit from a day's sales", async () => {
    // Oil: 95c on the auction house after the cut, but a vendor pays 120c. Herbs at 10c.
    const db = await dbWith([[1, 10, 1000], [2, 100, 50]]);
    db.prepare("UPDATE items SET sell_price = 120 WHERE item_id = 2").run();
    const oil = findCrafts(db, 113, [TEST], 0.05).crafts.find((c) => c.name === "Oil");
    assert.deepEqual([oil?.sale, oil?.saleTo, oil?.profit, oil?.heldBy], [120, "vendor", 100, "materials"]);
    assert.equal(oil?.count, 500); // every herb listed
  });

  it("prices a commodity nobody has listed right now at its vendor price", async () => {
    const db = await dbWith([[1, 10, 1000]]);
    db.prepare("INSERT INTO items (item_id, first_seen, sell_price) VALUES (2, 0, 30)").run();
    const oil = findCrafts(db, 113, [TEST], 0.05).crafts.find((c) => c.name === "Oil");
    assert.deepEqual([oil?.kind, oil?.sale, oil?.saleTo, oil?.listed], ["stack", 30, "vendor", 0]);
  });

  it("prices smelting, making bars from ore and buying coal from a vendor", async () => {
    // Copper Ore 10c, Tin Ore 20c, Iron Ore 30c; Bronze Bar 100c, Steel Bar 600c.
    const db = await dbWith([[2770, 10, 100], [2771, 20, 100], [2772, 30, 100], [2841, 100, 50], [3859, 600, 50]]);
    const smelts = findCrafts(db, 113, [SMELTING], 0.05).crafts;
    const bronze = smelts.find((c) => c.name === "Smelt Bronze");
    const steel = smelts.find((c) => c.name === "Smelt Steel");
    assert.deepEqual([bronze?.cost, bronze?.sale, bronze?.materials.map((m) => m.source)], [30, 190, ["crafted", "crafted"]]);
    assert.deepEqual([steel?.cost, steel?.sale, steel?.materials.map((m) => [m.name, m.unitCost, m.source])], [
      435,
      570,
      [["Iron Bar", 30, "crafted"], ["Coal", 405, "vendor"]],
    ]);
    assert.equal(smelts.some((c) => c.spellId === 0), false); // the mining-nodes step makes nothing
  });

  it("prices Smelt Azerothium from two Pitchblende and a Coal", async () => {
    const db = await dbWith([[249426, 1800, 100], [3857, 300, 100], [249726, 4500, 50]]);
    const bar = findCrafts(db, 113, [SMELTING], 0.05).crafts.find((c) => c.name === "Smelt Azerothium");
    assert.deepEqual([bar?.cost, bar?.materials.map((m) => [m.name, m.quantity, m.source])], [
      4005, // Coal at the vendor's 405, as for Steel
      [["Pitchblende", 2, "auction"], ["Coal", 1, "vendor"]],
    ]);
  });

  it("prices Smelt Heavy Thorium from its ore", async () => {
    const db = await dbWith([[248815, 1900, 100], [251291, 2500, 50]]);
    const bar = findCrafts(db, 113, [SMELTING], 0.05).crafts.find((c) => c.name === "Smelt Heavy Thorium");
    assert.deepEqual([bar?.cost, bar?.skill, bar?.materials.map((m) => [m.name, m.quantity])], [
      1900,
      300,
      [["Heavy Thorium Ore", 1]],
    ]);
  });

  it("leaves out crafts with no product on sale or a missing material", async () => {
    const db = await dbWith([[1, 10, 100]]);
    assert.deepEqual(findCrafts(db, 113, [TEST], 0.05).crafts, []);
    assert.deepEqual(findCrafts(openDb(":memory:"), 113, [TEST], 0.05), { takenAt: null, crafts: [] });
  });
});
