// Pure logic for the role-aware home page.
//
// `caps` is the object returned by GET /api/workspace: capability -> boolean, decided
// on the server from the user's effective permissions and the deployment edition.
// Nothing here looks at a role name. A role only matters through what it allows.

const has = (caps, ...keys) => keys.some((key) => Boolean(caps?.[key]));

// A user can belong to several workspaces at once; each one that applies is listed.
export const WORKSPACES = [
  {
    id: "platform",
    label: "Platform administration",
    description: "Manage tenants, editions and platform-wide settings.",
    when: (c) => has(c, "platform_admin"),
  },
  {
    id: "organization",
    label: "Organization administration",
    description: "Manage your organization, people, groups and access.",
    when: (c) => has(c, "users", "groups", "roles", "organizations", "config_update"),
  },
  {
    id: "engineering",
    label: "Engineering / PLM",
    description: "Product data, bills of material and engineering change.",
    when: (c) => has(c, "pdm", "bom", "change", "verification"),
  },
  {
    id: "manufacturing",
    label: "Manufacturing",
    to: "/manufacturing",
    description: "Manufacturing requirements and readiness.",
    when: (c) => has(c, "requirement_manufacturing"),
  },
  {
    id: "quality",
    label: "Quality",
    to: "/quality",
    description: "Quality issues, inspections and corrective actions.",
    when: (c) => has(c, "mfq_issues", "mfq_inspections", "mfq_actions", "mfq"),
  },
];

export const GENERAL_WORKSPACE = {
  id: "general",
  label: "My workspace",
  description: "Your tasks, notifications and the records you can see.",
};

/** The workspaces that apply to this user. Everyone also has the general workspace. */
export function workspacesFor(caps) {
  const found = WORKSPACES.filter((w) => w.when(caps || {}));
  return found.length ? found : [GENERAL_WORKSPACE];
}

export function workspaceDescription(workspaces) {
  if (!workspaces.length) return GENERAL_WORKSPACE.description;
  if (workspaces.length === 1) return workspaces[0].description;
  return "A combined view of the areas you work in.";
}

export function greeting(displayName, now = new Date()) {
  const hour = now.getHours();
  const part = hour < 5 ? "Hello" : hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  const first = String(displayName || "").trim().split(/\s+/)[0];
  return first ? `${part}, ${first}` : part;
}

// Quick actions: one per capability that exists as a page. Order is the order of
// importance; the list is capped so the home page stays focused.
export const QUICK_ACTIONS = [
  { key: "tasks", label: "My tasks & approvals", to: "/workflows", hint: "Work waiting for you" },
  { key: "notifications", label: "Inbox", to: "/notifications", hint: "Messages and alerts" },
  { key: "search", label: "Search", to: "/search", hint: "Find records and documents" },
  { key: "pdm", label: "Product data", to: "/pdm", hint: "Parts, products and revisions" },
  { key: "bom", label: "Bills of material", to: "/bom", hint: "Structures and revisions" },
  { key: "change", label: "Change management", to: "/change", hint: "Requests, orders and notices" },
  { key: "requirement_manufacturing", label: "Manufacturing", to: "/manufacturing", hint: "Requirement coverage and gaps" },
  { key: "mfq", label: "Quality", to: "/quality", hint: "Issues, inspections, actions" },
  { key: "predictive", label: "Predictive intelligence", to: "/predictive-intelligence", hint: "Risks and recommendations" },
  { key: "verification", label: "Verification & validation", to: "/verification-validation", hint: "Evidence and coverage" },
  { key: "files", label: "Files", to: "/files", hint: "Documents and attachments" },
  { key: "reporting", label: "Reports", to: "/reporting", hint: "Reports and analytics" },
  { key: "users", label: "Users", to: "/users", hint: "People and accounts" },
  { key: "organizations", label: "Organizations", to: "/organizations", hint: "Company structure" },
  { key: "config_update", label: "Getting started", to: "/onboarding", hint: "Finish setting up" },
  { key: "platform_admin", label: "Tenants", to: "/tenants", hint: "Platform administration" },
];

export function quickActionsFor(caps, limit = 8) {
  return QUICK_ACTIONS.filter((a) => caps?.[a.key]).slice(0, limit);
}

// AI features the AI service reports as available (ai.capabilities().features).
export const AI_ENTRIES = [
  { feature: "chat", label: "Copilot", to: "/ai/chat", hint: "Ask questions, get cited answers" },
  { feature: "rag_query", label: "Knowledge Assistant", to: "/ai/chat", hint: "Answers grounded in your documents", unique: "assistant" },
  { feature: "search", label: "AI search", to: "/ai/search", hint: "Search the knowledge you can access" },
  { feature: "knowledge_index", label: "Knowledge sources", to: "/ai/knowledge", hint: "Documents the assistant can use" },
  { feature: "agents_execute", label: "Agents", to: "/ai/agents", hint: "Governed task automation" },
];

export function aiEntriesFor(aiFeatures) {
  const features = aiFeatures || {};
  const seen = new Set();
  return AI_ENTRIES.filter((entry) => {
    if (features[entry.feature] !== "available") return false;
    // Copilot and the Knowledge Assistant share a page; list the page once.
    const key = entry.to;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ---- Metric summaries. Each returns null when the data is not what we expect, so a
// missing field is shown as unavailable and never as zero. ---------------------------
const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);

export function summarizePdm(metrics) {
  const t = metrics?.totals;
  if (!t || num(t.items) === null) return null;
  return [
    { label: "Items", value: num(t.items) },
    { label: "Revisions", value: num(t.revisions) },
    { label: "Released revisions", value: num(t.released_revisions) },
  ];
}

export function summarizeBom(metrics) {
  const t = metrics?.totals;
  if (!t || num(t.boms) === null) return null;
  const draft = num(metrics?.boms_by_status?.DRAFT);
  return [
    { label: "Bills of material", value: num(t.boms) },
    { label: "Revisions", value: num(t.revisions) },
    ...(draft === null ? [] : [{ label: "In draft", value: draft }]),
  ];
}

const ACTIVE_ISSUE_STATUSES = ["OPEN", "INVESTIGATING", "CONTAINED"];

export function summarizeQuality(metrics) {
  if (!metrics || typeof metrics.issues_by_status !== "object" || metrics.issues_by_status === null) return null;
  const active = ACTIVE_ISSUE_STATUSES.reduce((sum, status) => sum + (num(metrics.issues_by_status[status]) || 0), 0);
  return [
    { label: "Active quality issues", value: active },
    { label: "Open corrective actions", value: num(metrics.open_corrective_actions) },
    { label: "Failed inspections", value: num(metrics.failed_inspections) },
  ];
}

const PRIORITY_RANK = { urgent: 0, high: 1, normal: 2, low: 3 };

/** Highest priority first, then soonest due. Items with no due date sort last within a priority. */
export function sortTasks(tasks) {
  return [...(tasks || [])].sort((a, b) => {
    const p = (PRIORITY_RANK[a.priority] ?? 2) - (PRIORITY_RANK[b.priority] ?? 2);
    if (p) return p;
    if (a.due_at && b.due_at) return String(a.due_at).localeCompare(String(b.due_at));
    return a.due_at ? -1 : b.due_at ? 1 : 0;
  });
}

export function dueLabel(dueAt, now = new Date()) {
  if (!dueAt) return "";
  const due = new Date(String(dueAt).replace(" ", "T") + (String(dueAt).includes("Z") ? "" : "Z"));
  if (Number.isNaN(due.getTime())) return "";
  const days = Math.floor((due.getTime() - now.getTime()) / 86400000);
  if (days < 0) return `Overdue by ${-days} day${days === -1 ? "" : "s"}`;
  if (days === 0) return "Due today";
  return `Due in ${days} day${days === 1 ? "" : "s"}`;
}
