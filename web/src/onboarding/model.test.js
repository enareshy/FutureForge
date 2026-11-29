import { describe, expect, it } from "vitest";
import {
  MODULE_CATEGORIES,
  deriveChecklist,
  moduleAvailability,
  moduleDataState,
  progressOf,
  recommendedRemaining,
  resumeScreen,
} from "./model.js";

const step = (id, verify, extra = {}) => ({
  id,
  verify,
  required: ["org_company", "admin_review", "modules_review"].includes(id),
  skippable: !["org_company", "admin_review", "modules_review"].includes(id),
  verified: verify === "server" ? false : null,
  reviewed: false,
  skipped: false,
  done: false,
  ...extra,
});

const server = (overrides = {}) => ({
  steps: [
    step("org_company", "server", overrides.org_company),
    step("org_structure", "server", overrides.org_structure),
    step("admin_review", "ack", overrides.admin_review),
    step("users", "server", overrides.users),
    step("modules_review", "ack", overrides.modules_review),
    step("knowledge_source", "client", overrides.knowledge_source),
    step("product_data", "client", overrides.product_data),
    step("quality_data", "client", overrides.quality_data),
    step("assistant", "none", overrides.assistant),
    step("use_case", "none", overrides.use_case),
  ],
});

const byId = (items, id) => items.find((i) => i.id === id);

describe("deriveChecklist", () => {
  it("marks server-verified data as verified and everything else as to do", () => {
    const items = deriveChecklist(server({ org_company: { verified: true } }), { reachable: true, sources: 0, productItems: 0, quality: 0 });
    expect(byId(items, "org_company").status).toBe("verified");
    expect(byId(items, "org_structure").status).toBe("pending");
    expect(byId(items, "knowledge_source").status).toBe("pending");
  });

  it("never treats an unclicked review step as done and labels clicks as reviewed", () => {
    const pending = deriveChecklist(server(), { reachable: true });
    expect(byId(pending, "admin_review").status).toBe("pending");
    const reviewed = deriveChecklist(server({ admin_review: { reviewed: true } }), { reachable: true });
    expect(byId(reviewed, "admin_review").status).toBe("reviewed");
    expect(byId(reviewed, "admin_review").done).toBe(true);
  });

  it("verifies AI-service steps only from real counts", () => {
    const items = deriveChecklist(server(), { reachable: true, sources: 2, productItems: 0, quality: 5 });
    expect(byId(items, "knowledge_source").status).toBe("verified");
    expect(byId(items, "product_data").status).toBe("pending");
    expect(byId(items, "quality_data").status).toBe("verified");
  });

  it("reports an unreachable AI service as unverifiable, not as zero or done", () => {
    const items = deriveChecklist(server(), { reachable: false });
    expect(byId(items, "knowledge_source").status).toBe("unverifiable");
    expect(byId(items, "knowledge_source").done).toBe(false);
  });

  it("shows checking while the AI service has not answered", () => {
    const items = deriveChecklist(server(), { loading: true, reachable: false });
    expect(byId(items, "product_data").status).toBe("checking");
  });

  it("keeps untrackable steps informational and lets them be skipped", () => {
    const items = deriveChecklist(server({ assistant: { skipped: true } }), { reachable: true });
    expect(byId(items, "assistant").status).toBe("skipped");
    expect(byId(items, "use_case").status).toBe("info");
    expect(byId(items, "use_case").done).toBe(false);
  });

  it("does not let a skip hide data that actually exists", () => {
    const items = deriveChecklist(server({ users: { verified: true, skipped: true } }), { reachable: true });
    expect(byId(items, "users").status).toBe("verified");
  });
});

describe("progress and resume", () => {
  it("counts only trackable steps", () => {
    const items = deriveChecklist(server({ org_company: { verified: true }, admin_review: { reviewed: true } }), { reachable: true });
    expect(progressOf(items)).toEqual({ done: 2, total: 8, percent: 25 });
  });

  it("starts at the welcome screen until setup was started", () => {
    expect(resumeScreen(deriveChecklist(server(), { reachable: true }), false)).toBe("welcome");
  });

  it("resumes at the first screen with required work", () => {
    const items = deriveChecklist(server({ org_company: { verified: true } }), { reachable: true });
    expect(resumeScreen(items, true)).toBe("people");
  });

  it("then at optional work that was not skipped, then at the summary", () => {
    const done = { org_company: { verified: true }, admin_review: { reviewed: true }, modules_review: { reviewed: true } };
    const items = deriveChecklist(server(done), { reachable: true });
    expect(resumeScreen(items, true)).toBe("organization");
    const skipped = {
      ...done,
      org_structure: { skipped: true },
      users: { skipped: true },
      knowledge_source: { skipped: true },
      product_data: { skipped: true },
      quality_data: { skipped: true },
    };
    const allDone = deriveChecklist(server(skipped), { reachable: true });
    expect(resumeScreen(allDone, true)).toBe("finish");
    expect(recommendedRemaining(allDone)).toEqual([]);
  });
});

describe("module catalog", () => {
  it("only lists pages with a route", () => {
    for (const category of MODULE_CATEGORIES) {
      for (const module of category.modules) expect(module.to).toMatch(/^\//);
    }
  });

  it("honours the deployment edition for console modules", () => {
    const bom = MODULE_CATEGORIES.flatMap((c) => c.modules).find((m) => m.id === "bom");
    expect(moduleAvailability(bom, { features: { bom: false }, aiReachable: true }).state).toBe("unavailable");
    expect(moduleAvailability(bom, { features: { bom: true }, aiReachable: false }).state).toBe("available");
  });

  it("depends on the AI service for AI modules", () => {
    const knowledge = MODULE_CATEGORIES.flatMap((c) => c.modules).find((m) => m.id === "knowledge");
    expect(moduleAvailability(knowledge, { features: null, aiReachable: false }).state).toBe("unavailable");
    expect(moduleAvailability(knowledge, { features: null, aiReachable: true }).state).toBe("available");
  });

  it("reports data readiness only when it can be known", () => {
    const knowledge = MODULE_CATEGORIES.flatMap((c) => c.modules).find((m) => m.id === "knowledge");
    expect(moduleDataState(knowledge, { reachable: true, sources: 1 })).toBe("ready");
    expect(moduleDataState(knowledge, { reachable: true, sources: 0 })).toBe("needs-data");
    expect(moduleDataState(knowledge, { reachable: false })).toBe("unknown");
    const search = MODULE_CATEGORIES.flatMap((c) => c.modules).find((m) => m.id === "search");
    expect(moduleDataState(search, { reachable: true })).toBeNull();
  });
});
