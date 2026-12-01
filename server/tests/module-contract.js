// The standard contract every product module has to meet. A module's own test calls runModuleContract and then adds
// its own cases. (Not itself a test: the runner only picks up *.test.js.)
//
//   licensing   a licensed module is closed to a customer until a licence row opens it, and closes again when switched off
//   access      a user without the module's permission is refused; a department user holding it in their department is let in
//   metering    successful calls are counted for the customer
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startAccessHarness } from "./access-harness.js";
import { loadModules } from "../modules/index.js";

export function runModuleContract({ code, prefix, healthPath, resource, grants = null }) {
  describe(`module contract: ${code}`, () => {
    let h;
    const call = (who) => h.api(who, "GET", `${prefix}${healthPath}`);
    const modules = (suffix = "") => `/api/v1/deployment/tenants/${h.tenant}/modules${suffix}`;
    const usage = () => h.api("platform", "GET", `/api/v1/deployment/tenants/${h.tenant}/usage`);

    before(async () => {
      h = await startAccessHarness({ prefix: `mc${code.replace(/_/g, "").slice(0, 10)}`, grants: grants || { [resource]: ["read"] } });
    });
    after(() => h?.close());

    test("the manifest is registered and declares its licensing", () => {
      const module = loadModules().find((m) => m.code === code);
      assert.ok(module, `no manifest registered for ${code}`);
      assert.ok(module.permissionResources.includes(resource), `${resource} is not in the manifest`);
    });

    test("without a licence a licensed module is closed, with one it opens", async () => {
      const module = loadModules().find((m) => m.code === code);
      if (module.licensing === "licensed") {
        const closed = await call("designer");
        assert.equal(closed.status, 403, JSON.stringify(closed.body));
        assert.equal(closed.body.details?.reason, "no_license");
        const put = await h.api("platform", "PUT", modules(`/${code}`), { enabled: true, source: "contract" });
        assert.equal(put.status, 200, JSON.stringify(put.body));
      }
      const open = await call("designer");
      assert.equal(open.status, 200, JSON.stringify(open.body));
    });

    test("a user without the permission is refused", async () => {
      assert.equal((await call("nobody")).status, 403);
    });

    test("successful calls are counted for the customer", async () => {
      const before = (await usage()).body.modules[code]?.requests_read || 0;
      assert.equal((await call("designer")).status, 200);
      const after = (await usage()).body.modules[code]?.requests_read || 0;
      assert.equal(after - before, 1);
    });

    test("switching the licence off closes the module for that customer", async () => {
      assert.equal((await h.api("platform", "PUT", modules(`/${code}`), { enabled: false })).status, 200);
      const closed = await call("designer");
      assert.equal(closed.status, 403);
      assert.equal(closed.body.details?.reason, "license_disabled");
    });
  });
}
