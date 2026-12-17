import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { findCrafts } from "./crafts.js";
import type { Db } from "./db.js";
import { evaluateItem, findDeals } from "./deals.js";
import { loadFavorData, planFavor, priceCrates } from "./favor.js";
import { loadMarket, MAX_SKILL, planLevelling, withHelper, type Profession } from "./levelling.js";
import { CRAFT_PROFESSIONS, PROFESSIONS } from "./professions/index.js";
import { loadProfile, PROFILE_IDS, saveProfile } from "./profile.js";
import { loadTrackRecord } from "./record.js";
import { groupHours, hourlyPattern } from "./hours.js";
import { importNodeLog, lootTotals, NodeLogFormatError, nodeStats } from "./nodes.js";
import { craftsUsing, sellAdvice } from "./sell.js";
import { planPrices } from "./plans.js";
import { findResets } from "./resets.js";
import { loadSettings } from "./settings.js";
import { deleteTabRule, listTabAlerts, listTabRules, saveTabRule, TAB_KINDS } from "./tabAlerts.js";
import { findVendorDeals } from "./vendor.js";
import { ANY_PRICE, deleteWatch, listAlerts, listWatches, saveWatch } from "./watchlist.js";

// The HTTP API the web app reads from. It only reads our own database.
// JSON is camelCase; prices are integer copper; times are Unix seconds.
// Bad input -> 400, unknown thing -> 404, both with { error }.

const KIND = "commodities";
const STALE_AFTER_SECONDS = 2 * 60 * 60; // no new snapshot for 2h = stale data
const DAY_SECONDS = 24 * 60 * 60;

export interface ApiOptions {
  db: Db;
  defaultHouseId: number;
  // Unix seconds. Only tests pass this.
  now?: () => number;
  // The built web app (web/dist), served alongside /api when given.
  webDir?: string;
  discordConfigured?: boolean;
}

// --- Query-string schemas (values arrive as strings, hence z.coerce) ---

const positiveInt = z.coerce.number().int().positive();
const houseParam = positiveInt.optional();

const SearchQuery = z.object({
  q: z.string().trim().max(100).default(""),
  house: houseParam,
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const ItemQuery = z.object({ house: houseParam });

const HistoryQuery = z.object({
  house: houseParam,
  days: z.coerce.number().int().min(1).max(365).default(7),
});

const StatusQuery = z.object({ house: houseParam });

const DealsQuery = z.object({
  house: houseParam,
  minProfit: z.coerce.number().int().min(0).optional(), // copper per unit
  maxQty: positiveInt.optional(), // most units you'd buy of one item
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

const FavorQuery = z.object({
  house: houseParam,
  // Recipes cost 30, 60 or 90 favor.
  target: z.coerce.number().int().min(1).max(5000).default(90),
});

const ItemParams = z.object({ id: positiveInt });

const LevellingQuery = z
  .object({
    house: houseParam,
    profession: z
      .enum(["alchemy", "blacksmithing", "tailoring", "leatherworking", "engineering", "enchanting", "mining"])
      .default("alchemy"),
    from: z.coerce
      .number()
      .int()
      .min(1)
      .max(MAX_SKILL - 1)
      .default(1),
    to: z.coerce.number().int().min(2).max(MAX_SKILL).default(MAX_SKILL),
    helperSkill: z.coerce.number().int().min(0).max(MAX_SKILL).default(0),
    // Spell IDs of plans to leave out, comma-separated.
    skip: z
      .string()
      .regex(/^\d+(,\d+){0,49}$/)
      .optional(),
  })
  .refine((query) => query.from < query.to, { path: ["to"], message: "must be above from" });

const WatchlistQuery = z.object({ house: houseParam });

// A JSON body, so numbers must already be numbers (no z.coerce).
const WatchBody = z.object({
  itemId: z.number().int().positive(),
  direction: z.enum(["below", "above"]),
  threshold: z.number().int().min(1).max(ANY_PRICE), // copper; up to 1,000,000g
  house: z.number().int().positive().optional(),
});

// --- Row shapes from SQLite (snake_case, as stored) ---

interface SnapshotRow {
  id: number;
  taken_at: number;
  fetched_at: number;
  listing_count: number;
}

interface PriceRow {
  min_price: number | null;
  median_price: number | null;
  quantity: number | null;
  qty_at_min: number | null;
  listing_count: number | null;
}

interface ItemRow extends PriceRow {
  item_id: number;
  name: string | null;
  quality: string | null;
  status: string;
}

// Turned into a JSON error by the error handler.
class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// A schema mismatch becomes a 400.
function parse<S extends z.ZodType>(schema: S, input: unknown): z.infer<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    const problem = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new HttpError(400, `Invalid request - ${problem}`);
  }
  return result.data;
}

// null when the item isn't listed right now.
function toPrice(row: PriceRow) {
  if (row.min_price === null) return null;
  return {
    minPrice: row.min_price,
    medianPrice: row.median_price,
    quantity: row.quantity,
    qtyAtMin: row.qty_at_min,
    listingCount: row.listing_count,
  };
}

// Escape LIKE's wildcards (% and _) so they match literally.
function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

export function createApp(options: ApiOptions): Express {
  const { db, defaultHouseId } = options;
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));

  const latestSnapshot = db.prepare<[number], SnapshotRow>(`
    SELECT id, taken_at, fetched_at, listing_count
    FROM snapshots
    WHERE house_id = ? AND kind = '${KIND}' AND status = 'ok'
    ORDER BY taken_at DESC
    LIMIT 1
  `);

  // Listings sold one at a time have one price per listing, so "quantity" is
  // the listing count and there is no quantity at the cheapest price.
  const PRICE_COLUMNS = `
    COALESCE(p.min_price, r.min_buyout) AS min_price,
    COALESCE(p.median_price, r.median_buyout) AS median_price,
    COALESCE(p.quantity, r.listing_count) AS quantity,
    p.qty_at_min,
    COALESCE(p.listing_count, r.listing_count) AS listing_count
  `;
  const PRICE_JOINS = `
    LEFT JOIN commodity_prices p ON p.item_id = i.item_id AND p.snapshot_id = @snapshotId
    LEFT JOIN item_prices r ON r.item_id = i.item_id AND r.snapshot_id = @snapshotId
  `;
  // Without a search: only commodities listed now, busiest first. A search also
  // finds items sold one at a time (gear, recipes) and items not listed right now
  // (price: null), A to Z.
  const SEARCH_FROM = `
    FROM items i
    ${PRICE_JOINS}
    WHERE (i.kind = 'commodity' OR @q <> '')
      AND (@q = '' OR i.name LIKE @pattern ESCAPE '\\' OR CAST(i.item_id AS TEXT) = @q)
      AND (@q <> '' OR p.item_id IS NOT NULL)
  `;
  const searchItems = db.prepare<
    { q: string; pattern: string; snapshotId: number; limit: number; offset: number },
    ItemRow
  >(`
    SELECT i.item_id, i.name, i.quality, i.status, ${PRICE_COLUMNS}
    ${SEARCH_FROM}
    ORDER BY CASE WHEN @q = '' THEN p.listing_count END DESC,
             i.name IS NULL, i.name COLLATE NOCASE, i.item_id   -- unnamed items last
    LIMIT @limit OFFSET @offset
  `);
  const countItems = db.prepare<{ q: string; pattern: string; snapshotId: number }, { n: number }>(`
    SELECT COUNT(*) AS n ${SEARCH_FROM}
  `);

  const oneItem = db.prepare<{ itemId: number; snapshotId: number }, ItemRow & { kind: string }>(`
    SELECT i.item_id, i.name, i.quality, i.status, i.kind, ${PRICE_COLUMNS}
    FROM items i
    ${PRICE_JOINS}
    WHERE i.item_id = @itemId
  `);
  const itemLevels = db.prepare<[number, number], { unitPrice: number; quantity: number }>(`
    SELECT unit_price AS unitPrice, quantity
    FROM price_levels
    WHERE snapshot_id = ? AND item_id = ?
    ORDER BY level
  `);
  const itemExists = db.prepare<[number], { n: number }>("SELECT COUNT(*) AS n FROM items WHERE item_id = ?");

  const itemHistory = db.prepare<
    { itemId: number; houseId: number; since: number },
    {
      takenAt: number;
      minPrice: number;
      medianPrice: number;
      quantity: number;
      qtyAtMin: number | null;
      listingCount: number;
    }
  >(`
    SELECT s.taken_at AS takenAt, p.min_price AS minPrice, p.median_price AS medianPrice,
           p.quantity, p.qty_at_min AS qtyAtMin, p.listing_count AS listingCount
    FROM commodity_prices p
    JOIN snapshots s ON s.id = p.snapshot_id
    WHERE p.item_id = @itemId AND s.house_id = @houseId AND s.taken_at >= @since
    UNION ALL
    SELECT s.taken_at, r.min_buyout, r.median_buyout, r.listing_count, NULL, r.listing_count
    FROM item_prices r
    JOIN snapshots s ON s.id = r.snapshot_id
    WHERE r.item_id = @itemId AND s.house_id = @houseId AND s.taken_at >= @since
    ORDER BY takenAt
  `);

  // Hourly minimum prices, for the trend verdict.
  const itemMins = db.prepare<
    { itemId: number; houseId: number; since: number },
    { takenAt: number; minPrice: number }
  >(`
    SELECT s.taken_at AS takenAt, p.min_price AS minPrice
    FROM commodity_prices p
    JOIN snapshots s ON s.id = p.snapshot_id
    WHERE p.item_id = @itemId AND s.house_id = @houseId AND s.status = 'ok' AND s.taken_at > @since
    UNION ALL
    SELECT s.taken_at, r.min_buyout
    FROM item_prices r
    JOIN snapshots s ON s.id = r.snapshot_id
    WHERE r.item_id = @itemId AND s.house_id = @houseId AND s.status = 'ok' AND s.taken_at > @since
  `);

  const snapshotCounts = db.prepare<{ houseId: number; since: number }, { status: string; n: number }>(`
    SELECT status, COUNT(*) AS n
    FROM snapshots
    WHERE house_id = @houseId AND kind = '${KIND}' AND fetched_at >= @since
    GROUP BY status
  `);
  const lastFailure = db.prepare<[number], { fetchedAt: number; error: string }>(`
    SELECT fetched_at AS fetchedAt, error
    FROM snapshots
    WHERE house_id = ? AND kind = '${KIND}' AND status = 'failed'
    ORDER BY fetched_at DESC
    LIMIT 1
  `);
  const itemCounts = db.prepare<[], { status: string; n: number }>(
    "SELECT status, COUNT(*) AS n FROM items GROUP BY status",
  );

  const app = express();
  app.disable("x-powered-by"); // don't advertise what the server runs on

  // GET /api/status?house=  - is the data fresh?
  app.get("/api/status", (req, res) => {
    const query = parse(StatusQuery, req.query);
    const houseId = query.house ?? defaultHouseId;
    const time = now();

    const latest = latestSnapshot.get(houseId);
    const last24h = Object.fromEntries(
      snapshotCounts.all({ houseId, since: time - DAY_SECONDS }).map((row) => [row.status, row.n]),
    );
    const items = Object.fromEntries(itemCounts.all().map((row) => [row.status, row.n]));

    res.json({
      house: houseId,
      now: time,
      lastSnapshot: latest
        ? {
            takenAt: latest.taken_at,
            fetchedAt: latest.fetched_at,
            listingCount: latest.listing_count,
            ageSeconds: time - latest.taken_at,
          }
        : null,
      stale: !latest || time - latest.taken_at > STALE_AFTER_SECONDS,
      last24h: { ok: last24h.ok ?? 0, empty: last24h.empty ?? 0, failed: last24h.failed ?? 0 },
      lastFailure: lastFailure.get(houseId) ?? null,
      items: { named: items.ok ?? 0, pending: items.pending ?? 0, missing: items.missing ?? 0 },
    });
  });

  // GET /api/items?q=&house=&limit=&offset=  - search by name or exact ID
  app.get("/api/items", (req, res) => {
    const query = parse(SearchQuery, req.query);
    const houseId = query.house ?? defaultHouseId;
    const latest = latestSnapshot.get(houseId);

    // -1 matches no snapshot: every price is null.
    const search = { q: query.q, pattern: likePattern(query.q), snapshotId: latest?.id ?? -1 };
    const rows = searchItems.all({
      ...search,
      limit: query.limit,
      offset: query.offset,
    });

    res.json({
      house: houseId,
      takenAt: latest?.taken_at ?? null,
      total: countItems.get(search)?.n ?? 0, // matches in all, for paging
      limit: query.limit,
      offset: query.offset,
      items: rows.map((row) => ({
        id: row.item_id,
        name: row.name, // null -> the UI shows "Unknown item #id"
        quality: row.quality,
        price: toPrice(row),
      })),
    });
  });

  // GET /api/items/:id?house=  - current price, trend and order book
  app.get("/api/items/:id", (req, res) => {
    const { id: itemId } = parse(ItemParams, req.params);
    const query = parse(ItemQuery, req.query);
    const houseId = query.house ?? defaultHouseId;
    const latest = latestSnapshot.get(houseId);

    const row = oneItem.get({ itemId, snapshotId: latest?.id ?? -1 });
    if (!row) throw new HttpError(404, `Item ${itemId} has never been seen`);

    // null with too little history, or when not on sale.
    let trend = null;
    if (latest && row.min_price !== null) {
      const week = itemMins.all({ itemId, houseId, since: latest.taken_at - 7 * DAY_SECONDS });
      const dayStart = latest.taken_at - DAY_SECONDS;
      const evaluation = evaluateItem(
        row.min_price,
        week.map((p) => p.minPrice),
        week.filter((p) => p.takenAt > dayStart).map((p) => p.minPrice),
        loadSettings(db),
      );
      trend = evaluation && { ...evaluation, snapshots: week.length };
    }

    res.json({
      id: row.item_id,
      name: row.name,
      quality: row.quality,
      nameStatus: row.status, // 'ok', 'pending' (not looked up yet) or 'missing'
      kind: row.kind, // 'single' = sold one at a time: no order book
      house: houseId,
      takenAt: latest?.taken_at ?? null,
      price: toPrice(row),
      trend,
      levels: latest ? itemLevels.all(latest.id, itemId) : [],
    });
  });

  // GET /api/items/:id/history?house=&days=  - one point per snapshot, oldest first
  app.get("/api/items/:id/history", (req, res) => {
    const { id: itemId } = parse(ItemParams, req.params);
    const query = parse(HistoryQuery, req.query);
    const houseId = query.house ?? defaultHouseId;

    if (!itemExists.get(itemId)?.n) throw new HttpError(404, `Item ${itemId} has never been seen`);

    res.json({
      id: itemId,
      house: houseId,
      days: query.days,
      points: itemHistory.all({ itemId, houseId, since: now() - query.days * DAY_SECONDS }),
    });
  });

  // GET /api/items/:id/hours?house=  - price by hour of day, see hours.ts
  app.get("/api/items/:id/hours", (req, res) => {
    const { id: itemId } = parse(ItemParams, req.params);
    const houseId = parse(StatusQuery, req.query).house ?? defaultHouseId;
    if (!itemExists.get(itemId)?.n) throw new HttpError(404, `Item ${itemId} has never been seen`);
    res.json({ id: itemId, house: houseId, ...hourlyPattern(db, houseId, itemId) });
  });

  // GET /api/deals?house=&minProfit=&maxQty=&limit=  - see deals.ts
  app.get("/api/deals", (req, res) => {
    const query = parse(DealsQuery, req.query);
    const houseId = query.house ?? defaultHouseId;
    // Read per request, so a settings change applies at once.
    const settings = loadSettings(db);
    const minProfit = query.minProfit ?? settings.dealMinProfit;

    const result = findDeals({
      db,
      houseId,
      settings,
      minProfit,
      limit: query.limit,
      ...(query.maxQty === undefined ? {} : { maxQty: query.maxQty }),
    });

    res.json({
      house: houseId,
      minProfit,
      takenAt: result.takenAt,
      // Lets the UI explain an empty list while history is still building.
      history: {
        snapshots: result.snapshotsInWindow,
        needed: settings.dealMinSnapshots,
        ready: result.snapshotsInWindow >= settings.dealMinSnapshots,
        itemsJudged: result.itemsJudged,
      },
      deals: result.deals,
    });
  });

  // GET /api/favor?house=&target=  - see favor.ts
  app.get("/api/favor", (req, res) => {
    const query = parse(FavorQuery, req.query);
    const houseId = query.house ?? defaultHouseId;
    const data = loadFavorData(db, houseId);

    // Cheapest per favor first; unfillable crates last.
    const crates = priceCrates(data.crates, data.books).sort((a, b) => {
      if (!a.best || !b.best) return (a.best ? 0 : 1) - (b.best ? 0 : 1) || a.itemId - b.itemId;
      return a.best.copperPerFavor - b.best.copperPerFavor || a.itemId - b.itemId;
    });

    res.json({
      house: houseId,
      takenAt: data.takenAt,
      crates,
      plan: planFavor(data.crates, data.books, query.target),
      crateHours: groupHours(
        db,
        houseId,
        data.crates.map((crate) => crate.itemId),
      ),
    });
  });

  // GET /api/levelling?profession=&from=&to=&helperSkill=&house=  - see levelling.ts
  app.get("/api/levelling", (req, res) => {
    const query = parse(LevellingQuery, req.query);
    const houseId = query.house ?? defaultHouseId;
    const base: Profession = PROFESSIONS[query.profession];
    // Only bought plans can be skipped: the owner may not have them.
    const wanted = new Set((query.skip ?? "").split(",").map(Number));
    const skipped = base.recipes.filter((recipe) => recipe.plan && wanted.has(recipe.spellId));
    // A dropped plan nobody has listed in the stored history cannot be bought, so it is left out too.
    const plans = planPrices(
      db,
      houseId,
      base.recipes.filter((recipe) => recipe.plan).map((recipe) => recipe.name),
    );
    const unavailable = base.recipes.filter(
      (recipe) => recipe.plan && !skipped.includes(recipe) && plans.get(recipe.name)?.seen === false,
    );
    const out = new Set([...skipped, ...unavailable]);
    const kept = { ...base, recipes: base.recipes.filter((recipe) => !out.has(recipe)) };
    const profession = withHelper(kept, query.helperSkill);
    const { takenAt, market, sellPrices } = loadMarket(db, houseId, profession);
    const plan = planLevelling(profession, market, query.from, query.to, sellPrices);
    res.json({
      house: houseId,
      takenAt,
      profession: { id: profession.id, name: profession.name },
      helper: base.helper ? { id: base.helper.id, name: base.helper.name, skill: query.helperSkill } : null,
      professions: Object.values(PROFESSIONS).map((p) => ({ id: p.id, name: p.name })),
      skipped: skipped.map((recipe) => ({ spellId: recipe.spellId, name: recipe.name })),
      unavailable: unavailable.map((recipe) => ({ spellId: recipe.spellId, name: recipe.name })),
      ...plan,
      steps: plan.steps.map((step) => ({ ...step, planItem: plans.get(step.recipeName) ?? null })),
    });
  });

  // GET /api/resets?maxCost=&minRise=&limit=&house=  - see resets.ts
  app.get("/api/resets", (req, res) => {
    const query = parse(
      z.object({
        house: houseParam,
        maxCost: z.coerce.number().int().min(1).max(1_000_000_000).default(500_000),
        minRise: z.coerce.number().min(1.05).max(100).default(1.5),
        limit: z.coerce.number().int().min(1).max(200).default(50),
      }),
      req.query,
    );
    const houseId = query.house ?? defaultHouseId;
    const { ahCut } = loadSettings(db);
    res.json({
      house: houseId,
      ahCut,
      maxCost: query.maxCost,
      minRise: query.minRise,
      ...findResets({ db, houseId, ahCut, maxCost: query.maxCost, minRise: query.minRise, limit: query.limit }),
    });
  });

  // GET /api/record?house=  - see record.ts
  app.get("/api/record", (req, res) => {
    const query = parse(z.object({ house: houseParam }), req.query);
    const houseId = query.house ?? defaultHouseId;
    const { ahCut } = loadSettings(db);
    res.json({ house: houseId, ahCut, ...loadTrackRecord(db, houseId, ahCut) });
  });

  // GET /api/vendor?house=  - see vendor.ts
  app.get("/api/vendor", (req, res) => {
    const query = parse(z.object({ house: houseParam }), req.query);
    const houseId = query.house ?? defaultHouseId;
    res.json({ house: houseId, ...findVendorDeals(db, houseId) });
  });

  // GET /api/crafts?count=&house=  - see crafts.ts
  app.get("/api/crafts", (req, res) => {
    const query = parse(
      z.object({ house: houseParam, count: z.coerce.number().int().min(1).max(1000).optional() }),
      req.query,
    );
    const houseId = query.house ?? defaultHouseId;
    const { ahCut } = loadSettings(db);
    res.json({
      house: houseId,
      ahCut,
      count: query.count ?? null,
      professions: CRAFT_PROFESSIONS.map((p) => ({ id: p.id, name: p.name })),
      ...findCrafts(db, houseId, CRAFT_PROFESSIONS, ahCut, query.count),
    });
  });

  // --- Watchlist ---
  // Requiring a JSON content type blocks cross-site requests (CSRF): browsers
  // won't send it, or a DELETE, across sites without CORS permission.
  const jsonBody = express.json({ limit: "10kb" });
  const requireJson = (req: Request, _res: Response, next: NextFunction) => {
    if (!req.is("application/json")) return next(new HttpError(415, "Send the request body as JSON"));
    next();
  };

  // GET /api/watchlist?house=  - rules, current prices and past alerts
  app.get("/api/watchlist", (req, res) => {
    const query = parse(WatchlistQuery, req.query);
    const houseId = query.house ?? defaultHouseId;
    res.json({
      house: houseId,
      takenAt: latestSnapshot.get(houseId)?.taken_at ?? null,
      discordConfigured: options.discordConfigured ?? false,
      watches: listWatches(db, houseId),
      alerts: listAlerts(db, houseId),
      tabRules: listTabRules(db, houseId),
      tabAlerts: listTabAlerts(db, houseId),
    });
  });

  // GET /api/profile  - the character's professions and skills, see profile.ts
  app.get("/api/profile", (_req, res) => {
    res.json({ professions: loadProfile(db) });
  });

  // POST /api/profile { skills: { blacksmithing: 150, mining: 200 } }  - replaces the profile
  app.post("/api/profile", requireJson, jsonBody, (req, res) => {
    const body = parse(
      z.object({
        skills: z.partialRecord(z.enum(PROFILE_IDS as [string, ...string[]]), z.number().int().min(1).max(MAX_SKILL)),
      }),
      req.body,
    );
    saveProfile(db, body.skills as Record<string, number>);
    res.status(201).json({ professions: loadProfile(db) });
  });

  // POST /api/tab-alerts { kind, minProfit }  - turn a tab's alerts on, or change the amount
  app.post("/api/tab-alerts", requireJson, jsonBody, (req, res) => {
    const body = parse(
      z.object({
        house: houseParam,
        kind: z.enum(TAB_KINDS),
        minProfit: z.number().int().min(0).max(1_000_000_000),
      }),
      req.body,
    );
    saveTabRule(db, body.house ?? defaultHouseId, { kind: body.kind, minProfit: body.minProfit });
    res.status(201).json({ kind: body.kind, minProfit: body.minProfit });
  });

  // DELETE /api/tab-alerts/:kind  - turn a tab's alerts off; past alerts are kept
  app.delete("/api/tab-alerts/:kind", (req, res) => {
    const { kind } = parse(z.object({ kind: z.enum(TAB_KINDS) }), req.params);
    if (!deleteTabRule(db, defaultHouseId, kind)) throw new HttpError(404, `Alerts are not on for ${kind}`);
    res.status(204).end();
  });

  // POST /api/watchlist { itemId, direction, threshold }  - add or update a rule
  app.post("/api/watchlist", requireJson, jsonBody, (req, res) => {
    const body = parse(WatchBody, req.body);
    const watch = saveWatch({
      db,
      houseId: body.house ?? defaultHouseId,
      itemId: body.itemId,
      direction: body.direction,
      threshold: body.threshold,
      now,
    });
    if (!watch) throw new HttpError(404, `Item ${body.itemId} has never been seen`);
    res.status(201).json(watch);
  });

  // DELETE /api/watchlist/:id  - past alerts are kept
  app.delete("/api/watchlist/:id", (req, res) => {
    const { id } = parse(ItemParams, req.params);
    if (!deleteWatch(db, id)) throw new HttpError(404, `No watchlist rule ${id}`);
    res.status(204).end(); // 204 = done, nothing to send back
  });

  // GET /api/nodes?house=  - what each node type drops and is worth, see nodes.ts
  app.get("/api/nodes", (req, res) => {
    const query = parse(z.object({ house: houseParam }), req.query);
    const houseId = query.house ?? defaultHouseId;
    const { ahCut } = loadSettings(db);
    const looted = lootTotals(db);
    const crafts = craftsUsing(db, houseId, ahCut, new Set(looted.map((item) => item.itemId)));
    const selling = sellAdvice(db, houseId, ahCut, looted, crafts);
    res.json({ house: houseId, ahCut, ...nodeStats(db, houseId, ahCut), selling });
  });

  // POST /api/nodes { savedVariables }  - the text of NodeLog.lua from WoW's SavedVariables folder
  app.post("/api/nodes", requireJson, express.json({ limit: "16mb" }), (req, res) => {
    const body = parse(z.object({ savedVariables: z.string().min(1) }), req.body);
    try {
      res.status(201).json(importNodeLog(db, body.savedVariables));
    } catch (error) {
      if (error instanceof NodeLogFormatError) throw new HttpError(400, error.message);
      throw error;
    }
  });

  // GET /api/settings  - the deals rule's current numbers
  app.get("/api/settings", (_req, res) => {
    res.json(loadSettings(db));
  });

  // Unknown /api paths get a JSON 404, not Express's HTML page.
  app.use("/api", (_req, _res, next) => next(new HttpError(404, "No such endpoint")));

  // Static files, then index.html for every other path (the React app routes them).
  const { webDir } = options;
  if (webDir) {
    app.use(express.static(webDir));
    app.use((req, res, next) => {
      if (req.method !== "GET") return next();
      res.sendFile("index.html", { root: webDir });
    });
  }

  // Error handler: HttpErrors keep their status; anything else is a logged 500.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    // express.json() errors (bad or oversized body) carry their own 4xx status.
    const status = (err as { status?: unknown } | null)?.status;
    if (typeof status === "number" && status >= 400 && status < 500) {
      res.status(status).json({ error: "The request body could not be read" });
      return;
    }
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  });

  return app;
}
