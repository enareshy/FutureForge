// Pure helpers for the unified My work page.
//
// The server (GET /api/my-work) returns work from the workflow, lifecycle, change,
// reference-data and quality modules, each item carrying the actions its own API
// supports. AI agent approvals live in the AI service and are fetched by the page
// through the AI client; `fromAgentApproval` gives them the same shape so the page
// treats every item alike, while keeping their source and ids distinct.

export const TABS = [
  { id: "all", label: "All open" },
  { id: "tasks", label: "My tasks" },
  { id: "approvals", label: "Pending approvals" },
  { id: "agents", label: "AI agent approvals" },
  { id: "attention", label: "Overdue & upcoming" },
  { id: "completed", label: "Completed" },
];

export const SOURCE_FILTERS = [
  { id: "workflow_task", label: "Workflow tasks" },
  { id: "workflow_approval", label: "Workflow approvals" },
  { id: "lifecycle_approval", label: "Release approvals" },
  { id: "change_queue", label: "Change board" },
  { id: "reference_queue", label: "Reference data approvals" },
  { id: "quality_action", label: "Corrective actions" },
  { id: "sales_quote_sent_back", label: "Quotes sent back" },
];

export const PRIORITIES = ["urgent", "high", "normal", "low"];

export const SOURCE_NAMES = {
  workflow_task: "Workflow tasks",
  workflow_approval: "Workflow approvals",
  lifecycle_approval: "Release approvals",
  change_queue: "Change board",
  reference_queue: "Reference data approvals",
  quality_action: "Corrective actions",
  agent_approval: "AI agent approvals",
};

/** The query string for the server list. Only filters the server understands are sent. */
export function buildQuery({ tab, source, status, priority, due, q, page, pageSize = 25 }) {
  const params = new URLSearchParams();
  const view = { tasks: "tasks", approvals: "approvals", completed: "completed" }[tab];
  if (view) params.set("view", view);
  if (tab === "attention") params.set("due", "attention");
  else if (due) params.set("due", due);
  if (source) params.set("source", source);
  if (status) params.set("status", status);
  if (priority) params.set("priority", priority);
  if (q && q.trim()) params.set("q", q.trim());
  if (page && page > 1) params.set("page", String(page));
  params.set("pageSize", String(pageSize));
  if (tab === "completed") params.set("includeCompleted", "true");
  return `?${params}`;
}

const DAY = 86400000;

/** An AI agent approval, expressed as a My work item. Sensitive inputs are not carried over. */
export function fromAgentApproval(a, { me, now = new Date(), dueSoonDays = 3 } = {}) {
  const expires = a.expires_at ? new Date(a.expires_at) : null;
  const valid = expires && !Number.isNaN(expires.getTime());
  const expired = Boolean(valid && expires.getTime() < now.getTime());
  const soon = Boolean(valid && !expired && expires.getTime() - now.getTime() <= dueSoonDays * DAY);
  const ownRequest = Boolean(me?.username && a.requested_by_name && a.requested_by_name === me.username);
  const actions = [];
  if (a.status === "pending" && !expired && !ownRequest) {
    actions.push(
      { id: "approve", label: "Approve", agent: "approve", confirm: true, comment: "optional" },
      { id: "reject", label: "Reject", agent: "reject", confirm: true, comment: "required" }
    );
  }
  return {
    key: `agent_approval:${a.id}`,
    source: "agent_approval",
    source_label: SOURCE_NAMES.agent_approval,
    source_id: a.id,
    kind: "approval",
    title: `${a.tool_code}${a.step_key ? ` · step ${a.step_key}` : ""}`,
    description: a.expected_effect || a.target || "",
    status: expired ? "expired" : a.status,
    priority: null,
    due_at: valid ? a.expires_at : null,
    deadline_label: "Expires",
    overdue: expired,
    due_soon: soon,
    risk: a.risk_class || null,
    initiated_by: a.requested_by_name || null,
    initiated_at: a.created_at,
    reference: { type: "agent_execution", id: a.execution_id, label: `Execution #${a.execution_id}`, link: "/ai/agents/admin" },
    link: "/ai/agents/admin",
    own_request: ownRequest,
    actions,
  };
}

/** Request for one of the server-described actions, using the original API it names. */
export function requestFor(action, comment) {
  const body = { ...(action.body || {}) };
  if (comment && comment.trim()) body.comment = comment.trim();
  return { method: action.method, path: action.path, body: action.method === "GET" ? undefined : body };
}

export function commentRule(action) {
  return action?.comment === "required" ? "required" : "optional";
}

export function isActionable(item) {
  return (item.actions || []).some((a) => a.id !== "history");
}

export function summarize(counts, agentCount) {
  const agents = typeof agentCount === "number" ? agentCount : 0;
  return {
    open: (counts?.open ?? 0) + agents,
    approvals: (counts?.approvals ?? 0) + agents,
    overdue: counts?.overdue ?? 0,
    dueSoon: counts?.due_soon ?? 0,
  };
}

export function statusLabel(status) {
  return String(status || "").replace(/_/g, " ");
}
