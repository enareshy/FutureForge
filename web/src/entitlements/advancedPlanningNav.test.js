import { describe, expect, it } from "vitest";
import { featureForPath } from "./model.js";

describe("advanced planning navigation", () => {
  it("maps the planning routes to the licensed feature", () => {
    const routes = ["demand", "workbench", "settings"].map((p) => ({ to: `/planning/${p}`, feature: "advanced_planning" }));
    for (const r of routes) expect(featureForPath(r.to, routes)).toBe("advanced_planning");
    expect(featureForPath("/procurement/orders", routes)).toBeNull();
  });
});
