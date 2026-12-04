// Change Request (ECR) service. An ECR captures the need for a change and is
// screened by the CCB; once approved it is promoted to a Change Order (ECO).
// Numbers come from the shared Numbering & Identifier Service — no literal
// numbers are hard-coded (unlike PDM's own demo seed).
import { queryAll, queryOne, run, nowIso } from "../../db.js";
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nextNumber, nextNumberAsync } from "../numbering.js";
import { updateRow, updateRowAsync, assertVersion, bumpVersion } from "./sql.js";
import { publicRequest } from "./repository.js";
import { requestRef } from "./refs.js";
import { recordChange, recordChangeAsync, listHistory, listHistoryAsync, recordDecisionDenied, recordDecisionDeniedAsync } from "./history.js";
import { planRequestDecision, isBarredRequester, isMeaningfulReason } from "./decisions.js";
import { selfDecision } from "./errors.js";
import { runStepAsync, registerSpec, publishedWorkflowAsync, workflowForRowAsync, startStatus, stepByVerb, isLocked, codesOfKind, availableStepsAsync, annotateAsync, stepByCode } from "./process.js";
import { publishChangeEvent, publishChangeEventAsync } from "./events.js";
import { normalizeRequestInput, normalizeText, assertRequestTransition, paginate } from "./validation.js";
import { requestNotFound, requestConflict, invalidRequest, requestImmutable, changeConflict, requestStatusInvalid } from "./errors.js";
import { SOURCE_MODULE, NUMBERING_OBJECT_TYPES } from "./constants.js";
import { guardRecord, guardCreate, listFilter, defaultOwnerOrg, requireRecordById } from "../access-control/engine.js";

// Access control: a change request is a protected record owned by an organization (see docs/ACCESS_MANAGEMENT.md).
const REQUEST_RESOURCE = "iam.change.requests";
const REQUEST_OBJECT = "change_request";
const CCB_RESOURCE = "iam.change.ccb";
import { createRelationship, createRelationshipAsync } from "./relationships.js";
import { createOrder, createOrderAsync } from "./orders.js";

const UPDATE_COLUMNS = ["title", "description", "category", "priority", "reason", "organization_id", "status", "metadata_json", "version", "updated_by"];
const IMMUTABLE_STATUSES = ["REJECTED", "WITHDRAWN", "PROMOTED"];

function requestFilters({ tenantId, status, category, q } = {}) {
  const clauses = ["tenant_id = ?"];
  const params = [Number(tenantId)];
  if (status) {
    clauses.push("status = ?");
    params.push(String(status).toUpperCase());
  }
  if (category) {
    clauses.push("category = ?");
    params.push(String(category).toUpperCase());
  }
  if (q) {
    clauses.push("(request_number ILIKE ? OR title ILIKE ? OR description ILIKE ?)");
    const like = `%${normalizeText(q, { max: 120 })}%`;
    params.push(like, like, like);
  }
  return { where: `WHERE ${clauses.join(" AND ")}`, params };
}

export function getRequestRow(db, tenantId, ref) {
  const id = Number(ref);
  if (Number.isInteger(id) && String(id) === String(ref).trim()) {
    const row = queryOne(db, "SELECT * FROM change_requests WHERE id = ? AND tenant_id = ?", [id, Number(tenantId)]);
    if (row) return row;
  }
  return queryOne(
    db,
    "SELECT * FROM change_requests WHERE tenant_id = ? AND (request_ref = ? OR lower(request_number) = lower(?))",
    [Number(tenantId), String(ref), String(ref)]
  );
}

export async function getRequestRowAsync(db, tenantId, ref) {
  const id = Number(ref);
  if (Number.isInteger(id) && String(id) === String(ref).trim()) {
    const row = await queryOneAsync(db, "SELECT * FROM change_requests WHERE id = ? AND tenant_id = ?", [id, Number(tenantId)]);
    if (row) return row;
  }
  return queryOneAsync(
    db,
    "SELECT * FROM change_requests WHERE tenant_id = ? AND (request_ref = ? OR lower(request_number) = lower(?))",
    [Number(tenantId), String(ref), String(ref)]
  );
}

export function requireRequestRow(db, tenantId, ref) {
  const row = getRequestRow(db, tenantId, ref);
  if (!row) throw requestNotFound(ref);
  return row;
}

export async function requireRequestRowAsync(db, tenantId, ref, { action = "read", resource = REQUEST_RESOURCE } = {}) {
  const row = await getRequestRowAsync(db, tenantId, ref);
  if (!row) throw requestNotFound(ref);
  await guardRecord(db, { tenantId, resource, action, objectType: REQUEST_OBJECT, row });
  return row;
}

export function getRequest(db, tenantId, ref) {
  return publicRequest(requireRequestRow(db, tenantId, ref));
}

export async function getRequestAsync(db, tenantId, ref) {
  return publicRequest(await requireRequestRowAsync(db, tenantId, ref));
}

export function listRequests(db, { tenantId, status, category, q, page, pageSize } = {}) {
  const { where, params } = requestFilters({ tenantId, status, category, q });
  const { limit, offset, page: currentPage } = paginate({ page, pageSize }, { defaultPageSize: 50, maxPageSize: 500 });
  const total = Number(queryOne(db, `SELECT COUNT(*) AS c FROM change_requests ${where}`, params)?.c || 0);
  const rows = queryAll(db, `SELECT * FROM change_requests ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  return { items: rows.map(publicRequest), total, page: currentPage, page_size: limit, source_module: SOURCE_MODULE };
}

export async function listRequestsAsync(db, { tenantId, status, category, q, page, pageSize } = {}) {
  const filtered = requestFilters({ tenantId, status, category, q });
  const access = await listFilter(db, { tenantId, resource: REQUEST_RESOURCE, objectType: REQUEST_OBJECT });
  const where = access ? `${filtered.where} AND ${access.sql}` : filtered.where;
  const params = access ? [...filtered.params, ...access.params] : filtered.params;
  const { limit, offset, page: currentPage } = paginate({ page, pageSize }, { defaultPageSize: 50, maxPageSize: 500 });
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c FROM change_requests ${where}`, params))?.c || 0);
  const rows = await queryAllAsync(db, `SELECT * FROM change_requests ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  return { items: rows.map(publicRequest), total, page: currentPage, page_size: limit, source_module: SOURCE_MODULE };
}

export function createRequest(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const normalized = normalizeRequestInput(body, {});
  if (!normalized.title) throw invalidRequest("title is required");
  const requestNumber = normalizeText(body.request_number ?? body.requestNumber, { max: 60 }) || nextNumber(db, { objectType: NUMBERING_OBJECT_TYPES.REQUEST }, actor, { tenantId: tenant });
  if (!requestNumber) throw invalidRequest("Unable to generate a request number; register an active ECR numbering scheme");
  const existing = queryOne(db, "SELECT id FROM change_requests WHERE tenant_id = ? AND request_number = ?", [tenant, requestNumber]);
  if (existing) throw requestConflict(requestNumber);
  const ts = nowIso();
  const result = run(
    db,
    `INSERT INTO change_requests
       (request_ref, tenant_id, organization_id, request_number, title, description, category, priority, status,
        requested_by, reason, metadata_json, version, created_by, updated_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?, 1, ?, ?, ?, ?)`,
    [
      requestRef(requestNumber),
      tenant,
      normalized.organization_id,
      requestNumber,
      normalized.title,
      normalized.description,
      normalized.category,
      normalized.priority,
      actor?.id ?? null,
      normalized.reason,
      JSON.stringify(normalized.metadata || {}),
      actor?.id ?? null,
      actor?.id ?? null,
      ts,
      ts,
    ]
  );
  const row = queryOne(db, "SELECT * FROM change_requests WHERE id = ?", [Number(result.lastInsertId)]);
  recordChange(db, { tenantId: tenant, entityType: "REQUEST", entityId: row.id, entityRef: row.request_ref, action: "CREATED", version: 1, status: row.status, after: publicRequest(row), actor, ip });
  publishChangeEvent(db, { eventType: "ChangeRequestCreated", objectType: "change_request", objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { request_ref: row.request_ref, request_number: row.request_number } }, actor);
  return publicRequest(row);
}

export async function createRequestAsync(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const normalized = normalizeRequestInput(body, {});
  // Every request has an owning organization: the one asked for, else the creator's own.
  normalized.organization_id = defaultOwnerOrg(normalized.organization_id);
  await guardCreate(db, { tenantId: tenant, resource: REQUEST_RESOURCE, ownerOrg: normalized.organization_id });
  if (!normalized.title) throw invalidRequest("title is required");
  const requestNumber = normalizeText(body.request_number ?? body.requestNumber, { max: 60 }) || (await nextNumberAsync(db, { objectType: NUMBERING_OBJECT_TYPES.REQUEST }, actor, { tenantId: tenant }));
  if (!requestNumber) throw invalidRequest("Unable to generate a request number; register an active ECR numbering scheme");
  const existing = await queryOneAsync(db, "SELECT id FROM change_requests WHERE tenant_id = ? AND request_number = ?", [tenant, requestNumber]);
  if (existing) throw requestConflict(requestNumber);
  const ts = nowIso();
  const wf = await publishedWorkflowAsync(db, tenant, "request");
  const result = await runAsync(
    db,
    `INSERT INTO change_requests
       (request_ref, tenant_id, organization_id, request_number, title, description, category, priority, status, workflow_id,
        requested_by, reason, metadata_json, version, created_by, updated_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
    [
      requestRef(requestNumber),
      tenant,
      normalized.organization_id,
      requestNumber,
      normalized.title,
      normalized.description,
      normalized.category,
      normalized.priority,
      startStatus(wf),
      wf.id,
      actor?.id ?? null,
      normalized.reason,
      JSON.stringify(normalized.metadata || {}),
      actor?.id ?? null,
      actor?.id ?? null,
      ts,
      ts,
    ]
  );
  const row = await queryOneAsync(db, "SELECT * FROM change_requests WHERE id = ?", [Number(result.lastInsertId)]);
  await recordChangeAsync(db, { tenantId: tenant, entityType: "REQUEST", entityId: row.id, entityRef: row.request_ref, action: "CREATED", version: 1, status: row.status, after: publicRequest(row), actor, ip });
  await publishChangeEventAsync(db, { eventType: "ChangeRequestCreated", objectType: "change_request", objectId: row.id, tenantId: tenant, organizationId: row.organization_id, payload: { request_ref: row.request_ref, request_number: row.request_number } }, actor);
  return publicRequest(row);
}

export function updateRequest(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = requireRequestRow(db, tenant, ref);
  if (IMMUTABLE_STATUSES.includes(row.status)) throw requestImmutable(row.request_ref, row.status);
  assertVersion(row, body.version ?? body.expected_version, (details) => changeConflict(`Change request ${row.request_number} was modified by another user`, details));
  const before = publicRequest(row);
  const normalized = normalizeRequestInput(body, row);
  updateRow(
    db,
    "change_requests",
    row.id,
    {
      title: normalized.title,
      description: normalized.description,
      category: normalized.category,
      priority: normalized.priority,
      reason: normalized.reason,
      organization_id: normalized.organization_id,
      metadata_json: JSON.stringify(normalized.metadata || {}),
      version: bumpVersion(row),
      updated_by: actor?.id ?? null,
    },
    { columns: UPDATE_COLUMNS }
  );
  const updated = queryOne(db, "SELECT * FROM change_requests WHERE id = ?", [row.id]);
  recordChange(db, { tenantId: tenant, entityType: "REQUEST", entityId: row.id, entityRef: row.request_ref, action: "UPDATED", version: updated.version, status: updated.status, before, after: publicRequest(updated), actor, ip });
  return publicRequest(updated);
}

export async function updateRequestAsync(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRequestRowAsync(db, tenant, ref, { action: "update" });
  if (isLocked(await workflowForRowAsync(db, tenant, "request", row), row.status)) throw requestImmutable(row.request_ref, row.status);
  assertVersion(row, body.version ?? body.expected_version, (details) => changeConflict(`Change request ${row.request_number} was modified by another user`, details));
  const before = publicRequest(row);
  const normalized = normalizeRequestInput(body, row);
  if (Number(normalized.organization_id) !== Number(row.organization_id)) {
    await guardCreate(db, { tenantId: tenant, resource: REQUEST_RESOURCE, ownerOrg: normalized.organization_id });
  }
  await updateRowAsync(
    db,
    "change_requests",
    row.id,
    {
      title: normalized.title,
      description: normalized.description,
      category: normalized.category,
      priority: normalized.priority,
      reason: normalized.reason,
      organization_id: normalized.organization_id,
      metadata_json: JSON.stringify(normalized.metadata || {}),
      version: bumpVersion(row),
      updated_by: actor?.id ?? null,
    },
    { columns: UPDATE_COLUMNS }
  );
  const updated = await queryOneAsync(db, "SELECT * FROM change_requests WHERE id = ?", [row.id]);
  await recordChangeAsync(db, { tenantId: tenant, entityType: "REQUEST", entityId: row.id, entityRef: row.request_ref, action: "UPDATED", version: updated.version, status: updated.status, before, after: publicRequest(updated), actor, ip });
  return publicRequest(updated);
}

function transitionRequest(db, tenant, row, nextStatus, actor, ip, eventType, decision = null) {
  const target = assertRequestTransition(row.status, nextStatus);
  const before = publicRequest(row);
  updateRow(db, "change_requests", row.id, { status: target, version: bumpVersion(row), updated_by: actor?.id ?? null }, { columns: UPDATE_COLUMNS });
  const updated = queryOne(db, "SELECT * FROM change_requests WHERE id = ?", [row.id]);
  recordChange(db, { tenantId: tenant, entityType: "REQUEST", entityId: row.id, entityRef: row.request_ref, action: "STATUS_CHANGED", version: updated.version, status: target, before, after: publicRequest(updated), actor, ip, ...(decision ? { details: { from: before.status, to: target, ...decision } } : {}) });
  publishChangeEvent(db, { eventType, objectType: "change_request", objectId: row.id, tenantId: tenant, organizationId: updated.organization_id, payload: { request_ref: updated.request_ref, from: row.status, to: target } }, actor);
  return updated;
}

// The change request's own rules, handed to the customer-workflow engine (process.js). The engine decides which step may be taken
// from the record's workflow; this says what is specific to a request.
const requestSpec = {
  recordKind: "request",
  entity: "REQUEST",
  table: "change_requests",
  refField: "request_ref",
  objectType: REQUEST_OBJECT,
  boardResource: CCB_RESOURCE,
  updateColumns: UPDATE_COLUMNS,
  requireRow: (db, tenant, ref, opts) => requireRequestRowAsync(db, tenant, ref, opts),
  publicRow: publicRequest,
  subjects: async (_db, _tenant, row) => [row.requested_by, row.created_by],
  statusInvalid: (step, from, allowed) => requestStatusInvalid(step, from, allowed),
  eventFor: (step) => {
    if (step.verb === "submit") return "ChangeRequestSubmitted";
    if (step.verb === "promote") return "ChangeRequestPromoted";
    if (["screen", "approve", "reject", "withdraw", "fast_track"].includes(step.verb)) return "ChangeRequestScreened";
    return "ChangeRequestStepTaken";
  },
  async beforeMove(ctx) {
    const { row, step, fromKind, toKind, reason } = ctx;
    const columns = {};
    // Promotion: moving an approved request into a done status raises the change order from it.
    if (fromKind === "approved" && toKind === "done") {
      const body = ctx.extra.promote || {};
      const order = await createOrderAsync(
        ctx.db,
        ctx.tenant,
        { title: body.title || row.title, description: body.description || row.description, change_request_id: row.id, organization_id: body.organization_id ?? row.organization_id, effective_strategy: body.effective_strategy, metadata: body.metadata },
        ctx.actor,
        ctx.ip
      );
      await createRelationshipAsync(ctx.db, ctx.tenant, { relationship_type: "PRODUCES_ORDER", source_type: "change_request", source_id: String(row.id), target_type: "change_order", target_id: String(order.id) }, ctx.actor, ctx.ip);
      ctx.out.order = order;
    }
    if (step.verb === "fast_track") {
      columns.metadata_json = JSON.stringify({ ...safeJson(row.metadata_json), fast_track: { reason, by: ctx.actor?.id ?? null, at: nowIso() } });
      columns.reason = `${row.reason ? `${row.reason}\n` : ""}FAST TRACK: ${reason}`;
    } else if (reason && ["approve", "reject"].includes(step.verb)) {
      columns.reason = `${row.reason ? `${row.reason}\n` : ""}CCB: ${reason}`;
    }
    return { columns };
  },
};
registerSpec(requestSpec);

const withPending = (pub, result) => (result.pending_approval ? { ...pub, pending_approval: result.pending_approval } : pub);

/** Take any step of the customer's request workflow, by step code. */
export async function takeRequestStepAsync(db, tenantId, ref, code, { reason = "", promote = {} } = {}, actor = null, ip = null) {
  const result = await runStepAsync(db, requestSpec, { tenantId, ref, code, reason, actor, ip, extra: { promote } });
  const [pub] = await annotateAsync(db, tenantId, "request", [publicRequest(result.row)]);
  return { ...withPending(pub, result), ...(result.out.order ? { order: result.out.order } : {}) };
}

/** The steps the signed-in person can take on this request now. */
export async function requestStepsAsync(db, tenantId, ref, actor) {
  const row = await requireRequestRowAsync(db, tenantId, ref);
  return availableStepsAsync(db, requestSpec, tenantId, row, actor);
}

export function submitRequest(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = requireRequestRow(db, tenant, ref);
  const updated = transitionRequest(db, tenant, row, "SUBMITTED", actor, ip, "ChangeRequestSubmitted");
  return publicRequest(updated);
}

export async function submitRequestAsync(db, tenantId, ref, actor = null, ip = null) {
  const result = await runStepAsync(db, requestSpec, { tenantId, ref, verb: "submit", actor, ip });
  return withPending(publicRequest(result.row), result);
}

export function withdrawRequest(db, tenantId, ref, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = requireRequestRow(db, tenant, ref);
  const updated = transitionRequest(db, tenant, row, "WITHDRAWN", actor, ip, "ChangeRequestScreened");
  return publicRequest(updated);
}

export async function withdrawRequestAsync(db, tenantId, ref, actor = null, ip = null) {
  const result = await runStepAsync(db, requestSpec, { tenantId, ref, verb: "withdraw", actor, ip });
  return withPending(publicRequest(result.row), result);
}

// CCB screening decision: "approved" or "rejected".
export function screenRequest(db, tenantId, ref, decision, notes, actor = null, ip = null) {
  const tenant = Number(tenantId);
  // Validate first: an unsupported or unexplained decision changes nothing and is never read as a rejection.
  const plan = planRequestDecision(decision, notes);
  const row = requireRequestRow(db, tenant, ref);
  // The person who raised the request cannot decide it; no role is exempt.
  if (isBarredRequester(actor, [row.requested_by, row.created_by])) {
    recordDecisionDenied(db, { entityType: "REQUEST", entityId: row.id, entityRef: row.request_ref, decision: plan.decision, reason: "self_decision", actor, ip });
    throw selfDecision();
  }
  const inScreening = row.status === "SUBMITTED" ? transitionRequest(db, tenant, row, "SCREENING", actor, ip, "ChangeRequestScreened") : row;
  const updated = transitionRequest(db, tenant, inScreening, plan.target, actor, ip, "ChangeRequestScreened", { decision: plan.decision, reason: plan.reason || null });
  if (plan.reason) updateRow(db, "change_requests", row.id, { reason: `${updated.reason ? `${updated.reason}\n` : ""}CCB: ${plan.reason}` }, { columns: ["reason"] });
  return publicRequest(queryOne(db, "SELECT * FROM change_requests WHERE id = ?", [row.id]));
}

export async function screenRequestAsync(db, tenantId, ref, decision, notes, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const plan = planRequestDecision(decision, notes);
  const verb = plan.decision === "APPROVED" ? "approve" : "reject";
  const row = await requireRequestRowAsync(db, tenant, ref, { action: "execute", resource: CCB_RESOURCE });
  const wf = await workflowForRowAsync(db, tenant, "request", row);
  // A request that has only been submitted is first taken into screening, as before, when the workflow has that step.
  if (!stepByVerb(wf, verb, row.status) && stepByVerb(wf, "screen", row.status)) {
    const first = await runStepAsync(db, requestSpec, { tenantId: tenant, ref, verb: "screen", actor, ip, preRow: row });
    if (first.pending_approval) return withPending(publicRequest(first.row), first);
  }
  const result = await runStepAsync(db, requestSpec, { tenantId: tenant, ref, verb, reason: plan.reason, actor, ip });
  return withPending(publicRequest(result.row), result);
}

// Fast Track (FR-004): a board member approves a DRAFT or SUBMITTED request in one step, without the separate
// submit-and-screen review. The ECR still passes through every lifecycle state (each is recorded), the board's
// separation of duties still applies, and a written justification is mandatory and kept on the request. The
// change order raised from it is NOT fast-tracked: it still needs its own board decision before release.
export async function fastTrackRequestAsync(db, tenantId, ref, reason, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRequestRowAsync(db, tenant, ref, { action: "execute", resource: CCB_RESOURCE });
  const why = typeof reason === "string" ? reason.trim() : "";
  if (!isMeaningfulReason(why)) throw invalidRequest("A fast track needs a written justification", { field: "reason" });
  const wf = await workflowForRowAsync(db, tenant, "request", row);
  if (!stepByVerb(wf, "fast_track", row.status)) throw invalidRequest(`Change request ${row.request_number} is ${row.status}; this workflow has no fast track from that status`, { status: row.status });
  const result = await runStepAsync(db, requestSpec, { tenantId: tenant, ref, verb: "fast_track", reason: why, actor, ip });
  return withPending(publicRequest(result.row), result);
}

function safeJson(text) {
  try {
    const v = typeof text === "string" ? JSON.parse(text) : text;
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

// Promotes an approved ECR into a new ECO, linking the two via a
// PRODUCES_ORDER relationship and moving the ECR to PROMOTED.
export function promoteRequest(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = requireRequestRow(db, tenant, ref);
  if (row.status !== "APPROVED") throw invalidRequest(`Change request ${row.request_number} must be APPROVED before it can be promoted`, { status: row.status });
  const order = createOrder(
    db,
    tenant,
    {
      title: body.title || row.title,
      description: body.description || row.description,
      change_request_id: row.id,
      organization_id: body.organization_id ?? row.organization_id,
      effective_strategy: body.effective_strategy,
      metadata: body.metadata,
    },
    actor,
    ip
  );
  createRelationship(db, tenant, { relationship_type: "PRODUCES_ORDER", source_type: "change_request", source_id: String(row.id), target_type: "change_order", target_id: String(order.id) }, actor, ip);
  const updated = transitionRequest(db, tenant, row, "PROMOTED", actor, ip, "ChangeRequestPromoted");
  return { request: publicRequest(updated), order };
}

export async function promoteRequestAsync(db, tenantId, ref, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRequestRowAsync(db, tenant, ref, { action: "update" });
  const wf = await workflowForRowAsync(db, tenant, "request", row);
  if (!stepByVerb(wf, "promote", row.status)) throw invalidRequest(`Change request ${row.request_number} must be ${codesOfKind(wf, "approved").join(" or ")} before it can be promoted`, { status: row.status });
  const result = await runStepAsync(db, requestSpec, { tenantId: tenant, ref, verb: "promote", actor, ip, extra: { promote: body } });
  return { request: withPending(publicRequest(result.row), result), order: result.out.order ?? null };
}

export function listRequestHistory(db, tenantId, ref) {
  const row = requireRequestRow(db, tenantId, ref);
  return listHistory(db, { tenantId, entityType: "REQUEST", entityId: row.id });
}

export async function listRequestHistoryAsync(db, tenantId, ref) {
  const row = await requireRequestRowAsync(db, tenantId, ref);
  return listHistoryAsync(db, { tenantId, entityType: "REQUEST", entityId: row.id });
}
