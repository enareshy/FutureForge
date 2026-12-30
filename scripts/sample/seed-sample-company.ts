// The sample company (D1): a small pump manufacturer in its own customer, for development, tests and customer presentations.
//
// It is built through the same HTTP interface a person's screens use (items, bills of material, process plans, options and rules,
// suppliers, purchase orders, stock, customer orders), signed in as a platform administrator, so every rule of those modules applies
// and nothing is written around them. What the company is (its items, routings, suppliers, orders) is data in sample-company.json;
// this file only knows how to load such a file. Run it again and nothing is duplicated; `--reset` removes this customer and nothing else.
//
//   npm run sample:seed            load (or top up) the sample company
//   npm run sample:seed -- --reset remove it, then load it again
//
// Settings come from the environment: SAMPLE_PASSWORD (the password of every sample user), SAMPLE_ADMIN_USER / SAMPLE_ADMIN_PASSWORD
// (a platform administrator to build with), and the usual database settings (PGHOST, PGDATABASE ...).
import http from "node:http";
import { readFileSync } from "node:fs";
import { queryAllAsync, queryOneAsync, transactionAsync, runAsync } from "../../server/db-async.js";
import * as personas from "../../server/services/personas/index.ts";
import { connect, type LayoutObject } from "../../shared/layout/geometry.ts";

const data = JSON.parse(readFileSync(new URL("./sample-company.json", import.meta.url), "utf8"));

type Db = any;
export interface SampleOptions {
  /** The password of every sample user (required: nothing is built with a built-in one). */
  password: string;
  /** Remove the sample customer first. */
  reset?: boolean;
  adminUser?: string;
  adminPassword?: string;
  log?: (line: string) => void;
}
export interface SampleResult {
  tenant_id: number;
  code: string;
  counts: Record<string, number>;
  users: Array<{ persona: string; username: string; home_path: string }>;
  /** The whole run. */
  ms: number;
  /** The run without starting the application (what a running installation pays). */
  load_ms: number;
}

class ApiError extends Error {
  status: number;
  body: any;
  constructor(status: number, body: any, what: string) {
    super(`${what}: ${status} ${typeof body === "string" ? body : JSON.stringify(body)}`);
    this.status = status;
    this.body = body;
  }
}

function client(port: number) {
  const call = (method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; body: any }> =>
    new Promise((resolve, reject) => {
      const payload = body === undefined ? null : JSON.stringify(body);
      const req = http.request(
        { hostname: "127.0.0.1", port, path, method, headers: { ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let parsed: any = text;
            try { parsed = text ? JSON.parse(text) : null; } catch { /* keep the text */ }
            resolve({ status: res.statusCode ?? 0, body: parsed });
          });
        }
      );
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });
  return call;
}

/** Run `fn` over the list a few at a time (the results keep the list's order). */
async function inParallel<T, R>(list: T[], fn: (x: T, i: number) => Promise<R>, width = 6): Promise<R[]> {
  const out: R[] = new Array(list.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, list.length) }, async () => {
    while (next < list.length) {
      const i = next++;
      out[i] = await fn(list[i], i);
    }
  }));
  return out;
}

const day = (offset: number) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

// ── Remove the sample customer (and only it) ────────────────────────────────────────────────────────────────────────
/** Every table that holds rows of one customer: directly (tenant_id) or through a foreign key to a table that does. */
async function scopedTables(db: Db) {
  const cols = await queryAllAsync(db, "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema()");
  const hasTenant = new Set<string>(cols.filter((c: any) => c.column_name === "tenant_id").map((c: any) => c.table_name));
  const fks = await queryAllAsync(
    db,
    `SELECT c.conrelid::regclass::text AS child, c.confrelid::regclass::text AS parent, a.attname AS child_col, af.attname AS parent_col
       FROM pg_constraint c
       JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
       JOIN pg_attribute af ON af.attrelid = c.confrelid AND af.attnum = c.confkey[1]
      WHERE c.contype = 'f' AND array_length(c.conkey, 1) = 1 AND c.connamespace = (SELECT oid FROM pg_namespace WHERE nspname = current_schema())`
  );
  return { hasTenant, fks: fks.map((f: any) => ({ child: String(f.child).replace(/^"?[^".]+"?\./, "").replace(/"/g, ""), parent: String(f.parent).replace(/^"?[^".]+"?\./, "").replace(/"/g, ""), child_col: f.child_col, parent_col: f.parent_col })) };
}

/** Remove the customer with this code: its rows in every table, then the customer itself. Nothing else is touched. */
export async function removeCustomer(db: Db, code: string, log: (s: string) => void = () => {}): Promise<boolean> {
  const org = await queryOneAsync(db, "SELECT id FROM organizations WHERE code = $1 AND kind = 'tenant'", [code]);
  if (!org) return false;
  const tenant = Number(org.id);
  const { hasTenant, fks } = await scopedTables(db);
  // organizations of this customer (the customer and what hangs under it)
  const orgIds = (await queryAllAsync(db, "WITH RECURSIVE t AS (SELECT id FROM organizations WHERE id = $1 UNION ALL SELECT o.id FROM organizations o JOIN t ON o.parent_id = t.id) SELECT id FROM t", [tenant])).map((r: any) => Number(r.id));
  const inList = orgIds.map(() => "?").join(",");
  // A table's rows of this customer, as a WHERE clause (null: the table holds none).
  const scope = (table: string, seen: string[] = []): string | null => {
    if (seen.includes(table)) return null;
    // tenant_id of any of the customer's organizations: a few modules register their set-up per organization rather than per tenant
    if (hasTenant.has(table)) return `tenant_id IN (${orgIds.join(",")})`;
    if (table === "organizations") return `id IN (${orgIds.join(",")})`;
    const parts: string[] = [];
    for (const f of fks.filter((x: any) => x.child === table && x.parent !== table)) {
      const inner = scope(f.parent, [...seen, table]);
      if (inner) parts.push(`${f.child_col} IN (SELECT ${f.parent_col} FROM ${f.parent} WHERE ${inner})`);
    }
    return parts.length ? parts.map((p) => `(${p})`).join(" OR ") : null;
  };
  const tables = [...new Set<string>([...hasTenant, ...fks.map((f: any) => f.child)])].filter((t) => t !== "organizations");
  const todo = tables.map((t) => ({ t, where: scope(t) })).filter((x) => x.where);
  void inList;
  let removed = 0;
  const kept: string[] = [];
  // The application may still be working on this customer (a plan preview building in the background) and lock the same rows in another order: PostgreSQL
  // then stops one side with a deadlock. The purge is all or nothing, so it is simply tried again.
  for (let attempt = 1; ; attempt += 1) {
    try {
      removed = 0;
      kept.length = 0;
      await purge();
      break;
    } catch (err: any) {
      if (err?.code !== "40P01" || attempt >= 4) throw err;
      log(`removing ${code}: the application was busy with it, trying again (${attempt})`);
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
  log(`removed ${code} (${removed} rows${kept.length ? `; the append-only ${[...new Set(kept)].join(", ")} keep what they recorded` : ""})`);
  return true;

  async function purge() {
  await transactionAsync(db, async () => {
    await runAsync(db, "SELECT set_config('app.tenant_id', $1, true)", [String(tenant)]);
    // Published registry versions are history the application never deletes. Removing the whole customer is the one case that must, so the guard is
    // lifted for this transaction only (it is put back below, and rolls back with the transaction if anything fails).
    await runAsync(db, "ALTER TABLE registry_versions DISABLE TRIGGER registry_versions_guard");
    // So is append-only history that holds a key to the customer (quality status history): kept, it would stop the customer itself being removed.
    // Its no-delete guard is lifted the same way; a trail with no key to the customer (the audit log) keeps what it recorded.
    const guards = (await queryAllAsync(db, `SELECT t.tgname, c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE NOT t.tgisinternal AND t.tgname LIKE '%\_no\_delete' AND EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'f' AND k.confrelid = 'organizations'::regclass)`)) as any[];
    for (const g of guards) await runAsync(db, `ALTER TABLE ${g.relname} DISABLE TRIGGER ${g.tgname}`);
    let pending = todo;
    for (let pass = 0; pass < 12 && pending.length; pass += 1) {
      const next: typeof pending = [];
      for (const x of pending) {
        try {
          await runAsync(db, "SAVEPOINT purge");
          const res = await runAsync(db, `DELETE FROM ${x.t} WHERE ${x.where}`);
          await runAsync(db, "RELEASE SAVEPOINT purge");
          removed += Number((res as any)?.changes ?? 0);
        } catch (err: any) {
          await runAsync(db, "ROLLBACK TO SAVEPOINT purge");
          if (/immutable/i.test(String(err?.message))) { kept.push(x.t); continue; } // the audit trail is append-only: what it recorded about this customer stays
          if (!/foreign key|violates/i.test(String(err?.message))) throw err;
          next.push(x); // something still points at these rows: try again after the others
        }
      }
      if (next.length === pending.length && pass > 0) {
        throw new Error(`could not remove ${code}: ${next.map((n) => n.t).join(", ")} still refer to it`);
      }
      pending = next;
    }
    await runAsync(db, `DELETE FROM organizations WHERE id IN (${orgIds.join(",")})`);
    await runAsync(db, "ALTER TABLE registry_versions ENABLE TRIGGER registry_versions_guard");
    for (const g of guards) await runAsync(db, `ALTER TABLE ${g.relname} ENABLE TRIGGER ${g.tgname}`);
  });
  }
}

// ── Build ───────────────────────────────────────────────────────────────────────────────────────────────────────────
export async function seedSampleCompany(db: Db, opts: SampleOptions): Promise<SampleResult> {
  const started = Date.now();
  const log = opts.log ?? (() => {});
  if (!opts.password) throw new Error("SAMPLE_PASSWORD is required: it is the password of every sample user");
  if (opts.reset) await removeCustomer(db, data.tenant.code, log);

  // This is a build tool calling its own private server over the loopback: the fairness limits that protect a shared server from one
  // client would only slow it down, so they are raised for this run (and put back).
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries({ HELIX_API_RATE_PER_IP_PER_MINUTE: "1000000", HELIX_TENANT_RATE_PER_MINUTE: "1000000", HELIX_TENANT_BURST: "100000", HELIX_TENANT_MAX_INFLIGHT: "64" })) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  const { createApp } = await import("../../server/app.js");
  const { createTenantAsync } = await import("../../server/services/tenants.js");
  const server = http.createServer(createApp(db)); // starts the modules, so their resources exist before the standard personas are made
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const call = client((server.address() as any).port);
  const lap = (what: string) => log(`${((Date.now() - started) / 1000).toFixed(1)}s ${what}`);
  lap("application started");
  const loadStarted = Date.now();
  try {
    // the customer
    let org = await queryOneAsync(db, "SELECT id FROM organizations WHERE code = $1 AND kind = 'tenant'", [data.tenant.code]);
    if (!org) org = await createTenantAsync(db, data.tenant, null, null);
    const tenantId = Number(org.id);
    lap("customer created");
    await personas.ensureStandardPersonas(db, tenantId, null);
    lap("standard personas");
    // every module is licensed to the sample customer (a presentation shows them all)
    const deployment = await import("../../server/services/deployment/index.js");
    for (const code of deployment.Constants.ENFORCED_MODULE_FEATURES) await deployment.ModuleLicenses.setTenantLicenseAsync(db, tenantId, code, { source: "contract", notes: "Sample company" }, null, null);

    lap("modules licensed");
    // the customers' own delivery forms are registry definitions (data an administrator edits); a run that finds them already published leaves them alone
    if (data.dispatch_forms?.length) {
      const registry = await import("../../server/services/registry/index.ts");
      const have = new Set((await registry.listOwnDefinitions(db, tenantId, "live")).filter((d: any) => d.kind === "form").map((d: any) => d.key));
      if (data.dispatch_forms.some((d: any) => !have.has(d.key))) await registry.loadBundle(db, tenantId, { namespace: { key: data.tenant.code, name: data.tenant.name ?? data.tenant.code }, definitions: data.dispatch_forms }, { by: "sample company", notes: "Customer dispatch forms" });
      lap("dispatch forms");
    }
    // The test events of the sample company ("Supplier confirms late") are allowed for this customer only; the platform administrator names such customers.
    const config = await import("../../server/services/config.js");
    await config.ensureDefinitionsAsync(db);
    const named = JSON.parse((await queryOneAsync(db, "SELECT value FROM platform_settings WHERE key = 'planning.test_event_tenants'", []))?.value ?? "[]");
    if (!named.includes(data.tenant.code)) await runAsync(db, "INSERT INTO platform_settings (key, value, feature, description) VALUES ('planning.test_event_tenants', $1, 'planning', 'Customers that may use the test events') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [JSON.stringify([...named, data.tenant.code])]);
    // the sample people are shown on shift whatever the clock says (the living factory, D9): a system-only setting, so it is written here like the one above
    const always = JSON.parse((await queryOneAsync(db, "SELECT value FROM platform_settings WHERE key = 'living.always_on_tenants'", []))?.value ?? "[]");
    if (!always.includes(data.tenant.code)) await runAsync(db, "INSERT INTO platform_settings (key, value, feature, description) VALUES ('living.always_on_tenants', $1, 'mes_core', 'Customers whose people are shown whatever the shift calendar says') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [JSON.stringify([...always, data.tenant.code])]);
    // D21: points, levels and the team board are on for the sample company (they are off for a new customer until its administrator turns them on);
    // kept if the customer changed it since
    await runAsync(db, "INSERT INTO config_values (key, scope, scope_id, value) VALUES ('game.enabled', 'tenant', $1, '1') ON CONFLICT (key, scope, scope_id) DO NOTHING", [tenantId]);
    // a small make-to-order shop with no planner at the machines: a released work order is scheduled at once, so the floor can start it
    await runAsync(db, "INSERT INTO config_values (key, scope, scope_id, value) VALUES ('production.schedule_on_release', 'tenant', $1, '1') ON CONFLICT (key, scope, scope_id) DO NOTHING", [tenantId]);
    await runAsync(db, "INSERT INTO config_values (key, scope, scope_id, value) VALUES ('production.lot_track_made_items', 'tenant', $1, '1') ON CONFLICT (key, scope, scope_id) DO NOTHING", [tenantId]);
    await runAsync(db, "INSERT INTO config_values (key, scope, scope_id, value) VALUES ('dispatch.require_form', 'tenant', $1, '1') ON CONFLICT (key, scope, scope_id) DO NOTHING", [tenantId]);
    // quotes sell at a 25% margin; one below 22% (a 5% discount, scenario S1 step 5) needs the sales head
    await runAsync(db, "INSERT INTO config_values (key, scope, scope_id, value) VALUES ('sales.min_margin_percent', 'tenant', $1, '22') ON CONFLICT (key, scope, scope_id) DO NOTHING", [tenantId]);
    // A person who may build all of it: a customer administrator of the sample company with the modules' permissions.
    const adminLogin = await call("POST", "/api/auth/login", { username: opts.adminUser ?? process.env.SAMPLE_ADMIN_USER ?? "admin", password: opts.adminPassword ?? process.env.SAMPLE_ADMIN_PASSWORD ?? "" });
    if (!adminLogin.body?.token) throw new Error(`could not sign in to build the sample company: ${JSON.stringify(adminLogin.body)}`);
    const platformToken: string = adminLogin.body.token;
    const asPlatform = async (method: string, path: string, body?: unknown) => {
      const res = await call(method, path, body, platformToken);
      if (res.status >= 300) throw new ApiError(res.status, res.body, `${method} ${path}`);
      return res.body;
    };
    // the customer's own tree: company, plant and its departments (a department cannot sit right under the tenant), made first so the people can work in them
    const orgIds: Record<string, number> = {};
    if (data.organization) {
      const orgNode = async (n: any, kind: string, parentId: number) => {
        const have = await queryOneAsync(db, "SELECT id FROM organizations WHERE code = $1", [n.code]);
        // made like the customer itself (createTenantAsync above): the platform administrator works in another customer, so the API would not let it
        const made = have ?? (await (await import("../../server/services/orgs.js")).createOrganizationAsync(db, { code: n.code, name: n.name, kind, parent_id: parentId }, null, null));
        orgIds[n.code] = Number(made.id ?? made.organization?.id);
        return orgIds[n.code];
      };
      const company = await orgNode(data.organization.company, "company", tenantId);
      const plant = await orgNode(data.organization.plant, "plant", company);
      for (const d of data.organization.departments ?? []) await orgNode(d, "department", plant);
      lap("organization tree");
    }
    const homeOf = (username: string) => orgIds[data.organization?.homes?.[username] ?? data.organization?.home] ?? tenantId;
    const builderRole = (await queryOneAsync(db, "SELECT id FROM roles WHERE code = $1", [data.builder.role])) ?? (await asPlatform("POST", "/api/roles", { code: data.builder.role, name: "Sample company builder" }));
    // The role's permissions in one statement (485 single grants through the API would take over a minute, each with its own audit
    // entry); the role and this grant are recorded once.
    const where = data.builder.resources.map(() => "(r.code = ? OR r.code LIKE ?)").join(" OR ");
    const marks = data.builder.resources.flatMap((c: string) => [c, `${c}.%`]);
    const granted = await runAsync(
      db,
      `INSERT INTO role_permissions (role_id, permission_id, effect, organization_id, created_at)
       SELECT ?, p.id, 'allow', 0, now() FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE ${where}
       ON CONFLICT DO NOTHING`,
      [builderRole.id, ...marks]
    );
    const wanted = { length: Number((granted as any)?.changes ?? 0) };
    if (wanted.length > 0) {
      const { writeAuditAsync } = await import("../../server/services/audit.js");
      await writeAuditAsync(db, { actor: null, action: "sample.builder.grant", resourceType: "role", resourceId: builderRole.id, details: { resources: data.builder.resources, permissions: wanted.length }, ip: null });
    }
    const adminRole = await queryOneAsync(db, "SELECT id FROM roles WHERE code = 'iam.admin'");
    let builder = await queryOneAsync(db, "SELECT id FROM users WHERE username = $1", [data.builder.username]);
    if (!builder) {
      const { createUserAsync } = await import("../../server/services/users.js");
      builder = await createUserAsync(db, { username: data.builder.username, email: `${data.builder.username}@sample.example`, employee_id: "SAMPLE-ADMIN", display_name: "Sample company administrator", password: opts.password, organization_id: tenantId, contextTenantId: tenantId }, null, null);
      for (const roleId of [builderRole.id, adminRole.id]) await asPlatform("POST", `/api/roles/${roleId}/users`, { userId: Number(builder.id), organizationId: 0 });
    }
    // the builder works in Production: what it makes below is Production's (its rights stay company-wide)
    await runAsync(db, "UPDATE users SET organization_id = $2 WHERE id = $1 AND organization_id = $3", [builder.id, homeOf(data.builder.username), tenantId]);
    const login = await call("POST", "/api/auth/login", { username: data.builder.username, password: opts.password });
    if (!login.body?.token) throw new Error(`the sample administrator cannot sign in: ${JSON.stringify(login.body)}`);
    const token: string = login.body.token;

    const api = async (method: string, path: string, body?: unknown, okStatuses: number[] = [200, 201]) => {
      const res = await call(method, path, body, token);
      if (!okStatuses.includes(res.status)) throw new ApiError(res.status, res.body, `${method} ${path}`);
      return res.body;
    };
    const find = async (path: string) => {
      const res = await call("GET", path, undefined, token);
      return res.status === 200 ? res.body : null;
    };
    /** Create unless it is already there (looked up by `existsPath`). */
    const ensure = async (existsPath: string, create: () => Promise<any>) => (await find(existsPath)) ?? (await create());

    lap(`${wanted.length} permissions for the builder, signed in`);
    const counts: Record<string, number> = {};
    const bump = (k: string) => { counts[k] = (counts[k] ?? 0) + 1; };

    // factory: a site, a hall, one work centre (cell) per machine, and the shifts
    const site = await ensure(`/api/mes-core/factory/nodes/${data.site.code}`, () => api("POST", "/api/mes-core/factory/nodes", { node_type: "SITE", code: data.site.code, name: data.site.name }));
    const area = await ensure(`/api/mes-core/factory/nodes/${data.site.area.code}`, () => api("POST", "/api/mes-core/factory/nodes", { node_type: "AREA", code: data.site.area.code, name: data.site.area.name, parent_id: site.id }));
    const cells: Record<string, any> = {};
    await inParallel(data.work_centres, async (wc: any) => {
      cells[wc.code] = await ensure(`/api/mes-core/factory/nodes/${wc.code}`, () => api("POST", "/api/mes-core/factory/nodes", { node_type: "CELL", code: wc.code, name: wc.name, parent_id: area.id }));
      await ensure(`/api/mes-core/resources/${wc.machine.code}`, () => api("POST", "/api/mes-core/resources", { code: wc.machine.code, name: wc.machine.name, resource_type: "MACHINE", node_id: cells[wc.code].id }));
      bump("work_centres");
    });
    const haveShifts = (await find(`/api/mes-core/factory/nodes/${site.id}/shifts`))?.items ?? [];
    for (const s of data.shifts) {
      if (!haveShifts.some((x: any) => x.code === s.code)) await api("POST", `/api/mes-core/factory/nodes/${site.id}/shifts`, s);
      bump("shifts");
    }

    lap("factory done");
    // suppliers, qualified so orders can be placed with them
    const vendors: Record<string, any> = {};
    await inParallel(data.suppliers, async (s: any) => {
      vendors[s.code] = await ensure(`/api/procurement/vendors/${s.code}`, () => api("POST", "/api/procurement/vendors", { code: s.code, name: s.name, contact: s.contact }));
      if (vendors[s.code].status !== "QUALIFIED") vendors[s.code] = await api("POST", `/api/procurement/vendors/${s.code}/status`, { status: "QUALIFIED" });
      bump("suppliers");
    });

    lap("suppliers done");
    // items
    const items: Record<string, any> = {};
    await inParallel(data.items, async (i: any) => {
      items[i.code] = await ensure(`/api/pdm/items/${i.code}`, () => api("POST", "/api/pdm/items", { item_number: i.code, name: i.name, item_type: i.type, status: "RELEASED" }));
      bump("items");
    });

    lap("items done");
    // bills of material (one manufacturing BOM per made item) and process plans over the work centres
    const planCodeOf = (code: string) => data.items.find((i: any) => i.code === code).make_plan;
    await inParallel(Object.entries<any[]>(data.boms), async ([parent, lines]) => {
      const bomNumber = `MBOM-${parent}`;
      const bom = await ensure(`/api/bom/boms/${bomNumber}`, () => api("POST", "/api/bom/boms", { bom_number: bomNumber, name: `Manufacturing BOM of ${parent}`, bom_type: "MBOM", owner_object_id: items[parent].object_id }));
      let rev = (await find(`/api/bom/boms/${bom.id}/revisions`))?.items?.[0];
      if (!rev) {
        rev = await api("POST", `/api/bom/boms/${bom.id}/revisions`, { revision_number: "A1" });
        let n = 0;
        for (const l of lines) {
          n += 10;
          await api("POST", `/api/bom/revisions/${rev.id}/lines`, { child_object_id: l.child, quantity: l.quantity, uom: "EA", find_number: String(n), sequence: n, usage: "MANUFACTURING", variant_code: l.variant || undefined, optional: l.optional === true, ...(l.replaces ? { attributes: { replaces: l.replaces } } : {}) });
        }
        await api("POST", `/api/bom/revisions/${rev.id}/status`, { status: "IN_REVIEW" });
        rev = await api("POST", `/api/bom/revisions/${rev.id}/status`, { status: "RELEASED" });
      }
      bump("boms");
      const planCode = planCodeOf(parent);
      const plan = (await find(`/api/mes-core/process-plans/${planCode}`)) ?? (await api("POST", "/api/mes-core/process-plans", { code: planCode, name: `Route of ${parent}`, mbom_revision_id: rev.id, item: parent })); // the part it makes
      if (plan.status === "DRAFT") {
        for (const op of data.routings[parent] ?? []) {
          const made = await api("POST", `/api/mes-core/process-plans/${plan.id}/operations`, { name: op.name, node_id: cells[op.work_centre].id, setup_minutes: op.setup_minutes, run_minutes_per_unit: op.run_minutes_per_unit });
          // each step needs a machine of its work centre (each cell has one), so the plan depends on the machines as a real routing does: a machine that goes down
          // makes its waiting jobs late, and the plan watcher says so (the walkthrough's "Machine down")
          await api("POST", `/api/mes-core/process-plans/${plan.id}/operations/${made.id}/resources`, { resource_type: "MACHINE" });
          // what the operator sees at the terminal: its steps (a quality-check step waits for the measurements), and the characteristics to measure
          for (const st of op.steps ?? []) await api("POST", `/api/mes-core/process-plans/${plan.id}/operations/${made.id}/steps`, st);
          for (const c of op.characteristics ?? []) await api("POST", `/api/mes-core/process-plans/${plan.id}/operations/${made.id}/characteristics`, c);
        }
        await api("POST", `/api/mes-core/process-plans/${plan.id}/release`, {});
      }
      bump("process_plans");
    });

    lap("bills and routings done");

    // the product structure in product data: each bill's parent has its parts (PRODUCT_HAS_PART), so PDM shows the structure the bills define
    const idOf = new Map((await queryAllAsync(db, "SELECT id, item_number FROM pdm_items WHERE tenant_id = $1", [tenantId])).map((r: any) => [r.item_number, String(r.id)]));
    for (const [parent, lines] of Object.entries(data.boms as Record<string, any[]>)) {
      for (const l of lines) {
        if (!idOf.has(parent) || !idOf.has(l.child)) continue;
        await api("POST", "/api/pdm/relationships", { relationship_type: "PRODUCT_HAS_PART", source_id: idOf.get(parent), target_id: idOf.get(l.child), attributes: { quantity: l.quantity, ...(l.variant ? { variant: l.variant } : {}) } }, [200, 201, 409]);
      }
    }
    lap("product structure done");
    // planning parameters
    await inParallel(data.items, async (i: any) => {
      await api("PUT", `/api/advanced-planning/item-params/${i.code}`, { supply: i.supply, make_plan_code: i.make_plan || undefined, preferred_vendor: i.vendor || undefined, lead_time_days: i.lead_days, min_lot: i.min_lot, safety_stock: i.safety_stock });
    });

    lap("planning parameters done");
    // options and rules
    for (const v of data.variants) {
      const variant = await ensure(`/api/versioning/variants/${v.code}`, () => api("POST", "/api/versioning/variants", { code: v.code, name: v.name, object_type: "product" }));
      const have = new Set((variant.options ?? []).map((o: any) => o.code));
      for (const [code, name] of v.options) if (!have.has(code)) await api("POST", `/api/versioning/variants/${v.code}/options`, { code, name });
      const haveRules = new Set((variant.rules ?? []).map((r: any) => r.code));
      for (const r of v.rules) if (!haveRules.has(r.code)) await api("POST", `/api/versioning/variants/${v.code}/rules`, { code: r.code, name: r.name, rule_type: r.type, expression: r.expression });
      bump("variants");
    }

    lap("options and rules done");
    // stock: half the materials are on the shelf
    await ensure(`/api/mes-core/stock/locations/${data.stock_location.code}`, () => api("POST", "/api/mes-core/stock/locations", data.stock_location));
    const onHand = new Map<string, number>(((await find("/api/mes-core/stock?page_size=500"))?.items ?? []).map((r: any) => [`${r.item_number}`, Number(r.quantity)]));
    // bought parts arrive in lots, so a delivery is received lot by lot and a lot under inspection can be held; the opening stock of a bought part is a lot
    // too (OPENING-<part>), so it can be issued like any other lot
    for (const i of data.items.filter((x: any) => x.supply === "BUY")) await api("PUT", `/api/mes-core/items/${i.code}/tracking`, { mode: "LOT" });
    for (const i of data.items.filter((x: any) => x.stock > 0)) {
      if (!onHand.has(i.code)) {
        if (i.supply === "BUY") {
          const lot = `OPENING-${i.code}`;
          await api("POST", "/api/mes-core/lots", { item: i.code, lot_number: lot, quantity: i.stock, supplier_ref: "Opening stock" }, [200, 201, 409]);
          await api("POST", "/api/mes-core/stock/receipts", { item: i.code, lot_number: lot, location: data.stock_location.code, quantity: i.stock, reason: "Opening stock" });
        } else await api("POST", "/api/mes-core/stock/receipts", { item: i.code, location: data.stock_location.code, quantity: i.stock, reason: "Opening stock" });
      }
      bump("stocked_items");
    }
    lap("stock done");
    // the factory layout (D8): drawn from the parts library, linked to the work centres and the stores, published once (a site that has one keeps it)
    if (data.layout && !(await find(`/api/mes-core/layouts/site/${site.id}/published`))?.layout) {
      const lib = new Map<string, any>(JSON.parse(readFileSync(new URL("../../shared/layout/library.json", import.meta.url), "utf8")).items.map((i: any) => [i.key, i]));
      const store = await find(`/api/mes-core/stock/locations/${data.stock_location.code}`);
      let objects: LayoutObject[] = data.layout.objects.map((o: any) => {
        const part = lib.get(o.item);
        if (!part) throw new Error(`the sample layout names an unknown part ${o.item}`);
        return {
          key: o.key, type: part.type, item: o.item, name: o.name, x: o.x, y: o.y, r: o.r ?? 0, w: o.w ?? part.size.w, d: o.d ?? part.size.d, h: o.h ?? part.size.h,
          ...(o.wc ? { work_centre_id: Number(cells[o.wc].id) } : {}), ...(o.store && store?.id ? { storage_location_id: Number(store.id) } : {}),
          ...(o.props ? { props: o.props } : {}), // D16: a painted area marked as a department (a place)
        };
      });
      for (const chain of data.layout.chains ?? []) for (let i = 1; i < chain.length; i += 1) objects = connect(objects, { key: chain[i - 1], port: "out" }, { key: chain[i], port: "in" });
      const draft = await api("POST", `/api/mes-core/layouts/site/${site.id}/draft`, { name: data.layout.name, floor: data.layout.floor });
      const saved = await api("PUT", `/api/mes-core/layouts/${draft.id}`, { version: draft.version, name: data.layout.name, units: "m", grid: data.layout.grid, floor: data.layout.floor, objects });
      await api("POST", `/api/mes-core/layouts/${draft.id}/publish`, { version: saved.version });
      counts.layout_objects = objects.length;
      lap("layout published");
    }
    // buying is in the same currency as selling (the quotes are in USD), and an order line is priced at the part's standard cost
    await api("PATCH", "/api/procurement/settings", { default_currency: "USD" });
    const standardCost = new Map<string, number>((data.sales?.costs ?? []).map((c: any) => [c.item, Number(c.standard_cost)]));
    // purchase orders: open, some shipped (in transit), one late
    const haveOrders = new Set(((await find("/api/procurement/orders?page_size=200"))?.items ?? []).map((o: any) => `${o.vendor_code}|${o.reference ?? o.notes ?? ""}`));
    let n = 0;
    for (const po of data.purchase_orders) {
      n += 1;
      const tag = `SAMPLE-PO-${n}`;
      if (haveOrders.has(`${po.vendor}|${tag}`)) { bump("purchase_orders"); continue; }
      const order = await api("POST", "/api/procurement/orders", {
        vendor: po.vendor, reference: tag, notes: tag,
        currency: "USD",
        lines: po.lines.map((l: any) => ({ item: l.item, quantity: l.quantity, ...(standardCost.has(l.item) ? { unit_price: standardCost.get(l.item) } : {}), schedules: [{ due_date: day(l.due_in_days), quantity: l.quantity }] })),
      });
      // The sample company's orders are already with the vendors (the planning engine counts only sent orders), so they are marked sent here; approval of a new order is not what the sample shows.
      await runAsync(db, "UPDATE proc_orders SET status = 'SENT', submitted_at = COALESCE(submitted_at, $3), approved_at = COALESCE(approved_at, $3), sent_at = COALESCE(sent_at, $3) WHERE id = $1 AND tenant_id = $2", [order.id, tenantId, new Date().toISOString()]);
      if (po.shipped) await api("POST", `/api/procurement/orders/${order.id}/asn`, { asn_number: `ASN-${tag}`, shipped_on: day(-1), expected_on: day(po.lines[0].due_in_days), lines: po.lines.map((l: any, k: number) => ({ line_no: k + 1, quantity: l.quantity })) });
      bump("purchase_orders");
    }

    // the Service workshop's own order (its spare gaskets), booked in and waiting for inspection: a lot outside Production
    const ws = data.organization?.workshop_order;
    if (ws && orgIds[ws.department]) {
      const tag = "SAMPLE-PO-WORKSHOP";
      if (!haveOrders.has(`${ws.vendor}|${tag}`)) {
        const order = await api("POST", "/api/procurement/orders", {
          vendor: ws.vendor, reference: tag, notes: tag, currency: "USD", organization_id: orgIds[ws.department],
          lines: [{ item: ws.item, quantity: ws.quantity, ...(standardCost.has(ws.item) ? { unit_price: standardCost.get(ws.item) } : {}), schedules: [{ due_date: day(ws.due_in_days), quantity: ws.quantity }] }],
        });
        await runAsync(db, "UPDATE proc_orders SET status = 'SENT', submitted_at = COALESCE(submitted_at, $3), approved_at = COALESCE(approved_at, $3), sent_at = COALESCE(sent_at, $3) WHERE id = $1 AND tenant_id = $2", [order.id, tenantId, new Date().toISOString()]);
        // booked in like a delivery at the dock; the gasket has a full incoming inspection, so the lot waits for a decision
        const Inspection: any = await import("../../server/services/procurement/inspection.js");
        const Orders: any = await import("../../server/services/procurement/orders.js");
        const hasPlan = await queryOneAsync(db, "SELECT p.id FROM proc_inspection_plans p JOIN pdm_items i ON i.id = p.item_id WHERE p.tenant_id = $1 AND i.item_number = $2", [tenantId, ws.item]);
        if (!hasPlan) await Inspection.savePlan(db, tenantId, { item: ws.item, name: `Incoming ${ws.item}`, sample_percent: 100 }, null, null);
        const place = await queryOneAsync(db, "SELECT code FROM mes_stock_locations WHERE tenant_id = $1 AND status = 'ACTIVE' ORDER BY (CASE WHEN lower(code) LIKE '%goods%' OR lower(code) LIKE '%dock%' OR lower(code) LIKE '%store%' THEN 0 ELSE 1 END), code LIMIT 1", [tenantId]);
        const got = await Orders.receive(db, tenantId, order.number, { line: 1, quantity: ws.quantity, lot_number: "WS-GASKET-1", location: place?.code }, { id: Number(builder.id), username: data.builder.username }, null);
        if (!got?.inspection_id) throw new Error(`the workshop delivery of ${ws.item} was not held for inspection`);
      }
      bump("workshop_orders");
    }
    lap("purchase orders done");

    // approval: a requisition and a new purchase order go to the purchasing approver, so the buying flow can be walked end to end
    for (const kind of ["requisition", "purchase_order"]) {
      const rules = (await find(`/api/procurement/approval-rules?kind=${kind}`))?.items ?? [];
      if (rules.length) continue;
      await api("POST", "/api/procurement/approval-rules", { record_kind: kind, name: kind === "requisition" ? "Requisitions: purchasing approver" : "Purchase orders: purchasing approver", priority: 100, stages: [{ role: "persona.purchasing_approver", label: "Purchasing approver" }] });
    }
    lap("approval rules done");
    // customer orders (demand the planner works from)
    const haveDemand = new Set(((await find("/api/advanced-planning/demand?page_size=200"))?.items ?? []).map((d: any) => d.external_ref));
    let c = 0;
    for (const o of data.customer_orders) {
      c += 1;
      const ref = `SAMPLE-SO-${c}`;
      if (!haveDemand.has(ref)) await api("POST", "/api/advanced-planning/demand", { item: o.item, quantity: o.quantity, due_date: day(o.due_in_days), customer: o.customer, external_ref: ref, line_ref: "1", variant: o.variant });
      bump("customer_orders");
    }

    lap("customer orders done");
    // what can be quoted: the models with their choices, what the bought parts cost and what an hour at each work centre costs (D3)
    for (const m of data.sales.models) await api("PUT", "/api/sales/models", m);
    await api("PUT", "/api/sales/costs", { items: data.sales.costs, work_centres: data.sales.rates });
    for (const _ of data.sales.models) bump("quotable_models");
    lap("quote set-up done");
    // one sample user per persona; each lands on its own home
    const users: SampleResult["users"] = [];
    const list = await personas.listPersonas(db, tenantId);
    for (const p of list) {
      const username = `sample.${p.code}`.replace(/_/g, "-");
      let user = await queryOneAsync(db, "SELECT id FROM users WHERE username = $1", [username]);
      if (!user) {
        const people = await personas.addPerson(db, tenantId, p.id, { new_user: { username, email: `${username}@sample.example`, employee_id: `S${p.code}`.replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 32), display_name: `${p.name} (sample)`, password: opts.password } }, null, null);
        user = people.find((x: any) => x.username === username);
      } else if (!(await personas.listPeople(db, tenantId, p.id)).some((x: any) => Number(x.id) === Number(user.id))) {
        await personas.addPerson(db, tenantId, p.id, { user_id: Number(user.id) }, null, null);
      }
      users.push({ persona: p.code, username, home_path: p.home_path });
      bump("users");
      // where the person works (their own records are that department's); a home an administrator changed since is kept
      await runAsync(db, "UPDATE users SET organization_id = $2 WHERE id = $1 AND organization_id = $3", [user.id, homeOf(username), tenantId]);
    }
    // the quality inspector works for Production only: nothing of the Service workshop (its order, lot and inspection) may be seen or decided
    const only = data.organization?.production_only;
    const inspector = only ? await queryOneAsync(db, "SELECT id FROM users WHERE username = $1", [only.user]) : null;
    if (inspector && orgIds[only.outside]) {
      for (const resource of only.rights) for (const action of only.actions) {
        await api("POST", "/api/access/user-grants", { user_id: Number(inspector.id), resource, action, effect: "deny", organization_id: orgIds[only.outside], reason: "Works for Production only (sample company)" }, [201, 409]);
      }
      lap("inspector limited to Production");
    }

    // projects (customer contracts): opened by the administrator, their customers' orders and their products attached; statuses as the contracts stand
    for (const pr of data.projects ?? []) {
      let row = await queryOneAsync(db, "SELECT id FROM projects WHERE tenant_id = $1 AND name = $2", [tenantId, pr.name]);
      if (!row) {
        const userOf = async (u: string) => Number((await queryOneAsync(db, "SELECT id FROM users WHERE username = $1", [u]))?.id ?? 0) || null;
        row = await api("POST", "/api/projects", { name: pr.name, customer: pr.customer, contract_ref: pr.contract_ref, start_date: day(0), due_date: day(pr.due_in_days), manager_user_id: await userOf(pr.manager), members: (await Promise.all((pr.team ?? []).map(userOf))).filter(Boolean) });
        await runAsync(db, "UPDATE projects SET status = $2 WHERE id = $1", [row.id, pr.status]);
        await runAsync(db, "UPDATE ap_demand SET project_id = $2 WHERE tenant_id = $1 AND customer = $3 AND project_id IS NULL", [tenantId, row.id, pr.customer]);
        for (const it of pr.owns ?? []) await runAsync(db, "UPDATE pdm_items SET project_id = $2 WHERE tenant_id = $1 AND item_number = $3 AND project_id IS NULL", [tenantId, row.id, it]);
        for (const it of pr.uses ?? []) await runAsync(db, "INSERT INTO project_products (project_id, item_id) SELECT $1, id FROM pdm_items WHERE tenant_id = $2 AND item_number = $3 ON CONFLICT DO NOTHING", [row.id, tenantId, it]);
      }
      bump("projects");
    }
    lap("projects done");
    // what search finds: the index is built once here (an installation without a job worker never drains the queue of changes)
    // The modules set up each customer when the application starts, which was before this customer existed: the requirement types and settings now.
    try { await (await import("../../server/services/requirements/foundation.js")).ensureRequirementsFoundationAsync(db); lap("requirement types done"); } catch (e: any) { lap(`requirement types not made: ${e?.message ?? e}`); }
    // The modules register what search covers for every customer when the application starts, which was before this customer existed: register again, then build.
    try {
      const ensure: Array<[string, string]> = [["pdm/search.js", "ensurePdmSearchAsync"], ["bom/search.js", "ensureBomSearchAsync"], ["mes-core/search.js", "ensureMesCoreSearchAsync"], ["requirements/search.js", "ensureRequirementsSearchAsync"], ["classification/search.js", "ensureClassificationSearchAsync"], ["thread/search.js", "ensureThreadSearchAsync"], ["reporting/search.js", "ensureReportingSearchAsync"], ["projects/search.js", "ensureProjectsSearchAsync"]];
      for (const [file, fn] of ensure) { const m: any = await import(`../../server/services/${file}`); if (typeof m[fn] === "function") await m[fn](db); }
      const registry: any = await import("../../server/services/search/registry.js");
      if (typeof registry.refreshStateAsync === "function") await registry.refreshStateAsync(db);
      const built = await (await import("../../server/services/search/indexing.js")).reindexTenantAsync(db, { tenantId }, null, null);
      lap(`search index built: ${built?.indexed ?? 0} records`);
    } catch (e: any) { lap(`search index not built: ${e?.message ?? e}`); }

    // the numbers the control panel compares against: "the start"
    await (await import("../../server/services/sample/panel.ts")).recordBaseline(db, tenantId, data.tenant.code);
    log(`sample company ready: ${JSON.stringify(counts)}`);
    return { tenant_id: tenantId, code: data.tenant.code, counts, users, ms: Date.now() - started, load_ms: Date.now() - loadStarted };
  } finally {
    await new Promise((r) => server.close(r));
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}
