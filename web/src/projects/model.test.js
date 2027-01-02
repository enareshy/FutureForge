import { describe, expect, it } from "vitest";
import { STAGES, layout, marginTone, money, stageColumns } from "./model.ts";

const graph = {
  stages: [{ key: "production", label: "Production", count: 1 }, { key: "project", label: "Project", count: 1 }, { key: "sales", label: "Quotes and orders", count: 2 }],
  nodes: [
    { id: "mes_work_order:1", type: "mes_work_order", number: "WO-1", label: "Shaft", stage: "production", shared: false, href: "/production" },
    { id: "project:3", type: "project", number: "PRJ-000003", label: "Riverside", stage: "project", shared: false, href: "/projects/PRJ-000003" },
    { id: "sales_quote:9", type: "sales_quote", number: "Q-9", label: "Riverside", stage: "sales", shared: false, href: "/quotes/Q-9" },
    { id: "ap_demand:4", type: "ap_demand", number: "SO-4", label: "PX-100", stage: "sales", shared: false, href: "/planning/demand" },
  ],
  edges: [],
};

describe("project page model", () => {
  it("puts the graph's nodes in columns in the stage order, the project first", () => {
    const cols = stageColumns(graph);
    expect(cols.map((c) => c.key)).toEqual(STAGES.filter((s) => ["project", "sales", "production"].includes(s)));
    expect(cols[0].nodes.map((n) => n.id)).toEqual(["project:3"]);
    expect(cols[1].nodes.length).toBe(2);
  });
  it("gives every node its own place", () => {
    const pos = layout(stageColumns(graph), { width: 900, rowHeight: 56 });
    const spots = Object.values(pos).map((p) => `${p.x},${p.y}`);
    expect(new Set(spots).size).toBe(graph.nodes.length);
    expect(pos["project:3"].x).toBeLessThan(pos["mes_work_order:1"].x);
  });
  it("names the margin's tone: 20% and over good, 0 to 20 attention, below 0 alert", () => {
    expect(marginTone(25)).toBe("good");
    expect(marginTone(20)).toBe("good");
    expect(marginTone(5)).toBe("attention");
    expect(marginTone(0)).toBe("attention");
    expect(marginTone(-1)).toBe("alert");
    expect(marginTone(null)).toBe("neutral");
  });
  it("writes money with two decimals and the currency", () => {
    expect(money(1234.5, "USD")).toBe("USD 1,234.50");
    expect(money(null, "USD")).toBe("–");
  });
});
