// Data model phase 1, step 7d: a module owns the types defined in its registry namespace (mod-pdm owns pdm_part, drawing).
// When the customer's licence for the module is switched off, that customer's records of those types are READ-ONLY:
// they can be read, listed and linked to from core records, but not created, changed, moved through their lifecycle,
// deleted or newly linked. Nothing is deleted; switching the module back on restores editing. Other customers are
// unaffected: the switch is per customer.
import { queryOneAsync } from "../../db-async.js";
import { isModuleLicensed } from "../registry/index.ts";

type Db = any;

export class ModuleReadOnly extends Error {
  code = "MODULE_READ_ONLY";
  module: string;
  constructor(module: string, what: string) {
    super(`${what} is read-only: module ${module} is switched off for this customer`);
    this.name = "ModuleReadOnly";
    this.module = module;
  }
}

/** The module namespace that defines a type, or null for core, template and customer types. */
export async function moduleOfType(db: Db, typeKey: string): Promise<string | null> {
  const row = await queryOneAsync(
    db,
    `SELECT d.namespace_key FROM registry_definitions d JOIN registry_namespaces n ON n.key = d.namespace_key
      WHERE d.kind = 'type' AND d.key = $1 AND d.stage = 'live' AND n.kind = 'module' AND d.tenant_id IS NULL`,
    [typeKey]
  );
  return row?.namespace_key ?? null;
}

export async function assertTypeWritable(db: Db, tenantId: number, typeKey: string, what = `type ${typeKey}`): Promise<void> {
  const module = await moduleOfType(db, typeKey);
  if (module && !(await isModuleLicensed(db, tenantId, module))) throw new ModuleReadOnly(module, what);
}

/**
 * For the old PDM tables, which predate the licence switch: the module is read-only only when the customer has a licence
 * row that is switched off. A customer with no row keeps the old behaviour (PDM included).
 */
export async function isExplicitlyOff(db: Db, tenantId: number, moduleKey: string): Promise<boolean> {
  const row = await queryOneAsync(db, "SELECT enabled FROM registry_licences WHERE tenant_id = $1 AND module_key = $2", [tenantId, moduleKey]);
  return Boolean(row) && !row.enabled;
}

/** Express gate: writes (not GET/HEAD/OPTIONS) are refused for a customer whose module is switched off; reads stay open. */
export function readOnlyWhenOff(db: Db, moduleKey: string) {
  return async (req: any, res: any, next: any) => {
    try {
      if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
      const tenantId = Number(req.tenantId);
      if (Number.isFinite(tenantId) && (await isExplicitlyOff(db, tenantId, moduleKey))) {
        return res.status(403).json({ error: `Module '${moduleKey}' is switched off for this customer: its data is read-only`, code: "MODULE_READ_ONLY", module: moduleKey });
      }
      return next();
    } catch (err) {
      return next(err);
    }
  };
}
