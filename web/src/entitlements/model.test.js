import { describe, expect, it } from "vitest";
import { explainFeature, featureForPath, featureRoutes, groupCatalog, isPathUnavailable } from "./model.js";

const feat = (over) => ({ feature_code: "bom", name: "BOM engine", category: "engineering", effective: false, reasons: [], required_edition: "Standard", ...over });

describe("explainFeature", () => {
  it("reports an included feature with no causes", () => {
    expect(explainFeature(feat({ effective: true }))).toMatchObject({ status: "included", causes: [] });
  });

  it("attributes an edition shortfall to the edition and names the edition that includes it", () => {
    const r = explainFeature(feat({ reasons: ["edition_too_low"] }), { editionName: "Community" });
    expect(r.status).toBe("unavailable");
    expect(r.causes).toEqual(["edition"]);
    expect(r.summary).toMatch(/Your Community edition doesn't include it/);
    expect(r.summary).toMatch(/Standard edition and above/);
  });

  it("attributes an operator switch-off to deployment configuration, not the edition", () => {
    const r = explainFeature(feat({ reasons: ["disabled_by_operator"] }));
    expect(r.causes).toEqual(["configuration"]);
    expect(r.summary).toMatch(/Turned off by your deployment administrator/);
    expect(r.summary).not.toMatch(/edition/i);
  });

  it("explains an installation-type restriction and combines multiple causes", () => {
    const r = explainFeature(feat({ reasons: ["mode_not_allowed", "disabled_by_operator"] }), { modeName: "Local / On-premises" });
    expect(r.causes).toEqual(["installation", "configuration"]);
    expect(r.summary).toMatch(/Local \/ On-premises/);
  });

  it("never exposes the internal feature code or reason codes", () => {
    const r = explainFeature(feat({ reasons: ["edition_too_low"] }));
    expect(JSON.stringify(r)).not.toMatch(/edition_too_low|feature_code|\bbom\b/);
  });

  it("does not claim a cause for an unknown reason", () => {
    const r = explainFeature(feat({ reasons: ["something_new"] }));
    expect(r.causes).toEqual([]);
    expect(r.summary).toBe("Not available in your deployment.");
  });

  it("does not invent an answer when there is no data", () => {
    expect(explainFeature(undefined).status).toBe("unknown");
  });
});

describe("catalog and routes", () => {
  it("groups by category with included counts", () => {
    const groups = groupCatalog([feat({ effective: true }), feat({ feature_code: "pdm" }), feat({ feature_code: "x", category: "core", effective: true })]);
    expect(groups.map((g) => [g.label, g.included, g.items.length])).toEqual([["Engineering", 1, 2], ["Core platform", 1, 1]]);
  });

  const routes = featureRoutes([
    { items: [{ to: "/a", feature: "fa" }, { to: "/plain" }] },
    { groups: [{ items: [{ to: "/a/deep", feature: "fb" }] }] },
  ]);

  it("maps a path to its feature, preferring the longest matching route", () => {
    expect(routes).toHaveLength(2);
    expect(featureForPath("/a", routes)).toBe("fa");
    expect(featureForPath("/a/other", routes)).toBe("fa");
    expect(featureForPath("/a/deep/x", routes)).toBe("fb");
    expect(featureForPath("/ab", routes)).toBeNull();
    expect(featureForPath("/plain", routes)).toBeNull();
  });

  it("treats only an explicit false as unavailable (missing data lets the API answer)", () => {
    expect(isPathUnavailable("/a", routes, { fa: false })).toBe(true);
    expect(isPathUnavailable("/a", routes, { fa: true })).toBe(false);
    expect(isPathUnavailable("/a", routes, {})).toBe(false);
    expect(isPathUnavailable("/a", routes, null)).toBe(false);
  });
});
