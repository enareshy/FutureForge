// REST router for the customer registry admin screen (data model phase 1, step 8). Mounted at /api/registry and
// /api/v1/registry. Every route works on the SIGNED-IN customer's registry: the tenant comes from the session, never
// from the request. Changes follow the registry's own rules: sandbox -> validate -> publish (n+1), rollback restores the
// version the current one replaced. Core, module and template definitions cannot be changed through here.
import * as registry from "./index.ts";
import { HttpError } from "../../validation.js";

const RESOURCE = "iam.registry.definitions";

const STATUS = {
  NO_SANDBOX: 409,
  SANDBOX_OPEN: 409,
  NOTHING_TO_ROLL_BACK: 409,
  INVALID_DRAFT: 422,
  CORE_DEFINITION_PROTECTED: 403,
  NO_NAMESPACE: 409,
  UNKNOWN_MODULE: 404,
};

export function createRegistryRouter({ express, db, authAsync, canAsync, wrap }) {
  const router = express.Router();
  const read = [authAsync, canAsync(RESOURCE, "read")];
  const write = (action) => [authAsync, canAsync(RESOURCE, action)];
  const tenantOf = (req) => Number(req.tenantId);
  const by = (req) => req.actor?.username || req.actor?.email || String(req.actor?.id ?? "");

  // Registry errors become 4xx with the problems list, so the screen can show what to fix.
  const guarded = (fn) =>
    wrap(async (req, res) => {
      try {
        await fn(req, res);
      } catch (err) {
        if (err?.name === "RegistryError") throw new HttpError(STATUS[err.code] ?? 400, err.message, { code: err.code, problems: err.problems ?? [] });
        throw err;
      }
    });

  router.get("/overview", ...read, guarded(async (req, res) => res.json(await registry.overview(db, tenantOf(req)))));

  router.get("/definitions", ...read, guarded(async (req, res) => {
    const stage = req.query.stage === "live" || req.query.stage === "draft" ? req.query.stage : undefined;
    res.json({ items: await registry.listOwnDefinitions(db, tenantOf(req), stage) });
  }));

  router.get("/types", ...read, guarded(async (req, res) => res.json({ items: await registry.listEffectiveTypes(db, tenantOf(req)) })));

  router.post("/namespace", ...write("create"), guarded(async (req, res) => {
    const tenantId = tenantOf(req);
    const key = String(req.body?.key || `customer-${tenantId}`);
    if (!/^[a-z][a-z0-9-]*$/.test(key)) throw new HttpError(400, "namespace key must be lower-case letters, digits and dashes");
    await registry.ensureCustomerNamespace(db, tenantId, key, String(req.body?.name || key));
    res.status(201).json(await registry.overview(db, tenantId));
  }));

  router.post("/sandbox", ...write("create"), guarded(async (req, res) => {
    await registry.openSandbox(db, tenantOf(req));
    res.status(201).json(await registry.overview(db, tenantOf(req)));
  }));

  router.delete("/sandbox", ...write("delete"), guarded(async (req, res) => {
    await registry.discardSandbox(db, tenantOf(req));
    res.json(await registry.overview(db, tenantOf(req)));
  }));

  router.put("/definitions/:kind/:key", ...write("update"), guarded(async (req, res) => {
    const b = req.body || {};
    await registry.saveDefinition(db, tenantOf(req), { kind: req.params.kind, key: req.params.key, parent_key: b.parent_key ?? null, name: String(b.name ?? ""), body: b.body ?? {} });
    res.json({ items: await registry.listOwnDefinitions(db, tenantOf(req), "draft") });
  }));

  router.delete("/definitions/:kind/:key", ...write("delete"), guarded(async (req, res) => {
    await registry.removeDefinition(db, tenantOf(req), req.params.kind, req.params.key);
    res.json({ items: await registry.listOwnDefinitions(db, tenantOf(req), "draft") });
  }));

  router.post("/validate", ...write("update"), guarded(async (req, res) => {
    const problems = await registry.validateSandbox(db, tenantOf(req));
    // warnings never make the draft invalid: they say what is allowed but worth a second look (for example too many heavy fields)
    res.json({ ok: problems.length === 0, problems, warnings: await registry.sandboxWarnings(db, tenantOf(req)) });
  }));

  router.post("/publish", ...write("update"), guarded(async (req, res) => {
    const version = await registry.publish(db, tenantOf(req), { by: by(req), notes: String(req.body?.notes ?? "") });
    const overview = await registry.overview(db, tenantOf(req));
    res.json({ version, warnings: overview.versions.find((v) => v.version === version)?.warnings ?? [], ...overview });
  }));

  router.post("/rollback", ...write("update"), guarded(async (req, res) => {
    const version = await registry.rollback(db, tenantOf(req));
    res.json({ version, ...(await registry.overview(db, tenantOf(req))) });
  }));

  return router;
}
