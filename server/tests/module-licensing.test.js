process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { startAccessHarness } from "./access-harness.js";
import { licenseAllows } from "../services/deployment/module-licenses.js";
import { defineModule } from "../modules/define.js";

const TODAY = "2026-12-01";
const row = (patch = {}) => ({ enabled: 1, valid_from: null, valid_to: null, ...patch });

describe("licence rule (pure)", () => {
  test("an included module is open without a row, a licensed module is not", () => {
    assert.deepEqual(licenseAllows({ code: "x", row: null, licensing: "included", today: TODAY }), { allowed: true, reason: "included" });
    assert.deepEqual(licenseAllows({ code: "x", row: null, licensing: "licensed", today: TODAY }), { allowed: false, reason: "no_license" });
  });
  test("a row switches a module on or off and respects its dates", () => {
    const rule = (r, licensing = "licensed") => licenseAllows({ code: "x", row: r, licensing, today: TODAY });
    assert.equal(rule(row()).allowed, true);
    assert.equal(rule(row({ enabled: 0 }), "included").reason, "license_disabled");
    assert.equal(rule(row({ valid_from: "2026-12-02" })).reason, "license_not_started");
    assert.equal(rule(row({ valid_to: "2026-11-30" })).reason, "license_expired");
    assert.equal(rule(row({ valid_from: "2026-12-01", valid_to: "2026-12-01" })).allowed, true);
  });
  test("a manifest declares licensing and rejects unknown values", () => {
    const base = { code: "demo", name: "Demo", resourcePrefix: "iam.demo" };
    assert.equal(defineModule(base).licensing, "included");
    assert.equal(defineModule({ ...base, licensing: "licensed" }).licensing, "licensed");
    assert.throws(() => defineModule({ ...base, licensing: "free" }), /licensing must be one of/);
  });
});

describe("per-customer module licence on the API", () => {
  let h;
  const list = () => h.api("designer", "GET", "/api/v1/bom/boms?pageSize=5");
  const modules = (suffix = "") => `/api/v1/deployment/tenants/${h.tenant}/modules${suffix}`;

  before(async () => {
    h = await startAccessHarness({ prefix: "modlic", grants: { "iam.bom.boms": ["read"] } });
  });
  after(() => h?.close());

  test("without a licence row an included module works as before", async () => {
    assert.equal((await list()).status, 200);
  });

  test("switching the module off for this customer closes the API and says why", async () => {
    const put = await h.api("platform", "PUT", modules("/bom"), { enabled: false, notes: "contract ended" });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.equal(put.body.enabled, false);
    const denied = await list();
    assert.equal(denied.status, 403);
    assert.equal(denied.body.details?.reason ?? denied.body.reason, "license_disabled", JSON.stringify(denied.body));
  });

  test("the customer's view lists the licence and what is available", async () => {
    const view = await h.api("platform", "GET", modules());
    assert.equal(view.status, 200);
    assert.equal(view.body.licenses.find((l) => l.module_code === "bom").enabled, false);
    assert.equal(view.body.access.bom.available, false);
    assert.equal(view.body.access.pdm.available, true);
  });

  test("an expired licence is refused, a current one is allowed", async () => {
    const expired = await h.api("platform", "PUT", modules("/bom"), { enabled: true, valid_to: "2020-01-01" });
    assert.equal(expired.status, 200);
    assert.equal((await list()).status, 403);
    const current = await h.api("platform", "PUT", modules("/bom"), { enabled: true, valid_from: "2020-01-01", valid_to: "2099-12-31", source: "trial" });
    assert.equal(current.body.source, "trial");
    assert.equal((await list()).status, 200);
  });

  test("removing the row returns to the manifest default", async () => {
    await h.api("platform", "PUT", modules("/bom"), { enabled: false });
    assert.equal((await list()).status, 403);
    assert.equal((await h.api("platform", "DELETE", modules("/bom"))).status, 200);
    assert.equal((await list()).status, 200);
    assert.equal((await h.api("platform", "DELETE", modules("/bom"))).status, 404);
  });

  test("bad input is refused and only a deployment administrator may change a licence", async () => {
    assert.equal((await h.api("platform", "PUT", modules("/nope"), {})).status, 404);
    assert.equal((await h.api("platform", "PUT", modules("/bom"), { source: "gift" })).status, 400);
    assert.equal((await h.api("platform", "PUT", modules("/bom"), { valid_from: "2026-05-01", valid_to: "2026-04-01" })).status, 400);
    assert.equal((await h.api("platform", "PUT", modules("/bom"), { enabled: "no" })).status, 400);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/999999/modules/bom`, {})).status, 404);
    assert.equal((await h.api("designer", "PUT", modules("/bom"), { enabled: false })).status, 403);
    assert.equal((await list()).status, 200);
  });
});

describe("every product module is gated by the customer's licence and hidden from its menu", () => {
  let h;
  // [feature code, a GET path of the module's API]
  const MODULES = [
    ["requirements", "/api/v1/requirements/health"],
    ["requirement_pdm", "/api/v1/requirement-pdm/health"],
    ["requirement_manufacturing", "/api/v1/requirement-manufacturing/health"],
    ["verification_validation", "/api/v1/verification-validation/health"],
    ["manufacturing_quality", "/api/v1/manufacturing-quality/health"],
    ["predictive_intelligence", "/api/v1/predictive-intelligence/health"],
    ["digital_thread", "/api/v1/digital-thread/health"],
    ["standards_exchange", "/api/v1/standards-exchange/health"],
  ];
  const modules = (suffix = "") => `/api/v1/deployment/tenants/${h.tenant}/modules${suffix}`;

  before(async () => {
    h = await startAccessHarness({ prefix: "modall", grants: {} });
  });
  after(() => h?.close());

  test("each module's API is closed for a customer whose licence excludes it, and open again when restored", async () => {
    for (const [code, path] of MODULES) {
      const before = await h.api("custadmin", "GET", path);
      assert.notEqual(before.body?.details?.reason, "license_disabled", `${code} is open before the licence is switched off`);
      assert.equal((await h.api("platform", "PUT", modules(`/${code}`), { enabled: false })).status, 200, code);
      const denied = await h.api("custadmin", "GET", path);
      assert.equal(denied.status, 403, `${code} must be closed`);
      assert.equal(denied.body.details?.reason, "license_disabled", `${code}: ${JSON.stringify(denied.body)}`);
      assert.equal((await h.api("platform", "DELETE", modules(`/${code}`))).status, 200);
      assert.notEqual((await h.api("custadmin", "GET", path)).body?.details?.reason, "license_disabled", `${code} opens again`);
    }
  });

  test("the menu data says which modules this customer has", async () => {
    await h.api("platform", "PUT", modules("/requirements"), { enabled: false });
    const me = await h.api("custadmin", "GET", "/api/auth/me");
    assert.equal(me.status, 200);
    assert.equal(me.body.deployment.features.requirements, false, "a module the customer's licence excludes is off");
    assert.notEqual(me.body.deployment.features.pdm, false, "the others stay");
    await h.api("platform", "DELETE", modules("/requirements"));
    assert.notEqual((await h.api("custadmin", "GET", "/api/auth/me")).body.deployment.features.requirements, false);
  });
});
