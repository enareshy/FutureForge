import { queryOneAsync } from "../db-async.js";
import { HttpError } from "../validation.js";
import { writeAuditAsync } from "./audit.js";
import * as config from "./config.js";

// Customer onboarding progress.
//
// Progress is stored as one JSON value in the existing tenant-scoped
// configuration store (`onboarding.state`), so it needs no new table, is
// audited by the configuration layer and survives logout/login. The tenant is
// always the caller's own tenant (`req.tenantId`); no tenant id is accepted
// from the client.
//
// Checklist completion is never recorded from a click. A step is "done" only
// when the underlying data exists (`verify: "server"` is checked here,
// `verify: "client"` is checked by the console against the AI service) or the
// administrator explicitly confirms a review step (`verify: "ack"`, shown as
// "reviewed", not "verified").

export const STATE_KEY = "onboarding.state";
export const STATE_VERSION = 1;

// verify: "server" - proven here from tenant data
//         "client" - proven by the console from the AI service (cannot be seen here)
//         "ack"    - an administrator review; confirmed explicitly
//         "none"   - informational only; can be skipped but never marked done
export const STEPS = [
  { id: "org_company", required: true, verify: "server" },
  { id: "org_structure", required: false, verify: "server" },
  { id: "admin_review", required: true, verify: "ack" },
  { id: "users", required: false, verify: "server" },
  { id: "modules_review", required: true, verify: "ack" },
  { id: "knowledge_source", required: false, verify: "client" },
  { id: "product_data", required: false, verify: "client" },
  { id: "quality_data", required: false, verify: "client" },
  { id: "assistant", required: false, verify: "none" },
  { id: "use_case", required: false, verify: "none" },
];

const STEP_BY_ID = new Map(STEPS.map((s) => [s.id, s]));
const ACTIONS = ["start", "skip", "unskip", "acknowledge", "complete", "dismiss", "reopen"];

// Hierarchy levels that count as "the company" vs. "its structure". Kinds come
// from the tenant's configurable hierarchy, so unknown custom kinds count as
// neither and never make a step look done by accident.
const TOP_KINDS = ["enterprise", "company", "organization"];
const DETAIL_KINDS = ["business_unit", "plant", "site", "department"];

function emptyState() {
  return { version: STATE_VERSION, started_at: null, completed_at: null, dismissed_at: null, steps: {} };
}

function sanitize(raw) {
  const state = emptyState();
  if (!raw || typeof raw !== "object") return state;
  for (const key of ["started_at", "completed_at", "dismissed_at"]) {
    if (typeof raw[key] === "string") state[key] = raw[key];
  }
  for (const [id, entry] of Object.entries(raw.steps || {})) {
    if (!STEP_BY_ID.has(id) || !entry || typeof entry !== "object") continue;
    if (entry.status !== "skipped" && entry.status !== "reviewed") continue;
    state.steps[id] = { status: entry.status, at: String(entry.at || ""), by: String(entry.by || "") };
  }
  return state;
}

async function loadState(db, tenantId) {
  const resolved = await config.resolveConfigAsync(db, STATE_KEY, { tenantId });
  return sanitize(resolved.value);
}

async function count(db, sql, params) {
  const row = await queryOneAsync(db, sql, params);
  return Number(row?.c || 0);
}

export async function collectFacts(db, tenantId) {
  const marks = (kinds) => kinds.map(() => "?").join(",");
  const orgSql = (kinds) =>
    `SELECT COUNT(*) AS c FROM organizations WHERE tenant_id = ? AND status = 'active' AND kind IN (${marks(kinds)})`;
  const [topOrgs, detailOrgs, users, groups] = await Promise.all([
    count(db, orgSql(TOP_KINDS), [tenantId, ...TOP_KINDS]),
    count(db, orgSql(DETAIL_KINDS), [tenantId, ...DETAIL_KINDS]),
    count(db, "SELECT COUNT(*) AS c FROM users WHERE tenant_id = ? AND status = 'active'", [tenantId]),
    count(db, "SELECT COUNT(*) AS c FROM groups WHERE tenant_id = ?", [tenantId]),
  ]);
  return { top_orgs: topOrgs, detail_orgs: detailOrgs, users, groups };
}

function describeSteps(state, facts) {
  return STEPS.map((step) => {
    const entry = state.steps[step.id];
    let verified = null;
    if (step.verify === "server") {
      verified =
        step.id === "org_company"
          ? facts.top_orgs >= 1
          : step.id === "org_structure"
            ? facts.detail_orgs >= 1
            : step.id === "users"
              ? facts.users >= 2
              : false;
    }
    const reviewed = step.verify === "ack" && entry?.status === "reviewed";
    const skipped = entry?.status === "skipped" && !step.required;
    return {
      id: step.id,
      required: step.required,
      skippable: !step.required,
      verify: step.verify,
      verified,
      reviewed,
      skipped,
      done: verified === true || reviewed,
    };
  });
}

function missingRequired(steps) {
  return steps.filter((s) => s.required && s.verify !== "client" && !s.done).map((s) => s.id);
}

export async function getOnboarding(db, tenantId) {
  const [state, facts] = await Promise.all([loadState(db, tenantId), collectFacts(db, tenantId)]);
  const steps = describeSteps(state, facts);
  const missing = missingRequired(steps);
  return {
    tenant_id: Number(tenantId),
    state,
    facts,
    steps,
    required_remaining: missing,
    can_complete: missing.length === 0,
    completed: Boolean(state.completed_at),
  };
}

async function saveState(db, tenantId, state, actor, ip) {
  await config.putValuesAsync(
    db,
    { scope: "tenant", scopeId: tenantId, values: { [STATE_KEY]: JSON.stringify(state) } },
    actor,
    ip
  );
}

export async function applyAction(db, tenantId, body, actor, ip) {
  const action = String(body?.action || "");
  if (!ACTIONS.includes(action)) throw new HttpError(400, `action must be one of: ${ACTIONS.join(", ")}`);
  const now = new Date().toISOString();
  const who = actor?.username || "";
  const current = await getOnboarding(db, tenantId);
  const state = current.state;

  if (action === "skip" || action === "unskip" || action === "acknowledge") {
    const step = STEP_BY_ID.get(String(body?.step || ""));
    if (!step) throw new HttpError(400, "Unknown onboarding step");
    if (action === "skip") {
      if (step.required) throw new HttpError(409, "Required steps cannot be skipped");
      state.steps[step.id] = { status: "skipped", at: now, by: who };
    } else if (action === "unskip") {
      if (state.steps[step.id]?.status === "skipped") delete state.steps[step.id];
    } else {
      if (step.verify !== "ack") throw new HttpError(409, "This step is completed by doing the work, not by confirming it");
      state.steps[step.id] = { status: "reviewed", at: now, by: who };
    }
  } else if (action === "start") {
    if (!state.started_at) state.started_at = now;
  } else if (action === "complete") {
    if (current.required_remaining.length) {
      throw new HttpError(409, "Required setup is not finished", { remaining: current.required_remaining });
    }
    if (!state.started_at) state.started_at = now;
    state.completed_at = state.completed_at || now;
    state.dismissed_at = null;
  } else if (action === "dismiss") {
    state.dismissed_at = now;
  } else if (action === "reopen") {
    state.dismissed_at = null;
    state.completed_at = null;
  }

  await saveState(db, tenantId, state, actor, ip);
  await writeAuditAsync(db, {
    actor,
    action: `onboarding.${action}`,
    resourceType: "onboarding",
    resourceId: String(tenantId),
    details: { tenantId: Number(tenantId), step: body?.step || null },
    ip,
  });
  return getOnboarding(db, tenantId);
}
