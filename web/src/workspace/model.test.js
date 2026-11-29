import { describe, expect, it } from "vitest";
import {
  QUICK_ACTIONS,
  aiEntriesFor,
  dueLabel,
  greeting,
  quickActionsFor,
  sortTasks,
  summarizeBom,
  summarizePdm,
  summarizeQuality,
  workspaceDescription,
  workspacesFor,
} from "./model.js";

const ids = (caps) => workspacesFor(caps).map((w) => w.id);

describe("workspaces come from capabilities, never from role names", () => {
  it("gives a user with no special capability the general workspace", () => {
    expect(ids({})).toEqual(["general"]);
    expect(ids(undefined)).toEqual(["general"]);
    expect(ids({ tasks: true, notifications: true })).toEqual(["general"]);
  });

  it("recognises each responsibility", () => {
    expect(ids({ platform_admin: true })).toEqual(["platform"]);
    expect(ids({ users: true })).toEqual(["organization"]);
    expect(ids({ config_update: true })).toEqual(["organization"]);
    expect(ids({ pdm: true })).toEqual(["engineering"]);
    expect(ids({ bom: true })).toEqual(["engineering"]);
    expect(ids({ change: true })).toEqual(["engineering"]);
    expect(ids({ requirement_manufacturing: true })).toEqual(["manufacturing"]);
    expect(ids({ mfq_issues: true })).toEqual(["quality"]);
    expect(ids({ mfq_inspections: true })).toEqual(["quality"]);
  });

  it("combines the workspaces of a user with several responsibilities", () => {
    expect(ids({ pdm: true, mfq_issues: true, requirement_manufacturing: true })).toEqual([
      "engineering",
      "manufacturing",
      "quality",
    ]);
    expect(ids({ platform_admin: true, users: true, pdm: true })).toEqual(["platform", "organization", "engineering"]);
  });

  it("does not treat a denied capability as a responsibility", () => {
    expect(ids({ pdm: false, users: false, mfq: false })).toEqual(["general"]);
  });

  it("describes one workspace specifically and several generically", () => {
    expect(workspaceDescription(workspacesFor({ pdm: true }))).toMatch(/Product data/);
    expect(workspaceDescription(workspacesFor({ pdm: true, mfq: true }))).toBe("A combined view of the areas you work in.");
  });
});

describe("greeting", () => {
  it("uses the first name and the time of day", () => {
    expect(greeting("Avery Chen", new Date(2026, 0, 1, 9))).toBe("Good morning, Avery");
    expect(greeting("Avery Chen", new Date(2026, 0, 1, 14))).toBe("Good afternoon, Avery");
    expect(greeting("Avery Chen", new Date(2026, 0, 1, 20))).toBe("Good evening, Avery");
  });

  it("copes with a missing name", () => {
    expect(greeting("", new Date(2026, 0, 1, 9))).toBe("Good morning");
    expect(greeting(undefined, new Date(2026, 0, 1, 9))).toBe("Good morning");
  });
});

describe("quick actions", () => {
  it("offers only what the user's capabilities allow", () => {
    const keys = quickActionsFor({ tasks: true, pdm: true }).map((a) => a.key);
    expect(keys).toEqual(["tasks", "pdm"]);
    expect(quickActionsFor({})).toEqual([]);
  });

  it("is capped so the page stays focused", () => {
    const all = Object.fromEntries(QUICK_ACTIONS.map((a) => [a.key, true]));
    expect(quickActionsFor(all)).toHaveLength(8);
    expect(quickActionsFor(all, 3)).toHaveLength(3);
  });

  it("only links to pages that exist in the console", () => {
    for (const action of QUICK_ACTIONS) expect(action.to).toMatch(/^\/[a-z-]+/);
  });
});

describe("AI capabilities", () => {
  it("lists only features the AI service reports as available", () => {
    const entries = aiEntriesFor({ chat: "available", search: "not_enabled", agents_execute: "external", knowledge_index: "available" });
    expect(entries.map((e) => e.label)).toEqual(["Copilot", "Knowledge sources"]);
  });

  it("lists a shared page once", () => {
    const entries = aiEntriesFor({ chat: "available", rag_query: "available" });
    expect(entries.filter((e) => e.to === "/ai/chat")).toHaveLength(1);
  });

  it("offers the Knowledge Assistant when chat itself is unavailable", () => {
    expect(aiEntriesFor({ chat: "not_enabled", rag_query: "available" }).map((e) => e.label)).toEqual(["Knowledge Assistant"]);
  });

  it("shows nothing when nothing is available or unknown", () => {
    expect(aiEntriesFor({})).toEqual([]);
    expect(aiEntriesFor(undefined)).toEqual([]);
  });
});

describe("metric summaries tell zero apart from missing", () => {
  it("reports real zeros as zero", () => {
    const pdm = summarizePdm({ totals: { items: 0, revisions: 0, released_revisions: 0 } });
    expect(pdm.map((s) => s.value)).toEqual([0, 0, 0]);
  });

  it("returns null, not zeros, when the data is not what we expect", () => {
    expect(summarizePdm(null)).toBeNull();
    expect(summarizePdm({})).toBeNull();
    expect(summarizePdm({ totals: {} })).toBeNull();
    expect(summarizeBom({ totals: { boms: "many" } })).toBeNull();
    expect(summarizeQuality({})).toBeNull();
    expect(summarizeQuality({ issues_by_status: null })).toBeNull();
  });

  it("shows a missing individual figure as unavailable rather than zero", () => {
    const pdm = summarizePdm({ totals: { items: 4 } });
    expect(pdm[0].value).toBe(4);
    expect(pdm[1].value).toBeNull();
    expect(pdm[2].value).toBeNull();
  });

  it("counts active quality issues from the three active statuses only", () => {
    const stats = summarizeQuality({
      issues_by_status: { OPEN: 3, INVESTIGATING: 2, CONTAINED: 1, RESOLVED: 40, CLOSED: 9, CANCELLED: 5 },
      open_corrective_actions: 7,
      failed_inspections: 0,
    });
    expect(stats).toEqual([
      { label: "Active quality issues", value: 6 },
      { label: "Open corrective actions", value: 7 },
      { label: "Failed inspections", value: 0 },
    ]);
  });

  it("does not invent a draft figure when the BOM data has none", () => {
    expect(summarizeBom({ totals: { boms: 2, revisions: 3 }, boms_by_status: {} }).map((s) => s.label)).toEqual([
      "Bills of material",
      "Revisions",
    ]);
    expect(summarizeBom({ totals: { boms: 2, revisions: 3 }, boms_by_status: { DRAFT: 1 } }).at(-1)).toEqual({ label: "In draft", value: 1 });
  });
});

describe("tasks", () => {
  it("orders by priority, then soonest due, with undated last", () => {
    const sorted = sortTasks([
      { id: 1, priority: "normal", due_at: "2026-01-02" },
      { id: 2, priority: "urgent", due_at: null },
      { id: 3, priority: "normal", due_at: null },
      { id: 4, priority: "normal", due_at: "2026-01-01" },
      { id: 5, priority: "high", due_at: "2026-03-01" },
    ]);
    expect(sorted.map((t) => t.id)).toEqual([2, 5, 4, 1, 3]);
  });

  it("describes due dates", () => {
    const now = new Date("2026-06-10T12:00:00Z");
    expect(dueLabel("2026-06-10 18:00:00", now)).toBe("Due today");
    expect(dueLabel("2026-06-13 12:00:00", now)).toBe("Due in 3 days");
    expect(dueLabel("2026-06-07 12:00:00", now)).toBe("Overdue by 3 days");
    expect(dueLabel("", now)).toBe("");
    expect(dueLabel("not a date", now)).toBe("");
  });
});
