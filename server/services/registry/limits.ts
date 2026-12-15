// Limits and warnings of the registry (data model phase 1, step 9 follow-up). See docs/REGISTRY.md.
//
// An attribute flagged `heavy` is a candidate for an expression index on `records.ext`. Every such index slows every write of that
// customer's records, so the number is limited per customer. The limit is DATA: each size class carries its number in the table
// registry_size_classes (edited by an operator in Super Admin), and an operator may give one customer its own number (its plan).
// Nothing here fixes a class name or a number. Going over is a WARNING, shown on validate and publish and recorded with the
// version; it never stops a publish. Only TypeScript syntax Node can strip; see server/migrations/runner.ts.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";

type Db = any;

export interface SizeClass {
  class_key: string;
  name: string;
  expression_index_limit: number;
  sort_order: number;
  is_default: boolean;
}

export interface IndexLimit {
  size_class: string;
  size_class_name: string;
  limit: number;
  source: "size_class" | "plan";
}

export interface RegistryWarning {
  code: string;
  kind: string;
  key: string;
  message: string;
}

export class LimitsError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "LimitsError";
    this.code = code;
  }
}

const KEY = /^[A-Za-z][A-Za-z0-9_-]{0,15}$/;

const toClass = (r: any): SizeClass => ({ class_key: r.class_key, name: r.name, expression_index_limit: Number(r.expression_index_limit), sort_order: Number(r.sort_order), is_default: Boolean(r.is_default) });

/** The limit in force: the operator's own number for the customer if set, else its class's number. */
export function effectiveIndexLimit(cls: SizeClass, own: number | null | undefined): IndexLimit {
  const base = { size_class: cls.class_key, size_class_name: cls.name };
  if (own !== null && own !== undefined) return { ...base, limit: own, source: "plan" };
  return { ...base, limit: cls.expression_index_limit, source: "size_class" };
}

/** Warn when a customer flags more attributes `heavy` than its limit; one warning, naming every flagged key. */
export function indexLimitWarnings(heavyKeys: string[], limit: IndexLimit): RegistryWarning[] {
  if (heavyKeys.length <= limit.limit) return [];
  const keys = [...heavyKeys].sort();
  const why = limit.source === "plan" ? "this customer's plan" : `size class ${limit.size_class}`;
  return [
    {
      code: "INDEX_LIMIT_EXCEEDED",
      kind: "attribute",
      key: keys.join(", "),
      message: `${keys.length} fields are flagged heavy (candidates for an expression index) but the limit is ${limit.limit} (${why}); only ${limit.limit} will get an index, and the rest are searched without one. Remove the flag from fields that are not searched often, or ask the operator to raise the limit.`,
    },
  ];
}

// ---------------------------------------------------------------------------------------------------------------
// The classes (platform level, edited by an operator)
// ---------------------------------------------------------------------------------------------------------------

export async function listSizeClasses(db: Db): Promise<Array<SizeClass & { customers: number }>> {
  const rows = await queryAllAsync(
    db,
    `SELECT c.*, (SELECT count(*) FROM registry_tenant_state s WHERE s.size_class = c.class_key OR (c.is_default AND s.size_class IS NULL)) AS customers
       FROM registry_size_classes c ORDER BY c.sort_order, c.class_key`
  );
  return rows.map((r: any) => ({ ...toClass(r), customers: Number(r.customers) }));
}

export async function defaultSizeClass(db: Db): Promise<SizeClass> {
  const row = await queryOneAsync(db, "SELECT * FROM registry_size_classes WHERE is_default");
  if (!row) throw new LimitsError("NO_DEFAULT_CLASS", "no size class is marked as the default; mark one in Super Admin");
  return toClass(row);
}

/** Create or change a class. Marking one as the default makes it the only default. */
export async function saveSizeClass(db: Db, input: { class_key: string; name: string; expression_index_limit: number; sort_order?: number; is_default?: boolean }, by = ""): Promise<SizeClass> {
  const key = String(input.class_key ?? "");
  if (!KEY.test(key)) throw new LimitsError("BAD_CLASS_KEY", "the class key starts with a letter and holds letters, digits, - or _ (up to 16 characters)");
  const name = String(input.name ?? "").trim();
  if (!name) throw new LimitsError("BAD_CLASS_NAME", "the class needs a name");
  const limit = Number(input.expression_index_limit);
  if (!Number.isInteger(limit) || limit < 0) throw new LimitsError("BAD_LIMIT", "the index limit must be a whole number, 0 or more");
  return transactionAsync(db, async () => {
    const current = await queryOneAsync(db, "SELECT * FROM registry_size_classes WHERE class_key = $1 FOR UPDATE", [key]);
    const makeDefault = input.is_default === undefined ? Boolean(current?.is_default) : Boolean(input.is_default);
    if (current?.is_default && !makeDefault) throw new LimitsError("DEFAULT_NEEDED", "this is the default class; mark another class as the default instead");
    if (makeDefault) await runAsync(db, "UPDATE registry_size_classes SET is_default = false WHERE is_default AND class_key <> $1", [key]);
    const order = input.sort_order === undefined ? Number(current?.sort_order ?? 0) : Number(input.sort_order);
    await runAsync(
      db,
      `INSERT INTO registry_size_classes (class_key, name, expression_index_limit, sort_order, is_default, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (class_key) DO UPDATE SET name = excluded.name, expression_index_limit = excluded.expression_index_limit,
         sort_order = excluded.sort_order, is_default = excluded.is_default, updated_by = excluded.updated_by, updated_at = now()`,
      [key, name, limit, order, makeDefault, by]
    );
    return toClass(await queryOneAsync(db, "SELECT * FROM registry_size_classes WHERE class_key = $1", [key]));
  });
}

/** Remove a class nobody uses. The default class cannot be removed, nor one a customer is on. */
export async function deleteSizeClass(db: Db, key: string): Promise<void> {
  await transactionAsync(db, async () => {
    const row = await queryOneAsync(db, "SELECT * FROM registry_size_classes WHERE class_key = $1 FOR UPDATE", [key]);
    if (!row) throw new LimitsError("NO_SUCH_CLASS", `there is no size class ${key}`);
    if (row.is_default) throw new LimitsError("DEFAULT_NEEDED", "this is the default class; mark another class as the default first");
    const used = Number((await queryOneAsync(db, "SELECT count(*) AS n FROM registry_tenant_state WHERE size_class = $1", [key])).n);
    if (used) throw new LimitsError("CLASS_IN_USE", `${used} customer(s) are in size class ${key}; move them to another class first`);
    await runAsync(db, "DELETE FROM registry_size_classes WHERE class_key = $1", [key]);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// One customer
// ---------------------------------------------------------------------------------------------------------------

/** What is set for one customer: its class (null = the default class) and its own limit (null = none). */
export async function tenantSetting(db: Db, tenantId: number): Promise<{ size_class: string | null; expression_index_limit: number | null }> {
  const row = await queryOneAsync(db, "SELECT size_class, expression_index_limit FROM registry_tenant_state WHERE tenant_id = $1", [tenantId]);
  if (!row) throw new LimitsError("NO_NAMESPACE", "this customer has no registry namespace yet");
  return { size_class: row.size_class ?? null, expression_index_limit: row.expression_index_limit === null || row.expression_index_limit === undefined ? null : Number(row.expression_index_limit) };
}

/** The limit in force for a customer. A customer without a registry namespace yet gets the default class's limit. */
export async function indexLimit(db: Db, tenantId: number): Promise<IndexLimit> {
  const row = await queryOneAsync(db, "SELECT size_class, expression_index_limit FROM registry_tenant_state WHERE tenant_id = $1", [tenantId]);
  const cls = row?.size_class
    ? toClass(await queryOneAsync(db, "SELECT * FROM registry_size_classes WHERE class_key = $1", [row.size_class]))
    : await defaultSizeClass(db);
  const own = row?.expression_index_limit;
  return effectiveIndexLimit(cls, own === null || own === undefined ? null : Number(own));
}

/**
 * Operator setting for one customer: its class (null = the default class) and, optionally, its own limit (null = the class's).
 * Not for customer admins.
 */
export async function setTenantLimits(db: Db, tenantId: number, sizeClass: string | null, ownLimit: number | null = null): Promise<IndexLimit> {
  if (ownLimit !== null && (!Number.isInteger(ownLimit) || ownLimit < 0)) throw new LimitsError("BAD_LIMIT", "the index limit must be a whole number, 0 or more");
  if (sizeClass !== null && !(await queryOneAsync(db, "SELECT 1 AS x FROM registry_size_classes WHERE class_key = $1", [sizeClass]))) {
    throw new LimitsError("NO_SUCH_CLASS", `there is no size class ${sizeClass}`);
  }
  const res = await runAsync(db, "UPDATE registry_tenant_state SET size_class = $2, expression_index_limit = $3, updated_at = now() WHERE tenant_id = $1", [tenantId, sizeClass, ownLimit]);
  if (!res || (res.changes ?? 0) === 0) throw new LimitsError("NO_NAMESPACE", "this customer has no registry namespace yet");
  return indexLimit(db, tenantId);
}
