// Meta-model registry service (data model phase 1, step 5). See docs/REGISTRY.md.
//
//   sandbox draft  ->  publish (numbered version n+1)  ->  rollback (version n restored exactly)
//
// Core logic reads status CATEGORIES (stateCategory), never a customer's status names.
// Only TypeScript syntax Node can strip; see server/migrations/runner.ts.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { validateDefinition, STATUS_CATEGORIES } from "./validate.ts";
import type { Definition, Resolved, Resolver, Problem } from "./validate.ts";
import { effectiveIndexLimit, indexLimitWarnings, isSizeClass, SIZE_CLASSES } from "./limits.ts";
import type { IndexLimit, RegistryWarning, SizeClass } from "./limits.ts";

export { STATUS_CATEGORIES } from "./validate.ts";
export type { Definition, Problem } from "./validate.ts";
export { SIZE_CLASSES, DEFAULT_INDEX_LIMITS } from "./limits.ts";
export type { IndexLimit, RegistryWarning, SizeClass } from "./limits.ts";

export class RegistryError extends Error {
  code: string;
  problems: Problem[];
  constructor(code: string, message: string, problems: Problem[] = []) {
    super(message);
    this.name = "RegistryError";
    this.code = code;
    this.problems = problems;
  }
}

type Db = any;
type Stage = "live" | "draft";

const parse = (v: unknown): any => (typeof v === "string" ? JSON.parse(v) : v);

interface Row extends Resolved {
  id: number;
  stage: string;
}

function toRow(r: any): Row {
  return {
    id: Number(r.id),
    namespace_key: r.namespace_key,
    namespace_kind: r.namespace_kind,
    kind: r.kind,
    key: r.key,
    parent_key: r.parent_key,
    name: r.name,
    body: parse(r.body),
    stage: r.stage,
  };
}

/** Definitions a customer works with: core, module and template (always live) plus its own at the given stage. */
async function visible(db: Db, tenantId: number, stage: Stage): Promise<Row[]> {
  const rows = await queryAllAsync(
    db,
    `SELECT d.id, d.namespace_key, n.kind AS namespace_kind, d.kind, d.key, d.parent_key, d.name, d.body, d.stage
       FROM registry_definitions d JOIN registry_namespaces n ON n.key = d.namespace_key
      WHERE (d.tenant_id IS NULL AND d.stage = 'live') OR (d.tenant_id = $1 AND d.stage = $2)
      ORDER BY d.kind, d.key`,
    [tenantId, stage]
  );
  return rows.map(toRow);
}

function resolverOf(rows: Row[], tenantId: number): Resolver {
  const own = new Map<string, Row>();
  const shared = new Map<string, Row>();
  for (const r of rows) (r.namespace_kind === "customer" ? own : shared).set(`${r.kind}\t${r.key}`, r);
  void tenantId;
  return (kind, key) => own.get(`${kind}\t${key}`) ?? shared.get(`${kind}\t${key}`);
}

// ---------------------------------------------------------------------------------------------------------------
// Namespaces and licences
// ---------------------------------------------------------------------------------------------------------------

/** The customer's own namespace; created on first use. */
export async function ensureCustomerNamespace(db: Db, tenantId: number, key: string, name: string): Promise<string> {
  const existing = await queryOneAsync(db, "SELECT key FROM registry_namespaces WHERE tenant_id = $1", [tenantId]);
  if (existing) return existing.key;
  await runAsync(db, "INSERT INTO registry_namespaces (key, kind, tenant_id, name) VALUES ($1, 'customer', $2, $3)", [key, tenantId, name]);
  await runAsync(db, "INSERT INTO registry_tenant_state (tenant_id) VALUES ($1) ON CONFLICT DO NOTHING", [tenantId]);
  return key;
}

export async function setLicence(db: Db, tenantId: number, moduleKey: string, enabled: boolean, by = ""): Promise<void> {
  const ns = await queryOneAsync(db, "SELECT kind FROM registry_namespaces WHERE key = $1", [moduleKey]);
  if (!ns || ns.kind !== "module") throw new RegistryError("UNKNOWN_MODULE", `${moduleKey} is not a module`);
  await runAsync(
    db,
    `INSERT INTO registry_licences (tenant_id, module_key, enabled, updated_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (tenant_id, module_key) DO UPDATE SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [tenantId, moduleKey, enabled, by]
  );
}

/** A module is licensed only when the customer has a licence row that is switched on. */
export async function isModuleLicensed(db: Db, tenantId: number, moduleKey: string): Promise<boolean> {
  const row = await queryOneAsync(db, "SELECT enabled FROM registry_licences WHERE tenant_id = $1 AND module_key = $2", [tenantId, moduleKey]);
  return Boolean(row?.enabled);
}

async function licensedModules(db: Db, tenantId: number): Promise<Set<string>> {
  const rows = await queryAllAsync(db, "SELECT module_key FROM registry_licences WHERE tenant_id = $1 AND enabled", [tenantId]);
  return new Set(rows.map((r: any) => r.module_key));
}

// ---------------------------------------------------------------------------------------------------------------
// Sandbox draft
// ---------------------------------------------------------------------------------------------------------------

async function stateOf(db: Db, tenantId: number, lock = false) {
  const row = await queryOneAsync(db, `SELECT current_version, sandbox_open FROM registry_tenant_state WHERE tenant_id = $1${lock ? " FOR UPDATE" : ""}`, [tenantId]);
  if (!row) throw new RegistryError("NO_NAMESPACE", "this customer has no registry namespace yet");
  return { current: Number(row.current_version), sandboxOpen: Boolean(row.sandbox_open) };
}

async function namespaceOf(db: Db, tenantId: number): Promise<string> {
  return (await queryOneAsync(db, "SELECT key FROM registry_namespaces WHERE tenant_id = $1", [tenantId])).key;
}

/** Start a sandbox: a draft copy of the customer's live definitions. Nothing live changes until publish. */
export async function openSandbox(db: Db, tenantId: number): Promise<void> {
  await transactionAsync(db, async () => {
    const state = await stateOf(db, tenantId, true);
    if (state.sandboxOpen) return;
    await runAsync(
      db,
      `INSERT INTO registry_definitions (tenant_id, namespace_key, kind, key, parent_key, name, body, stage)
       SELECT tenant_id, namespace_key, kind, key, parent_key, name, body, 'draft' FROM registry_definitions WHERE tenant_id = $1 AND stage = 'live'`,
      [tenantId]
    );
    await runAsync(db, "UPDATE registry_tenant_state SET sandbox_open = true, updated_at = now() WHERE tenant_id = $1", [tenantId]);
  });
}

export async function discardSandbox(db: Db, tenantId: number): Promise<void> {
  await transactionAsync(db, async () => {
    await stateOf(db, tenantId, true);
    await runAsync(db, "DELETE FROM registry_definitions WHERE tenant_id = $1 AND stage = 'draft'", [tenantId]);
    await runAsync(db, "UPDATE registry_tenant_state SET sandbox_open = false, updated_at = now() WHERE tenant_id = $1", [tenantId]);
  });
}

async function requireSandbox(db: Db, tenantId: number): Promise<void> {
  if (!(await stateOf(db, tenantId)).sandboxOpen) throw new RegistryError("NO_SANDBOX", "open a sandbox before changing definitions");
}

/** True when the key belongs to a core, module or template definition (a customer may not touch those). */
async function protectedKey(db: Db, kind: string, key: string): Promise<boolean> {
  return Boolean(
    await queryOneAsync(
      db,
      `SELECT 1 AS x FROM registry_definitions d JOIN registry_namespaces n ON n.key = d.namespace_key
        WHERE d.kind = $1 AND d.key = $2 AND n.kind <> 'customer' LIMIT 1`,
      [kind, key]
    )
  );
}

/** Add or change one of the customer's own definitions in the sandbox. Never a core, module or template one. */
export async function saveDefinition(db: Db, tenantId: number, def: Definition): Promise<void> {
  await requireSandbox(db, tenantId);
  if (await protectedKey(db, def.kind, def.key)) {
    throw new RegistryError("CORE_DEFINITION_PROTECTED", `${def.kind} ${def.key} is a core, module or template definition; a customer extends it, never alters it`);
  }
  const ns = await namespaceOf(db, tenantId);
  const existing = await queryOneAsync(db, "SELECT id FROM registry_definitions WHERE tenant_id = $1 AND stage = 'draft' AND kind = $2 AND key = $3", [tenantId, def.kind, def.key]);
  const body = JSON.stringify(def.body ?? {});
  if (existing) {
    await runAsync(db, "UPDATE registry_definitions SET parent_key = $1, name = $2, body = $3::jsonb WHERE id = $4", [def.parent_key ?? null, def.name, body, existing.id]);
  } else {
    await runAsync(
      db,
      "INSERT INTO registry_definitions (tenant_id, namespace_key, kind, key, parent_key, name, body, stage) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'draft')",
      [tenantId, ns, def.kind, def.key, def.parent_key ?? null, def.name, body]
    );
  }
}

/** Remove one of the customer's own definitions from the sandbox. */
export async function removeDefinition(db: Db, tenantId: number, kind: string, key: string): Promise<void> {
  await requireSandbox(db, tenantId);
  if (await protectedKey(db, kind, key)) {
    throw new RegistryError("CORE_DEFINITION_PROTECTED", `${kind} ${key} is a core, module or template definition; a customer cannot delete it`);
  }
  await runAsync(db, "DELETE FROM registry_definitions WHERE tenant_id = $1 AND stage = 'draft' AND kind = $2 AND key = $3", [tenantId, kind, key]);
}

/** Everything wrong with the sandbox as it stands. Empty means it can be published. */
export async function validateSandbox(db: Db, tenantId: number): Promise<Problem[]> {
  await requireSandbox(db, tenantId);
  const rows = await visible(db, tenantId, "draft");
  const resolve = resolverOf(rows, tenantId);
  const licensed = await licensedModules(db, tenantId);
  const problems: Problem[] = [];
  for (const r of rows) {
    if (r.namespace_kind !== "customer") continue;
    problems.push(...validateDefinition(r, resolve, (m) => licensed.has(m)));
  }
  return problems;
}

/** The expression-index limit in force for a customer: its own number if an operator set one, else the size-class default. */
export async function indexLimit(db: Db, tenantId: number): Promise<IndexLimit> {
  const row = await queryOneAsync(db, "SELECT size_class, expression_index_limit FROM registry_tenant_state WHERE tenant_id = $1", [tenantId]);
  const cls: SizeClass = row && isSizeClass(row.size_class) ? row.size_class : "S";
  return effectiveIndexLimit(cls, row?.expression_index_limit === null || row?.expression_index_limit === undefined ? null : Number(row.expression_index_limit));
}

/** Operator setting: the customer's size class and, optionally, its own limit (null = the class default). Not for customer admins. */
export async function setSizeClass(db: Db, tenantId: number, sizeClass: SizeClass, ownLimit: number | null = null): Promise<IndexLimit> {
  if (!isSizeClass(sizeClass)) throw new RegistryError("BAD_SIZE_CLASS", `size class must be one of ${SIZE_CLASSES.join(", ")}`);
  if (ownLimit !== null && (!Number.isInteger(ownLimit) || ownLimit < 0)) throw new RegistryError("BAD_LIMIT", "the index limit must be a whole number, 0 or more");
  const res = await runAsync(db, "UPDATE registry_tenant_state SET size_class = $2, expression_index_limit = $3, updated_at = now() WHERE tenant_id = $1", [tenantId, sizeClass, ownLimit]);
  if (!res || (res.changes ?? res.rowCount ?? 1) === 0) throw new RegistryError("NO_NAMESPACE", "this customer has no registry namespace yet");
  return indexLimit(db, tenantId);
}

/**
 * What the sandbox would do that is allowed but worth a second look. Never blocks: the sandbox's customer attributes flagged `heavy`
 * against the customer's index limit.
 */
export async function sandboxWarnings(db: Db, tenantId: number): Promise<RegistryWarning[]> {
  await requireSandbox(db, tenantId);
  const rows = await visible(db, tenantId, "draft");
  const heavy = rows.filter((r) => r.namespace_kind === "customer" && r.kind === "attribute" && r.body?.heavy === true).map((r) => r.key);
  return indexLimitWarnings(heavy, await indexLimit(db, tenantId));
}

// ---------------------------------------------------------------------------------------------------------------
// Publish and rollback
// ---------------------------------------------------------------------------------------------------------------

interface SnapshotRow {
  namespace_key: string;
  kind: string;
  key: string;
  parent_key: string | null;
  name: string;
  body: Record<string, any>;
}

/** The customer's live definitions in a fixed order: this is what a version stores and what rollback restores. */
export async function exportLive(db: Db, tenantId: number): Promise<SnapshotRow[]> {
  const rows = await queryAllAsync(
    db,
    "SELECT namespace_key, kind, key, parent_key, name, body FROM registry_definitions WHERE tenant_id = $1 AND stage = 'live' ORDER BY kind, key",
    [tenantId]
  );
  return rows.map((r: any) => ({ namespace_key: r.namespace_key, kind: r.kind, key: r.key, parent_key: r.parent_key, name: r.name, body: parse(r.body) }));
}

async function replaceLive(db: Db, tenantId: number, rows: SnapshotRow[]): Promise<void> {
  await runAsync(db, "DELETE FROM registry_definitions WHERE tenant_id = $1 AND stage = 'live'", [tenantId]);
  for (const r of rows) {
    await runAsync(
      db,
      "INSERT INTO registry_definitions (tenant_id, namespace_key, kind, key, parent_key, name, body, stage) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'live')",
      [tenantId, r.namespace_key, r.kind, r.key, r.parent_key, r.name, JSON.stringify(r.body)]
    );
  }
}

/** Publish the sandbox as the next numbered version. Returns the new version number. */
export async function publish(db: Db, tenantId: number, opts: { by?: string; notes?: string } = {}): Promise<number> {
  return transactionAsync(db, async () => {
    const state = await stateOf(db, tenantId, true);
    if (!state.sandboxOpen) throw new RegistryError("NO_SANDBOX", "nothing to publish: no sandbox is open");
    const problems = await validateSandbox(db, tenantId);
    if (problems.length) throw new RegistryError("INVALID_DRAFT", `the sandbox has ${problems.length} problem(s); first: ${problems[0].kind} ${problems[0].key}: ${problems[0].message}`, problems);
    const warnings = await sandboxWarnings(db, tenantId); // recorded with the version; a warning never stops a publish

    const draft = await queryAllAsync(
      db,
      "SELECT namespace_key, kind, key, parent_key, name, body FROM registry_definitions WHERE tenant_id = $1 AND stage = 'draft' ORDER BY kind, key",
      [tenantId]
    );
    await replaceLive(
      db,
      tenantId,
      draft.map((r: any) => ({ namespace_key: r.namespace_key, kind: r.kind, key: r.key, parent_key: r.parent_key, name: r.name, body: parse(r.body) }))
    );
    const snapshot = await exportLive(db, tenantId);
    const next = Number((await queryOneAsync(db, "SELECT coalesce(max(version), 0) + 1 AS v FROM registry_versions WHERE tenant_id = $1", [tenantId])).v);
    await runAsync(
      db,
      "INSERT INTO registry_versions (tenant_id, version, based_on, snapshot, notes, published_by, warnings) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7::jsonb)",
      [tenantId, next, state.current, JSON.stringify(snapshot), opts.notes ?? "", opts.by ?? "", JSON.stringify(warnings)]
    );
    await runAsync(db, "DELETE FROM registry_definitions WHERE tenant_id = $1 AND stage = 'draft'", [tenantId]);
    await runAsync(db, "UPDATE registry_tenant_state SET current_version = $2, sandbox_open = false, updated_at = now() WHERE tenant_id = $1", [tenantId, next]);
    return next;
  });
}

/** Restore the version the current one replaced, exactly. Returns the version now live (0 = nothing published). */
export async function rollback(db: Db, tenantId: number): Promise<number> {
  return transactionAsync(db, async () => {
    const state = await stateOf(db, tenantId, true);
    if (state.sandboxOpen) throw new RegistryError("SANDBOX_OPEN", "publish or discard the sandbox before rolling back");
    if (state.current === 0) throw new RegistryError("NOTHING_TO_ROLL_BACK", "no version has been published");
    const cur = await queryOneAsync(db, "SELECT based_on FROM registry_versions WHERE tenant_id = $1 AND version = $2", [tenantId, state.current]);
    const target = Number(cur.based_on);
    let rows: SnapshotRow[] = [];
    if (target > 0) {
      const v = await queryOneAsync(db, "SELECT snapshot FROM registry_versions WHERE tenant_id = $1 AND version = $2", [tenantId, target]);
      rows = parse(v.snapshot);
    }
    await replaceLive(db, tenantId, rows);
    await runAsync(db, "UPDATE registry_tenant_state SET current_version = $2, updated_at = now() WHERE tenant_id = $1", [tenantId, target]);
    return target;
  });
}

export async function currentVersion(db: Db, tenantId: number): Promise<number> {
  return (await stateOf(db, tenantId)).current;
}

/**
 * Load a bundle of definitions as data: open a sandbox, save each definition, publish. `bundle.namespace` names the
 * customer namespace, `bundle.licences` the modules to switch on first.
 */
export async function loadBundle(
  db: Db,
  tenantId: number,
  bundle: { namespace: { key: string; name: string }; licences?: string[]; size_class?: SizeClass; definitions: Definition[] },
  opts: { by?: string; notes?: string } = {}
): Promise<number> {
  await ensureCustomerNamespace(db, tenantId, bundle.namespace.key, bundle.namespace.name);
  if (bundle.size_class) await setSizeClass(db, tenantId, bundle.size_class);
  for (const m of bundle.licences ?? []) await setLicence(db, tenantId, m, true, opts.by);
  await openSandbox(db, tenantId);
  try {
    for (const def of bundle.definitions) await saveDefinition(db, tenantId, def);
    return await publish(db, tenantId, opts);
  } catch (err) {
    await discardSandbox(db, tenantId);
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Reading (what core logic uses)
// ---------------------------------------------------------------------------------------------------------------

export interface EffectiveAttribute {
  key: string;
  required: boolean;
  label: string;
  hidden: boolean;
  from: string;
}

export interface EffectiveType {
  label: string; // what the customer calls this type: a type_label overlay on the type or an ancestor, else the definition name
  key: string;
  ancestors: string[];
  lifecycle: string | null;
  numbering: string | null;
  attributes: EffectiveAttribute[];
}

/** A type with everything inherited from its parents and every overlay of the customer applied. */
export async function effectiveType(db: Db, tenantId: number, key: string): Promise<EffectiveType> {
  const rows = await visible(db, tenantId, "live");
  const resolve = resolverOf(rows, tenantId);
  const chain: Resolved[] = [];
  for (let at: string | null | undefined = key; at; ) {
    const t = resolve("type", at);
    if (!t) throw new RegistryError("UNKNOWN_TYPE", `type ${at} is not defined`);
    if (chain.includes(t)) throw new RegistryError("CYCLE", `inheritance cycle at ${at}`);
    chain.push(t);
    at = t.parent_key;
  }
  const attrs = new Map<string, EffectiveAttribute>();
  let lifecycle: string | null = null;
  let numbering: string | null = null;
  for (const t of [...chain].reverse()) {
    if (t.body.lifecycle) lifecycle = t.body.lifecycle;
    if (t.body.numbering) numbering = t.body.numbering;
    for (const a of t.body.attributes ?? []) {
      const def = resolve("attribute", a.key);
      const prev = attrs.get(a.key);
      attrs.set(a.key, { key: a.key, required: Boolean(a.required ?? prev?.required), label: def?.name ?? a.key, hidden: false, from: t.key });
    }
  }
  const names = new Set(chain.map((t) => t.key));
  for (const o of rows.filter((r) => r.kind === "overlay" && names.has(r.body.target_type))) {
    for (const k of o.body.add_attributes ?? []) {
      if (!attrs.has(k)) attrs.set(k, { key: k, required: false, label: resolve("attribute", k)?.name ?? k, hidden: false, from: o.key });
    }
    for (const k of o.body.hide ?? []) {
      const a = attrs.get(k);
      if (a) a.hidden = true;
    }
    for (const [k, label] of Object.entries(o.body.rename ?? {})) {
      const a = attrs.get(k);
      if (a) a.label = String(label);
    }
  }
  let label = chain[0].name;
  for (const t of chain) {
    const labelled = rows.filter((r) => r.kind === "overlay" && r.body.target_type === t.key && typeof r.body.type_label === "string");
    const pick = labelled.find((r) => r.namespace_kind === "customer") ?? labelled[0];
    if (pick) {
      label = pick.body.type_label;
      break;
    }
  }
  return { key, label, ancestors: chain.slice(1).map((t) => t.key), lifecycle, numbering, attributes: [...attrs.values()] };
}

/**
 * The status category of a state of a lifecycle: the ONLY thing core logic may use to decide what a status means.
 * Customer status names and keys are data for display, never for comparison.
 */
export async function stateCategory(db: Db, tenantId: number, lifecycleKey: string, stateKey: string): Promise<string> {
  const lc = resolverOf(await visible(db, tenantId, "live"), tenantId)("lifecycle", lifecycleKey);
  if (!lc) throw new RegistryError("UNKNOWN_LIFECYCLE", `lifecycle ${lifecycleKey} is not defined`);
  const state = (lc.body.states ?? []).find((s: any) => s.key === stateKey);
  if (!state) throw new RegistryError("UNKNOWN_STATE", `lifecycle ${lifecycleKey} has no state ${stateKey}`);
  return state.category;
}

export async function isReleased(db: Db, tenantId: number, lifecycleKey: string, stateKey: string): Promise<boolean> {
  return (await stateCategory(db, tenantId, lifecycleKey, stateKey)) === "released";
}

/** A definition of the customer (live), or of the core, a module or a template. */
export async function getDefinition(db: Db, tenantId: number, kind: string, key: string): Promise<Resolved | undefined> {
  return resolverOf(await visible(db, tenantId, "live"), tenantId)(kind, key);
}

export const EXTENSION_POINTS = ["before_create", "after_create", "before_save", "after_save", "before_status_change", "after_status_change"] as const;

/** The six extension point contracts as defined in the core namespace. */
export async function extensionPoints(db: Db): Promise<Array<{ key: string; contract_version: number; phase: string; event: string; can_refuse: boolean }>> {
  const rows = await queryAllAsync(db, "SELECT key, body FROM registry_definitions WHERE kind = 'extension_point' AND namespace_key = 'core' AND stage = 'live' ORDER BY key");
  return rows.map((r: any) => ({ key: r.key, ...parse(r.body) }));
}

// ---------------------------------------------------------------------------------------------------------------
// Admin view (the registry screen): what a customer admin reads before and after sandbox, publish and rollback
// ---------------------------------------------------------------------------------------------------------------

export interface Overview {
  has_namespace: boolean;
  namespace: string | null;
  current_version: number;
  sandbox_open: boolean;
  versions: Array<{ version: number; based_on: number; notes: string; published_by: string; published_at: string; warnings: RegistryWarning[] }>;
  licences: Array<{ module_key: string; enabled: boolean }>;
  index_limit: IndexLimit;
}

export async function overview(db: Db, tenantId: number): Promise<Overview> {
  const ns = await queryOneAsync(db, "SELECT key FROM registry_namespaces WHERE tenant_id = $1", [tenantId]);
  const licences = (await queryAllAsync(db, "SELECT module_key, enabled FROM registry_licences WHERE tenant_id = $1 ORDER BY module_key", [tenantId])).map((r: any) => ({ module_key: r.module_key, enabled: Boolean(r.enabled) }));
  const index_limit = await indexLimit(db, tenantId);
  if (!ns) return { has_namespace: false, namespace: null, current_version: 0, sandbox_open: false, versions: [], licences, index_limit };
  const st = await stateOf(db, tenantId);
  const versions = (await queryAllAsync(db, "SELECT version, based_on, notes, published_by, published_at, warnings FROM registry_versions WHERE tenant_id = $1 ORDER BY version DESC", [tenantId])).map((r: any) => ({
    version: Number(r.version), based_on: Number(r.based_on), notes: r.notes, published_by: r.published_by, published_at: String(r.published_at), warnings: parse(r.warnings) ?? [],
  }));
  return { has_namespace: true, namespace: ns.key, current_version: st.current, sandbox_open: st.sandboxOpen, versions, licences, index_limit };
}

/** The customer's own definitions: the sandbox copy while one is open (stage "draft"), else the live set. */
export async function listOwnDefinitions(db: Db, tenantId: number, stage?: Stage): Promise<Array<{ kind: string; key: string; parent_key: string | null; name: string; body: Record<string, any>; stage: string }>> {
  const use: Stage = stage ?? ((await queryOneAsync(db, "SELECT sandbox_open FROM registry_tenant_state WHERE tenant_id = $1", [tenantId]))?.sandbox_open ? "draft" : "live");
  const rows = await queryAllAsync(db, "SELECT kind, key, parent_key, name, body, stage FROM registry_definitions WHERE tenant_id = $1 AND stage = $2 ORDER BY kind, key", [tenantId, use]);
  return rows.map((r: any) => ({ ...r, body: parse(r.body) }));
}

/** Every type the customer can use, resolved: label, parents, lifecycle and attributes with their hidden flag. */
export async function listEffectiveTypes(db: Db, tenantId: number): Promise<EffectiveType[]> {
  const rows = await visible(db, tenantId, "live");
  const out: EffectiveType[] = [];
  for (const r of rows.filter((x) => x.kind === "type")) out.push(await effectiveType(db, tenantId, r.key));
  return out;
}

void STATUS_CATEGORIES;
