import { boardQueueStatusesAsync } from "./change/process.js";
import { queryAllAsync } from "../db-async.js";
import { HttpError } from "../validation.js";
import * as workflow from "./workflow.js";
import { resolveCapabilities } from "./workspace.js";

// Unified "My work": one read-only view over work that already lives in the existing
// modules. Nothing here stores, creates or decides anything.
//
//   source                    what it is                          who sees it
//   workflow_task             Workflow Engine task                 assignee / claimer / role / group / delegate
//   workflow_approval         Workflow Engine approval step        its assigned approver (and delegates, read-only)
//   lifecycle_approval        object release approval step         its assigned approver
//   change_queue              ECR awaiting screening / ECO in      holders of the CCB permission
//                             review (a shared CCB queue)
//   reference_queue           reference-data approval queue        holders of the approval permission
//   quality_action            corrective action owned by the user  its owner
//
// Every item names its own source and source id, and carries the actions its ORIGINAL
// API supports (the client calls those APIs; this service never performs them). Each
// of those APIs enforces permission, tenant scope and approval rules again.
//
// Records are read through the same tenant filter the owning module uses (the caller's
// resolved tenant), and a source the user has no permission for is not queried at all.

export const SOURCE_LIMIT = 100; // per source; `truncated` says when there is more
export const DUE_SOON_DAYS = 3;
export const RECENT_DONE_LIMIT = 15;

const PRIORITY_RANK = { urgent: 0, high: 1, normal: 2, low: 3 };

const SOURCES = {
  workflow_task: { label: "Workflow tasks", link: "/workflows" },
  workflow_approval: { label: "Workflow approvals", link: "/workflows" },
  lifecycle_approval: { label: "Release approvals", link: null },
  change_queue: { label: "Change board", link: "/change" },
  reference_queue: { label: "Reference data approvals", link: "/reference-data" },
  quality_action: { label: "Corrective actions", link: "/manufacturing-quality" },
  sales_quote_sent_back: { label: "Quotes sent back", link: "/quotes?view=sent-back-to-me" },
};

const lower = (v) => String(v ?? "").toLowerCase();
const ph = (list) => list.map(() => "?").join(",");

// Stored timestamps are UTC text ("YYYY-MM-DD HH:MM:SS").
function parseStored(value) {
  if (!value) return null;
  const text = String(value);
  const date = new Date(text.includes("T") ? text : `${text.replace(" ", "T")}Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function dueState(dueAt, open, now) {
  const due = parseStored(dueAt);
  if (!due || !open) return { overdue: false, due_soon: false };
  const ms = due.getTime() - now.getTime();
  return { overdue: ms < 0, due_soon: ms >= 0 && ms <= DUE_SOON_DAYS * 86400000 };
}

function action(id, label, method, path, extra = {}) {
  return { id, label, method, path, ...extra };
}

async function inList(db, sql, ids, params = []) {
  const unique = [...new Set(ids.filter((v) => v !== null && v !== undefined).map(Number))];
  if (!unique.length) return [];
  return queryAllAsync(db, sql.replace("(?)", `(${ph(unique)})`), [...unique, ...params]);
}

// ── Reference lookups (one query per kind per source, never per row) ───────────────
async function lookupInstances(db, tenantId, ids) {
  const rows = await inList(
    db,
    `SELECT i.id, i.code, i.title, i.object_id, i.started_by, u.username AS started_username
       FROM workflow_instances i LEFT JOIN users u ON u.id = i.started_by
      WHERE i.id IN (?) AND i.tenant_id = ?`,
    ids,
    [Number(tenantId)]
  );
  return new Map(rows.map((r) => [Number(r.id), r]));
}

async function lookupObjects(db, tenantId, ids, allowed) {
  if (!allowed) return new Map(); // no objects permission: no names, no links
  const rows = await inList(db, "SELECT id, code, name FROM objects WHERE id IN (?) AND tenant_id = ?", ids, [Number(tenantId)]);
  return new Map(rows.map((r) => [Number(r.id), r]));
}

function objectReference(objects, objectId) {
  const o = objects.get(Number(objectId));
  if (!o) return null;
  return { type: "object", id: o.id, label: o.name ? `${o.code} · ${o.name}` : o.code, link: `/objects/${o.id}` };
}

// ── Sources ────────────────────────────────────────────────────────────────────────
async function loadWorkflowApprovals(ctx) {
  const { db, tenantId, actor, caps, now } = ctx;
  const page = await workflow.listApprovalsAsync(db, { pageSize: SOURCE_LIMIT }, tenantId, actor, { scope: "mine" });
  const rows = page.items;
  const [instances, rules] = await Promise.all([
    lookupInstances(db, tenantId, rows.map((r) => r.instance_id)),
    inList(db, "SELECT id, mandatory_comment_on_reject FROM approval_rules WHERE id IN (?)", rows.map((r) => r.approval_rule_id)),
  ]);
  const ruleMap = new Map(rules.map((r) => [Number(r.id), r]));
  const objects = await lookupObjects(db, tenantId, [...instances.values()].map((i) => i.object_id), caps.objects);

  const items = rows.map((a) => {
    const instance = instances.get(Number(a.instance_id));
    const delegated = Number(a.approver_id) !== Number(actor.id);
    const requiresComment = ruleMap.get(Number(a.approval_rule_id))?.mandatory_comment_on_reject === 1;
    const base = `/api/workflow-approvals/${a.id}`;
    const actions = [];
    // What is offered comes from the same rule set the decision endpoint enforces (direct approver or an active
    // delegate, minus the self-approval rules), so a button is shown only if the decision would be accepted.
    // Approving can be refused where rejecting is not (D-D), hence the separate flags.
    if (caps.workflow_approvals_decide && a.status === "pending") {
      if (a.can_decide) actions.push(action("approve", "Approve", "POST", `${base}/approve`, { confirm: true, comment: "optional" }));
      if (a.can_reject) {
        actions.push(
          action("reject", "Reject", "POST", `${base}/reject`, { confirm: true, comment: requiresComment ? "required" : "optional" }),
          action("request_changes", "Request changes", "POST", `${base}/request-changes`, { confirm: true, comment: "optional" })
        );
      }
    }
    if (caps.workflow_instances && a.instance_id) {
      actions.push(action("history", "View history", "GET", `/api/workflow-instances/${a.instance_id}/history`));
    }
    return {
      source: "workflow_approval",
      source_id: a.id,
      kind: "approval",
      title: instance?.title || `Approval step ${a.step_code || a.node_key}`,
      description: a.step_code ? `Step: ${a.step_code}` : "",
      status: a.status,
      priority: null,
      due_at: null,
      ...dueState(null, true, now),
      initiated_by: instance?.started_username || null,
      initiated_at: a.created_at,
      reference: objectReference(objects, instance?.object_id),
      process: instance ? { type: "workflow", id: instance.id, label: instance.code } : null,
      link: SOURCES.workflow_approval.link,
      delegated,
      task_id: a.task_id ?? null,
      actions,
    };
  });
  return { items, total: page.total, truncated: page.total > rows.length };
}

async function loadWorkflowTasks(ctx, approvalTaskIds) {
  const { db, tenantId, actor, caps, now } = ctx;
  const page = await workflow.listTasksAsync(
    db,
    { pageSize: SOURCE_LIMIT, sort: "due_at", order: "asc" },
    tenantId,
    actor,
    { scope: "mine" }
  );
  const rows = page.items;
  const [instances, nodes] = await Promise.all([
    lookupInstances(db, tenantId, rows.map((r) => r.instance_id)),
    inList(db, "SELECT id, node_type FROM workflow_instance_nodes WHERE id IN (?)", rows.map((r) => r.instance_node_id)),
  ]);
  const nodeType = new Map(nodes.map((n) => [Number(n.id), n.node_type]));
  const objects = await lookupObjects(
    db,
    tenantId,
    [...instances.values()].map((i) => i.object_id).concat(rows.map((r) => r.object_id)),
    caps.objects
  );

  let suppressed = 0;
  const items = [];
  for (const t of rows) {
    // The approval step that produced this task is already listed as an approval;
    // showing the task as well would be the same work twice.
    if (approvalTaskIds.has(Number(t.id))) {
      suppressed += 1;
      continue;
    }
    const instance = instances.get(Number(t.instance_id));
    const isApprovalNode = nodeType.get(Number(t.instance_node_id)) === "approval";
    const actions = [];
    if (caps.tasks_complete && !isApprovalNode && ["assigned", "in_progress"].includes(t.status)) {
      actions.push(action("complete", "Complete", "POST", `/api/tasks/${t.id}/complete`, { body: { outcome: "completed" }, confirm: true, comment: "optional" }));
    }
    if (caps.workflow_instances && t.instance_id) {
      actions.push(action("history", "View history", "GET", `/api/workflow-instances/${t.instance_id}/history`));
    }
    items.push({
      source: "workflow_task",
      source_id: t.id,
      kind: "task",
      title: t.title,
      description: t.description || "",
      status: t.status,
      priority: lower(t.priority),
      due_at: t.due_at,
      ...dueState(t.due_at, true, now),
      initiated_by: instance?.started_username || null,
      initiated_at: t.created_at,
      reference: objectReference(objects, t.object_id ?? instance?.object_id),
      process: instance ? { type: "workflow", id: instance.id, label: instance.code } : null,
      link: SOURCES.workflow_task.link,
      waiting_on_approvers: isApprovalNode,
      actions,
    });
  }
  return { items, total: page.total, truncated: page.total > rows.length, suppressed };
}

async function loadLifecycleApprovals(ctx) {
  const { db, tenantId, actor, caps, now } = ctx;
  const rows = await queryAllAsync(
    db,
    `SELECT a.id, a.object_id, a.step_code, a.created_at, r.id AS release_id, r.requested_by, ru.username AS requested_username,
            ar.mandatory_comment_on_reject, ar.allow_self_approval, ts.name AS to_state_name,
            o.code AS object_code, o.name AS object_name
       FROM object_approvals a
       JOIN object_releases r ON r.id = a.release_id
       JOIN objects o ON o.id = a.object_id
       LEFT JOIN approval_rules ar ON ar.id = r.rule_id
       LEFT JOIN lifecycle_states ts ON ts.id = r.to_state_id
       LEFT JOIN users ru ON ru.id = r.requested_by
      WHERE a.tenant_id = ? AND a.approver_id = ? AND a.status = 'pending' AND r.status = 'pending'
      ORDER BY a.id DESC LIMIT ?`,
    [Number(tenantId), Number(actor.id), SOURCE_LIMIT + 1]
  );
  const truncated = rows.length > SOURCE_LIMIT;
  const items = rows.slice(0, SOURCE_LIMIT).map((a) => {
    // The owning service forbids approving your own request unless the rule allows it; there is no
    // administrator exemption (D4).
    const ownRequest = Number(a.requested_by) === Number(actor.id) && a.allow_self_approval !== 1;
    const base = `/api/objects/${a.object_id}/approvals/${a.id}`;
    const actions = [];
    if (caps.lifecycle_approvals_decide) {
      // Only approving your own request is forbidden by the owning service; rejecting it is allowed.
      if (!ownRequest) actions.push(action("approve", "Approve", "POST", base, { body: { decision: "approve" }, confirm: true, comment: "optional" }));
      actions.push(
        action("reject", "Reject", "POST", base, {
          body: { decision: "reject" },
          confirm: true,
          comment: a.mandatory_comment_on_reject === 1 ? "required" : "optional",
        })
      );
    }
    if (caps.objects) actions.push(action("history", "View history", "GET", `/api/objects/${a.object_id}/releases`));
    return {
      source: "lifecycle_approval",
      source_id: a.id,
      kind: "approval",
      title: a.to_state_name ? `Release ${a.object_code} to ${a.to_state_name}` : `Release ${a.object_code}`,
      description: a.step_code ? `Step: ${a.step_code}` : "",
      status: "pending",
      priority: null,
      due_at: null,
      ...dueState(null, true, now),
      initiated_by: a.requested_username || null,
      initiated_at: a.created_at,
      reference: caps.objects
        ? { type: "object", id: a.object_id, label: a.object_name ? `${a.object_code} · ${a.object_name}` : a.object_code, link: `/objects/${a.object_id}` }
        : null,
      process: null,
      link: caps.objects ? `/objects/${a.object_id}` : null,
      own_request: ownRequest,
      actions,
    };
  });
  return { items, total: rows.length, truncated };
}

async function loadChangeQueue(ctx) {
  const { db, tenantId, now } = ctx;
  // The board's queue is whatever the customer's own workflow puts in front of the board, not fixed status names.
  const [requestStatuses, orderStatuses] = await Promise.all([boardQueueStatusesAsync(db, tenantId, "request"), boardQueueStatusesAsync(db, tenantId, "order")]);
  const marks = (list) => (list.length ? list.map(() => "?").join(",") : "NULL");
  const [requests, orders] = await Promise.all([
    queryAllAsync(
      db,
      `SELECT id, request_ref, request_number, title, priority, status, created_at FROM change_requests
        WHERE tenant_id = ? AND status IN (${marks(requestStatuses)}) ORDER BY created_at DESC LIMIT ?`,
      [Number(tenantId), ...requestStatuses, SOURCE_LIMIT + 1]
    ),
    queryAllAsync(
      db,
      `SELECT id, order_number, title, status, created_at FROM change_orders
        WHERE tenant_id = ? AND status IN (${marks(orderStatuses)}) ORDER BY created_at DESC LIMIT ?`,
      [Number(tenantId), ...orderStatuses, SOURCE_LIMIT + 1]
    ),
  ]);
  const truncated = requests.length > SOURCE_LIMIT || orders.length > SOURCE_LIMIT;
  const items = [
    ...requests.slice(0, SOURCE_LIMIT).map((r) => ({
      source: "change_queue",
      source_id: `request:${r.id}`,
      kind: "queue",
      title: `${r.request_number}${r.title ? ` · ${r.title}` : ""}`,
      description: "Change request awaiting board screening",
      status: lower(r.status),
      priority: lower(r.priority),
      due_at: null,
      ...dueState(null, true, now),
      initiated_by: null,
      initiated_at: r.created_at,
      reference: { type: "change_request", id: r.id, label: r.request_number, link: "/change" },
      process: null,
      link: "/change",
      actions: [],
    })),
    ...orders.slice(0, SOURCE_LIMIT).map((o) => ({
      source: "change_queue",
      source_id: `order:${o.id}`,
      kind: "queue",
      title: `${o.order_number}${o.title ? ` · ${o.title}` : ""}`,
      description: "Change order in review, awaiting a board decision",
      status: lower(o.status),
      priority: null,
      due_at: null,
      ...dueState(null, true, now),
      initiated_by: null,
      initiated_at: o.created_at,
      reference: { type: "change_order", id: o.id, label: o.order_number, link: "/change" },
      process: null,
      link: "/change",
      actions: [],
    })),
  ];
  return { items, total: items.length, truncated };
}

async function loadReferenceQueue(ctx) {
  const { db, tenantId, now } = ctx;
  const rows = await queryAllAsync(
    db,
    `SELECT a.id, a.approval_ref, a.status, a.submitted_at, a.created_at, u.username AS submitted_username, i.code AS item_code, i.name AS item_name
       FROM reference_approvals a
       LEFT JOIN reference_data_items i ON i.id = a.item_id
       LEFT JOIN users u ON u.id = a.submitted_by
      WHERE a.tenant_id = ? AND a.status IN ('submitted','under_review')
      ORDER BY a.id DESC LIMIT ?`,
    [Number(tenantId), SOURCE_LIMIT + 1]
  );
  const truncated = rows.length > SOURCE_LIMIT;
  const items = rows.slice(0, SOURCE_LIMIT).map((a) => ({
    source: "reference_queue",
    source_id: a.id,
    kind: "queue",
    title: `Reference data change${a.item_code ? ` · ${a.item_code}` : ""}`,
    description: a.item_name || a.approval_ref || "",
    status: a.status,
    priority: null,
    due_at: null,
    ...dueState(null, true, now),
    initiated_by: a.submitted_username || null,
    initiated_at: a.submitted_at || a.created_at,
    reference: { type: "reference_approval", id: a.id, label: a.approval_ref || String(a.id), link: "/reference-data" },
    process: null,
    link: "/reference-data",
    actions: [],
  }));
  return { items, total: rows.length, truncated };
}

async function loadQualityActions(ctx) {
  const { db, tenantId, actor, now } = ctx;
  const rows = await queryAllAsync(
    db,
    `SELECT id, action_ref, code, title, description, status, due_at, created_at FROM quality_corrective_actions
      WHERE tenant_id = ? AND owner_user_id = ? AND status IN ('OPEN','IN_PROGRESS')
      ORDER BY due_at IS NULL, due_at, id DESC LIMIT ?`,
    [Number(tenantId), Number(actor.id), SOURCE_LIMIT + 1]
  );
  const truncated = rows.length > SOURCE_LIMIT;
  const items = rows.slice(0, SOURCE_LIMIT).map((a) => ({
    source: "quality_action",
    source_id: a.id,
    kind: "task",
    title: a.title || a.code,
    description: a.description || "",
    status: lower(a.status),
    priority: null,
    due_at: a.due_at || null,
    ...dueState(a.due_at, true, now),
    initiated_by: null,
    initiated_at: a.created_at,
    reference: { type: "corrective_action", id: a.id, label: a.code, link: "/manufacturing-quality" },
    process: null,
    link: "/manufacturing-quality",
    actions: [],
  }));
  return { items, total: rows.length, truncated };
}

// A quote the Sales head sent back to the person who made it: theirs to change and send again (or mark lost). It needs a look (attention), though
// nothing says when it is due.
async function loadSentBackQuotes(ctx) {
  const { db, tenantId, actor } = ctx;
  const { quotesSentBackTo } = await import("./sales/quotes.ts");
  const rows = await quotesSentBackTo(db, tenantId, actor, SOURCE_LIMIT + 1);
  const truncated = rows.length > SOURCE_LIMIT;
  const items = rows.slice(0, SOURCE_LIMIT).map((q) => ({
    source: "sales_quote_sent_back",
    source_id: q.id,
    kind: "task",
    title: `Change and send again: quote ${q.number} for ${q.customer}`,
    description: `${q.sent_back?.by ?? "The approver"} sent it back: ${q.sent_back?.reason ?? ""}${q.sent_back?.reminded ? ` · reminded ${q.sent_back.reminded.count} ${q.sent_back.reminded.count === 1 ? "time" : "times"}, last by ${q.sent_back.reminded.by ?? "the Sales head"}` : ""}`,
    status: "rejected",
    priority: null,
    due_at: null,
    overdue: false,
    due_soon: false,
    attention: true,
    initiated_by: q.sent_back?.by ?? null,
    initiated_at: q.decided_at,
    reference: { type: "sales_quote", id: q.id, label: q.number, link: `/quotes/${q.number}` },
    process: null,
    link: `/quotes/${q.number}`,
    actions: [],
  }));
  return { items, total: rows.length, truncated };
}

// ── Recently completed (work the user finished or decided) ───────────────────────
async function loadCompleted(ctx, sourceStatus) {
  const { db, tenantId, actor, caps } = ctx;
  const out = [];
  const take = async (name, fn) => {
    if (sourceStatus[name]?.status !== "ok") return;
    try {
      out.push(...(await fn()));
    } catch (err) {
      console.error(`[my-work] completed(${name}) failed`, err);
    }
  };

  await take("workflow_task", async () => {
    const rows = await queryAllAsync(
      db,
      `SELECT id, title, outcome, completed_at, object_id FROM workflow_tasks
        WHERE tenant_id = ? AND completed_by = ? AND status = 'completed' ORDER BY completed_at DESC LIMIT ?`,
      [Number(tenantId), Number(actor.id), RECENT_DONE_LIMIT]
    );
    const objects = await lookupObjects(db, tenantId, rows.map((r) => r.object_id), caps.objects);
    return rows.map((t) => ({
      source: "workflow_task",
      source_id: t.id,
      kind: "task",
      title: t.title,
      outcome: t.outcome || "completed",
      completed_at: t.completed_at,
      reference: objectReference(objects, t.object_id),
      link: SOURCES.workflow_task.link,
    }));
  });
  await take("workflow_approval", async () => {
    const rows = await queryAllAsync(
      db,
      `SELECT a.id, a.status, a.decided_at, a.step_code, i.title AS instance_title, i.object_id
         FROM workflow_approvals a LEFT JOIN workflow_instances i ON i.id = a.instance_id
        WHERE a.tenant_id = ? AND a.decided_by = ? AND a.status <> 'pending' ORDER BY a.decided_at DESC LIMIT ?`,
      [Number(tenantId), Number(actor.id), RECENT_DONE_LIMIT]
    );
    const objects = await lookupObjects(db, tenantId, rows.map((r) => r.object_id), caps.objects);
    return rows.map((a) => ({
      source: "workflow_approval",
      source_id: a.id,
      kind: "approval",
      title: a.instance_title || `Approval step ${a.step_code}`,
      outcome: a.status,
      completed_at: a.decided_at,
      reference: objectReference(objects, a.object_id),
      link: SOURCES.workflow_approval.link,
    }));
  });
  await take("lifecycle_approval", async () => {
    const rows = await queryAllAsync(
      db,
      `SELECT a.id, a.status, a.decided_at, a.object_id, o.code AS object_code, o.name AS object_name
         FROM object_approvals a JOIN objects o ON o.id = a.object_id
        WHERE a.tenant_id = ? AND a.decided_by = ? AND a.status <> 'pending' ORDER BY a.decided_at DESC LIMIT ?`,
      [Number(tenantId), Number(actor.id), RECENT_DONE_LIMIT]
    );
    return rows.map((a) => ({
      source: "lifecycle_approval",
      source_id: a.id,
      kind: "approval",
      title: `Release ${a.object_code}`,
      outcome: a.status,
      completed_at: a.decided_at,
      reference: caps.objects ? { type: "object", id: a.object_id, label: a.object_code, link: `/objects/${a.object_id}` } : null,
      link: caps.objects ? `/objects/${a.object_id}` : null,
    }));
  });
  await take("quality_action", async () => {
    const rows = await queryAllAsync(
      db,
      `SELECT id, code, title, status, COALESCE(verified_at, implemented_at, updated_at) AS done_at FROM quality_corrective_actions
        WHERE tenant_id = ? AND owner_user_id = ? AND status IN ('IMPLEMENTED','VERIFIED','CLOSED') ORDER BY done_at DESC LIMIT ?`,
      [Number(tenantId), Number(actor.id), RECENT_DONE_LIMIT]
    );
    return rows.map((a) => ({
      source: "quality_action",
      source_id: a.id,
      kind: "task",
      title: a.title || a.code,
      outcome: lower(a.status),
      completed_at: a.done_at,
      reference: { type: "corrective_action", id: a.id, label: a.code, link: "/manufacturing-quality" },
      link: "/manufacturing-quality",
    }));
  });
  return out
    .map((c) => ({ ...c, key: `${c.source}:${c.source_id}`, state: "completed", source_label: SOURCES[c.source].label }))
    .sort((a, b) => String(b.completed_at || "").localeCompare(String(a.completed_at || "")))
    .slice(0, RECENT_DONE_LIMIT);
}

// ── Assembly ─────────────────────────────────────────────────────────────────────────
function urgency(a, b) {
  if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
  const ad = parseStored(a.due_at)?.getTime();
  const bd = parseStored(b.due_at)?.getTime();
  if (ad !== undefined && bd !== undefined && ad !== bd) return ad - bd;
  if (ad !== undefined && bd === undefined) return -1;
  if (ad === undefined && bd !== undefined) return 1;
  const p = (PRIORITY_RANK[a.priority] ?? 4) - (PRIORITY_RANK[b.priority] ?? 4);
  if (p) return p;
  return String(b.initiated_at || "").localeCompare(String(a.initiated_at || ""));
}

export function filterItems(items, query = {}) {
  const view = String(query.view || "all");
  const wantKinds = { tasks: ["task"], approvals: ["approval"], queues: ["queue"] }[view];
  const q = lower(query.q).trim();
  const sources = query.source ? String(query.source).split(",") : null;
  const statuses = query.status ? String(query.status).split(",").map(lower) : null;
  const priorities = query.priority ? String(query.priority).split(",").map(lower) : null;
  const due = query.due ? String(query.due) : null;
  return items.filter((i) => {
    if (wantKinds && !wantKinds.includes(i.kind)) return false;
    if (sources && !sources.includes(i.source)) return false;
    if (statuses && !statuses.includes(lower(i.status))) return false;
    if (priorities && !priorities.includes(lower(i.priority))) return false;
    if (due === "overdue" && !i.overdue) return false;
    if (due === "soon" && !i.due_soon) return false;
    if (due === "attention" && !(i.overdue || i.due_soon)) return false;
    if (due === "dated" && !i.due_at) return false;
    if (due === "undated" && i.due_at) return false;
    if (q && !`${i.title} ${i.description} ${i.reference?.label || ""}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

export async function getMyWork(db, { tenantId, actor, query = {}, requestId = null }) {
  if (!tenantId) throw new HttpError(409, "Select a tenant to see your work");
  const now = new Date();
  const caps = await resolveCapabilities(db, actor);
  const ctx = { db, tenantId, actor, caps, now };

  const sources = {};
  const results = {};
  const run = async (name, allowed, loader) => {
    if (!allowed) {
      sources[name] = { status: "forbidden" };
      return;
    }
    try {
      results[name] = await loader();
      sources[name] = { status: "ok", total: results[name].total, truncated: Boolean(results[name].truncated) };
    } catch (err) {
      // The cause goes to the server log with the reference; the caller learns only
      // that this one source could not be read.
      console.error(`[my-work] source ${name} failed (request ${requestId})`, err);
      sources[name] = { status: "error", request_id: requestId };
    }
  };

  // Approvals first: the tasks source needs to know which tasks they already cover.
  await run("workflow_approval", caps.workflow_approvals, () => loadWorkflowApprovals(ctx));
  const approvalTaskIds = new Set((results.workflow_approval?.items || []).map((a) => a.task_id).filter((v) => v != null).map(Number));
  await Promise.all([
    run("workflow_task", caps.tasks, () => loadWorkflowTasks(ctx, approvalTaskIds)),
    run("lifecycle_approval", caps.lifecycle_approvals, () => loadLifecycleApprovals(ctx)),
    run("change_queue", caps.change && caps.change_ccb, () => loadChangeQueue(ctx)),
    run("reference_queue", caps.reference_approvals, () => loadReferenceQueue(ctx)),
    run("quality_action", caps.mfq_actions, () => loadQualityActions(ctx)),
    run("sales_quote_sent_back", caps.sales_quotes, () => loadSentBackQuotes(ctx)),
  ]);

  // One entry per (source, source id): the same record never appears twice.
  const byKey = new Map();
  for (const name of Object.keys(results)) {
    for (const item of results[name].items) {
      const key = `${item.source}:${item.source_id}`;
      if (!byKey.has(key)) byKey.set(key, { ...item, key, state: "open", source_label: SOURCES[item.source].label });
    }
  }
  const open = [...byKey.values()].sort(urgency);

  // Counts describe everything open for the user, whatever filter the page applies,
  // so the dashboard and this page always agree.
  const counts = {
    open: open.length,
    tasks: open.filter((i) => i.kind === "task").length,
    approvals: open.filter((i) => i.kind === "approval").length,
    queues: open.filter((i) => i.kind === "queue").length,
    overdue: open.filter((i) => i.overdue).length,
    due_soon: open.filter((i) => i.due_soon).length,
    duplicates_suppressed: results.workflow_task?.suppressed || 0,
  };

  const view = String(query.view || "all");
  const filtered = view === "completed" ? [] : filterItems(open, query);
  const pageSize = Math.min(100, Math.max(1, parseInt(query.pageSize, 10) || 25));
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const completed = view === "completed" || query.includeCompleted === "true" || query.includeCompleted === true ? await loadCompleted(ctx, sources) : [];

  return {
    generated_at: now.toISOString(),
    due_soon_days: DUE_SOON_DAYS,
    sources,
    counts,
    total: filtered.length,
    page,
    pageSize,
    items: view === "completed" ? [] : filtered.slice((page - 1) * pageSize, page * pageSize),
    completed,
  };
}
