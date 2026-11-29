import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { minimizeCapabilities } from "../services/deployment/features.js";

const full = Object.freeze({
  source_module: "deployment",
  mode: "saas",
  edition: "community",
  profile: Object.freeze({ id: 1, mode: "saas", edition: "community", installation_name: "Acme Prod", support_email: "ops@example.com", notes: "internal runbook", telemetry_enabled: true, updated_by: 9, updated_at: "2025-01-01" }),
  features: { bom: false },
  catalog: Object.freeze([
    Object.freeze({ feature_code: "bom", name: "BOM engine", category: "engineering", description: "d", enabled: false, min_edition: "standard", allowed_modes: [], notes: "disabled during migration", sort_order: 1, updated_at: "2025-01-02", effective: false, reasons: ["edition_too_low"], required_edition: "Standard", mode: "saas" }),
  ]),
  summary: { total: 1, effective: 0 },
  generated_at: "now",
});

describe("minimizeCapabilities (response for callers who cannot manage the deployment)", () => {
  const out = minimizeCapabilities(full);

  test("removes the profile's contact details, notes and administrative metadata", () => {
    assert.deepEqual(out.profile, { mode: "saas", edition: "community" });
    const text = JSON.stringify(out);
    for (const secret of ["ops@example.com", "internal runbook", "Acme Prod", "disabled during migration", "updated_by"]) {
      assert.equal(text.includes(secret), false, `${secret} leaked`);
    }
  });

  test("keeps everything the console needs to explain availability", () => {
    assert.equal(out.edition, "community");
    assert.equal(out.mode, "saas");
    assert.deepEqual(out.features, { bom: false });
    assert.deepEqual(out.summary, { total: 1, effective: 0 });
    const f = out.catalog[0];
    assert.equal(f.feature_code, "bom");
    assert.equal(f.name, "BOM engine");
    assert.equal(f.effective, false);
    assert.deepEqual(f.reasons, ["edition_too_low"]);
    assert.equal(f.required_edition, "Standard");
    assert.equal("notes" in f, false);
    assert.equal("updated_at" in f, false);
  });

  test("does not mutate the cached (shared) resolution", () => {
    assert.equal(full.profile.support_email, "ops@example.com");
    assert.equal(full.catalog[0].notes, "disabled during migration");
  });

  test("handles an empty or missing catalog", () => {
    assert.deepEqual(minimizeCapabilities({ mode: "local", edition: "enterprise", features: {} }).catalog, []);
    assert.equal(minimizeCapabilities(null), null);
  });
});
