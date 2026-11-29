import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { collectOnce } from "./collector.js";
import type { DataSource } from "./dataSource.js";
import { openDb } from "./db.js";
import {
  loadMarket,
  MAX_SKILL,
  planLevelling,
  skillUpChance,
  withHelper,
  type Helper,
  type Market,
  type Profession,
  type Recipe,
} from "./levelling.js";
import { ALCHEMY } from "./professions/alchemy.js";
import { BLACKSMITHING } from "./professions/blacksmithing.js";
import { ENCHANTING } from "./professions/enchanting.js";
import { ENGINEERING } from "./professions/engineering.js";
import { LEATHERWORKING } from "./professions/leatherworking.js";
import { SMELTING } from "./professions/mining.js";
import { TAILORING } from "./professions/tailoring.js";
import type { CommodityListing } from "./types.js";

const recipe = (name: string, learn: number, yellow: number, grey: number, reagents: Array<[number, number]>): Recipe => ({
  spellId: name.length,
  name,
  learn,
  yellow,
  grey,
  makes: { itemId: 900, quantity: 1 },
  reagents: reagents.map(([itemId, quantity]) => ({ itemId, quantity })),
});

// Items: 1 = herb A, 2 = herb B, 9 = vendor vial (5c).
const EARLY = recipe("Early", 1, 10, 20, [[1, 1], [9, 1]]);
const LATE = recipe("Late", 10, 20, 30, [[2, 2], [9, 1]]);
const TEST: Profession = {
  id: "test",
  name: "Test",
  recipes: [EARLY, LATE],
  vendorPrices: { 9: 5 },
  itemNames: { 1: "Herb A", 2: "Herb B", 9: "Vial" },
};

const market = (books: Record<number, Array<[number, number]>>): Market =>
  new Map(
    Object.entries(books).map(([id, levels]) => [
      Number(id),
      {
        book: levels.map(([unitPrice, quantity]) => ({ unitPrice, quantity })),
        exactUnits: levels.reduce((sum, [, quantity]) => sum + quantity, 0),
      },
    ]),
  );

describe("skillUpChance", () => {
  it("is certain below yellow, then falls in a straight line to zero at grey", () => {
    assert.equal(skillUpChance(EARLY, 1), 1);
    assert.equal(skillUpChance(EARLY, 9), 1);
    assert.equal(skillUpChance(EARLY, 10), 1);
    assert.equal(skillUpChance(EARLY, 15), 0.5);
    assert.equal(skillUpChance(EARLY, 19), 0.1);
    assert.equal(skillUpChance(EARLY, 20), 0);
  });

  it("is zero before the recipe can be learned", () => {
    assert.equal(skillUpChance(LATE, 9), 0);
    assert.equal(skillUpChance(LATE, 10), 1);
  });

  it("copes with a recipe that goes straight from orange to grey", () => {
    assert.equal(skillUpChance(recipe("Flat", 20, 20, 20, []), 20), 0);
  });
});

describe("planLevelling", () => {
  it("uses one guaranteed craft per point while a recipe is orange", () => {
    const plan = planLevelling(TEST, market({ 1: [[10, 1000]] }), 1, 10);

    assert.equal(plan.complete, true);
    assert.equal(plan.steps.length, 1);
    const [step] = plan.steps;
    assert.deepEqual(
      [step?.from, step?.to, step?.recipeName, step?.crafts, step?.guaranteed],
      [1, 10, "Early", 9, true],
    );
    assert.equal(plan.totalCost, 9 * 10 + 9 * 5);
    assert.deepEqual(
      step?.materials.map((m) => [m.name, m.quantity, m.cost, m.vendor]),
      [
        ["Herb A", 9, 90, false],
        ["Vial", 9, 45, true],
      ],
    );
  });

  it("switches to the next recipe once it is cheaper per expected point", () => {
    // Early costs 15c a craft and Late 25c, so Early wins until its chance
    // drops below 15/25 = 60%, which happens at skill 15.
    const plan = planLevelling(TEST, market({ 1: [[10, 1000]], 2: [[10, 1000]] }), 1, 20);

    assert.equal(plan.complete, true);
    assert.deepEqual(
      plan.steps.map((s) => [s.recipeName, s.from, s.to]),
      [
        ["Early", 1, 15],
        ["Late", 15, 20],
      ],
    );
    // 14 points: 10 certain + 1/0.9 + 1/0.8 + 1/0.7 + 1/0.6 = 15.46 -> 16 crafts.
    assert.equal(plan.steps[0]?.crafts, 16);
    assert.equal(plan.steps[0]?.guaranteed, false);
    assert.equal(plan.steps[1]?.crafts, 5);
  });

  it("counts extra crafts for points that are not guaranteed", () => {
    const plan = planLevelling(TEST, market({ 1: [[10, 1000]] }), 10, 20);
    // 1/1 + 1/0.9 + ... + 1/0.1 = 29.29 -> 30 crafts for 10 points.
    assert.equal(plan.steps[0]?.crafts, 30);
    assert.equal(plan.reached, 20);
  });

  it("prefers a dearer recipe when a vendor pays enough more for what it makes", () => {
    // Same colours: Kit costs 15c, Cloak 25c, but a vendor pays 4c for a Kit and 20c for a Cloak.
    const kit: Recipe = { ...recipe("Kit", 1, 10, 20, [[1, 1], [9, 1]]), makes: { itemId: 801, quantity: 1 } };
    const cloak: Recipe = { ...recipe("Cloak", 1, 10, 20, [[1, 2], [9, 1]]), makes: { itemId: 802, quantity: 1 } };
    const both: Profession = { ...TEST, recipes: [kit, cloak] };
    const books = market({ 1: [[10, 1000]] });

    assert.deepEqual(
      planLevelling(both, books, 1, 10).steps.map((s) => s.recipeName),
      ["Kit"],
    );
    const plan = planLevelling(both, books, 1, 10, new Map([[801, 4], [802, 20]]));
    assert.deepEqual(
      plan.steps.map((s) => [s.recipeName, s.cost, s.sells]),
      [["Cloak", 9 * 25, 9 * 20]],
    );
    assert.equal(plan.totalSells, 9 * 20);
  });

  it("never treats a craft as free, however much a vendor pays", () => {
    // At skill 10 Grind needs 10 crafts for the point at 10c each, and a vendor pays 100c for each.
    // Fresh gives the point in one 15c craft. Grind is credited at most 80% of its 100c.
    const grind: Recipe = { ...recipe("Grind", 1, 1, 11, [[9, 2]]), makes: { itemId: 803, quantity: 1 } };
    const fresh = recipe("Fresh", 1, 15, 20, [[1, 1], [9, 1]]);
    const plan = planLevelling(
      { ...TEST, recipes: [grind, fresh] },
      market({ 1: [[10, 1000]] }),
      10,
      11,
      new Map([[803, 100]]),
    );
    assert.deepEqual(
      plan.steps.map((s) => s.recipeName),
      ["Fresh"],
    );
  });

  it("does not count selling a product that a later recipe uses", () => {
    const sold = planLevelling(oily, market({ 1: [[10, 1000]] }), 1, 10, new Map([[3, 1000]]));
    assert.equal(sold.totalSells, 0);
  });

  it("walks up the order book as cheap listings are used", () => {
    const plan = planLevelling(TEST, market({ 1: [[10, 4], [50, 100]] }), 1, 10);
    assert.equal(plan.steps[0]?.materials[0]?.cost, 4 * 10 + 5 * 50);
  });

  // Oil (item 3) is made two at a time from herb A, then used by Potion.
  const oil: Recipe = { ...recipe("Oil", 1, 10, 10, [[1, 1]]), makes: { itemId: 3, quantity: 2 } };
  const potion = recipe("Potion", 10, 30, 40, [[3, 3]]);
  const oily: Profession = { ...TEST, recipes: [oil, potion], itemNames: { ...TEST.itemNames, 3: "Oil" } };

  it("uses what earlier steps made, then crafts the rest from its inputs", () => {
    const plan = planLevelling(oily, market({ 1: [[10, 1000]], 3: [[100, 1000]] }), 1, 20);

    // 9 crafts of Oil leave 18. Ten Potions need 30: 18 from stock, and 12
    // more made from 6 Herb A (5c an Oil, against 100c to buy one).
    assert.deepEqual(
      plan.steps.map((s) => [s.recipeName, s.crafts, s.cost]),
      [
        ["Oil", 9, 90],
        ["Potion", 10, 60],
      ],
    );
    assert.deepEqual(
      plan.steps[1]?.materials.map((m) => [m.name, m.quantity, m.crafted, m.via]),
      [
        ["Oil", 18, 18, undefined],
        ["Herb A", 6, 0, { name: "Oil", quantity: 12, saves: 12 * 100 - 60 }],
      ],
    );
    assert.deepEqual(
      plan.shopping.map((m) => [m.name, m.quantity, m.cost, m.via]),
      [["Herb A", 15, 150, undefined]],
    );
  });

  it("buys a craftable reagent when that is cheaper than its inputs", () => {
    const plan = planLevelling(oily, market({ 1: [[10, 1000]], 3: [[2, 1000]] }), 1, 20);

    assert.equal(plan.steps[1]?.cost, 12 * 2);
    assert.deepEqual(
      plan.steps[1]?.materials.map((m) => [m.name, m.quantity, m.crafted, m.via]),
      [["Oil", 30, 18, undefined]],
    );
  });

  it("crafts a reagent that is not on sale at all", () => {
    const plan = planLevelling(oily, market({ 1: [[10, 1000]] }), 1, 20);
    assert.equal(plan.complete, true);
    assert.equal(plan.steps[1]?.cost, 60);
  });

  it("skips a recipe when too little of a reagent is listed for the crafts it needs", () => {
    // At skill 19 Early needs 10 crafts; only 3 Herb A are listed, so Late is used.
    const plan = planLevelling(TEST, market({ 1: [[1, 3]], 2: [[10, 1000]] }), 19, 20);
    assert.deepEqual(
      plan.steps.map((s) => [s.recipeName, s.crafts]),
      [["Late", 1]],
    );
  });

  it("covers fewer points when rounding crafts up needs more than is listed", () => {
    // 15 -> 17 expects 1/0.5 + 1/0.4 = 4.5 crafts, which rounds up to 5; only 4.5 are listed.
    const half: Market = new Map([[1, { book: [{ unitPrice: 10, quantity: 4.5 }], exactUnits: 4.5 }]]);
    const plan = planLevelling(TEST, half, 15, 17);
    assert.deepEqual([plan.reached, plan.steps[0]?.crafts], [16, 2]);
  });

  it("carries on with another recipe when a step is cut short", () => {
    // Early is cheapest from 15 but only 4.5 Herb A are listed: enough for one
    // point after rounding. Late takes over from 16.
    const books: Market = new Map([
      [1, { book: [{ unitPrice: 1, quantity: 4.5 }], exactUnits: 4.5 }],
      [2, { book: [{ unitPrice: 10, quantity: 1000 }], exactUnits: 1000 }],
    ]);
    const plan = planLevelling(TEST, books, 15, 20);
    assert.equal(plan.complete, true);
    assert.deepEqual(
      plan.steps.map((s) => [s.recipeName, s.from, s.to]),
      [
        ["Early", 15, 16],
        ["Late", 16, 20],
      ],
    );
  });

  it("stops when the only recipe left costs far more per point", () => {
    // Herb A runs out after 11 points. Late could carry on, at 10g a herb.
    const plan = planLevelling(TEST, market({ 1: [[10, 12]], 2: [[100_000, 1000]] }), 1, 20);
    assert.deepEqual([plan.reached, plan.complete, plan.tooDear], [12, false, true]);
    assert.deepEqual(
      plan.steps.map((s) => s.recipeName),
      ["Early"],
    );
  });

  it("does not stop when cheap early points make an ordinary price look like a jump", () => {
    // Enchanting on 29 Nov 2026: Mote of Magic at a few copper, then a normal recipe.
    const plan = planLevelling(TEST, market({ 1: [[1, 12]], 2: [[500, 1000]] }), 1, 20);
    assert.deepEqual([plan.reached, plan.complete, plan.tooDear], [20, true, false]);
  });

  it("groups an alternating maker and user into two steps", () => {
    // A Bolt is a point, and the Cloak made from it is nearly free, so the
    // cheapest order alternates. Shown as all the Bolts, then all the Cloaks.
    const bolt: Recipe = { ...recipe("Bolt", 1, 25, 50, [[1, 2]]), makes: { itemId: 3, quantity: 1 } };
    const cloak = recipe("Cloak", 1, 35, 60, [[3, 1], [9, 1]]);
    const cloth: Profession = { ...TEST, recipes: [bolt, cloak], itemNames: { ...TEST.itemNames, 3: "Bolt" } };
    const plan = planLevelling(cloth, market({ 1: [[10, 1000]] }), 1, 21);

    assert.deepEqual(
      plan.steps.map((s) => [s.recipeName, s.from, s.to, s.crafts, s.cost]),
      [
        ["Bolt", 1, 11, 10, 200],
        ["Cloak", 11, 21, 10, 50],
      ],
    );
  });

  it("prices each step as if it stopped early, every five points", () => {
    const only: Profession = { ...TEST, recipes: [recipe("Main", 1, 30, 40, [[1, 1]])] };
    const plan = planLevelling(only, market({ 1: [[100, 10], [200, 1000]] }), 1, 20);

    assert.equal(plan.steps.length, 1);
    // 4, 9 and 14 crafts: the first ten units are 100c, the rest 200c.
    assert.deepEqual(plan.steps[0]?.stops, [
      { skill: 5, cost: 400 },
      { skill: 10, cost: 900 },
      { skill: 15, cost: 1800 },
    ]);
  });

  describe("a short step", () => {
    const MAIN = recipe("Main", 1, 30, 40, [[1, 1]]);
    const BLIP = recipe("Blip!", 10, 30, 40, [[2, 1]]);
    const profession: Profession = { ...TEST, recipes: [MAIN, BLIP] };
    const rows = (plan: ReturnType<typeof planLevelling>) => plan.steps.map((s) => [s.recipeName, s.from, s.to]);

    it("is folded into its neighbour when that costs little more", () => {
      // Two points where Blip! is 5c cheaper are not worth two extra rows.
      const plan = planLevelling(profession, market({ 1: [[100, 1000]], 2: [[95, 2], [300, 1000]] }), 1, 20);
      assert.deepEqual(rows(plan), [["Main", 1, 20]]);
      assert.equal(plan.totalCost, 1900);
    });

    it("is kept when it saves a lot", () => {
      const plan = planLevelling(profession, market({ 1: [[100, 1000]], 2: [[50, 2], [300, 1000]] }), 1, 20);
      assert.deepEqual(rows(plan), [["Main", 1, 10], ["Blip!", 10, 12], ["Main", 12, 20]]);
    });
  });

  describe("with a helper profession", () => {
    // Herb A (item 1) can be milled from Root (item 5) at helper skill 50.
    const helper: Helper = {
      id: "milling",
      name: "Milling",
      recipes: [{ ...recipe("Mill", 50, 50, 50, [[5, 1]]), makes: { itemId: 1, quantity: 1 } }],
      vendorPrices: {},
      itemNames: { 5: "Root" },
    };
    const helpedTest: Profession = { ...TEST, helper };
    const books = market({ 1: [[10, 1000]], 5: [[2, 1000]] });

    it("makes reagents from the helper's inputs when that is cheaper", () => {
      const plan = planLevelling(withHelper(helpedTest, 50), books, 1, 10);
      assert.equal(plan.totalCost, 9 * 2 + 9 * 5);
      assert.deepEqual(
        plan.steps[0]?.materials.map((m) => [m.name, m.quantity, m.via]),
        [
          ["Root", 9, { name: "Herb A", quantity: 9, saves: 9 * 10 - 9 * 2 }],
          ["Vial", 9, undefined],
        ],
      );
    });

    it("ignores helper recipes above the helper skill, or with no helper skill", () => {
      for (const skill of [0, 49]) {
        assert.equal(planLevelling(withHelper(helpedTest, skill), books, 1, 10).totalCost, 9 * 10 + 9 * 5);
      }
    });

    it("loads order books for the helper's inputs", () => {
      const ids = withHelper(helpedTest, 50).reagentRecipes?.flatMap((r) => r.reagents.map((x) => x.itemId));
      assert.deepEqual(ids, [5]);
    });
  });

  it("stops where the market runs out", () => {
    const plan = planLevelling(TEST, market({ 1: [[10, 5]] }), 1, 20);

    assert.equal(plan.complete, false);
    assert.equal(plan.reached, 6);
    assert.equal(plan.tooDear, false);
    assert.equal(plan.steps[0]?.crafts, 5);
  });

  it("returns an empty plan when nothing can be bought", () => {
    const plan = planLevelling(TEST, market({}), 1, 20);
    assert.deepEqual([plan.complete, plan.reached, plan.totalCost, plan.steps.length], [false, 1, 0, 0]);
  });

  it("flags materials priced beyond the stored order book", () => {
    const books: Market = new Map([[1, { book: [{ unitPrice: 10, quantity: 4 }, { unitPrice: 30, quantity: 100 }], exactUnits: 4 }]]);
    const plan = planLevelling(TEST, books, 1, 10);
    assert.equal(plan.steps[0]?.materials[0]?.estimated, true);
    assert.equal(plan.shopping.find((m) => m.itemId === 1)?.estimated, true);
  });

  it("splits steps and totals at the skill tiers", () => {
    const long = recipe("Long", 1, 400, 500, [[1, 1]]);
    const profession: Profession = { ...TEST, recipes: [long] };
    const plan = planLevelling(profession, market({ 1: [[1, 10_000]] }), 1, MAX_SKILL);

    assert.deepEqual(
      plan.steps.map((s) => [s.from, s.to]),
      [
        [1, 150],
        [150, 225],
        [225, 300],
      ],
    );
    assert.deepEqual(
      plan.brackets.map((b) => [b.from, b.to, b.cost, b.complete]),
      [
        [1, 150, 149, true],
        [150, 225, 75, true],
        [225, 300, 75, true],
      ],
    );
    assert.deepEqual(
      plan.shopping.map((m) => [m.itemId, m.quantity, m.cost]),
      [[1, 299, 299]],
    );
  });
});

describe("loadMarket", () => {
  it("loads reagent order books and adds an estimated tail for unlisted depth", async () => {
    const db = openDb(":memory:");
    let auctionId = 1;
    const listing = (itemId: number, unitPrice: number, quantity: number): CommodityListing => ({
      id: auctionId++,
      item: { id: itemId },
      quantity,
      unit_price: unitPrice,
      time_left: "LONG",
    });
    // 25 distinct prices of Herb A: only the cheapest 20 levels are stored.
    const herbs = Array.from({ length: 25 }, (_, i) => listing(1, 10 + i, 2));
    const source: DataSource = {
      listHouses: async () => [],
      getItem: async () => null,
      fetchSnapshot: async () => ({ houseId: 113, takenAt: 1000, items: [], commodities: [...herbs, listing(777, 5, 5)] }),
    };
    await collectOnce({ db, source, rulesetId: 1, houseId: 113 });

    const { takenAt, market: loaded } = loadMarket(db, 113, TEST);

    assert.equal(takenAt, 1000);
    assert.equal(loaded.has(777), false); // not a reagent
    const herbA = loaded.get(1);
    assert.equal(herbA?.exactUnits, 40);
    assert.equal(herbA?.book.length, 21);
    assert.deepEqual(herbA?.book.at(-1), { unitPrice: 29, quantity: 10 });
  });

  it("copes with no snapshots", () => {
    const data = loadMarket(openDb(":memory:"), 113, TEST);
    assert.equal(data.takenAt, null);
    assert.equal(planLevelling(TEST, data.market, 1, 10).complete, false);
  });
});

for (const PROFESSION of [ALCHEMY, BLACKSMITHING, TAILORING, LEATHERWORKING, ENGINEERING, ENCHANTING]) {
describe(`the ${PROFESSION.id} recipes`, () => {
  it("offer a skill-up at every level from 1 to 299", () => {
    for (let skill = 1; skill < MAX_SKILL; skill++) {
      assert.ok(
        PROFESSION.recipes.some((r) => skillUpChance(r, skill) > 0),
        `no recipe gives a point at ${skill}`,
      );
    }
  });

  it("have sane thresholds and a name for every reagent", () => {
    assert.equal(new Set(PROFESSION.recipes.map((r) => r.spellId)).size, PROFESSION.recipes.length);
    for (const r of PROFESSION.recipes) {
      assert.ok(r.learn <= r.yellow && r.yellow <= r.grey, r.name);
      assert.ok(r.reagents.length > 0, r.name);
      for (const reagent of r.reagents) {
        assert.ok(PROFESSION.itemNames[reagent.itemId], `${r.name}: item ${reagent.itemId} has no name`);
      }
    }
  });

  it("can be planned from 1 to 300 when every reagent is on sale", () => {
    const everything: Market = new Map(
      Object.keys(PROFESSION.itemNames).map((id) => [Number(id), { book: [{ unitPrice: 100, quantity: 1_000_000 }], exactUnits: 1_000_000 }]),
    );
    const plan = planLevelling(PROFESSION, everything, 1, MAX_SKILL);
    assert.equal(plan.complete, true);
    assert.equal(plan.brackets.length, 3);
  });
});
}

describe("the mining recipes", () => {
  it("level by smelting to 185, with a free step for mining nodes at 140-155", () => {
    const everything: Market = new Map(
      Object.keys(SMELTING.itemNames).map((id) => [Number(id), { book: [{ unitPrice: 100, quantity: 1_000_000 }], exactUnits: 1_000_000 }]),
    );
    const plan = planLevelling(SMELTING, everything, 1, MAX_SKILL);
    assert.equal(plan.complete, false);
    assert.equal(plan.reached, 185);
    const nodes = plan.steps.filter((step) => step.spellId === 0);
    assert.deepEqual([nodes[0]?.from, nodes.at(-1)?.to, nodes.reduce((sum, step) => sum + step.cost, 0)], [140, 155, 0]);
    for (const r of SMELTING.recipes) {
      for (const reagent of r.reagents) assert.ok(SMELTING.itemNames[reagent.itemId], `${r.name}: item ${reagent.itemId} has no name`);
    }
  });
});

describe("GET /api/levelling", () => {
  it("returns a plan and rejects a bad range", async () => {
    const { createApp } = await import("./api.js");
    const app = createApp({ db: openDb(":memory:"), defaultHouseId: 113 });
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address() as import("node:net").AddressInfo;
    try {
      const get = async (query: string) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/levelling${query}`);
        return { status: response.status, body: (await response.json()) as any };
      };
      const empty = await get("");
      assert.equal(empty.status, 200);
      assert.deepEqual(empty.body.profession, { id: "alchemy", name: "Alchemy" });
      assert.deepEqual([empty.body.from, empty.body.to, empty.body.complete], [1, 300, false]);

      const smithing = await get("?profession=blacksmithing");
      assert.equal(smithing.body.profession.name, "Blacksmithing");
      assert.equal(smithing.body.professions.length, 7);

      assert.deepEqual(smithing.body.helper, { id: "mining", name: "Mining", skill: 0 });
      assert.equal((await get("?profession=blacksmithing&helperSkill=300")).body.helper.skill, 300);
      assert.equal(empty.body.helper, null);
      assert.equal((await get("?helperSkill=301")).status, 400);

      // A plan can be left out; a trainer recipe cannot.
      const skip = await get("?profession=blacksmithing&skip=16656,2660");
      assert.deepEqual(skip.body.skipped, [{ spellId: 16656, name: "Radiant Boots" }]);
      assert.deepEqual(smithing.body.skipped, []);
      // Dropped plans nobody has listed are left out without being asked.
      const names = smithing.body.unavailable.map((recipe: { name: string }) => recipe.name);
      assert.ok(names.includes("Imperial Plate Gauntlets") && !names.includes("Radiant Boots"));
      assert.equal((await get("?skip=abc")).status, 400);

      assert.equal((await get("?from=200&to=150")).status, 400);
      assert.equal((await get("?profession=fishing")).status, 400);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
