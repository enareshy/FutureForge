// Customer-defined change workflows (docs/CHANGE_WORKFLOW_DESIGN.md).
//
// A customer defines, for each kind of record (change request, change order, change notice), its own STATUSES and the STEPS that move a
// record between them. Every status has a KIND, and the product's rules attach to the kind, never to the name the customer chose:
//
//   start            where a record is created (exactly one per workflow)
//   working          being prepared or reviewed
//   decision         waiting for a board or approver
//   approved         accepted, not yet acted on (a request here can be promoted, an order can be released)
//   released         the change took effect (orders): effectivity and the baseline are created once, on entering it
//   closed-negative  rejected, withdrawn or cancelled
//   done             final and positive (a request promoted into an order, a notice acknowledged)
//
// Rules the customer cannot configure away: a board step cannot be taken by the person who requested the change; a step into
// that the customer marked "reason required", and every skip, needs a written reason; every step and skip is recorded in the history with who and why; release
// always creates effectivity and the baseline; a record keeps the workflow version it started on.
//
// A step may be a SKIP (it jumps over steps, recorded as skipped) and may name approval roles: then taking it only requests approval and a
// different person holding one of those roles must approve it before the record moves.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { effectiveAccessAsync } from "../access.js";
import { updateRowAsync, bumpVersion } from "./sql.js";
import { recordChangeAsync, recordDecisionDeniedAsync } from "./history.js";
import { publishChangeEventAsync } from "./events.js";
import { isBarredRequester, isMeaningfulReason } from "./decisions.js";
import { selfDecision, decisionReasonRequired, stepReasonRequired, stepNotAllowed, workflowInvalid, approvalPending, approvalNotFound, invalidRequest } from "./errors.js";

// The platform process engine. Change management was its first user; any module can register more kinds of record with
// registerKind() (procurement registers "requisition"). RECORD_KINDS stays the list the change API offers.
export const RECORD_KINDS = ["request", "order", "notice"];
const kinds_ = new Map(); // kind -> { table, template, problems(def, kindsSet) }
export function registerKind(kind, { table, template, problems = () => [], owner = "" }) {
  if (!/^[a-z][a-z0-9_]{1,39}$/.test(kind)) throw new Error(`invalid record kind ${kind}`);
  kinds_.set(kind, { table, template, problems, owner });
  TEMPLATES[kind] = template;
  RECORD_TABLES[kind] = table;
}
export const kindsOwnedBy = (owner) => [...kinds_.entries()].filter(([, k]) => k.owner === owner).map(([code]) => code);
export const STATUS_KINDS = ["start", "working", "decision", "approved", "released", "closed-negative", "done"];
export const GUARDS = ["update", "execute", "board"];
const FINAL_KINDS = ["released", "done"];
const DECISION_VERBS = Object.freeze({ approve: "APPROVED", reject: "REJECTED", return: "RETURNED" });

// ── Shipped templates: exactly today's change process, so nothing changes until a customer edits its own copy ──────────────────

const S = (code, label, kind) => ({ code, label, kind });
const T = (code, label, verb, from, to, extra = {}) => ({ code, label, verb, from, to, guard: "update", roles: [], requires_reason: false, is_skip: false, skips: [], approval_roles: [], ...extra });

export const TEMPLATES = ({
  request: {
    name: "Standard change request",
    statuses: [S("DRAFT", "Draft", "start"), S("SUBMITTED", "Submitted", "working"), S("SCREENING", "Screening", "decision"), S("APPROVED", "Approved", "approved"), S("REJECTED", "Rejected", "closed-negative"), S("WITHDRAWN", "Withdrawn", "closed-negative"), S("PROMOTED", "Promoted", "done")],
    steps: [
      T("submit", "Submit", "submit", "DRAFT", "SUBMITTED"),
      T("screen", "Start screening", "screen", "SUBMITTED", "SCREENING", { guard: "board" }),
      T("approve", "Approve", "approve", "SCREENING", "APPROVED", { guard: "board" }),
      T("reject", "Reject", "reject", "SCREENING", "REJECTED", { guard: "board", requires_reason: true }),
      T("withdraw_draft", "Withdraw", "withdraw", "DRAFT", "WITHDRAWN"),
      T("withdraw_submitted", "Withdraw", "withdraw", "SUBMITTED", "WITHDRAWN"),
      T("withdraw_screening", "Withdraw", "withdraw", "SCREENING", "WITHDRAWN"),
      T("promote", "Promote to change order", "promote", "APPROVED", "PROMOTED"),
      T("fast_track_draft", "Fast track", "fast_track", "DRAFT", "APPROVED", { guard: "board", is_skip: true, requires_reason: true, skips: ["submit", "screen"] }),
      T("fast_track_submitted", "Fast track", "fast_track", "SUBMITTED", "APPROVED", { guard: "board", is_skip: true, requires_reason: true, skips: ["screen"] }),
    ],
  },
  order: {
    name: "Standard change order",
    statuses: [S("DRAFT", "Draft", "start"), S("IN_REVIEW", "In review", "decision"), S("APPROVED", "Approved", "approved"), S("REJECTED", "Rejected", "closed-negative"), S("RELEASED", "Released", "released"), S("CANCELLED", "Cancelled", "closed-negative")],
    steps: [
      T("submit", "Submit for approval", "submit", "DRAFT", "IN_REVIEW"),
      T("approve", "Approve", "approve", "IN_REVIEW", "APPROVED", { guard: "board" }),
      T("reject", "Reject", "reject", "IN_REVIEW", "REJECTED", { guard: "board", requires_reason: true }),
      T("return", "Return for changes", "return", "IN_REVIEW", "DRAFT", { guard: "board", requires_reason: true }),
      T("reopen", "Reopen as draft", "reopen", "REJECTED", "DRAFT"),
      T("release", "Release", "release", "APPROVED", "RELEASED", { guard: "execute" }),
      T("cancel_draft", "Cancel", "cancel", "DRAFT", "CANCELLED"),
      T("cancel_approved", "Cancel", "cancel", "APPROVED", "CANCELLED"),
    ],
  },
  notice: {
    name: "Standard change notice",
    statuses: [S("DRAFT", "Draft", "start"), S("ISSUED", "Issued", "working"), S("ACKNOWLEDGED", "Acknowledged", "done")],
    steps: [T("issue", "Issue", "issue", "DRAFT", "ISSUED"), T("acknowledge", "Acknowledge", "acknowledge", "ISSUED", "ACKNOWLEDGED")],
  },
});

// ── Definition checks ──────────────────────────────────────────────────────────────────────────────────────────────────────

const STATUS_CODE = /^[A-Z][A-Z0-9_]{1,39}$/;
const STEP_CODE = /^[a-z][a-z0-9_]{1,39}$/;
const LABEL_MAX = 80;

function strArray(value) {
  return Array.isArray(value) ? value.map((v) => String(v).trim()).filter(Boolean) : [];
}

/** Normalises a definition from the API into the stored shape; problems are collected by validateDefinition, not thrown here. */
export function normalizeDefinition(input = {}) {
  return {
    name: String(input.name ?? "").trim().slice(0, 120),
    statuses: (Array.isArray(input.statuses) ? input.statuses : []).map((s) => ({ code: String(s.code ?? "").trim().toUpperCase(), label: String(s.label ?? "").trim().slice(0, LABEL_MAX), kind: String(s.kind ?? "").trim() })),
    steps: (Array.isArray(input.steps) ? input.steps : []).map((t) => ({
      code: String(t.code ?? "").trim(),
      label: String(t.label ?? "").trim().slice(0, LABEL_MAX),
      verb: String(t.verb ?? "").trim(),
      from: String(t.from ?? t.from_status ?? "").trim().toUpperCase(),
      to: String(t.to ?? t.to_status ?? "").trim().toUpperCase(),
      guard: String(t.guard ?? "update").trim(),
      roles: strArray(t.roles),
      requires_reason: Boolean(t.requires_reason),
      is_skip: Boolean(t.is_skip),
      skips: strArray(t.skips),
      approval_roles: strArray(t.approval_roles),
    })),
  };
}

/** Every problem with a definition, as plain sentences; an empty list means it can be published. */
export function validateDefinition(recordKind, def, knownRoles = null) {
  const problems = [];
  const statuses = def.statuses;
  const byCode = new Map();
  if (!statuses.length) problems.push("add at least one status");
  for (const s of statuses) {
    if (!STATUS_CODE.test(s.code)) problems.push(`status code "${s.code}" must be capital letters, digits and underscores, starting with a letter`);
    if (byCode.has(s.code)) problems.push(`status code "${s.code}" is used twice`);
    byCode.set(s.code, s);
    if (!s.label) problems.push(`status ${s.code} needs a label`);
    if (!STATUS_KINDS.includes(s.kind)) problems.push(`status ${s.code} has an unknown kind "${s.kind}"`);
  }
  const kinds = new Set(statuses.map((s) => s.kind));
  const starts = statuses.filter((s) => s.kind === "start");
  if (starts.length !== 1) problems.push(`there must be exactly one status of kind "start" (found ${starts.length})`);
  if (recordKind === "request") {
    if (!kinds.has("approved")) problems.push('a change request workflow needs a status of kind "approved"');
    if (!kinds.has("done")) problems.push('a change request workflow needs a status of kind "done" (reached when the request is promoted)');
  }
  if (recordKind === "order") {
    if (!kinds.has("approved")) problems.push('a change order workflow needs a status of kind "approved"');
    if (!kinds.has("released")) problems.push('a change order workflow needs a status of kind "released"');
  }
  if (recordKind === "notice" && !kinds.has("done")) problems.push('a change notice workflow needs a status of kind "done"');
  const registered = kinds_.get(recordKind);
  if (registered) problems.push(...registered.problems(def, kinds));
  else if (recordKind !== "order" && kinds.has("released")) problems.push('only a change order workflow can have a status of kind "released"');

  const stepCodes = new Set();
  for (const t of def.steps) {
    if (!STEP_CODE.test(t.code)) problems.push(`step code "${t.code}" must be lower case letters, digits and underscores, starting with a letter`);
    if (stepCodes.has(t.code)) problems.push(`step code "${t.code}" is used twice`);
    stepCodes.add(t.code);
    if (!t.label) problems.push(`step ${t.code} needs a label`);
    const from = byCode.get(t.from);
    const to = byCode.get(t.to);
    if (!from) problems.push(`step ${t.code} starts from "${t.from}", which is not a status`);
    if (!to) problems.push(`step ${t.code} ends at "${t.to}", which is not a status`);
    if (from && to && from.code === to.code) problems.push(`step ${t.code} starts and ends at the same status`);
    if (from && FINAL_KINDS.includes(from.kind)) problems.push(`step ${t.code} leaves "${from.code}", which is final (kind ${from.kind})`);
    if (!GUARDS.includes(t.guard)) problems.push(`step ${t.code} has an unknown permission "${t.guard}"`);
    if (to && from && recordKind === "request" && to.kind === "done" && from.kind !== "approved") problems.push(`step ${t.code}: a request becomes "done" (promoted) only from an "approved" status`);
    if (to && from && recordKind === "order" && to.kind === "released" && from.kind !== "approved") problems.push(`step ${t.code}: an order is released only from an "approved" status`);
    if (knownRoles) {
      for (const role of [...t.roles, ...t.approval_roles]) if (!knownRoles.has(role)) problems.push(`step ${t.code} names the role "${role}", which does not exist`);
    }
  }
  for (const t of def.steps) for (const k of t.skips) if (!stepCodes.has(k)) problems.push(`step ${t.code} says it skips "${k}", which is not a step`);

  // Every status must be reachable from the start, and the final outcome must be reachable.
  if (starts.length === 1 && !problems.length) {
    const seen = new Set([starts[0].code]);
    const queue = [starts[0].code];
    while (queue.length) {
      const here = queue.shift();
      for (const t of def.steps) if (t.from === here && !seen.has(t.to)) { seen.add(t.to); queue.push(t.to); }
    }
    for (const s of statuses) if (!seen.has(s.code)) problems.push(`status ${s.code} cannot be reached from the start`);
    const needed = recordKind === "order" ? "released" : "done";
    if (!statuses.some((s) => s.kind === needed && seen.has(s.code))) problems.push(`no path leads from the start to a status of kind "${needed}"`);
  }
  return problems;
}

// ── Storage ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

function publicStep(r) {
  return {
    code: r.code,
    label: r.label,
    verb: r.verb || "",
    from_status: r.from_status,
    to_status: r.to_status,
    guard: r.guard,
    roles: JSON.parse(r.roles_json || "[]"),
    requires_reason: r.requires_reason === 1,
    is_skip: r.is_skip === 1,
    skips: JSON.parse(r.skips_json || "[]"),
    approval_roles: JSON.parse(r.approval_roles_json || "[]"),
  };
}

async function hydrate(db, wf) {
  if (!wf) return null;
  const statuses = await queryAllAsync(db, "SELECT code, label, kind, sort_order FROM change_workflow_statuses WHERE workflow_id = ? ORDER BY sort_order, id", [wf.id]);
  const steps = (await queryAllAsync(db, "SELECT * FROM change_workflow_steps WHERE workflow_id = ? ORDER BY sort_order, id", [wf.id])).map(publicStep);
  return { id: Number(wf.id), tenant_id: Number(wf.tenant_id), record_kind: wf.record_kind, version: Number(wf.version), name: wf.name, state: wf.state, published_at: wf.published_at, statuses, steps };
}

async function insertDefinition(db, tenant, recordKind, def, { state, actor }) {
  const last = await queryOneAsync(db, "SELECT COALESCE(MAX(version), 0) AS v FROM change_workflows WHERE tenant_id = ? AND record_kind = ?", [tenant, recordKind]);
  const ts = nowIso();
  const made = await runAsync(db, "INSERT INTO change_workflows (tenant_id, record_kind, version, name, state, created_by, created_at, published_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [tenant, recordKind, Number(last.v) + 1, def.name, state, actor?.id ?? null, ts, state === "published" ? ts : null]);
  const id = Number(made.lastInsertId);
  let order = 0;
  for (const s of def.statuses) await runAsync(db, "INSERT INTO change_workflow_statuses (workflow_id, code, label, kind, sort_order) VALUES (?, ?, ?, ?, ?)", [id, s.code, s.label, s.kind, order++]);
  order = 0;
  for (const t of def.steps) {
    await runAsync(
      db,
      `INSERT INTO change_workflow_steps (workflow_id, code, label, verb, from_status, to_status, guard, roles_json, requires_reason, is_skip, skips_json, approval_roles_json, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, t.code, t.label, t.verb, t.from, t.to, t.guard, JSON.stringify(t.roles), t.requires_reason || t.is_skip ? 1 : 0, t.is_skip ? 1 : 0, JSON.stringify(t.skips), JSON.stringify(t.approval_roles), order++]
    );
  }
  return id;
}

export async function loadWorkflowAsync(db, tenantId, id) {
  return hydrate(db, await queryOneAsync(db, "SELECT * FROM change_workflows WHERE id = ? AND tenant_id = ?", [Number(id), Number(tenantId)]));
}

function templateInput(recordKind) {
  const t = TEMPLATES[recordKind];
  return { name: t.name, statuses: t.statuses, steps: t.steps };
}

/**
 * The customer's published workflow for a kind. The first time, the shipped template is created for the customer as version 1.
 * Several requests can arrive at once for a customer that has none yet: the workflow is built as a draft and only published when
 * complete (the database allows one published workflow per customer and kind), and whoever loses the race waits for the winner's.
 */
export async function publishedWorkflowAsync(db, tenantId, recordKind) {
  const tenant = Number(tenantId);
  const find = () => queryOneAsync(db, "SELECT * FROM change_workflows WHERE tenant_id = ? AND record_kind = ? AND state = 'published' ORDER BY version DESC LIMIT 1", [tenant, recordKind]);
  const row = await find();
  if (row) return hydrate(db, row);
  const wait = async () => {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const found = await find();
      if (found) return hydrate(db, found);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return null;
  };
  // A customer that has had a workflow before is only between two versions (one is retired a moment before the next is published):
  // wait for the new one rather than creating a template.
  const had = await queryOneAsync(db, "SELECT 1 AS x FROM change_workflows WHERE tenant_id = ? AND record_kind = ? AND state IN ('published', 'retired') LIMIT 1", [tenant, recordKind]);
  if (had) {
    const found = await wait();
    if (found) return found;
  }
  let id = null;
  try {
    id = await insertDefinition(db, tenant, recordKind, normalizeDefinition(templateInput(recordKind)), { state: "draft", actor: null });
    await runAsync(db, "UPDATE change_workflows SET state = 'published', published_at = ? WHERE id = ?", [nowIso(), id]);
    return await loadWorkflowAsync(db, tenant, id);
  } catch (err) {
    if (id) await runAsync(db, "DELETE FROM change_workflows WHERE id = ? AND state = 'draft'", [id]).catch(() => {});
    // Lost the race: the winner is still filling in its statuses and steps, so wait for it to publish.
    const winner = await wait();
    if (winner) return winner;
    throw err;
  }
}

export async function draftWorkflowAsync(db, tenantId, recordKind) {
  return hydrate(db, await queryOneAsync(db, "SELECT * FROM change_workflows WHERE tenant_id = ? AND record_kind = ? AND state = 'draft' ORDER BY version DESC LIMIT 1", [Number(tenantId), recordKind]));
}

const RECORD_TABLES = { request: "change_requests", order: "change_orders", notice: "change_notices" };
// (declared before use by registerKind)

/** The published workflow plus every older version some record still follows: what a screen needs to offer the right steps. */
export async function workflowsInUseAsync(db, tenantId, recordKind) {
  assertKind(recordKind);
  const tenant = Number(tenantId);
  const published = await publishedWorkflowAsync(db, tenant, recordKind);
  const rows = await queryAllAsync(db, `SELECT DISTINCT workflow_id FROM ${RECORD_TABLES[recordKind]} WHERE tenant_id = ? AND workflow_id IS NOT NULL AND workflow_id <> ?`, [tenant, published.id]);
  const workflows = [published];
  for (const r of rows) {
    const wf = await loadWorkflowAsync(db, tenant, r.workflow_id);
    if (wf) workflows.push(wf);
  }
  return { published_id: published.id, workflows };
}

export async function listWorkflowVersionsAsync(db, tenantId, recordKind) {
  return queryAllAsync(db, "SELECT id, version, name, state, created_at, published_at FROM change_workflows WHERE tenant_id = ? AND record_kind = ? ORDER BY version DESC", [Number(tenantId), recordKind]);
}

/** The workflow a record follows: the version it started on, else the current published one. */
export async function workflowForRowAsync(db, tenantId, recordKind, row) {
  if (row?.workflow_id) {
    const own = await loadWorkflowAsync(db, tenantId, row.workflow_id);
    if (own) return own;
  }
  return publishedWorkflowAsync(db, tenantId, recordKind);
}

async function knownRoleCodes(db) {
  const rows = await queryAllAsync(db, "SELECT code FROM roles", []);
  return new Set(rows.map((r) => r.code));
}

function assertKind(recordKind) {
  if (!RECORD_KINDS.includes(recordKind) && !kinds_.has(recordKind)) throw invalidRequest(`Unknown record kind "${recordKind}"`, { kinds: [...RECORD_KINDS, ...kinds_.keys()] });
}

/** Saves a customer's draft (replacing any earlier draft). Problems are returned, not thrown, so the screen can show them all. */
export async function saveDraftAsync(db, tenantId, recordKind, input, actor) {
  assertKind(recordKind);
  const tenant = Number(tenantId);
  const def = normalizeDefinition(input);
  if (!def.name) def.name = TEMPLATES[recordKind].name;
  await runAsync(db, "DELETE FROM change_workflows WHERE tenant_id = ? AND record_kind = ? AND state = 'draft'", [tenant, recordKind]);
  const id = await insertDefinition(db, tenant, recordKind, def, { state: "draft", actor });
  return { workflow: await loadWorkflowAsync(db, tenant, id), problems: validateDefinition(recordKind, def, await knownRoleCodes(db)) };
}

export async function publishDraftAsync(db, tenantId, recordKind) {
  assertKind(recordKind);
  const tenant = Number(tenantId);
  const draft = await draftWorkflowAsync(db, tenant, recordKind);
  if (!draft) throw invalidRequest("There is no draft to publish; save one first");
  const def = normalizeDefinition({ name: draft.name, statuses: draft.statuses, steps: draft.steps });
  const problems = validateDefinition(recordKind, def, await knownRoleCodes(db));
  if (problems.length) throw workflowInvalid(problems);
  // Records already in flight keep their own version, so the old one is retired but never removed.
  await runAsync(db, "UPDATE change_workflows SET state = 'retired' WHERE tenant_id = ? AND record_kind = ? AND state = 'published'", [tenant, recordKind]);
  await runAsync(db, "UPDATE change_workflows SET state = 'published', published_at = ? WHERE id = ?", [nowIso(), draft.id]);
  return loadWorkflowAsync(db, tenant, draft.id);
}

// ── Reading a workflow ─────────────────────────────────────────────────────────────────────────────────────────────────────

export const startStatus = (wf) => wf.statuses.find((s) => s.kind === "start").code;
export const statusKind = (wf, code) => wf.statuses.find((s) => s.code === String(code))?.kind ?? null;
export const stepsFrom = (wf, status) => wf.steps.filter((t) => t.from_status === String(status));
export const stepByVerb = (wf, verb, status) => wf.steps.find((t) => t.verb === verb && t.from_status === String(status)) ?? null;
export const stepByCode = (wf, code, status) => wf.steps.find((t) => t.code === code && (status === undefined || t.from_status === String(status))) ?? null;
export const codesOfKind = (wf, ...kinds) => wf.statuses.filter((s) => kinds.includes(s.kind)).map((s) => s.code);

/** A record can be edited unless it is final, or closed with no way back. */
export function isLocked(wf, status) {
  const kind = statusKind(wf, status);
  if (FINAL_KINDS.includes(kind)) return true;
  return kind === "closed-negative" && stepsFrom(wf, status).length === 0;
}

/** Status codes where the next step is a board step: the board's work queue ("my work"). */
export async function boardQueueStatusesAsync(db, tenantId, recordKind) {
  const wf = await publishedWorkflowAsync(db, tenantId, recordKind);
  return [...new Set(wf.steps.filter((t) => t.guard === "board" && !t.is_skip).map((t) => t.from_status))];
}

async function actorRoles(db, actor) {
  if (!actor?.id) return new Set();
  const access = await effectiveAccessAsync(db, actor.id);
  return new Set((access.roles || []).map((r) => r.code));
}

// Nobody decides a record they requested: board steps and any step out of a decision status. A module can let the requester take
// some verbs (withdrawing their own request is not a decision about it).
const barsRequester = (spec, wf, step) => (step.guard === "board" || statusKind(wf, step.from_status) === "decision") && !(spec.requesterVerbs || []).includes(step.verb);

/** The steps this person could take on the record now (roles and separation of duties applied; permission is checked when a step is taken). */
export async function availableStepsAsync(db, spec, tenantId, row, actor) {
  const wf = await workflowForRowAsync(db, tenantId, spec.recordKind, row);
  const roles = stepsFrom(wf, row.status).some((t) => t.roles.length) ? await actorRoles(db, actor) : new Set();
  const subjects = await spec.subjects(db, tenantId, row);
  const out = [];
  for (const t of stepsFrom(wf, row.status)) {
    if (t.roles.length && !t.roles.some((r) => roles.has(r))) continue;
    if (barsRequester(spec, wf, t) && isBarredRequester(actor, subjects)) continue;
    out.push({ ...t, to_kind: statusKind(wf, t.to_status), needs_approval: t.approval_roles.length > 0 });
  }
  return { workflow: { id: wf.id, version: wf.version }, status: row.status, status_kind: statusKind(wf, row.status), steps: out };
}

/** Adds status_kind and status_label to API records, so a screen never has to know the customer's status names. */
export async function annotateAsync(db, tenantId, recordKind, items) {
  const cache = new Map();
  const load = async (id) => {
    const key = id ?? "published";
    if (!cache.has(key)) cache.set(key, id ? await loadWorkflowAsync(db, tenantId, id) : await publishedWorkflowAsync(db, tenantId, recordKind));
    return cache.get(key);
  };
  const list = Array.isArray(items) ? items : [items];
  for (const item of list) {
    if (!item) continue;
    const wf = (await load(item.workflow_id ?? null)) || (await load(null));
    const status = wf.statuses.find((x) => x.code === item.status);
    item.status_kind = status?.kind ?? null;
    item.status_label = status?.label ?? item.status;
  }
  return items;
}

// ── Taking a step ──────────────────────────────────────────────────────────────────────────────────────────────────────────

const specs = new Map();
export function registerSpec(spec) {
  specs.set(spec.recordKind, spec);
}
export const specFor = (recordKind) => specs.get(recordKind);

export function guardOptions(spec, step) {
  if (step.guard === "board") return { action: "execute", resource: spec.boardResource };
  return { action: step.guard === "execute" ? "execute" : "update" };
}

/**
 * Take a step on a record, by step code or by verb. Returns { row, pending_approval, step, out }: `row` is the (possibly unchanged)
 * record, `pending_approval` is set when the step needs a second person first. `approval` is internal (the approval being carried out).
 */
export async function runStepAsync(db, spec, { tenantId, ref, code = null, verb = null, reason = "", actor = null, ip = null, approval = null, preRow = null, extra = {} }) {
  const tenant = Number(tenantId);
  let row = preRow ?? (await spec.requireRow(db, tenant, ref, { action: "read" }));
  const wf = await workflowForRowAsync(db, tenant, spec.recordKind, row);
  const step = code ? stepByCode(wf, code, row.status) : stepByVerb(wf, verb, row.status);
  if (!step) throw spec.statusInvalid(DECISION_VERBS[verb] ?? code ?? verb ?? "", row.status, stepsFrom(wf, row.status).map((t) => t.to_status));
  if (!approval) row = await spec.requireRow(db, tenant, ref, guardOptions(spec, step));

  const fromKind = statusKind(wf, row.status);
  const toKind = statusKind(wf, step.to_status);
  // Roles are looked up only when the step is limited to some.
  if (!approval && step.roles.length) {
    const roles = await actorRoles(db, actor);
    if (!step.roles.some((r) => roles.has(r))) throw stepNotAllowed(step.label, step.roles);
  }

  const why = typeof reason === "string" ? reason.trim() : "";
  if ((step.requires_reason || step.is_skip) && !isMeaningfulReason(why)) {
    throw DECISION_VERBS[step.verb] && step.verb !== "approve" ? decisionReasonRequired(DECISION_VERBS[step.verb]) : stepReasonRequired(step.label);
  }

  // Separation of duties: nobody decides a change they asked for. No role is exempt, and the approver of a step is held to it too.
  const subjects = await spec.subjects(db, tenant, row);
  if (barsRequester(spec, wf, step) && isBarredRequester(actor, subjects)) {
    await (spec.recordDenied || recordDecisionDeniedAsync)(db, { entityType: spec.entity, entityId: row.id, entityRef: row[spec.refField], decision: (DECISION_VERBS[step.verb] || step.verb || step.code).toUpperCase(), reason: "self_decision", actor, ip });
    throw (spec.selfDecision || selfDecision)();
  }

  // A step that needs a second person only asks, until that person approves.
  if (step.approval_roles.length && !approval) {
    const waiting = await queryOneAsync(db, "SELECT id FROM change_step_approvals WHERE record_kind = ? AND record_id = ? AND step_code = ? AND state = 'pending'", [spec.recordKind, row.id, step.code]);
    if (waiting) throw approvalPending(step.label);
    const made = await runAsync(db, "INSERT INTO change_step_approvals (tenant_id, record_kind, record_id, record_ref, workflow_id, step_code, reason, requested_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [tenant, spec.recordKind, row.id, row[spec.refField], wf.id, step.code, why, actor?.id ?? null, nowIso()]);
    const pending = await queryOneAsync(db, "SELECT * FROM change_step_approvals WHERE id = ?", [Number(made.lastInsertId)]);
    await (spec.recordHistory || recordChangeAsync)(db, { tenantId: tenant, entityType: spec.entity, entityId: row.id, entityRef: row[spec.refField], action: "STEP_REQUESTED", version: row.version, status: row.status, actor, ip, details: { step: step.code, step_label: step.label, from: row.status, to: step.to_status, reason: why, approval_roles: step.approval_roles } });
    return { row, pending_approval: publicApproval(pending), step, out: {} };
  }

  const ctx = { db, tenant, wf, step, fromKind, toKind, row, actor, ip, reason: why, approval, extra, out: {} };
  const prepared = (await spec.beforeMove?.(ctx)) || {};

  const before = spec.publicRow(row);
  const extraColumns = prepared.columns || {};
  const patch = { status: step.to_status, version: bumpVersion(row), updated_by: actor?.id ?? null, ...(row.workflow_id ? {} : { workflow_id: wf.id }), ...extraColumns };
  await updateRowAsync(db, spec.table, row.id, patch, { columns: [...spec.updateColumns, "workflow_id", ...Object.keys(extraColumns)] });
  const updated = await queryOneAsync(db, `SELECT * FROM ${spec.table} WHERE id = ?`, [row.id]);

  const skipped = step.is_skip ? step.skips.map((c) => wf.steps.find((t) => t.code === c)?.label || c) : [];
  const details = {
    step: step.code,
    step_label: step.label,
    from: row.status,
    to: step.to_status,
    ...(DECISION_VERBS[step.verb] ? { decision: DECISION_VERBS[step.verb] } : {}),
    ...(step.verb === "fast_track" ? { fast_track: true } : {}),
    ...(why ? { reason: why } : {}),
    ...(step.is_skip ? { skipped } : {}),
    ...(approval ? { approved_by: approval.decided_by, requested_by: approval.requested_by } : {}),
    ...(prepared.details || {}),
  };
  await (spec.recordHistory || recordChangeAsync)(db, { tenantId: tenant, entityType: spec.entity, entityId: row.id, entityRef: row[spec.refField], action: prepared.action || (step.is_skip ? "STEP_SKIPPED" : "STATUS_CHANGED"), version: updated.version, status: step.to_status, before, after: spec.publicRow(updated), actor, ip, details });
  const eventType = prepared.eventType === null ? null : prepared.eventType || spec.eventFor(step);
  if (eventType) {
    await (spec.publishEvent || publishChangeEventAsync)(db, { eventType, objectType: spec.objectType, objectId: row.id, tenantId: tenant, organizationId: updated.organization_id, payload: { [spec.refField]: updated[spec.refField], from: row.status, to: step.to_status, step: step.code, ...(prepared.payload || {}) } }, actor);
  }
  await spec.afterMove?.({ ...ctx, row: updated, previous: row });
  return { row: updated, pending_approval: null, step, out: ctx.out };
}

// ── Approvals of steps ─────────────────────────────────────────────────────────────────────────────────────────────────────

function publicApproval(r) {
  return { id: Number(r.id), record_kind: r.record_kind, record_id: Number(r.record_id), record_ref: r.record_ref, step_code: r.step_code, state: r.state, reason: r.reason, requested_by: r.requested_by ?? null, decided_by: r.decided_by ?? null, decision_reason: r.decision_reason ?? "", created_at: r.created_at, decided_at: r.decided_at ?? null };
}

/** Approvals waiting in this customer: the ones this person can decide, and the ones they asked for. */
export async function listApprovalsAsync(db, tenantId, actor, recordKinds = RECORD_KINDS) {
  const rows = (await queryAllAsync(db, "SELECT * FROM change_step_approvals WHERE tenant_id = ? AND state = 'pending' ORDER BY created_at, id", [Number(tenantId)])).filter((r) => recordKinds.includes(r.record_kind));
  const roles = await actorRoles(db, actor);
  const out = [];
  for (const r of rows) {
    const wf = await loadWorkflowAsync(db, tenantId, r.workflow_id);
    const step = wf?.steps.find((t) => t.code === r.step_code);
    if (!step) continue;
    const mine = Number(r.requested_by) === Number(actor?.id);
    const canDecide = !mine && step.approval_roles.some((x) => roles.has(x));
    if (canDecide || mine) out.push({ ...publicApproval(r), step_label: step.label, to_status: step.to_status, approval_roles: step.approval_roles, can_decide: canDecide, mine });
  }
  return out;
}

export async function decideApprovalAsync(db, tenantId, id, decision, reason, actor, ip = null, recordKinds = RECORD_KINDS) {
  const tenant = Number(tenantId);
  const r = await queryOneAsync(db, "SELECT * FROM change_step_approvals WHERE id = ? AND tenant_id = ?", [Number(id), tenant]);
  if (!r || !recordKinds.includes(r.record_kind)) throw approvalNotFound(id);
  if (r.state !== "pending") throw invalidRequest(`This approval was already ${r.state}`, { state: r.state });
  const verdict = String(decision || "").toLowerCase();
  if (!["approved", "rejected"].includes(verdict)) throw invalidRequest("decision must be approved or rejected", { field: "decision" });
  const wf = await loadWorkflowAsync(db, tenant, r.workflow_id);
  const step = wf.steps.find((t) => t.code === r.step_code);
  const roles = await actorRoles(db, actor);
  if (Number(r.requested_by) === Number(actor?.id)) throw selfDecision();
  if (!step.approval_roles.some((x) => roles.has(x))) throw stepNotAllowed(`Approve ${step.label}`, step.approval_roles);
  const why = typeof reason === "string" ? reason.trim() : "";
  if (verdict === "rejected" && !isMeaningfulReason(why)) throw stepReasonRequired(`Reject ${step.label}`);
  const spec = specs.get(r.record_kind);
  const ts = nowIso();
  const row = await queryOneAsync(db, `SELECT * FROM ${spec.table} WHERE id = ? AND tenant_id = ?`, [r.record_id, tenant]);
  if (verdict === "rejected") {
    await runAsync(db, "UPDATE change_step_approvals SET state = 'rejected', decided_by = ?, decision_reason = ?, decided_at = ? WHERE id = ?", [actor?.id ?? null, why, ts, r.id]);
    await (spec.recordHistory || recordChangeAsync)(db, { tenantId: tenant, entityType: spec.entity, entityId: row.id, entityRef: row[spec.refField], action: "STEP_REJECTED", version: row.version, status: row.status, actor, ip, details: { step: step.code, step_label: step.label, requested_by: r.requested_by, reason: why } });
    return { approval: publicApproval({ ...r, state: "rejected", decided_by: actor?.id, decision_reason: why, decided_at: ts }), row };
  }
  // Carry the step out first; the approval only counts as approved if the move actually happened.
  const result = await runStepAsync(db, spec, { tenantId: tenant, ref: row.id, code: step.code, reason: r.reason, actor, ip, approval: { ...r, decided_by: actor?.id ?? null }, preRow: row });
  await runAsync(db, "UPDATE change_step_approvals SET state = 'approved', decided_by = ?, decision_reason = ?, decided_at = ? WHERE id = ?", [actor?.id ?? null, why, ts, r.id]);
  return { approval: publicApproval({ ...r, state: "approved", decided_by: actor?.id, decision_reason: why, decided_at: ts }), row: result.row };
}
