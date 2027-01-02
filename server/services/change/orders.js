// Change Order (ECO) service — the heart of Change Management.
//
// An ECO carries the actual affected-items list and drives implementation.
// Approval routes through the shared Workflow engine's CCB binding when one
// is registered (see foundation.js); release is the integration point that
// proves the platform composition: for every affected item it creates a
// real Effectivity & Versioning Kernel definition + assignment (there is no
// single-call shortcut — this mirrors exactly how an ECO release works
// today: create the rule, then bind it to the target), then snapshots the
// affected set as a frozen Versioning baseline, the change's immutable
// record of what was released and to what.
//
// Async note: every service function, including `decideOrder`, now has an async
// twin. The Change router therefore runs entirely on the asynchronous layer,
// including `POST /orders/:ref/decide` after the Workflow binding trigger gained
// its own async counterpart (bindings.js triggerEventAsync).
import { queryAll, queryOne, run, nowIso } from "../../db.js";
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { notifyCorrection } from "../projects/products.js";
import { nextNumber, nextNumberAsync } from "../numbering.js";
import { createDefinition as createEffectivityDefinition, createAssignment as createEffectivityAssignment, createDefinitionAsync as createEffectivityDefinitionAsync, createAssignmentAsync as createEffectivityAssignmentAsync } from "../versioning/effectivities.js";
import { createBaseline, freezeBaseline, createBaselineAsync, freezeBaselineAsync } from "../versioning/baselines.js";
import { triggerEvent, triggerEventAsync } from "../workflow/bindings.js";
import { updateRow, updateRowAsync, assertVersion, bumpVersion } from "./sql.js";
import { publicOrder } from "./repository.js";
import { orderRef } from "./refs.js";
import { recordChange, recordChangeAsync, listHistory, listHistoryAsync, recordDecisionDenied, recordDecisionDeniedAsync } from "./history.js";
import { planOrderDecision, isBarredRequester } from "./decisions.js";
import { publishChangeEvent, publishChangeEventAsync } from "./events.js";
import { normalizeOrderInput, normalizeText, assertOrderTransition, paginate } from "./validation.js";
import { orderNotFound, orderConflict, invalidOrder, orderImmutable, noAffectedItems, changeConflict, orderStatusInvalid, selfDecision } from "./errors.js";
import { runStepAsync, registerSpec, publishedWorkflowAsync, workflowForRowAsync, startStatus, isLocked, availableStepsAsync, stepByVerb, codesOfKind } from "./process.js";
import { guardRecord, guardCreate, listFilter, defaultOwnerOrg, requireRecordById } from "../access-control/engine.js";

// Access control: a change order is a protected record owned by an organization; its affected items and notices follow it.
const ORDER_RESOURCE = "iam.change.orders";
const ORDER_OBJECT = "change_order";
const CCB_RESOURCE = "iam.change.ccb";
import { SOURCE_MODULE, NUMBERING_OBJECT_TYPES } from "./constants.js";
import { getAffectedItemRows, recordAffectedItemResult, getAffectedItemRowsAsync, recordAffectedItemResultAsync } from "./affected-items.js";

const UPDATE_COLUMNS = ["title", "description", "change_request_id", "effective_strategy", "effective_context_json", "organization_id", "status", "metadata_json", "version", "updated_by"];
const IMMUTABLE_STATUSES = ["RELEASED", "CANCELLED"];

function orderFilters({ tenantId, status, changeRequestId, q } = {}) {
  const clauses = ["tenant_id = ?"];
  const params = [Number(tenantId)];
  if (status) {
    clauses.push("status = ?");
    params.push(String(status).toUpperCase());
  }
  if (changeRequestId != null) {
    clauses.push("change_request_id = ?");
    params.push(Number(changeRequestId));
  }
  if (q) {
    clauses.push("(order_number ILIKE ? OR title ILIKE ? OR description ILIKE ?)");
    const like = `%${normalizeText(q, { max: 120 })}%`;
    params.push(like, like, like);
  }
  return { where: `WHERE ${clauses.join(" AND ")}`, params };
}

export function getOrderRow(db, tenantId, ref) {
  const id = Number(ref);
  if (Number.isInteger(id) && String(id) === String(ref).trim()) {
    const row = queryOne(db, "SELECT * FROM change_orders WHERE id = ? AND tenant_id = ?", [id, Number(tenantId)]);
    if (row) return row;
  }
  return queryOne(
    db,
    "SELECT * FROM change_orders WHERE tenant_id = ? AND (order_ref = ? OR lower(order_number) = lower(?))",
    [Number(tenantId), String(ref), String(ref)]
  );
}

export async function getOrderRowAsync(db, tenantId, ref) {
  const id = Number(ref);
  if (Number.isInteger(id) && String(id) === String(ref).trim()) {
    const row = await queryOneAsync(db, "SELECT * FROM change_orders WHERE id = ? AND tenant_id = ?", [id, Number(tenantId)]);
    if (row) return row;
  }
  return queryOneAsync(
    db,
    "SELECT * FROM change_orders WHERE tenant_id = ? AND (order_ref = ? OR lower(order_number) = lower(?))",
    [Number(tenantId), String(ref), String(ref)]
  );
}

export function requireOrderRow(db, tenantId, ref) {
  const row = getOrderRow(db, tenantId, ref);
  if (!row) throw orderNotFound(ref);
  return row;
}

export async function requireOrderRowAsync(db, tenantId, ref, { action = "read", resource = ORDER_RESOURCE } = {}) {
  const row = await getOrderRowAsync(db, tenantId, ref);
  if (!row) throw orderNotFound(ref);
  await guardRecord(db, { tenantId, resource, action, objectType: ORDER_OBJECT, row });
  return row;
}

export function getOrder(db, tenantId, ref) {
  return publicOrder(requireOrderRow(db, tenantId, ref));
}

export async function getOrderAsync(db, tenantId, ref) {
  return publicOrder(await requireOrderRowAsync(db, tenantId, ref));
}

export function listOrders(db, { tenantId, status, changeRequestId, q, page, pageSize } = {}) {
  const { where, params } = orderFilters({ tenantId, status, changeRequestId, q });
  const { limit, offset, page: currentPage } = paginate({ page, pageSize }, { defaultPageSize: 50, maxPageSize: 500 });
  const total = Number(queryOne(db, `SELECT COUNT(*) AS c FROM change_orders ${where}`, params)?.c || 0);
  const rows = queryAll(db, `SELECT * FROM change_orders ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  return { items: rows.map(publicOrder), total, page: currentPage, page_size: limit, source_module: SOURCE_MODULE };
}

export async function listOrdersAsync(db, { tenantId, status, changeRequestId, q, page, pageSize } = {}) {
  const filtered = orderFilters({ tenantId, status, changeRequestId, q });
  const access = await listFilter(db, { tenantId, resource: ORDER_RESOURCE, objectType: ORDER_OBJECT });
  const where = access ? `${filtered.where} AND ${access.sql}` : filtered.where;
  const params = access ? [...filtered.params, ...access.params] : filtered.params;
  const { limit, offset, page: currentPage } = paginate({ page, pageSize }, { defaultPageSize: 50, maxPageSize: 500 });
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c FROM change_orders ${where}`, params))?.c || 0);
  const rows = await queryAllAsync(db, `SELECT * FROM change_orders ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  return { items: rows.map(publicOrder), total, page: currentPage, page_size: limit, source_module: SOURCE_MODULE };
}

export function createOrder(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const normalized = normalizeOrderInput(body, {});
  if (!normalized.title) throw invalidOrder("title is required");
  const orderNumber = normalizeText(body.order_number ?? body.orderNumber, { max: 60 }) || nextNumber(db, { objectType: NUMBERING_OBJECT_TYPES.ORDER }, actor, { tenantId: tenant });
  if (!orderNumber) throw invalidOrder("Unable to generate an order number; register an active ECO numbering scheme");
  const existing = queryOne(db, "SELECT id FROM change_orders WHERE tenant_id = ? AND order_number = ?", [tenant, orderNumber]);
  if (existing) throw orderConflict(orderNumber);
  const ts = nowIso();
  const result = run(
    db,
    `INSERT INTO change_orders
       (order_ref, tenant_id, organization_id, order_number, title, description, change_request_id, status,
        effective_strategy, effective_context_json, requested_by, metadata_json, version, created_by, updated_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
    [
      orderRef(orderNumber),
      tenant,
      normalized.organization_id,
      orderNumber,
      normalized.title,
      normalized.description,
      normalized.change_request_id,
      normalized.effective_strategy,
      JSON.stringify(normalized.effective_context || {}),
      actor?.id ?? null,
      JSON.stringify(normalized.metadata || {}),
      actor?.id ?? null,
      actor?.id ?? null,
      ts,
      ts,
    ]
  );
  const row = queryOne(db, "SELECT * FROM change_orders WHERE id = ?", [Number(result.lastInsertId)]);
  recordChange(db, { tenantId: tenant, entityType: "ORDER", entityId: row.id, entityRef: row.order_ref, action: "CREATED", version: 1, status: row.status, after: publicOrder(row), actor, ip });
  publishChangeEvent(db, { eventType: "ChangeOrderCreated", objectType: "change_order", objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { order_ref: row.order_ref, order_number: row.order_number } }, actor);
  return publicOrder(row);
}

export async function createOrderAsync(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const normalized = normalizeOrderInput(body, {});
  // Every order has an owning organization: the one asked for, else the creator's own.
  normalized.organization_id = defaultOwnerOrg(normalized.organization_id);
  await guardCreate(db, { tenantId: tenant, resource: ORDER_RESOURCE, ownerOrg: normalized.organization_id });
  // An order may only be raised from a request the user can see.
  if (normalized.change_request_id) await requireRecordById(db, { tenantId: tenant, objectType: "change_request", id: normalized.change_request_id, resource: "iam.change.requests", action: "read" });
  if (!normalized.title) throw invalidOrder("title is required");
  const orderNumber = normalizeText(body.order_number ?? body.orderNumber, { max: 60 }) || (await nextNumberAsync(db, { objectType: NUMBERING_OBJECT_TYPES.ORDER }, actor, { tenantId: tenant }));
  if (!orderNumber) throw invalidOrder("Unable to generate an order number; register an active ECO numbering scheme");
  const existing = await queryOneAsync(db, "SELECT id FROM change_orders WHERE tenant_id = ? AND order_number = ?", [tenant, orderNumber]);
  if (existing) throw orderConflict(orderNumber);
  const ts = nowIso();
  const wf = await publishedWorkflowAsync(db, tenant, "order");
  const result = await runAsync(
    db,
    `INSERT INTO change_orders
       (order_ref, tenant_id, organization_id, order_number, title, description, change_request_id, status, workflow_id,
        effective_strategy, effective_context_json, requested_by, metadata_json, version, created_by, updated_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
    [
      orderRef(orderNumber),
      tenant,
      normalized.organization_id,
      orderNumber,
      normalized.title,
      normalized.description,
      normalized.change_request_id,
      startStatus(wf),
      wf.id,
      normalized.effective_strategy,
      JSON.stringify(normalized.effective_context || {}),
      actor?.id ?? null,
      JSON.stringify(normalized.metadata || {}),
      actor?.id ?? null,
      actor?.id ?? null,
      ts,
      ts,
    ]
  );
  const row = await queryOneAsync(db, "SELECT * FROM change_orders WHERE id = ?", [Number(result.lastInsertId)]);
  await recordChangeAsync(db, { tenantId: tenant, entityType: "ORDER", entityId: row.id, entityRef: row.order_ref, action: "CREATED", version: 1, status: row.status, after: publicOrder(row), actor, ip });
  await publishChangeEventAsync(db, { eventType: "ChangeOrderCreated", objectType: "change_order", objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { order_ref: row.order_ref, order_number: row.order_number } }, actor);
  return publicOrder(row);
}

export function updateOrder(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = requireOrderRow(db, tenant, ref);
  if (IMMUTABLE_STATUSES.includes(row.status)) throw orderImmutable(row.order_ref, row.status);
  assertVersion(row, body.version ?? body.expected_version, (details) => changeConflict(`Change order ${row.order_number} was modified by another user`, details));
  const before = publicOrder(row);
  const normalized = normalizeOrderInput(body, row);
  updateRow(
    db,
    "change_orders",
    row.id,
    {
      title: normalized.title,
      description: normalized.description,
      change_request_id: normalized.change_request_id,
      effective_strategy: normalized.effective_strategy,
      effective_context_json: JSON.stringify(normalized.effective_context || {}),
      organization_id: normalized.organization_id,
      metadata_json: JSON.stringify(normalized.metadata || {}),
      version: bumpVersion(row),
      updated_by: actor?.id ?? null,
    },
    { columns: UPDATE_COLUMNS }
  );
  const updated = queryOne(db, "SELECT * FROM change_orders WHERE id = ?", [row.id]);
  recordChange(db, { tenantId: tenant, entityType: "ORDER", entityId: row.id, entityRef: row.order_ref, action: "UPDATED", version: updated.version, status: updated.status, before, after: publicOrder(updated), actor, ip });
  return publicOrder(updated);
}

export async function updateOrderAsync(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireOrderRowAsync(db, tenant, ref, { action: "update" });
  if (isLocked(await workflowForRowAsync(db, tenant, "order", row), row.status)) throw orderImmutable(row.order_ref, row.status);
  assertVersion(row, body.version ?? body.expected_version, (details) => changeConflict(`Change order ${row.order_number} was modified by another user`, details));
  const before = publicOrder(row);
  const normalized = normalizeOrderInput(body, row);
  if (Number(normalized.organization_id) !== Number(row.organization_id)) {
    await guardCreate(db, { tenantId: tenant, resource: ORDER_RESOURCE, ownerOrg: normalized.organization_id });
  }
  await updateRowAsync(
    db,
    "change_orders",
    row.id,
    {
      title: normalized.title,
      description: normalized.description,
      change_request_id: normalized.change_request_id,
      effective_strategy: normalized.effective_strategy,
      effective_context_json: JSON.stringify(normalized.effective_context || {}),
      organization_id: normalized.organization_id,
      metadata_json: JSON.stringify(normalized.metadata || {}),
      version: bumpVersion(row),
      updated_by: actor?.id ?? null,
    },
    { columns: UPDATE_COLUMNS }
  );
  const updated = await queryOneAsync(db, "SELECT * FROM change_orders WHERE id = ?", [row.id]);
  await recordChangeAsync(db, { tenantId: tenant, entityType: "ORDER", entityId: row.id, entityRef: row.order_ref, action: "UPDATED", version: updated.version, status: updated.status, before, after: publicOrder(updated), actor, ip });
  return publicOrder(updated);
}

function transitionOrder(db, tenant, row, nextStatus, actor, ip, eventType, decision = null) {
  const target = assertOrderTransition(row.status, nextStatus);
  const before = publicOrder(row);
  updateRow(db, "change_orders", row.id, { status: target, version: bumpVersion(row), updated_by: actor?.id ?? null }, { columns: UPDATE_COLUMNS });
  const updated = queryOne(db, "SELECT * FROM change_orders WHERE id = ?", [row.id]);
  recordChange(db, { tenantId: tenant, entityType: "ORDER", entityId: row.id, entityRef: row.order_ref, action: "STATUS_CHANGED", version: updated.version, status: target, before, after: publicOrder(updated), actor, ip, ...(decision ? { details: { from: before.status, to: target, ...decision } } : {}) });
  publishChangeEvent(db, { eventType, objectType: "change_order", objectId: row.id, tenantId: tenant, organizationId: updated.organization_id, payload: { order_ref: updated.order_ref, from: row.status, to: target } }, actor);
  return updated;
}

// The change order's own rules, handed to the customer-workflow engine (process.js).
async function orderSubjects(db, tenant, row) {
  const origin = row.change_request_id ? await queryOneAsync(db, "SELECT requested_by, created_by FROM change_requests WHERE id = ? AND tenant_id = ?", [row.change_request_id, tenant]) : null;
  return [row.requested_by, row.created_by, origin?.requested_by, origin?.created_by];
}

const orderSpec = {
  recordKind: "order",
  entity: "ORDER",
  table: "change_orders",
  refField: "order_ref",
  objectType: ORDER_OBJECT,
  boardResource: CCB_RESOURCE,
  updateColumns: UPDATE_COLUMNS,
  requireRow: (db, tenant, ref, opts) => requireOrderRowAsync(db, tenant, ref, opts),
  publicRow: publicOrder,
  subjects: orderSubjects,
  statusInvalid: (step, from, allowed) => orderStatusInvalid(step, from, allowed),
  eventFor: (step) => ({ submit: "ChangeOrderSubmitted", approve: "ChangeOrderApproved", reject: "ChangeOrderRejected", return: "ChangeOrderReturned", cancel: "ChangeOrderCancelled" }[step.verb] || "ChangeOrderStepTaken"),
  // Entering a status of kind "released" is the release: effectivity and the baseline are created, once, before the move.
  async beforeMove(ctx) {
    if (ctx.toKind !== "released") return {};
    const { db, tenant, row, actor, ip } = ctx;
    const affectedItems = await getAffectedItemRowsAsync(db, row.id);
    if (!affectedItems.length) throw noAffectedItems(row.order_ref);
    const warnings = await missingItemWarningsAsync(db, tenant, affectedItems);
    const effectiveFrom = nowIso().slice(0, 10);
    const effectivityResults = [];
    for (const item of affectedItems) {
      try {
        const definition = await createEffectivityDefinitionAsync(db, { code: `${row.order_number}-${item.id}`, name: `${row.order_number} effectivity for ${item.object_type}:${item.object_id}`, typeCode: "DATE_EFFECTIVITY", dimension: "date", effectiveFrom }, actor, tenant, ip);
        const assignment = await createEffectivityAssignmentAsync(db, definition.definition_ref || definition.code, { objectType: item.object_type, objectId: item.object_id, role: "primary" }, actor, tenant, ip);
        await recordAffectedItemResultAsync(db, item.id, { effectivityDefinitionId: definition.id, effectivityAssignmentId: assignment.id });
        effectivityResults.push({ item_id: item.id, definition_id: definition.id, assignment_id: assignment.id });
      } catch (err) {
        effectivityResults.push({ item_id: item.id, error: err?.message || String(err) });
      }
    }
    let baselineId = null;
    try {
      const baseline = await createBaselineAsync(db, { code: row.order_number, name: `${row.order_number} release baseline`, description: row.title, context: { effective_from: effectiveFrom, change_order_id: row.id }, objects: affectedItems.map((item) => ({ objectType: item.object_type, objectId: item.object_id })) }, actor, tenant, ip);
      await freezeBaselineAsync(db, baseline.baseline_ref || baseline.code, actor, ip);
      baselineId = baseline.id;
    } catch {
      // Baseline snapshot is a best-effort record of the release, not a gate.
    }
    ctx.out.effectivity = effectivityResults;
    ctx.out.baseline_id = baselineId;
    ctx.out.warnings = warnings;
    return {
      columns: { released_at: nowIso(), released_by: actor?.id ?? null, baseline_id: baselineId },
      action: "RELEASED",
      details: { affected_items: effectivityResults, baseline_id: baselineId, warnings },
      eventType: "ChangeOrderReleased",
      payload: { baseline_id: baselineId, affected_item_count: affectedItems.length },
    };
  },
  // Approving fires the generic release-approved event so any registered workflow binding can start; it is optional and never blocks.
  async afterMove(ctx) {
    if (ctx.toKind !== "approved") return;
    try {
      await triggerEventAsync(ctx.db, "lifecycle.release.approved", { object_type: "change_order", object_id: ctx.row.id, object_code: ctx.row.order_number, organization_id: ctx.row.organization_id }, { actor: ctx.actor, tenantId: ctx.tenant, ip: ctx.ip });
    } catch {
      // Workflow binding is optional; the ECO approval stands regardless.
    }
  },
};
registerSpec(orderSpec);

const withPending = (pub, result) => (result.pending_approval ? { ...pub, pending_approval: result.pending_approval } : pub);

/** Take any step of the customer's order workflow, by step code. */
export async function takeOrderStepAsync(db, tenantId, ref, code, { reason = "" } = {}, actor = null, ip = null) {
  const result = await runStepAsync(db, orderSpec, { tenantId, ref, code, reason, actor, ip });
  return { ...withPending(publicOrder(result.row), result), ...(result.out.baseline_id !== undefined ? { effectivity: result.out.effectivity, baseline_id: result.out.baseline_id, warnings: result.out.warnings } : {}) };
}

/** The steps the signed-in person can take on this order now. */
export async function orderStepsAsync(db, tenantId, ref, actor) {
  const row = await requireOrderRowAsync(db, tenantId, ref);
  return availableStepsAsync(db, orderSpec, tenantId, row, actor);
}

export async function decideOrderAsync(db, tenantId, ref, decision, actor = null, ip = null, reason = null) {
  const plan = planOrderDecision(decision, reason);
  const verb = { APPROVED: "approve", REJECTED: "reject", RETURNED: "return" }[plan.decision];
  const result = await runStepAsync(db, orderSpec, { tenantId, ref, verb, reason: plan.reason, actor, ip });
  return withPending(publicOrder(result.row), result);
}

export function submitOrder(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = requireOrderRow(db, tenant, ref);
  return publicOrder(transitionOrder(db, tenant, row, "IN_REVIEW", actor, ip, "ChangeOrderSubmitted"));
}

export async function submitOrderAsync(db, tenantId, ref, actor = null, ip = null) {
  const result = await runStepAsync(db, orderSpec, { tenantId, ref, verb: "submit", actor, ip });
  return withPending(publicOrder(result.row), result);
}

export function cancelOrder(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = requireOrderRow(db, tenant, ref);
  return publicOrder(transitionOrder(db, tenant, row, "CANCELLED", actor, ip, "ChangeOrderCancelled"));
}

export async function cancelOrderAsync(db, tenantId, ref, actor = null, ip = null) {
  const result = await runStepAsync(db, orderSpec, { tenantId, ref, verb: "cancel", actor, ip });
  return withPending(publicOrder(result.row), result);
}

// CCB decision. On approval, best-effort fires the generic
// `lifecycle.release.approved` event so any registered `workflow_bindings`
// row (see foundation.js) can auto-start a CCB workflow instance — the exact
// mechanism proven by server/tests/workflow.test.js's lifecycle-bridge test.
// This additive: the ECO's own approval is authoritative regardless of
// whether a binding is registered or the trigger succeeds.
// Sync twin retained for CLI/seeders/tests; the route uses `decideOrderAsync`.
export function decideOrder(db, tenantId, ref, decision, actor = null, ip = null, reason = null) {
  const tenant = Number(tenantId);
  // Validate first: an unsupported or unexplained decision changes nothing and is never read as a rejection.
  const plan = planOrderDecision(decision, reason);
  const row = requireOrderRow(db, tenant, ref);
  // The requester of the order - or of the change request it was promoted from - cannot decide it. No role is exempt.
  const origin = row.change_request_id ? queryOne(db, "SELECT requested_by, created_by FROM change_requests WHERE id = ? AND tenant_id = ?", [row.change_request_id, tenant]) : null;
  if (isBarredRequester(actor, [row.requested_by, row.created_by, origin?.requested_by, origin?.created_by])) {
    recordDecisionDenied(db, { entityType: "ORDER", entityId: row.id, entityRef: row.order_ref, decision: plan.decision, reason: "self_decision", actor, ip });
    throw selfDecision();
  }
  // "Returned" is the existing IN_REVIEW -> DRAFT step; a rejected order going back to draft is not a return.
  if (plan.decision === "RETURNED" && row.status !== "IN_REVIEW") throw orderStatusInvalid("RETURNED", row.status, ["IN_REVIEW"]);
  const approved = plan.decision === "APPROVED";
  const updated = transitionOrder(db, tenant, row, plan.target, actor, ip, plan.eventType, { decision: plan.decision, reason: plan.reason || null });
  if (approved) {
    try {
      triggerEvent(
        db,
        "lifecycle.release.approved",
        { object_type: "change_order", object_id: updated.id, object_code: updated.order_number, organization_id: updated.organization_id },
        { actor, tenantId: tenant, ip }
      );
    } catch {
      // Workflow binding is optional; the ECO approval stands regardless.
    }
  }
  return publicOrder(updated);
}

// Release: the integration point. For each affected item, create a real
// effectivity definition + assignment in the Versioning kernel, then freeze
// a baseline snapshot of the whole affected set as the change's immutable
// record. The synchronous twin is retained for CLI/seeders/tests; the route
// uses `releaseOrderAsync` below now that the Versioning kernel is async.
export function releaseOrder(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = requireOrderRow(db, tenant, ref);
  if (row.status !== "APPROVED") throw invalidOrder(`Change order ${row.order_number} must be APPROVED before it can be released`, { status: row.status });
  const affectedItems = getAffectedItemRows(db, row.id);
  if (!affectedItems.length) throw noAffectedItems(row.order_ref);

  const effectiveFrom = nowIso().slice(0, 10);
  const effectivityResults = [];
  for (const item of affectedItems) {
    try {
      const definition = createEffectivityDefinition(
        db,
        {
          code: `${row.order_number}-${item.id}`,
          name: `${row.order_number} effectivity for ${item.object_type}:${item.object_id}`,
          typeCode: "DATE_EFFECTIVITY",
          dimension: "date",
          effectiveFrom,
        },
        actor,
        tenant,
        ip
      );
      const assignment = createEffectivityAssignment(
        db,
        definition.definition_ref || definition.code,
        { objectType: item.object_type, objectId: item.object_id, role: "primary" },
        actor,
        tenant,
        ip
      );
      recordAffectedItemResult(db, item.id, { effectivityDefinitionId: definition.id, effectivityAssignmentId: assignment.id });
      effectivityResults.push({ item_id: item.id, definition_id: definition.id, assignment_id: assignment.id });
    } catch (err) {
      // One affected item's effectivity failing must not silently corrupt the
      // release; record it in history and surface it to the caller.
      effectivityResults.push({ item_id: item.id, error: err?.message || String(err) });
    }
  }

  let baselineId = null;
  try {
    const baseline = createBaseline(
      db,
      {
        code: row.order_number,
        name: `${row.order_number} release baseline`,
        description: row.title,
        context: { effective_from: effectiveFrom, change_order_id: row.id },
        objects: affectedItems.map((item) => ({ objectType: item.object_type, objectId: item.object_id })),
      },
      actor,
      tenant,
      ip
    );
    freezeBaseline(db, baseline.baseline_ref || baseline.code, actor, ip);
    baselineId = baseline.id;
  } catch {
    // Baseline snapshot is a best-effort record of the release, not a gate.
  }

  const before = publicOrder(row);
  updateRow(
    db,
    "change_orders",
    row.id,
    { status: "RELEASED", released_at: nowIso(), released_by: actor?.id ?? null, baseline_id: baselineId, version: bumpVersion(row), updated_by: actor?.id ?? null },
    { columns: [...UPDATE_COLUMNS, "released_at", "released_by", "baseline_id"] }
  );
  const updated = queryOne(db, "SELECT * FROM change_orders WHERE id = ?", [row.id]);
  recordChange(db, {
    tenantId: tenant,
    entityType: "ORDER",
    entityId: row.id,
    entityRef: row.order_ref,
    action: "RELEASED",
    version: updated.version,
    status: "RELEASED",
    before,
    after: publicOrder(updated),
    details: { affected_items: effectivityResults, baseline_id: baselineId },
    actor,
    ip,
  });
  publishChangeEvent(db, { eventType: "ChangeOrderReleased", objectType: "change_order", objectId: row.id, tenantId: tenant, organizationId: updated.organization_id, payload: { order_ref: updated.order_ref, baseline_id: baselineId, affected_item_count: affectedItems.length } }, actor);
  return { order: publicOrder(updated), effectivity: effectivityResults, baseline_id: baselineId };
}

// Release warns (never blocks) about affected items that name a part or item the
// product data does not contain. Other object types are not checked.
const CHECKED_ITEM_TYPES = new Set(["pdm_item", "part"]);
async function missingItemWarningsAsync(db, tenant, affectedItems) {
  const warnings = [];
  for (const item of affectedItems) {
    if (!CHECKED_ITEM_TYPES.has(String(item.object_type).toLowerCase())) continue;
    const found = await queryOneAsync(db, "SELECT id FROM pdm_items WHERE tenant_id = ? AND (item_number = ? OR item_ref = ?)", [tenant, String(item.object_id), String(item.object_id)]);
    if (!found) warnings.push({ item_id: item.id, object_type: item.object_type, object_id: item.object_id, message: `${item.object_type} "${item.object_id}" was not found in the product data; the effectivity and baseline refer to an unknown item.` });
  }
  return warnings;
}

export async function releaseOrderAsync(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireOrderRowAsync(db, tenant, ref, { action: "execute" });
  const wf = await workflowForRowAsync(db, tenant, "order", row);
  if (!stepByVerb(wf, "release", row.status)) throw invalidOrder(`Change order ${row.order_number} must be ${codesOfKind(wf, "approved").join(" or ")} before it can be released`, { status: row.status });
  const result = await runStepAsync(db, orderSpec, { tenantId, ref, verb: "release", actor, ip });
  if (result.pending_approval) return { order: publicOrder(result.row), pending_approval: result.pending_approval, effectivity: [], baseline_id: null, warnings: [] };
  await tellProjects(db, tenant, result.row, actor);
  return { order: publicOrder(result.row), effectivity: result.out.effectivity, baseline_id: result.out.baseline_id, warnings: result.out.warnings };
}

/** A released correction reaches every project that owns or uses its items (an alert to its manager and team; nothing else changes). */
async function tellProjects(db, tenant, row, actor) {
  try {
    const affected = await getAffectedItemRowsAsync(db, row.id);
    const ids = [];
    for (const a of affected) {
      const key = String(a.object_id ?? "").trim();
      const hit = /^[0-9]+$/.test(key) && ["pdm_item", "item"].includes(String(a.object_type))
        ? await queryOneAsync(db, "SELECT id FROM pdm_items WHERE tenant_id = ? AND id = ?", [tenant, Number(key)])
        : await queryOneAsync(db, "SELECT id FROM pdm_items WHERE tenant_id = ? AND (lower(item_number) = lower(?) OR object_id::text = ?)", [tenant, key, key]);
      if (hit) ids.push(Number(hit.id));
    }
    let context = {};
    try { context = typeof row.effective_context_json === "string" ? JSON.parse(row.effective_context_json || "{}") : row.effective_context_json || {}; } catch { context = {}; }
    await notifyCorrection(db, tenant, { changeOrder: { order_number: row.order_number, effective_from: context.date ?? nowIso().slice(0, 10) }, items: ids }, actor);
  } catch { /* the release stands even when the projects cannot be told */ }
}

export function listOrderHistory(db, tenantId, ref) {
  const row = requireOrderRow(db, tenantId, ref);
  return listHistory(db, { tenantId, entityType: "ORDER", entityId: row.id });
}

export async function listOrderHistoryAsync(db, tenantId, ref) {
  const row = await requireOrderRowAsync(db, tenantId, ref);
  return listHistoryAsync(db, { tenantId, entityType: "ORDER", entityId: row.id });
}
