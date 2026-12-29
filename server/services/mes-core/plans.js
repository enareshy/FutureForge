// Process plans: a numbered revision of how something is made. A plan links to the MBOM revision it builds and, optionally, to the
// BOP header it belongs to (the existing BOM engine owns both). Operations, their resources and the MBOM lines they consume are in
// operations.js. A DRAFT revision is edited; releasing it makes it immutable and supersedes the previously released revision; a
// change to a released plan is a new revision (a copy of the latest). Plans are protected records owned by an organization
// (docs/ACCESS_MANAGEMENT.md); operations follow their plan.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { resolveConfigAsync } from "../config.js";
import { defaultOwnerOrg, guardCreate, guardRecord, listFilter } from "../access-control/engine.js";
import { requireBomAccessById } from "../bom/definitions.js";
import { Revisions } from "../bom/index.js";
import { EVENT_CODES, MES_CORE_RESOURCES, OBJECT_TYPES, PLAN_STATUSES, SOURCE_MODULE } from "./constants.js";
import { invalidPlan, planConflict, planNotEditable, planNotFound, planNotReleasable } from "./errors.js";
import { publishMesEvent } from "./events.js";
import { requireItem, trackingModeOf } from "./tracking.js";
import * as v from "./validation.js";

const RESOURCE = MES_CORE_RESOURCES.plans;
const OBJECT_TYPE = OBJECT_TYPES.plan;
const bad = (message, details) => invalidPlan(message, details);

export function publicPlan(row, extras = {}) {
  return {
    id: Number(row.id),
    code: row.code,
    revision: Number(row.revision),
    name: row.name,
    description: row.description,
    status: row.status,
    organization_id: row.organization_id == null ? null : Number(row.organization_id),
    mbom_revision_id: row.mbom_revision_id == null ? null : Number(row.mbom_revision_id),
    bop_bom_id: row.bop_bom_id == null ? null : Number(row.bop_bom_id),
    item_id: row.item_id == null ? null : Number(row.item_id),
    released_at: row.released_at || null,
    released_by: row.released_by == null ? null : Number(row.released_by),
    metadata: v.parseJson(row.metadata_json, {}),
    created_by: row.created_by == null ? null : Number(row.created_by),
    created_at: row.created_at,
    updated_at: row.updated_at,
    source_module: SOURCE_MODULE,
    ...extras,
  };
}

const isId = (ref) => /^[0-9]+$/.test(String(ref).trim());

/** By id, by code (the latest revision) or by `CODE@2` (a given revision). */
export async function getPlanRow(db, tenantId, ref) {
  const key = String(ref ?? "").trim();
  if (!key) return null;
  if (isId(key)) return queryOneAsync(db, "SELECT * FROM mes_process_plans WHERE id = ? AND tenant_id = ?", [Number(key), Number(tenantId)]);
  const [code, revision] = key.split("@");
  if (revision !== undefined) {
    if (!isId(revision)) return null;
    return queryOneAsync(db, "SELECT * FROM mes_process_plans WHERE code = ? AND revision = ? AND tenant_id = ?", [code.toUpperCase(), Number(revision), Number(tenantId)]);
  }
  return queryOneAsync(db, "SELECT * FROM mes_process_plans WHERE code = ? AND tenant_id = ? ORDER BY revision DESC LIMIT 1", [code.toUpperCase(), Number(tenantId)]);
}

export async function requirePlan(db, tenantId, ref, { action = "read" } = {}) {
  const row = await getPlanRow(db, tenantId, ref);
  if (!row) throw planNotFound(ref);
  await guardRecord(db, { tenantId, resource: RESOURCE, action, objectType: OBJECT_TYPE, row });
  return row;
}

export const assertEditable = (plan) => {
  if (plan.status !== "DRAFT") throw planNotEditable(plan.status);
};

export async function listPlans(db, { tenantId, status, q, mbomRevisionId, latestOnly, code, page, pageSize } = {}) {
  const clauses = ["tenant_id = ?"];
  const params = [Number(tenantId)];
  if (status) {
    clauses.push("status = ?");
    params.push(v.oneOf(status, PLAN_STATUSES, { label: "status", fail: bad }));
  }
  if (code) {
    clauses.push("code = ?");
    params.push(String(code).trim().toUpperCase());
  }
  if (mbomRevisionId) {
    clauses.push("mbom_revision_id = ?");
    params.push(Number(mbomRevisionId));
  }
  if (q) {
    clauses.push("(code ILIKE ? OR name ILIKE ?)");
    params.push(`%${String(q).trim()}%`, `%${String(q).trim()}%`);
  }
  if (String(latestOnly) === "true") {
    clauses.push("revision = (SELECT MAX(p2.revision) FROM mes_process_plans p2 WHERE p2.tenant_id = mes_process_plans.tenant_id AND p2.code = mes_process_plans.code)");
  }
  const access = await listFilter(db, { tenantId, resource: RESOURCE, objectType: OBJECT_TYPE });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const where = `WHERE ${clauses.join(" AND ")}`;
  const { limit, offset } = v.pageOf({ page, pageSize });
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c FROM mes_process_plans ${where}`, params))?.c || 0);
  const rows = await queryAllAsync(db, `SELECT * FROM mes_process_plans ${where} ORDER BY code, revision DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  return { items: rows.map((r) => publicPlan(r)), total, page: Math.floor(offset / limit) + 1, page_size: limit, source_module: SOURCE_MODULE };
}

// The MBOM revision a plan builds: it must be visible to the caller (BOM access rules) and belong to an MBOM.
async function resolveMbomRevision(db, tenantId, id) {
  const revision = await Revisions.requireRevisionRowAsync(db, tenantId, id);
  const header = await queryOneAsync(db, "SELECT id, bom_type, bom_number FROM bom_headers WHERE id = ? AND tenant_id = ?", [revision.bom_id, Number(tenantId)]);
  if (!header || header.bom_type !== "MBOM") throw bad("mbom_revision_id must be a revision of a manufacturing BOM (MBOM)", { bom_type: header?.bom_type ?? null });
  return revision;
}

async function resolveBopHeader(db, tenantId, id) {
  const header = await requireBomAccessById(db, tenantId, id, "read");
  if (header.bom_type !== "BOP") throw bad("bop_bom_id must be a BOP", { bom_type: header.bom_type });
  return header;
}

async function assertOrganizationInTenant(db, tenantId, organizationId) {
  if (organizationId == null) return;
  const org = await queryOneAsync(db, "SELECT id FROM organizations WHERE id = ? AND (id = ? OR tenant_id = ?)", [Number(organizationId), Number(tenantId), Number(tenantId)]);
  if (!org) throw bad("organization_id is not an organization of this customer");
}

const optionalId = (value) => (value === undefined || value === null || value === "" ? null : Number(value));

// The item a plan makes: given (id or item number, which the caller must be able to read), else the item the MBOM is for, if it has one.
async function resolvePlanItem(db, tenantId, given, mbomId) {
  if (given !== undefined && given !== null && given !== "") return Number((await requireItem(db, tenantId, given)).id);
  if (mbomId == null) return null;
  const owner = await queryOneAsync(
    db,
    `SELECT i.id FROM bom_revisions r JOIN bom_headers h ON h.id = r.bom_id JOIN pdm_items i ON i.object_id = h.owner_object_id AND i.tenant_id = h.tenant_id
     WHERE r.id = ? AND r.tenant_id = ? AND h.owner_object_id IS NOT NULL LIMIT 1`,
    [Number(mbomId), Number(tenantId)]
  );
  return owner ? Number(owner.id) : null;
}

export async function createPlan(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const code = v.code(body.code, { fail: bad });
  const name = v.text(body.name, { max: 200, label: "name", required: true, fail: bad });
  const description = v.text(body.description, { max: 2000, label: "description", fail: bad });
  const metadata = v.jsonObject(body.metadata, { fail: bad });
  const mbomId = optionalId(body.mbom_revision_id);
  const bopId = optionalId(body.bop_bom_id);
  if (mbomId != null) await resolveMbomRevision(db, tenant, mbomId);
  if (bopId != null) await resolveBopHeader(db, tenant, bopId);
  const owner = body.organization_id != null && body.organization_id !== "" ? Number(body.organization_id) : defaultOwnerOrg(null);
  await assertOrganizationInTenant(db, tenant, owner);
  await guardCreate(db, { tenantId: tenant, resource: RESOURCE, ownerOrg: owner });
  const itemId = await resolvePlanItem(db, tenant, body.item ?? body.item_id, mbomId);
  if (await queryOneAsync(db, "SELECT id FROM mes_process_plans WHERE tenant_id = ? AND code = ?", [tenant, code])) {
    throw planConflict(`A process plan with code ${code} already exists; make a new revision of it instead`, { code });
  }
  const ts = nowIso();
  let id;
  try {
    const result = await runAsync(
      db,
      `INSERT INTO mes_process_plans (tenant_id, organization_id, code, revision, name, description, status, mbom_revision_id, bop_bom_id, item_id, metadata_json, created_by, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?, 'DRAFT', ?, ?, ?, ?, ?, ?, ?)`,
      [tenant, owner, code, name, description, mbomId, bopId, itemId, JSON.stringify(metadata), actor?.id ?? null, ts, ts]
    );
    id = Number(result.lastInsertId);
  } catch (error) {
    if (v.isUniqueViolation(error)) throw planConflict(`A process plan with code ${code} already exists`, { code });
    throw error;
  }
  const row = await queryOneAsync(db, "SELECT * FROM mes_process_plans WHERE id = ?", [id]);
  await writeAuditAsync(db, { actor, action: "mes.process_plan.create", resourceType: OBJECT_TYPE, resourceId: id, ip, details: { code, mbom_revision_id: mbomId, bop_bom_id: bopId, organization_id: owner } });
  await publishMesEvent(db, { eventType: EVENT_CODES.PLAN_CREATED, objectType: OBJECT_TYPE, objectId: id, tenantId: tenant, organizationId: owner, payload: { code, revision: 1 } }, actor);
  return publicPlan(row);
}

/** Totals of a plan's operations (per unit and for a quantity). */
async function planTotals(db, planId) {
  const t = await queryOneAsync(
    db,
    `SELECT COUNT(*) AS operations, COALESCE(SUM(setup_minutes), 0) AS setup, COALESCE(SUM(run_minutes_per_unit), 0) AS run
     FROM mes_operations WHERE plan_id = ?`,
    [Number(planId)]
  );
  return { operations: Number(t.operations), setup_minutes: Number(t.setup), run_minutes_per_unit: Number(t.run) };
}

export async function getPlan(db, tenantId, ref) {
  const row = await requirePlan(db, tenantId, ref);
  const revisions = await queryAllAsync(db, "SELECT revision, status, id FROM mes_process_plans WHERE tenant_id = ? AND code = ? ORDER BY revision", [Number(tenantId), row.code]);
  return publicPlan(row, {
    totals: await planTotals(db, row.id),
    revisions: revisions.map((r) => ({ id: Number(r.id), revision: Number(r.revision), status: r.status })),
  });
}

export async function updatePlan(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requirePlan(db, tenant, ref, { action: "update" });
  assertEditable(row);
  if (body.code !== undefined && String(body.code).trim().toUpperCase() !== row.code) throw bad("The code of a plan cannot be changed");
  const name = v.text(body.name !== undefined ? body.name : row.name, { max: 200, label: "name", required: true, fail: bad });
  const description = v.text(body.description !== undefined ? body.description : row.description, { max: 2000, label: "description", fail: bad });
  const metadata = v.jsonObject(body.metadata !== undefined ? body.metadata : v.parseJson(row.metadata_json, {}), { fail: bad });
  let mbomId = row.mbom_revision_id == null ? null : Number(row.mbom_revision_id);
  if (body.mbom_revision_id !== undefined) {
    const next = optionalId(body.mbom_revision_id);
    if (next !== mbomId) {
      const used = await queryOneAsync(db, "SELECT COUNT(*) AS c FROM mes_operation_materials m JOIN mes_operations o ON o.id = m.operation_id WHERE o.plan_id = ?", [row.id]);
      if (Number(used.c) > 0) throw planConflict("The MBOM revision cannot change while operations consume its lines; remove those assignments first", { assigned_lines: Number(used.c) });
      if (next != null) await resolveMbomRevision(db, tenant, next);
      mbomId = next;
    }
  }
  let bopId = row.bop_bom_id == null ? null : Number(row.bop_bom_id);
  if (body.bop_bom_id !== undefined) {
    bopId = optionalId(body.bop_bom_id);
    if (bopId != null) await resolveBopHeader(db, tenant, bopId);
  }
  let owner = row.organization_id == null ? null : Number(row.organization_id);
  if (body.organization_id !== undefined && Number(body.organization_id) !== owner) {
    owner = optionalId(body.organization_id);
    await assertOrganizationInTenant(db, tenant, owner);
    await guardCreate(db, { tenantId: tenant, resource: RESOURCE, ownerOrg: owner });
  }
  let itemId = row.item_id == null ? null : Number(row.item_id);
  if (body.item !== undefined || body.item_id !== undefined) itemId = await resolvePlanItem(db, tenant, body.item ?? body.item_id, null);
  const before = publicPlan(row);
  await runAsync(
    db,
    "UPDATE mes_process_plans SET name = ?, description = ?, mbom_revision_id = ?, bop_bom_id = ?, item_id = ?, organization_id = ?, metadata_json = ?, updated_at = ? WHERE id = ? AND tenant_id = ?",
    [name, description, mbomId, bopId, itemId, owner, JSON.stringify(metadata), nowIso(), row.id, tenant]
  );
  const updated = await queryOneAsync(db, "SELECT * FROM mes_process_plans WHERE id = ?", [row.id]);
  const after = publicPlan(updated);
  await writeAuditAsync(db, { actor, action: "mes.process_plan.update", resourceType: OBJECT_TYPE, resourceId: row.id, ip, details: { code: row.code, revision: Number(row.revision), before, after } });
  await publishMesEvent(db, { eventType: EVENT_CODES.PLAN_UPDATED, objectType: OBJECT_TYPE, objectId: row.id, tenantId: tenant, organizationId: owner, payload: { code: row.code, revision: Number(row.revision) } }, actor);
  return after;
}

export async function deletePlan(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requirePlan(db, tenant, ref, { action: "delete" });
  if (row.status !== "DRAFT") throw planConflict("Only a draft process plan can be deleted; make a released one obsolete instead", { status: row.status });
  await runAsync(db, "DELETE FROM mes_process_plans WHERE id = ? AND tenant_id = ?", [row.id, tenant]);
  await writeAuditAsync(db, { actor, action: "mes.process_plan.delete", resourceType: OBJECT_TYPE, resourceId: row.id, ip, details: { code: row.code, revision: Number(row.revision) } });
  await publishMesEvent(db, { eventType: EVENT_CODES.PLAN_DELETED, objectType: OBJECT_TYPE, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { code: row.code, revision: Number(row.revision) } }, actor);
  return { deleted: true, id: Number(row.id) };
}

/**
 * Which lines of the plan's MBOM revision are assigned to an operation (consumed there) and which are not. Lines that are
 * not active are ignored. A plan without an MBOM revision has nothing to cover.
 */
export async function planCoverage(db, tenantId, ref) {
  const plan = await requirePlan(db, tenantId, ref);
  return coverageOf(db, plan);
}

async function coverageOf(db, plan) {
  if (plan.mbom_revision_id == null) return { plan_id: Number(plan.id), mbom_revision_id: null, total: 0, assigned: 0, unassigned: [], complete: true };
  const lines = await queryAllAsync(
    db,
    `SELECT l.id, l.find_number, l.child_object_id, l.child_object_type, l.quantity, l.uom, l.sequence,
            (SELECT o.code FROM mes_operation_materials m JOIN mes_operations o ON o.id = m.operation_id WHERE m.bom_line_id = l.id AND o.plan_id = ? LIMIT 1) AS operation_code
     FROM bom_lines l WHERE l.bom_revision_id = ? AND l.tenant_id = ? AND l.line_status = 'ACTIVE' ORDER BY l.sequence, l.id`,
    [plan.id, plan.mbom_revision_id, plan.tenant_id]
  );
  const unassigned = lines.filter((l) => !l.operation_code).map((l) => ({ line_id: Number(l.id), find_number: l.find_number, child_object_id: l.child_object_id, quantity: Number(l.quantity), uom: l.uom }));
  return { plan_id: Number(plan.id), mbom_revision_id: Number(plan.mbom_revision_id), total: lines.length, assigned: lines.length - unassigned.length, unassigned, complete: unassigned.length === 0 };
}

/**
 * Release a draft revision. It needs at least one operation, every operation at an active work centre, and (when the plan
 * names one) a RELEASED MBOM revision. `requireCoverage` also demands that every MBOM line is assigned to an operation;
 * otherwise the unassigned lines are returned as a warning. Releasing supersedes the previously released revision.
 */
export async function releasePlan(db, tenantId, ref, { requireCoverage = false } = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requirePlan(db, tenant, ref, { action: "update" });
  if (row.status !== "DRAFT") throw planConflict(`Only a draft can be released (this revision is ${row.status.toLowerCase()})`, { status: row.status });
  const ops = await queryAllAsync(
    db,
    `SELECT o.id, o.code, o.node_id, o.produces_item, n.status AS node_status FROM mes_operations o LEFT JOIN mes_factory_nodes n ON n.id = o.node_id WHERE o.plan_id = ? ORDER BY o.sequence`,
    [row.id]
  );
  if (!ops.length) throw planNotReleasable("A plan without operations cannot be released");
  const noCentre = ops.filter((o) => o.node_id == null).map((o) => o.code);
  if (noCentre.length) throw planNotReleasable("Every operation needs a work centre before release", { operations: noCentre });
  const inactive = ops.filter((o) => o.node_status !== "ACTIVE").map((o) => o.code);
  if (inactive.length) throw planNotReleasable("Every work centre must be active", { operations: inactive });
  if (row.mbom_revision_id != null) {
    const mbom = await queryOneAsync(db, "SELECT status FROM bom_revisions WHERE id = ? AND tenant_id = ?", [row.mbom_revision_id, tenant]);
    if (!mbom || mbom.status !== "RELEASED") throw planNotReleasable("The MBOM revision must be released first", { mbom_status: mbom?.status ?? null });
  }
  // A plan that makes a tracked item needs one operation that produces it (where serials or lots are recorded). If none is marked, the
  // last operation is, since that is where the finished item comes out.
  // production.lot_track_made_items: a part whose tracking was never set, made on a released plan, is tracked by lot, so each work order makes one lot that can be
  // traced and shipped (a part set to NONE on purpose stays untracked)
  if (row.item_id != null) {
    const on = await resolveConfigAsync(db, "production.lot_track_made_items", { tenantId: tenant }).then((c) => c.value === true || c.value === "1" || c.value === "true").catch(() => false);
    if (on && !(await queryOneAsync(db, "SELECT 1 FROM mes_item_tracking WHERE tenant_id = ? AND item_id = ?", [tenant, row.item_id]))) {
      await runAsync(db, "INSERT INTO mes_item_tracking (tenant_id, item_id, mode, updated_by) VALUES (?, ?, 'LOT', ?)", [tenant, row.item_id, actor?.id ?? null]);
    }
  }
  if (row.item_id != null && !ops.some((o) => o.produces_item)) {
    const { mode } = await trackingModeOf(db, tenant, row.item_id);
    if (mode !== "NONE") await runAsync(db, "UPDATE mes_operations SET produces_item = true, updated_at = ? WHERE id = ?", [nowIso(), ops[ops.length - 1].id]);
  }
  // An operation of a kind that requires measurements needs something to measure.
  const noChars = await queryAllAsync(
    db,
    `SELECT o.code FROM mes_operations o JOIN mes_activity_kinds k ON k.tenant_id = o.tenant_id AND k.code = o.activity_kind AND k.requires_measurements = true
     WHERE o.plan_id = ? AND NOT EXISTS (SELECT 1 FROM mes_characteristics c WHERE c.operation_id = o.id) ORDER BY o.sequence`,
    [row.id]
  );
  if (noChars.length) throw planNotReleasable("Operations of a kind that requires measurements need characteristics", { operations: noChars.map((o) => o.code) });
  const coverage = await coverageOf(db, row);
  if (requireCoverage && !coverage.complete) throw planNotReleasable("Some MBOM lines are not assigned to an operation", { unassigned: coverage.unassigned });
  const ts = nowIso();
  const superseded = await transactionAsync(db, async () => {
    const previous = await queryAllAsync(db, "SELECT id, revision FROM mes_process_plans WHERE tenant_id = ? AND code = ? AND status = 'RELEASED' AND id <> ?", [tenant, row.code, row.id]);
    await runAsync(db, "UPDATE mes_process_plans SET status = 'SUPERSEDED', updated_at = ? WHERE tenant_id = ? AND code = ? AND status = 'RELEASED' AND id <> ?", [ts, tenant, row.code, row.id]);
    await runAsync(db, "UPDATE mes_process_plans SET status = 'RELEASED', released_at = ?, released_by = ?, updated_at = ? WHERE id = ? AND tenant_id = ?", [ts, actor?.id ?? null, ts, row.id, tenant]);
    return previous.map((p) => Number(p.revision));
  });
  const updated = await queryOneAsync(db, "SELECT * FROM mes_process_plans WHERE id = ?", [row.id]);
  await writeAuditAsync(db, { actor, action: "mes.process_plan.release", resourceType: OBJECT_TYPE, resourceId: row.id, ip, details: { code: row.code, revision: Number(row.revision), superseded, unassigned_lines: coverage.unassigned.length } });
  await publishMesEvent(db, { eventType: EVENT_CODES.PLAN_RELEASED, objectType: OBJECT_TYPE, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { code: row.code, revision: Number(row.revision), superseded } }, actor);
  return publicPlan(updated, { superseded_revisions: superseded, coverage: { total: coverage.total, assigned: coverage.assigned, complete: coverage.complete, unassigned: coverage.unassigned } });
}

/** A new draft revision: a copy of the latest revision (operations, resource needs, consumed lines). Needs no open draft. */
/** The MBOM revision a new plan revision is made on, and (when it moved) old line id -> new line id for the same part. */
async function followReleasedMbom(db, tenant, revisionId) {
  if (revisionId == null) return { revisionId: null, lineMap: null };
  const rev = await queryOneAsync(db, "SELECT * FROM bom_revisions WHERE id = ? AND tenant_id = ?", [revisionId, tenant]);
  if (!rev || rev.status !== "SUPERSEDED") return { revisionId, lineMap: null };
  const now = await queryOneAsync(
    db,
    "SELECT id FROM bom_revisions WHERE tenant_id = ? AND bom_id = ? AND status = 'RELEASED' AND COALESCE(variant_code, '') = COALESCE(?, '') AND COALESCE(configuration_context, '') = COALESCE(?, '') ORDER BY id DESC LIMIT 1",
    [tenant, rev.bom_id, rev.variant_code ?? "", rev.configuration_context ?? ""]
  );
  if (!now) return { revisionId, lineMap: null };
  const oldLines = await queryAllAsync(db, "SELECT id, child_object_id, find_number FROM bom_lines WHERE bom_revision_id = ?", [rev.id]);
  const newLines = await queryAllAsync(db, "SELECT id, child_object_id, find_number FROM bom_lines WHERE bom_revision_id = ? ORDER BY id", [now.id]);
  const lineMap = new Map();
  for (const l of oldLines) {
    const same = newLines.find((n) => String(n.child_object_id) === String(l.child_object_id) && String(n.find_number ?? "") === String(l.find_number ?? ""))
      ?? newLines.find((n) => String(n.child_object_id) === String(l.child_object_id));
    if (same) lineMap.set(Number(l.id), Number(same.id));
  }
  return { revisionId: Number(now.id), lineMap };
}

export async function revisePlan(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const source = await requirePlan(db, tenant, ref, { action: "update" });
  const latest = await queryOneAsync(db, "SELECT id, revision, status FROM mes_process_plans WHERE tenant_id = ? AND code = ? ORDER BY revision DESC LIMIT 1", [tenant, source.code]);
  if (latest.status === "DRAFT") throw planConflict("This plan already has a draft revision; finish or delete it first", { revision: Number(latest.revision) });
  if (Number(latest.id) !== Number(source.id)) throw planConflict("Only the latest revision can be revised", { latest_revision: Number(latest.revision) });
  const ts = nowIso();
  // The new revision follows the bill as it is released now: when the MBOM revision the plan was made on has been superseded,
  // the draft points at the released revision of the same bill (same variant and context), and each material link moves to the
  // line for the same part there (a part the new bill no longer has loses its link).
  const mbom = await followReleasedMbom(db, tenant, source.mbom_revision_id);
  const newId = await transactionAsync(db, async () => {
    const created = await runAsync(
      db,
      `INSERT INTO mes_process_plans (tenant_id, organization_id, code, revision, name, description, status, mbom_revision_id, bop_bom_id, item_id, metadata_json, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?, ?, ?, ?, ?)`,
      [tenant, source.organization_id, source.code, Number(source.revision) + 1, source.name, source.description, mbom.revisionId, source.bop_bom_id, source.item_id, source.metadata_json, actor?.id ?? null, ts, ts]
    );
    const planId = Number(created.lastInsertId);
    const ops = await queryAllAsync(db, "SELECT * FROM mes_operations WHERE plan_id = ? ORDER BY sequence", [source.id]);
    for (const op of ops) {
      const inserted = await runAsync(
        db,
        `INSERT INTO mes_operations (tenant_id, plan_id, sequence, code, name, description, node_id, setup_minutes, run_minutes_per_unit, instructions, inspection_required, produces_item, activity_kind, setup_group, metadata_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [tenant, planId, op.sequence, op.code, op.name, op.description, op.node_id, op.setup_minutes, op.run_minutes_per_unit, op.instructions, op.inspection_required, op.produces_item, op.activity_kind, op.setup_group || "", op.metadata_json, ts, ts]
      );
      const opId = Number(inserted.lastInsertId);
      await runAsync(
        db,
        `INSERT INTO mes_operation_resources (tenant_id, operation_id, resource_id, resource_type, skill, quantity, notes, created_at)
         SELECT tenant_id, ?, resource_id, resource_type, skill, quantity, notes, ? FROM mes_operation_resources WHERE operation_id = ?`,
        [opId, ts, op.id]
      );
      await runAsync(
        db,
        `INSERT INTO mes_characteristics (tenant_id, operation_id, ref, description, zone, nominal, min_value, max_value, uom, mandatory, created_at)
         SELECT tenant_id, ?, ref, description, zone, nominal, min_value, max_value, uom, mandatory, ? FROM mes_characteristics WHERE operation_id = ?`,
        [opId, ts, op.id]
      );
      await runAsync(
        db,
        `INSERT INTO mes_operation_steps (tenant_id, operation_id, seq, text, safety, mandatory, document_item_id, created_at)
         SELECT tenant_id, ?, seq, text, safety, mandatory, document_item_id, ? FROM mes_operation_steps WHERE operation_id = ?`,
        [opId, ts, op.id]
      );
      if (!mbom.lineMap) {
        await runAsync(
          db,
          `INSERT INTO mes_operation_materials (tenant_id, operation_id, bom_line_id, notes, created_at)
           SELECT tenant_id, ?, bom_line_id, notes, ? FROM mes_operation_materials WHERE operation_id = ?`,
          [opId, ts, op.id]
        );
      } else {
        for (const m of await queryAllAsync(db, "SELECT * FROM mes_operation_materials WHERE operation_id = ?", [op.id])) {
          const line = mbom.lineMap.get(Number(m.bom_line_id));
          if (line != null) await runAsync(db, "INSERT INTO mes_operation_materials (tenant_id, operation_id, bom_line_id, notes, created_at) VALUES (?, ?, ?, ?, ?)", [m.tenant_id, opId, line, m.notes, ts]);
        }
      }
    }
    return planId;
  });
  const row = await queryOneAsync(db, "SELECT * FROM mes_process_plans WHERE id = ?", [newId]);
  await writeAuditAsync(db, { actor, action: "mes.process_plan.revise", resourceType: OBJECT_TYPE, resourceId: newId, ip, details: { code: source.code, from_revision: Number(source.revision), revision: Number(row.revision) } });
  await publishMesEvent(db, { eventType: EVENT_CODES.PLAN_REVISED, objectType: OBJECT_TYPE, objectId: newId, tenantId: tenant, organizationId: source.organization_id, payload: { code: source.code, revision: Number(row.revision) } }, actor);
  return publicPlan(row);
}

export async function obsoletePlan(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requirePlan(db, tenant, ref, { action: "update" });
  if (!["RELEASED", "SUPERSEDED"].includes(row.status)) throw planConflict(`Only a released or superseded revision can be made obsolete (this one is ${row.status.toLowerCase()})`, { status: row.status });
  await runAsync(db, "UPDATE mes_process_plans SET status = 'OBSOLETE', updated_at = ? WHERE id = ? AND tenant_id = ?", [nowIso(), row.id, tenant]);
  const updated = await queryOneAsync(db, "SELECT * FROM mes_process_plans WHERE id = ?", [row.id]);
  await writeAuditAsync(db, { actor, action: "mes.process_plan.obsolete", resourceType: OBJECT_TYPE, resourceId: row.id, ip, details: { code: row.code, revision: Number(row.revision), from: row.status } });
  await publishMesEvent(db, { eventType: EVENT_CODES.PLAN_OBSOLETED, objectType: OBJECT_TYPE, objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { code: row.code, revision: Number(row.revision) } }, actor);
  return publicPlan(updated);
}
