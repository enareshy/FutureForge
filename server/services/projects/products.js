// Products of several projects (docs/superpowers/specs/2026-12-30-projects-design.md, "Products used by several projects"):
//   - a product (a PDM item) is owned by the project that made it (pdm_items.project_id); standard catalogue parts have no project;
//   - another project that uses it unchanged links to it (project_products), added when its quote or customer order names it, or by hand;
//   - a project that needs it different copies it into itself: the item, its released bill and its released process plan, as a new product owned
//     by that project; the original and the other projects are not touched;
//   - a correction (a released change order on the product) alerts every project that owns or uses it, in its manager's and team's inbox; nothing
//     in those projects changes by itself.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { writeAuditAsync } from "../audit.js";
import { checkPermissionAsync } from "../authorization.js";
import { createItemAsync } from "../pdm/items.js";
import { publishProjectEvent } from "./events.js";
import { findProject, projectRecipients } from "./projects.js";
import { PROJECT_OBJECT } from "./constants.js";

async function projectRow(db, tenantId, ref) {
  const row = await findProject(db, tenantId, ref);
  if (!row) throw new HttpError(404, `Project ${ref} not found`);
  return row;
}

async function itemRow(db, tenantId, ref) {
  const key = String(ref ?? "").trim();
  const row = /^[0-9]+$/.test(key)
    ? await queryOneAsync(db, "SELECT * FROM pdm_items WHERE id = ? AND tenant_id = ?", [Number(key), Number(tenantId)])
    : await queryOneAsync(db, "SELECT * FROM pdm_items WHERE lower(item_number) = lower(?) AND tenant_id = ?", [key, Number(tenantId)]);
  if (!row) throw new HttpError(422, `Unknown item ${ref}`);
  return row;
}

/** The project links to products other projects own, for these items (quotes and customer orders call it with the items they name). */
export async function linkUsedProducts(db, tenantId, projectId, itemIds, actor = null) {
  if (projectId == null) return 0;
  const ids = [...new Set((itemIds ?? []).filter((x) => x != null).map(Number))];
  if (!ids.length) return 0;
  const owned = await queryAllAsync(db, `SELECT id FROM pdm_items WHERE tenant_id = ? AND id IN (${ids.map(() => "?").join(",")}) AND project_id IS NOT NULL AND project_id <> ?`, [Number(tenantId), ...ids, Number(projectId)]);
  for (const r of owned) await runAsync(db, "INSERT INTO project_products (project_id, item_id, added_by) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", [Number(projectId), Number(r.id), actor?.id ?? null]);
  return owned.length;
}

const itemOut = (r) => ({ id: Number(r.id), item_number: r.item_number, name: r.name, item_type: r.item_type, status: r.status });

export async function projectProducts(db, tenantId, projectRef) {
  const project = await projectRow(db, tenantId, projectRef);
  const owned = await queryAllAsync(db, "SELECT * FROM pdm_items WHERE tenant_id = ? AND project_id = ? ORDER BY item_number", [Number(tenantId), project.id]);
  const used = await queryAllAsync(
    db,
    `SELECT i.*, o.id AS owner_id, o.number AS owner_number, o.name AS owner_name FROM project_products pp JOIN pdm_items i ON i.id = pp.item_id LEFT JOIN projects o ON o.id = i.project_id
      WHERE pp.project_id = ? ORDER BY i.item_number`,
    [project.id]
  );
  return {
    owned: owned.map(itemOut),
    used: used.map((r) => ({ item: itemOut(r), owner_project: r.owner_id == null ? null : { id: Number(r.owner_id), number: r.owner_number, name: r.owner_name } })),
  };
}

/** "Use an existing product": the project links to it unchanged. Its own products need no link. */
export async function useProduct(db, tenantId, projectRef, itemRef, actor = null, ip = null) {
  const project = await projectRow(db, tenantId, projectRef);
  const item = await itemRow(db, tenantId, itemRef);
  if (item.project_id == null || Number(item.project_id) !== Number(project.id)) {
    await runAsync(db, "INSERT INTO project_products (project_id, item_id, added_by) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", [project.id, item.id, actor?.id ?? null]);
    await writeAuditAsync(db, { actor, action: "projects.product.use", resourceType: PROJECT_OBJECT, resourceId: project.id, ip, details: { number: project.number, item: item.item_number } });
  }
  return projectProducts(db, tenantId, project.id);
}

// ── Copy for this project ─────────────────────────────────────────────────────────────────────────────────────────

const columnsCache = new Map();
async function columnsOf(db, table) {
  if (!columnsCache.has(table)) {
    const rows = await queryAllAsync(db, "SELECT attname FROM pg_attribute WHERE attrelid = ?::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum", [table]);
    columnsCache.set(table, rows.map((r) => r.attname));
  }
  return columnsCache.get(table);
}

/**
 * Copies one row of `table` with `overrides` (new keys, new references); returns the new id. Columns named *_ref (the record's own readable
 * reference) get the copy's suffix, so they stay unique. Generated identity columns (id) are left to the database.
 */
async function copyRow(db, table, row, overrides, suffix) {
  const cols = (await columnsOf(db, table)).filter((c) => c !== "id");
  const values = cols.map((c) => (c in overrides ? overrides[c] : c.endsWith("_ref") && row[c] ? `${row[c]}-${suffix}`.slice(0, 120) : row[c]));
  const made = await queryOneAsync(db, `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) RETURNING id`, values);
  return Number(made.id);
}

// What an operation's definition is made of, copied with it (what work orders record against an operation is not)
const OPERATION_PARTS = [
  { child: "mes_operation_steps", col: "operation_id" },
  { child: "mes_operation_resources", col: "operation_id" },
  { child: "mes_operation_materials", col: "operation_id" },
  { child: "mes_characteristics", col: "operation_id" }, // what is measured at the operation (D1 on a shaft)
];

/**
 * Copies a product into a project: the item (a new number, owned by the project), its released bill (one revision with its lines) and the released
 * process plan built from that bill (operations with their steps, resources and material lines, pointing at the copied lines). The copy starts
 * released, at a first revision, so the project can make it at once; the original and everything using it are unchanged.
 */
export async function copyProductForProject(db, tenantId, projectRef, itemRef, { item_number } = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const project = await projectRow(db, tenant, projectRef);
  if (!actor?.id || !(await checkPermissionAsync(db, { id: actor.id }, "iam.pdm.items", "create"))?.allowed) {
    throw new HttpError(403, "Forbidden", { reason: "Copying a product makes a new item: it needs the right to create items", resource: "iam.pdm.items", action: "create" });
  }
  const source = await itemRow(db, tenant, itemRef);
  const number = String(item_number ?? `${source.item_number}-${project.number}`).trim().toUpperCase().slice(0, 64);
  if (await queryOneAsync(db, "SELECT id FROM pdm_items WHERE tenant_id = ? AND item_number = ?", [tenant, number])) {
    throw new HttpError(409, `${number} already exists: the copy for ${project.number} was made`, { item_number: number });
  }
  const suffix = project.number;
  const copied = await createItemAsync(db, tenant, { item_number: number, name: source.name, description: source.description, item_type: source.item_type, status: source.status, project_id: project.id }, actor, ip);
  const target = await queryOneAsync(db, "SELECT * FROM pdm_items WHERE id = ?", [copied.id]);
  let bom = null;
  let plan = null;
  await transactionAsync(db, async () => {
    // the item's process plan (released, else the latest) and the bill it builds from (its MBOM revision, with that revision's lines)
    const sourcePlan = await queryOneAsync(db, "SELECT * FROM mes_process_plans WHERE tenant_id = ? AND item_id = ? ORDER BY (status = 'RELEASED') DESC, revision DESC, id DESC LIMIT 1", [tenant, source.id]);
    const revision = sourcePlan?.mbom_revision_id ? await queryOneAsync(db, "SELECT * FROM bom_revisions WHERE id = ?", [sourcePlan.mbom_revision_id]) : null;
    const header = revision ? await queryOneAsync(db, "SELECT * FROM bom_headers WHERE id = ?", [revision.bom_id]) : null;
    const lineMap = new Map();
    let newRevisionId = null;
    if (header && revision) {
      const headerId = await copyRow(db, "bom_headers", header, { bom_number: `${header.bom_number}-${suffix}`.slice(0, 64), owner_object_id: target.object_id, current_revision_id: null, created_by: actor.id, updated_by: actor.id, version: 1 }, suffix);
      newRevisionId = await copyRow(db, "bom_revisions", revision, { bom_id: headerId, revision_sequence: 1, object_id: null, versioning_revision_id: null, created_by: actor.id, updated_by: actor.id }, suffix);
      for (const line of await queryAllAsync(db, "SELECT * FROM bom_lines WHERE bom_revision_id = ? ORDER BY id", [revision.id])) {
        lineMap.set(Number(line.id), await copyRow(db, "bom_lines", line, { bom_revision_id: newRevisionId }, suffix));
      }
      await runAsync(db, "UPDATE bom_headers SET current_revision_id = ? WHERE id = ?", [newRevisionId, headerId]);
      bom = { header_id: headerId, revision_id: newRevisionId, lines: lineMap.size };
    }
    // the plan, at a first revision, building the copied bill, with its operations and what hangs on them
    if (sourcePlan) {
      const code = `${sourcePlan.code}-${suffix}`.slice(0, 64);
      const planId = await copyRow(db, "mes_process_plans", sourcePlan, { code, revision: 1, item_id: target.id, mbom_revision_id: newRevisionId ?? sourcePlan.mbom_revision_id, created_by: actor.id, released_by: sourcePlan.status === "RELEASED" ? actor.id : null }, suffix);
      for (const op of await queryAllAsync(db, "SELECT * FROM mes_operations WHERE plan_id = ? ORDER BY sequence", [sourcePlan.id])) {
        const opId = await copyRow(db, "mes_operations", op, { plan_id: planId }, suffix);
        for (const { child, col } of OPERATION_PARTS) {
          for (const r of await queryAllAsync(db, `SELECT * FROM ${child} WHERE ${col} = ?`, [op.id])) {
            const overrides = { [col]: opId };
            if ("bom_line_id" in r) { if (!lineMap.has(Number(r.bom_line_id))) continue; overrides.bom_line_id = lineMap.get(Number(r.bom_line_id)); }
            await copyRow(db, child, r, overrides, suffix);
          }
        }
      }
      plan = { id: planId, code, revision: 1, status: sourcePlan.status };
    }
  });
  await writeAuditAsync(db, { actor, action: "projects.product.copy", resourceType: PROJECT_OBJECT, resourceId: project.id, ip, details: { number: project.number, from: source.item_number, to: number, bom: bom?.revision_id ?? null, plan: plan?.code ?? null } });
  await publishProjectEvent(db, { eventType: "ProjectProductCopied", id: Number(project.id), tenantId: tenant, organizationId: project.organization_id, payload: { event: "project.product.copied", number: project.number, from: source.item_number, to: number } }, actor);
  return { item: { ...itemOut(target), project: { id: Number(project.id), number: project.number, name: project.name } }, bom, plan };
}

// ── Corrections ───────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A correction to products was released (a change order): every project that owns or uses one of them is told, in its manager's and team's inbox,
 * how many of its open work orders and quotes use it. Nothing else happens: the people of each project decide what to update. Each person is
 * told once per change order and project.
 */
export async function notifyCorrection(db, tenantId, { changeOrder, items }, actor = null) {
  const tenant = Number(tenantId);
  const ids = [...new Set((items ?? []).filter((x) => x != null).map(Number))];
  if (!ids.length) return { projects: [] };
  const marks = ids.map(() => "?").join(",");
  const touched = await queryAllAsync(
    db,
    `SELECT DISTINCT p.id, p.number, p.name, i.id AS item_id, i.item_number FROM pdm_items i JOIN projects p ON p.id = i.project_id WHERE i.tenant_id = ? AND i.id IN (${marks})
     UNION SELECT DISTINCT p.id, p.number, p.name, i.id, i.item_number FROM project_products pp JOIN projects p ON p.id = pp.project_id JOIN pdm_items i ON i.id = pp.item_id WHERE p.tenant_id = ? AND i.id IN (${marks})`,
    [tenant, ...ids, tenant, ...ids]
  );
  const when = changeOrder?.effective_from ? String(changeOrder.effective_from).slice(0, 10) : "its release";
  const order = String(changeOrder?.order_number ?? changeOrder?.number ?? "change");
  const told = new Map();
  const { deliverDirectAsync } = await import("../notifications/delivery.js");
  for (const t of touched) {
    const wo = Number((await queryOneAsync(db, "SELECT count(*) AS n FROM mes_work_orders WHERE tenant_id = ? AND project_id = ? AND item_id = ? AND status NOT IN ('COMPLETED', 'CLOSED', 'CANCELLED')", [tenant, t.id, t.item_id])).n);
    const quotes = Number((await queryOneAsync(db, "SELECT count(DISTINCT q.id) AS n FROM sales_quotes q JOIN sales_quote_lines l ON l.quote_id = q.id WHERE q.tenant_id = ? AND q.project_id = ? AND l.item_id = ? AND q.status IN ('DRAFT', 'SENT')", [tenant, t.id, t.item_id])).n);
    const subject = `${t.item_number} changes from ${when}: ${wo} of your open work orders and ${quotes} ${quotes === 1 ? "quote" : "quotes"} use it`;
    const body = `Change ${order} corrects ${t.item_number}, which project ${t.number} uses. Nothing in the project was changed: decide what to update.`;
    for (const u of await projectRecipients(db, tenant, t.id)) {
      try {
        await deliverDirectAsync(db, { user: u, tenantId: tenant, subject, body, priority: "normal", objectType: "project", objectId: String(t.id), objectName: `${t.number} ${t.name}`, deepLink: `/projects/${t.number}`, idempotencyKey: `project-correction-${order}-${t.id}-${u.id}` });
      } catch { /* the release stands even when an inbox cannot be written */ }
    }
    told.set(Number(t.id), { id: Number(t.id), number: t.number });
    await publishProjectEvent(db, { eventType: "ProjectProductCorrected", id: Number(t.id), tenantId: tenant, payload: { event: "project.product.corrected", number: t.number, item: t.item_number, change_order: order, effective_from: when } }, actor);
  }
  return { projects: [...told.values()].sort((a, b) => a.number.localeCompare(b.number)) };
}
