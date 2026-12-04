// REST router for custom properties, mounted at /api/v1/properties.
// Defining properties is metadata administration (iam.metadata); reading or writing a record's values is checked
// against the record itself inside the service, so a user cannot reach properties of a record they cannot open.
import * as Properties from "./index.js";
import { createScopedGuard } from "../access-control/guard.js";

export function createPropertiesRouter({ express, db, authAsync, wrap }) {
  const router = express.Router();
  const tenantOf = (req) => req.tenantId ?? null;
  // The customer administrator holds this at the customer root (not globally), so ask "does the caller hold it anywhere in their customer?".
  const scoped = createScopedGuard(db);
  const canMeta = (action) => scoped("iam.metadata", null, action);

  router.get("/kinds", authAsync, wrap((_req, res) => res.json({ items: Properties.kinds(), data_types: Properties.DATA_TYPES })));

  // Definitions: everyone who can use records sees the field list of a kind; administrators change it.
  router.get(
    "/definitions",
    authAsync,
    wrap(async (req, res) => res.json({ items: await Properties.listDefinitionsAsync(db, tenantOf(req), String(req.query.kind || ""), { includeInactive: req.query.all === "1" }) }))
  );
  router.post("/definitions", authAsync, canMeta("create"), wrap(async (req, res) => res.status(201).json(await Properties.createDefinitionAsync(db, tenantOf(req), req.actor, req.body || {}, req.ip))));
  router.put("/definitions/:id", authAsync, canMeta("update"), wrap(async (req, res) => res.json(await Properties.updateDefinitionAsync(db, tenantOf(req), req.actor, req.params.id, req.body || {}, req.ip))));

  // Values of the list-column properties for many records.
  router.post("/:kind/columns", authAsync, wrap(async (req, res) => res.json(await Properties.listColumnValuesAsync(db, tenantOf(req), req.params.kind, req.body?.ids, req.body?.codes))));

  router.get("/:kind/:ref", authAsync, wrap(async (req, res) => res.json(await Properties.getValuesAsync(db, tenantOf(req), req.params.kind, req.params.ref))));
  router.put("/:kind/:ref", authAsync, wrap(async (req, res) => res.json(await Properties.setValuesAsync(db, tenantOf(req), req.actor, req.params.kind, req.params.ref, req.body?.values || {}, req.ip))));

  return router;
}
