// REST router for the registry's size classes and per-customer index limits (data model phase 1, step 9 follow-up). Mounted at
// /api/registry-limits and /api/v1/registry-limits. For PLATFORM administrators only (resource iam.registry.limits, granted to no
// customer role): a customer must not raise its own limit. The classes and their numbers are data in registry_size_classes.
import * as registry from "./index.ts";
import { queryOneAsync } from "../../db-async.js";
import { writeAuditAsync } from "../audit.js";
import { HttpError } from "../../validation.js";

const RESOURCE = "iam.registry.limits";

const STATUS = { NO_SUCH_CLASS: 404, NO_NAMESPACE: 409, CLASS_IN_USE: 409, DEFAULT_NEEDED: 409, NO_DEFAULT_CLASS: 409 };

export function createRegistryLimitsRouter({ express, db, authAsync, canAsync, wrap }) {
  const router = express.Router();
  const read = [authAsync, canAsync(RESOURCE, "read")];
  const write = (action) => [authAsync, canAsync(RESOURCE, action)];
  const by = (req) => req.actor?.username || req.actor?.email || String(req.actor?.id ?? "");
  const guarded = (fn) =>
    wrap(async (req, res) => {
      try {
        await fn(req, res);
      } catch (err) {
        if (err?.name === "LimitsError") throw new HttpError(STATUS[err.code] ?? 400, err.message, { code: err.code });
        throw err;
      }
    });
  const audit = (req, action, id, details) => writeAuditAsync(db, { actor: req.actor, action, resourceType: "registry_size_class", resourceId: String(id), details, ip: req.ip });
  const tenantOf = async (req) => {
    const id = Number(req.params.tenantId);
    const row = Number.isInteger(id) ? await queryOneAsync(db, "SELECT id, name, code FROM organizations WHERE id = $1 AND kind = 'tenant'", [id]) : null;
    if (!row) throw new HttpError(404, "No such customer");
    return row;
  };
  const tenantView = async (row) => ({ tenant: { id: Number(row.id), name: row.name, code: row.code }, ...(await registry.tenantSetting(db, Number(row.id)).catch(() => null)), index_limit: await registry.indexLimit(db, Number(row.id)), has_registry: Boolean(await queryOneAsync(db, "SELECT 1 AS x FROM registry_tenant_state WHERE tenant_id = $1", [Number(row.id)])) });

  router.get("/classes", ...read, guarded(async (_req, res) => res.json({ items: await registry.listSizeClasses(db) })));

  router.put("/classes/:key", ...write("update"), guarded(async (req, res) => {
    const b = req.body || {};
    const saved = await registry.saveSizeClass(db, { class_key: req.params.key, name: b.name, expression_index_limit: b.expression_index_limit, sort_order: b.sort_order, is_default: b.is_default }, by(req));
    await audit(req, "registry.size_class.save", saved.class_key, saved);
    res.json({ items: await registry.listSizeClasses(db) });
  }));

  router.delete("/classes/:key", ...write("delete"), guarded(async (req, res) => {
    await registry.deleteSizeClass(db, req.params.key);
    await audit(req, "registry.size_class.delete", req.params.key, {});
    res.json({ items: await registry.listSizeClasses(db) });
  }));

  router.get("/tenants/:tenantId", ...read, guarded(async (req, res) => res.json(await tenantView(await tenantOf(req)))));

  router.put("/tenants/:tenantId", ...write("update"), guarded(async (req, res) => {
    const row = await tenantOf(req);
    const b = req.body || {};
    const own = b.expression_index_limit === "" || b.expression_index_limit === undefined ? null : Number(b.expression_index_limit);
    await registry.setTenantLimits(db, Number(row.id), b.size_class || null, own);
    await audit(req, "registry.tenant_limits.update", row.id, { tenant: row.code, size_class: b.size_class || null, expression_index_limit: own });
    res.json(await tenantView(row));
  }));

  return router;
}
