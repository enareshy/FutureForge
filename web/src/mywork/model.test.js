import { describe, expect, it } from "vitest";
import { buildQuery, commentRule, fromAgentApproval, isActionable, requestFor, summarize } from "./model.js";

describe("buildQuery", () => {
  it("always sends a page size and nothing the server would ignore", () => {
    expect(buildQuery({ tab: "all" })).toBe("?pageSize=25");
  });

  it("maps each tab to the server's view", () => {
    expect(buildQuery({ tab: "tasks" })).toContain("view=tasks");
    expect(buildQuery({ tab: "approvals" })).toContain("view=approvals");
    expect(buildQuery({ tab: "completed" })).toContain("view=completed");
    expect(buildQuery({ tab: "completed" })).toContain("includeCompleted=true");
    expect(buildQuery({ tab: "attention" })).toContain("due=attention");
  });

  it("adds only the filters that are set, trimmed, and the page after the first", () => {
    const q = buildQuery({ tab: "all", source: "workflow_task", priority: "high", due: "overdue", q: "  pump ", page: 3 });
    const params = new URLSearchParams(q);
    expect(params.get("source")).toBe("workflow_task");
    expect(params.get("priority")).toBe("high");
    expect(params.get("due")).toBe("overdue");
    expect(params.get("q")).toBe("pump");
    expect(params.get("page")).toBe("3");
    expect(buildQuery({ tab: "all", page: 1, q: "   " })).toBe("?pageSize=25");
  });

  it("the attention tab ignores a manual due filter", () => {
    expect(new URLSearchParams(buildQuery({ tab: "attention", due: "soon" })).get("due")).toBe("attention");
  });
});

describe("requestFor: the original API call for an action", () => {
  const approve = { id: "approve", method: "POST", path: "/api/workflow-approvals/9/approve" };

  it("adds the comment only when there is one", () => {
    expect(requestFor(approve, "")).toEqual({ method: "POST", path: approve.path, body: {} });
    expect(requestFor(approve, "  fine  ").body).toEqual({ comment: "fine" });
  });

  it("keeps the fixed part of the body the server specified", () => {
    const reject = { id: "reject", method: "POST", path: "/api/objects/3/approvals/8", body: { decision: "reject" } };
    expect(requestFor(reject, "no").body).toEqual({ decision: "reject", comment: "no" });
    expect(reject.body).toEqual({ decision: "reject" }); // not mutated
  });

  it("sends no body for a read", () => {
    expect(requestFor({ method: "GET", path: "/api/x" }, "ignored").body).toBeUndefined();
  });
});

describe("comments and actions", () => {
  it("treats only an explicit 'required' as required", () => {
    expect(commentRule({ comment: "required" })).toBe("required");
    expect(commentRule({ comment: "optional" })).toBe("optional");
    expect(commentRule({})).toBe("optional");
    expect(commentRule(undefined)).toBe("optional");
  });

  it("an item is actionable only when it offers more than history", () => {
    expect(isActionable({ actions: [{ id: "history" }] })).toBe(false);
    expect(isActionable({ actions: [{ id: "history" }, { id: "approve" }] })).toBe(true);
    expect(isActionable({})).toBe(false);
  });
});

describe("summarize", () => {
  it("adds AI agent approvals to open items and approvals, never to overdue", () => {
    expect(summarize({ open: 6, approvals: 2, overdue: 1, due_soon: 3 }, 4)).toEqual({ open: 10, approvals: 6, overdue: 1, dueSoon: 3 });
  });

  it("treats a missing AI count as zero and missing counts as zero", () => {
    expect(summarize({ open: 1, approvals: 0, overdue: 0, due_soon: 0 }, undefined).open).toBe(1);
    expect(summarize(undefined, 0)).toEqual({ open: 0, approvals: 0, overdue: 0, dueSoon: 0 });
  });
});

describe("fromAgentApproval", () => {
  const now = new Date("2026-06-10T12:00:00Z");
  const base = {
    id: 5,
    execution_id: 40,
    step_key: "publish",
    tool_code: "draft_document",
    target: "DOC-1",
    expected_effect: "Create a draft",
    risk_class: "medium",
    requested_by_name: "agent.runner",
    status: "pending",
    expires_at: "2026-06-20T12:00:00Z",
    created_at: "2026-06-09T12:00:00Z",
    input_summary: { secret: "do not show" },
    evidence: [{ text: "private" }],
  };

  it("keeps the agent, execution, requested action, risk and requester, with the stored deadline", () => {
    const item = fromAgentApproval(base, { me: { username: "avery" }, now });
    expect(item.key).toBe("agent_approval:5");
    expect(item.source).toBe("agent_approval");
    expect(item.title).toContain("draft_document");
    expect(item.description).toBe("Create a draft");
    expect(item.risk).toBe("medium");
    expect(item.initiated_by).toBe("agent.runner");
    expect(item.due_at).toBe(base.expires_at);
    expect(item.reference.label).toBe("Execution #40");
    expect(item.link).toBe("/ai/agents/admin");
  });

  it("does not carry sensitive execution details into the work list", () => {
    const item = fromAgentApproval(base, { me: { username: "avery" }, now });
    expect(JSON.stringify(item)).not.toMatch(/do not show|private|input_summary|evidence|operation_hash/);
  });

  it("offers approve and reject (rejection needs a reason) to someone other than the requester", () => {
    const item = fromAgentApproval(base, { me: { username: "avery" }, now });
    expect(item.actions.map((a) => a.id)).toEqual(["approve", "reject"]);
    expect(item.actions.find((a) => a.id === "reject").comment).toBe("required");
    expect(item.actions.find((a) => a.id === "approve").comment).toBe("optional");
  });

  it("offers nothing to the requester of the operation", () => {
    const item = fromAgentApproval({ ...base, requested_by_name: "avery" }, { me: { username: "avery" }, now });
    expect(item.actions).toEqual([]);
    expect(item.own_request).toBe(true);
  });

  it("marks an expired approval and offers nothing, and a soon-expiring one as due soon", () => {
    const expired = fromAgentApproval({ ...base, expires_at: "2026-06-09T00:00:00Z" }, { me: {}, now });
    expect(expired.status).toBe("expired");
    expect(expired.overdue).toBe(true);
    expect(expired.actions).toEqual([]);
    const soon = fromAgentApproval({ ...base, expires_at: "2026-06-12T12:00:00Z" }, { me: {}, now });
    expect(soon.due_soon).toBe(true);
    expect(soon.overdue).toBe(false);
  });

  it("invents no deadline when none is stored", () => {
    const item = fromAgentApproval({ ...base, expires_at: null }, { me: {}, now });
    expect(item.due_at).toBeNull();
    expect(item.overdue).toBe(false);
    expect(item.due_soon).toBe(false);
  });
});

describe("the source filter", () => {
  it("offers the quotes sent back to me, as the server names the source", async () => {
    const { SOURCE_FILTERS } = await import("./model.js");
    expect(SOURCE_FILTERS).toContainEqual({ id: "sales_quote_sent_back", label: "Quotes sent back" });
  });
});
