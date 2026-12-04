// The control-plane operations: cell catalogue, tenant placement and provisioning, module entitlements, usage, routing.
//
// The catalogue is the source of truth for "which customer is in which cell" and "which modules they bought". Every change
// to a cell is idempotent and retried by `reconcile()`, so a cell that is down or a crash half-way never leaves a customer
// stuck: the row says what is still to be done.
import { tx } from "./db.js";
import { chooseCell, PlacementError } from "./placement.js";

export class ControlPlaneError extends Error {
  constructor(status, message, detail = {}) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

const SLUG = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;
const MODULE = /^[a-z][a-z0-9_.-]{1,63}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const CELL_KINDS = ["shared", "dedicated"];
export const PLACEMENTS = ["shared-account", "dedicated-account"];
export const CELL_STATUSES = ["active", "draining", "offline"];
export const SOURCES = ["contract", "trial", "operator"];
const PLACEMENT_LOCK = 7001;
// Metrics that are totals per day (summed over a period); the others (records, storage) are the latest day's figure.
const COUNTER_METRICS = ["ai_tokens", "ai_cost_micros"];
const today = () => new Date().toISOString().slice(0, 10);
const dayBefore = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

function need(cond, field, reason) {
  if (!cond) throw new ControlPlaneError(400, "Invalid request", { field, reason });
}

function entitlementBody(body = {}) {
  const source = body.source ?? "contract";
  need(SOURCES.includes(source), "source", SOURCES.join("|"));
  need(body.enabled === undefined || typeof body.enabled === "boolean", "enabled", "boolean");
  for (const f of ["valid_from", "valid_to"]) need(body[f] == null || DAY.test(String(body[f])), f, "YYYY-MM-DD");
  need(!(body.valid_from && body.valid_to) || body.valid_to >= body.valid_from, "valid_to", "before valid_from");
  return { enabled: body.enabled !== false, source, valid_from: body.valid_from || null, valid_to: body.valid_to || null };
}

/** cellClientFor(cellRow) returns the client of cell-client.js (injected so tests and operators can swap it). */
export function createControlPlane({ pool, cellClientFor }) {
  async function event(client, action, { tenantId = null, cellId = null, detail = {} } = {}) {
    await client.query("INSERT INTO cp_events (tenant_id, cell_id, action, detail) VALUES ($1, $2, $3, $4)", [tenantId, cellId, action, JSON.stringify(detail)]);
  }

  async function cellRow(idOrCode) {
    const col = /^[0-9]+$/.test(String(idOrCode)) ? "id" : "code"; // codes and slugs start with a letter
    const { rows } = await pool.query(`SELECT * FROM cp_cells WHERE ${col} = $1`, [idOrCode]);
    if (!rows[0]) throw new ControlPlaneError(404, "Cell not found");
    return rows[0];
  }

  async function tenantRow(slugOrId) {
    const col = /^[0-9]+$/.test(String(slugOrId)) ? "id" : "slug";
    const { rows } = await pool.query(`SELECT * FROM cp_tenants WHERE ${col} = $1`, [slugOrId]);
    if (!rows[0]) throw new ControlPlaneError(404, "Tenant not found");
    return rows[0];
  }

  // ── Cells ────────────────────────────────────────────────────────────────
  async function addCell(body = {}) {
    need(/^[a-z][a-z0-9-]{0,38}[a-z0-9]$/.test(String(body.code || "")), "code", "lowercase letters, digits, hyphens");
    need(CELL_KINDS.includes(body.kind), "kind", CELL_KINDS.join("|"));
    need(body.region && String(body.region).length <= 40, "region", "required");
    const placement = body.placement ?? (body.kind === "dedicated" ? "dedicated-account" : "shared-account");
    need(PLACEMENTS.includes(placement), "placement", PLACEMENTS.join("|"));
    need(!(body.kind === "shared" && placement === "dedicated-account"), "placement", "a shared cell lives in a shared account");
    let url;
    try {
      url = new URL(body.api_url);
    } catch {
      url = null;
    }
    need(url && ["http:", "https:"].includes(url.protocol), "api_url", "an http(s) URL");
    const capacity = body.capacity_tenants ?? (body.kind === "dedicated" ? 1 : 40);
    need(Number.isInteger(capacity) && capacity > 0, "capacity_tenants", "a positive integer");
    try {
      const { rows } = await pool.query(
        `INSERT INTO cp_cells (code, kind, region, placement, api_url, capacity_tenants) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [body.code, body.kind, body.region, placement, url.toString().replace(/\/+$/, ""), capacity]
      );
      await event(pool, "cell.add", { cellId: rows[0].id, detail: { code: body.code, kind: body.kind } });
      return rows[0];
    } catch (err) {
      if (err.code === "23505") throw new ControlPlaneError(409, "A cell with this code exists");
      throw err;
    }
  }

  async function setCellStatus(code, status) {
    need(CELL_STATUSES.includes(status), "status", CELL_STATUSES.join("|"));
    const { rows } = await pool.query("UPDATE cp_cells SET status = $2 WHERE code = $1 RETURNING *", [code, status]);
    if (!rows[0]) throw new ControlPlaneError(404, "Cell not found");
    await event(pool, "cell.status", { cellId: rows[0].id, detail: { status } });
    return rows[0];
  }

  async function listCells() {
    const { rows } = await pool.query(
      `SELECT c.*, COUNT(t.id)::int AS tenants FROM cp_cells c LEFT JOIN cp_tenants t ON t.cell_id = c.id GROUP BY c.id ORDER BY c.code`
    );
    return rows;
  }

  // ── Tenants ──────────────────────────────────────────────────────────────
  /** Place a customer and record what they bought. The cell itself is set up by provision(), at once and again on retry. */
  async function createTenant(body = {}) {
    need(SLUG.test(String(body.slug || "")), "slug", "3-40 chars: lowercase letters, digits, hyphens");
    need(body.name && String(body.name).length <= 120, "name", "required");
    const kind = body.kind ?? "shared";
    const modules = body.modules ?? [];
    need(Array.isArray(modules), "modules", "an array");
    const entitlements = modules.map((m) => {
      need(MODULE.test(String(m?.module_code || "")), "modules.module_code", "invalid module code");
      return { module_code: m.module_code, ...entitlementBody(m) };
    });
    need(new Set(entitlements.map((e) => e.module_code)).size === entitlements.length, "modules", "duplicate module");

    let created;
    try {
      created = await tx(pool, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock($1)", [PLACEMENT_LOCK]);
        const { rows: cells } = await client.query(
          `SELECT c.*, COUNT(t.id)::int AS tenants FROM cp_cells c LEFT JOIN cp_tenants t ON t.cell_id = c.id GROUP BY c.id`
        );
        const cell = chooseCell(cells, { kind, cell: body.cell || null });
        const { rows } = await client.query(
          `INSERT INTO cp_tenants (slug, name, cell_id, plan) VALUES ($1,$2,$3,$4) RETURNING *`,
          [body.slug, body.name, cell.id, body.plan || "standard"]
        );
        for (const e of entitlements) {
          await client.query(
            `INSERT INTO cp_entitlements (tenant_id, module_code, enabled, source, valid_from, valid_to) VALUES ($1,$2,$3,$4,$5,$6)`,
            [rows[0].id, e.module_code, e.enabled, e.source, e.valid_from, e.valid_to]
          );
        }
        await event(client, "tenant.create", { tenantId: rows[0].id, cellId: cell.id, detail: { slug: body.slug, cell: cell.code } });
        return rows[0];
      });
    } catch (err) {
      if (err instanceof PlacementError) throw new ControlPlaneError(409, err.message, { code: err.code });
      if (err.code === "23505") throw new ControlPlaneError(409, "A customer with this slug exists");
      throw err;
    }
    return provision(created.id);
  }

  /** Create the customer in its cell and push the entitlements. Idempotent; on failure the row says why and reconcile() retries. */
  async function provision(tenantId) {
    const tenant = await tenantRow(Number(tenantId));
    if (tenant.status === "suspended") return describeTenant(tenant.id);
    const cell = await cellRow(tenant.cell_id);
    try {
      const client = cellClientFor(cell);
      const remote = await client.ensureTenant({ code: tenant.slug, name: tenant.name });
      await pool.query("UPDATE cp_tenants SET cell_tenant_id = $2, status = 'active', last_error = NULL, updated_at = now() WHERE id = $1", [tenant.id, remote.id]);
      await event(pool, "tenant.provisioned", { tenantId: tenant.id, cellId: cell.id, detail: { cell_tenant_id: remote.id } });
    } catch (err) {
      await pool.query("UPDATE cp_tenants SET status = 'failed', last_error = $2, updated_at = now() WHERE id = $1", [tenant.id, String(err.message).slice(0, 500)]);
      await event(pool, "tenant.provision_failed", { tenantId: tenant.id, cellId: cell.id, detail: { error: String(err.message).slice(0, 500) } });
      return describeTenant(tenant.id);
    }
    await syncEntitlements(tenant.id);
    return describeTenant(tenant.id);
  }

  // ── Entitlements ─────────────────────────────────────────────────────────
  async function syncEntitlements(tenantId) {
    const tenant = await tenantRow(Number(tenantId));
    const out = { synced: 0, failed: 0 };
    if (!tenant.cell_tenant_id || tenant.status === "provisioning" || tenant.status === "failed") return out;
    const cell = await cellRow(tenant.cell_id);
    const { rows } = await pool.query("SELECT module_code, enabled, source, valid_from::text AS valid_from, valid_to::text AS valid_to, removed FROM cp_entitlements WHERE tenant_id = $1 AND sync_state <> 'synced' ORDER BY module_code", [tenant.id]);
    if (!rows.length) return out;
    const client = cellClientFor(cell);
    for (const e of rows) {
      try {
        if (e.removed) {
          try {
            await client.removeModule(tenant.cell_tenant_id, e.module_code);
          } catch (err) {
            if (err.status !== 404) throw err; // already gone in the cell
          }
          await pool.query("DELETE FROM cp_entitlements WHERE tenant_id = $1 AND module_code = $2", [tenant.id, e.module_code]);
        } else {
          await client.putModule(tenant.cell_tenant_id, e.module_code, {
            enabled: e.enabled,
            source: e.source,
            valid_from: e.valid_from,
            valid_to: e.valid_to,
          });
          await pool.query("UPDATE cp_entitlements SET sync_state = 'synced', synced_at = now() WHERE tenant_id = $1 AND module_code = $2", [tenant.id, e.module_code]);
        }
        out.synced += 1;
      } catch (err) {
        out.failed += 1;
        await pool.query("UPDATE cp_entitlements SET sync_state = 'failed' WHERE tenant_id = $1 AND module_code = $2", [tenant.id, e.module_code]);
        await event(pool, "entitlement.sync_failed", { tenantId: tenant.id, cellId: cell.id, detail: { module: e.module_code, error: String(err.message).slice(0, 300) } });
      }
    }
    return out;
  }

  async function setEntitlement(slug, moduleCode, body = {}) {
    need(MODULE.test(String(moduleCode)), "module_code", "invalid module code");
    const e = entitlementBody(body);
    const tenant = await tenantRow(slug);
    await pool.query(
      `INSERT INTO cp_entitlements (tenant_id, module_code, enabled, source, valid_from, valid_to, sync_state, removed, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,'pending',FALSE,now())
       ON CONFLICT (tenant_id, module_code) DO UPDATE SET enabled = $3, source = $4, valid_from = $5, valid_to = $6, sync_state = 'pending', removed = FALSE, updated_at = now()`,
      [tenant.id, moduleCode, e.enabled, e.source, e.valid_from, e.valid_to]
    );
    await event(pool, "entitlement.set", { tenantId: tenant.id, detail: { module: moduleCode, ...e } });
    await syncEntitlements(tenant.id);
    return describeTenant(tenant.id);
  }

  async function removeEntitlement(slug, moduleCode) {
    const tenant = await tenantRow(slug);
    const { rowCount } = await pool.query("UPDATE cp_entitlements SET removed = TRUE, sync_state = 'pending', updated_at = now() WHERE tenant_id = $1 AND module_code = $2", [tenant.id, moduleCode]);
    if (!rowCount) throw new ControlPlaneError(404, "Entitlement not found");
    await event(pool, "entitlement.remove", { tenantId: tenant.id, detail: { module: moduleCode } });
    await syncEntitlements(tenant.id);
    return describeTenant(tenant.id);
  }

  // ── Suspend / resume ─────────────────────────────────────────────────────
  async function setSuspended(slug, suspended) {
    const tenant = await tenantRow(slug);
    if (!tenant.cell_tenant_id) throw new ControlPlaneError(409, "The customer is not provisioned in a cell yet");
    const cell = await cellRow(tenant.cell_id);
    try {
      await cellClientFor(cell).setTenantActive(tenant.cell_tenant_id, !suspended);
    } catch (err) {
      // The catalogue must not claim a state the cell does not have.
      throw new ControlPlaneError(502, `The cell did not accept the change: ${err.message}`);
    }
    await pool.query("UPDATE cp_tenants SET status = $2, updated_at = now() WHERE id = $1", [tenant.id, suspended ? "suspended" : "active"]);
    await event(pool, suspended ? "tenant.suspend" : "tenant.resume", { tenantId: tenant.id, cellId: cell.id });
    if (!suspended) await syncEntitlements(tenant.id);
    return describeTenant(tenant.id);
  }

  // ── Moving a customer to another cell ────────────────────────────────────
  // 1. startMove: the customer is suspended in its current cell (no writes while the data moves) and marked "moving"; the catalogue
  //    names the target cell. 2. The operator restores the customer's backup into the target cell (ops/backup, docs/BACKUP_AND_RECOVERY.md).
  // 3. completeMove: the target cell must know the customer; the catalogue switches to it, resumes the customer there and pushes the
  //    entitlements. The old copy stays suspended in the source cell until an operator removes it. cancelMove puts the customer back.
  // Until completeMove, routing answers "moving" (503) and the customer is not served from either cell.
  async function startMove(slug, body = {}) {
    need(body.cell, "cell", "the code of the target cell");
    const tenant = await tenantRow(slug);
    if (tenant.status !== "active") throw new ControlPlaneError(409, `Only an active customer can be moved (it is ${tenant.status})`);
    const from = await cellRow(tenant.cell_id);
    const to = await cellRow(String(body.cell));
    if (from.id === to.id) throw new ControlPlaneError(409, "The customer is already in that cell");
    let target;
    try {
      const { rows: cells } = await pool.query(`SELECT c.*, COUNT(t.id)::int AS tenants FROM cp_cells c LEFT JOIN cp_tenants t ON t.cell_id = c.id GROUP BY c.id`);
      target = chooseCell(cells, { kind: to.kind, cell: to.code });
    } catch (err) {
      if (err instanceof PlacementError) throw new ControlPlaneError(409, err.message, { code: err.code });
      throw err;
    }
    try {
      await cellClientFor(from).setTenantActive(tenant.cell_tenant_id, false);
    } catch (err) {
      throw new ControlPlaneError(502, `The current cell did not accept the suspension: ${err.message}`);
    }
    let move;
    try {
      move = await tx(pool, async (client) => {
        const { rows } = await client.query(
          "INSERT INTO cp_moves (tenant_id, from_cell_id, to_cell_id, from_cell_tenant_id, note) VALUES ($1,$2,$3,$4,$5) RETURNING *",
          [tenant.id, from.id, target.id, tenant.cell_tenant_id, String(body.note || "").slice(0, 500)]
        );
        await client.query("UPDATE cp_tenants SET status = 'moving', updated_at = now() WHERE id = $1", [tenant.id]);
        await event(client, "tenant.move_started", { tenantId: tenant.id, cellId: from.id, detail: { from: from.code, to: target.code } });
        return rows[0];
      });
    } catch (err) {
      await cellClientFor(from).setTenantActive(tenant.cell_tenant_id, true).catch(() => {}); // do not leave the customer suspended for nothing
      if (err.code === "23505") throw new ControlPlaneError(409, "This customer already has a move in progress");
      throw err;
    }
    return { move: { id: move.id, state: move.state, from: from.code, to: target.code, from_cell_tenant_id: move.from_cell_tenant_id }, tenant: await describeTenant(tenant.id) };
  }

  async function openMove(tenant) {
    const { rows } = await pool.query("SELECT * FROM cp_moves WHERE tenant_id = $1 AND state = 'started'", [tenant.id]);
    if (!rows[0]) throw new ControlPlaneError(409, "This customer has no move in progress");
    return rows[0];
  }

  async function completeMove(slug, body = {}) {
    const tenant = await tenantRow(slug);
    const move = await openMove(tenant);
    const to = await cellRow(move.to_cell_id);
    let remote;
    try {
      const client = cellClientFor(to);
      remote = await client.ensureTenant({ code: tenant.slug, name: tenant.name });
      if (body.cell_tenant_id !== undefined && Number(body.cell_tenant_id) !== Number(remote.id)) {
        throw new Error(`the target cell knows the customer as ${remote.id}, not ${body.cell_tenant_id}`);
      }
      await client.setTenantActive(remote.id, true);
    } catch (err) {
      throw new ControlPlaneError(502, `The target cell is not ready: ${err.message}`);
    }
    await tx(pool, async (client) => {
      await client.query("UPDATE cp_tenants SET cell_id = $2, cell_tenant_id = $3, status = 'active', last_error = NULL, updated_at = now() WHERE id = $1", [tenant.id, to.id, remote.id]);
      await client.query("UPDATE cp_entitlements SET sync_state = 'pending' WHERE tenant_id = $1", [tenant.id]);
      await client.query("UPDATE cp_moves SET state = 'completed', finished_at = now() WHERE id = $1", [move.id]);
      await event(client, "tenant.move_completed", { tenantId: tenant.id, cellId: to.id, detail: { from_cell_id: move.from_cell_id, cell_tenant_id: remote.id, old_copy: "suspended in the source cell until an operator removes it" } });
    });
    await syncEntitlements(tenant.id);
    return describeTenant(tenant.id);
  }

  async function cancelMove(slug) {
    const tenant = await tenantRow(slug);
    const move = await openMove(tenant);
    const from = await cellRow(move.from_cell_id);
    try {
      await cellClientFor(from).setTenantActive(move.from_cell_tenant_id, true);
    } catch (err) {
      throw new ControlPlaneError(502, `The current cell did not accept the change: ${err.message}`);
    }
    await tx(pool, async (client) => {
      await client.query("UPDATE cp_tenants SET status = 'active', updated_at = now() WHERE id = $1", [tenant.id]);
      await client.query("UPDATE cp_moves SET state = 'cancelled', finished_at = now() WHERE id = $1", [move.id]);
      await event(client, "tenant.move_cancelled", { tenantId: tenant.id, cellId: from.id });
    });
    return describeTenant(tenant.id);
  }

  async function moves(slug) {
    const tenant = await tenantRow(slug);
    const { rows } = await pool.query(
      `SELECT m.id, m.state, f.code AS "from", t.code AS "to", m.note, m.started_at, m.finished_at
         FROM cp_moves m JOIN cp_cells f ON f.id = m.from_cell_id JOIN cp_cells t ON t.id = m.to_cell_id WHERE m.tenant_id = $1 ORDER BY m.id DESC`,
      [tenant.id]
    );
    return rows;
  }

  // ── Reading ──────────────────────────────────────────────────────────────
  async function describeTenant(id) {
    const tenant = await tenantRow(Number(id));
    const cell = await cellRow(tenant.cell_id);
    const { rows: entitlements } = await pool.query(
      "SELECT module_code, enabled, source, valid_from::text AS valid_from, valid_to::text AS valid_to, sync_state, removed FROM cp_entitlements WHERE tenant_id = $1 ORDER BY module_code",
      [tenant.id]
    );
    return {
      id: tenant.id,
      slug: tenant.slug,
      name: tenant.name,
      plan: tenant.plan,
      status: tenant.status,
      last_error: tenant.last_error,
      cell: { code: cell.code, kind: cell.kind, region: cell.region, placement: cell.placement },
      entitlements,
    };
  }

  async function getTenant(slug) {
    return describeTenant((await tenantRow(slug)).id);
  }

  async function listTenants({ status = null, cell = null } = {}) {
    const { rows } = await pool.query(
      `SELECT t.slug, t.name, t.plan, t.status, t.last_error, c.code AS cell, c.region
         FROM cp_tenants t JOIN cp_cells c ON c.id = t.cell_id
        WHERE ($1::text IS NULL OR t.status = $1) AND ($2::text IS NULL OR c.code = $2) ORDER BY t.slug`,
      [status, cell]
    );
    return rows;
  }

  /** Where does this customer log in? Only what a browser needs; nothing for a customer that is not live. */
  async function route(slug) {
    const { rows } = await pool.query(
      `SELECT t.status, c.code, c.region, c.api_url, c.status AS cell_status
         FROM cp_tenants t JOIN cp_cells c ON c.id = t.cell_id WHERE t.slug = $1`,
      [String(slug)]
    );
    const r = rows[0];
    if (!r) throw new ControlPlaneError(404, "Unknown customer");
    if (r.status !== "active") throw new ControlPlaneError(r.status === "suspended" ? 403 : 503, `Customer is ${r.status}`);
    if (r.cell_status === "offline") throw new ControlPlaneError(503, "The customer's cell is offline");
    return { cell: r.code, region: r.region, api_url: r.api_url };
  }

  // ── Usage ────────────────────────────────────────────────────────────────
  /** Ask the cell for today's and yesterday's figures and keep them. Counters per day; gauges are the latest of the day. */
  async function pullUsage(slug, { days = 2 } = {}) {
    const tenant = await tenantRow(slug);
    if (tenant.status !== "active" || !tenant.cell_tenant_id) return { stored: 0 };
    const client = cellClientFor(await cellRow(tenant.cell_id));
    await client.snapshotUsage(tenant.cell_tenant_id);
    let stored = 0;
    for (let i = 0; i < days; i += 1) {
      const day = i === 0 ? today() : dayBefore(i);
      const out = await client.usage(tenant.cell_tenant_id, day, day);
      for (const [moduleCode, metrics] of Object.entries(out?.modules || {})) {
        for (const [metric, value] of Object.entries(metrics)) {
          if (metric.endsWith("_day") || !Number.isFinite(Number(value))) continue;
          await pool.query(
            `INSERT INTO cp_usage_daily (tenant_id, module_code, metric, day, value) VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT (tenant_id, module_code, metric, day) DO UPDATE SET value = EXCLUDED.value`,
            [tenant.id, moduleCode, metric, day, Number(value)]
          );
          stored += 1;
        }
      }
    }
    return { stored };
  }

  /** Per module and metric over a period: counters are summed, gauges (records, storage) are the latest day's figure. */
  async function usageReport(slug, { from, to } = {}) {
    const tenant = await tenantRow(slug);
    const end = to || today();
    const start = from || `${end.slice(0, 8)}01`;
    need(DAY.test(start) && DAY.test(end), "from/to", "YYYY-MM-DD");
    const { rows } = await pool.query(
      `SELECT module_code, metric, day::text AS day, value FROM cp_usage_daily WHERE tenant_id = $1 AND day BETWEEN $2 AND $3 ORDER BY module_code, metric, day`,
      [tenant.id, start, end]
    );
    const modules = {};
    for (const r of rows) {
      const m = (modules[r.module_code] ||= {});
      m[r.metric] = COUNTER_METRICS.some((c) => r.metric === c || r.metric.startsWith("requests_")) ? (m[r.metric] || 0) + r.value : r.value;
    }
    return { slug: tenant.slug, from: start, to: end, modules };
  }

  // ── Keeping cells and the catalogue in step ──────────────────────────────
  /** Retry what is unfinished: provisioning that failed, entitlements the cell has not got, usage for live customers. */
  async function reconcile({ usage = true } = {}) {
    const out = { provisioned: 0, entitlements: 0, usage: 0, errors: 0 };
    const { rows } = await pool.query(
      `SELECT t.id, t.slug, t.status FROM cp_tenants t JOIN cp_cells c ON c.id = t.cell_id WHERE t.status IN ('provisioning','failed','active') AND c.status <> 'offline' ORDER BY t.id`
    );
    for (const t of rows) {
      try {
        if (t.status !== "active") {
          const after = await provision(t.id);
          if (after.status === "active") out.provisioned += 1;
          else out.errors += 1;
          continue;
        }
        out.entitlements += (await syncEntitlements(t.id)).synced;
        if (usage) out.usage += (await pullUsage(t.slug)).stored;
      } catch {
        out.errors += 1;
      }
    }
    return out;
  }

  async function events(slug, limit = 50) {
    const tenant = await tenantRow(slug);
    const { rows } = await pool.query("SELECT at, action, detail FROM cp_events WHERE tenant_id = $1 ORDER BY id DESC LIMIT $2", [tenant.id, Math.min(Number(limit) || 50, 200)]);
    return rows;
  }

  return {
    addCell, setCellStatus, listCells,
    createTenant, provision, getTenant, listTenants, setSuspended,
    startMove, completeMove, cancelMove, moves,
    setEntitlement, removeEntitlement, syncEntitlements,
    route, pullUsage, usageReport, reconcile, events,
  };
}
