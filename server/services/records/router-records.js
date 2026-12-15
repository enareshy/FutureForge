// Read-only REST router for records (data model phase 1, step 9): the item screen, searches, where-used and the BOM lines of one
// record. Mounted at /api/records and /api/v1/records. The tenant is always the signed-in customer's; another customer's number is
// simply not found. Writes stay in the services until a later step names an API for them.
import * as registry from "../registry/index.ts";
import { itemScreen, searchRecords, SEARCH_MODES, SearchError } from "./search.ts";
import { whereUsedTree } from "./where-used.ts";
import { findByNumber, bomLines } from "./index.ts";
import { HttpError } from "../../validation.js";

const RESOURCE = "iam.records.items";

export function createRecordsRouter({ express, db, authAsync, canAsync, wrap }) {
  const router = express.Router();
  const read = [authAsync, canAsync(RESOURCE, "read")];
  const tenantOf = (req) => Number(req.tenantId);
  const notFound = (number) => new HttpError(404, `No record ${number}`);

  router.get("/search", ...read, wrap(async (req, res) => {
    const mode = String(req.query.mode || "number");
    if (!SEARCH_MODES.includes(mode)) throw new HttpError(400, `mode must be one of ${SEARCH_MODES.join(", ")}`);
    const tenant = tenantOf(req);
    const key = req.query.key ? String(req.query.key) : undefined;
    if (mode === "ext" && !(key && (await registry.getDefinition(db, tenant, "attribute", key)))) throw new HttpError(400, "ext search needs the key of a defined field");
    try {
      res.json({ items: await searchRecords(db, tenant, mode, { q: req.query.q ? String(req.query.q) : "", type_key: req.query.type ? String(req.query.type) : undefined, key, limit: Number(req.query.limit) || undefined }) });
    } catch (err) {
      if (err instanceof SearchError) throw new HttpError(400, err.message);
      throw err;
    }
  }));

  router.get("/:number", ...read, wrap(async (req, res) => {
    const screen = await itemScreen(db, tenantOf(req), req.params.number);
    if (!screen) throw notFound(req.params.number);
    res.json(screen);
  }));

  router.get("/:number/where-used", ...read, wrap(async (req, res) => {
    const depth = Math.min(Math.max(Number(req.query.depth) || 5, 1), 20);
    const lines = await whereUsedTree(db, tenantOf(req), req.params.number, { maxDepth: depth });
    res.json({ object: req.params.number, depth, total: lines.length, lines });
  }));

  router.get("/:number/bom", ...read, wrap(async (req, res) => {
    const rec = await findByNumber(db, tenantOf(req), req.params.number);
    if (!rec) throw notFound(req.params.number);
    const lines = await bomLines(db, tenantOf(req), rec.id);
    res.json({ number: rec.number, total: lines.length, lines });
  }));

  return router;
}
