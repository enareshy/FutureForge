process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { startAccessHarness } from "./access-harness.js";

// Change management follows the same department rules: a request or order is owned by a department, and the order's
// affected items and notices follow it. CCB decisions need the right on the order's department.
describe("access control on change management", () => {
  let h;
  const request = {};
  const order = {};
  const titles = (response) => (response.body.items || []).map((r) => r.title).sort();

  before(async () => {
    h = await startAccessHarness({
      prefix: "chgacl",
      grants: {
        "iam.change.requests": "all",
        "iam.change.orders": "all",
        "iam.change.notices": "all",
        "iam.change.affected-items": "all",
        "iam.change.ccb": ["read", "execute"],
      },
    });
  });
  after(() => h?.close());

  test("each department raises requests and orders that it owns", async () => {
    for (const [who, key, org] of [["designer", "design", h.DESIGN], ["englead", "eng", h.ENG], ["mfg", "mfg", h.MFG]]) {
      const created = await h.api(who, "POST", "/api/v1/change/requests", { title: `Request ${key}`, request_number: `CHGACL-ECR-${key}`, category: "DESIGN" });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal(created.body.organization_id, org);
      request[key] = created.body;
      const raised = await h.api(who, "POST", "/api/v1/change/orders", { title: `Order ${key}`, order_number: `CHGACL-ECO-${key}` });
      assert.equal(raised.status, 201, JSON.stringify(raised.body));
      assert.equal(raised.body.organization_id, org);
      order[key] = raised.body;
    }
  });

  test("lists follow the department", async () => {
    assert.deepEqual(titles(await h.api("designer", "GET", "/api/v1/change/requests?pageSize=200")), ["Request design"]);
    assert.deepEqual(titles(await h.api("englead", "GET", "/api/v1/change/requests?pageSize=200")), ["Request design", "Request eng"]);
    assert.deepEqual(titles(await h.api("mfg", "GET", "/api/v1/change/orders?pageSize=200")), ["Order mfg"]);
    const all = titles(await h.api("custadmin", "GET", "/api/v1/change/orders?pageSize=200"));
    assert.ok(["Order design", "Order eng", "Order mfg"].every((t) => all.includes(t)));
    assert.equal((await h.api("nobody", "GET", "/api/v1/change/requests")).status, 403);
  });

  test("a request or order of another department cannot be read, changed or submitted, and looks absent", async () => {
    assert.equal((await h.api("mfg", "GET", `/api/v1/change/requests/${request.eng.id}`)).status, 404);
    assert.equal((await h.api("mfg", "PUT", `/api/v1/change/requests/${request.eng.id}`, { title: "hijack" })).status, 404);
    assert.equal((await h.api("mfg", "POST", `/api/v1/change/requests/${request.eng.id}/submit`)).status, 404);
    assert.equal((await h.api("mfg", "GET", `/api/v1/change/orders/${order.eng.id}`)).status, 404);
    assert.equal((await h.api("mfg", "POST", `/api/v1/change/orders/${order.eng.id}/submit`)).status, 404);
    assert.equal((await h.api("designer", "GET", `/api/v1/change/orders/${order.eng.id}`)).status, 404, "a child department cannot see its parent");
    assert.equal((await h.api("englead", "GET", `/api/v1/change/orders/${order.design.id}`)).status, 200, "a parent can see its child");
  });

  test("an order cannot be raised from, or created in, a department the user cannot reach", async () => {
    assert.equal((await h.api("mfg", "POST", "/api/v1/change/orders", { title: "x", order_number: "CHGACL-BAD1", change_request_id: request.eng.id })).status, 404);
    assert.equal((await h.api("mfg", "POST", "/api/v1/change/requests", { title: "x", request_number: "CHGACL-BAD2", organization_id: h.ENG })).status, 403);
  });

  test("affected items follow their order", async () => {
    const added = await h.api("englead", "POST", `/api/v1/change/orders/${order.eng.id}/affected-items`, { object_type: "pdm_item", object_id: "CHGACL-PART-1", disposition: "NEW_REVISION" });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    assert.equal((await h.api("englead", "GET", `/api/v1/change/orders/${order.eng.id}/affected-items`)).body.total, 1);
    assert.equal((await h.api("mfg", "GET", `/api/v1/change/orders/${order.eng.id}/affected-items`)).status, 404);
    assert.equal((await h.api("mfg", "POST", `/api/v1/change/orders/${order.eng.id}/affected-items`, { object_type: "pdm_item", object_id: "X" })).status, 404);
    assert.equal((await h.api("mfg", "DELETE", `/api/v1/change/orders/${order.eng.id}/affected-items/${added.body.id}`)).status, 404);
  });

  test("CCB decisions need the right on the order's department", async () => {
    // an order in another department is simply not there
    assert.equal((await h.api("mfg", "POST", `/api/v1/change/orders/${order.eng.id}/decide`, { decision: "APPROVED", reason: "x" })).status, 404);
    assert.equal((await h.api("mfg", "POST", `/api/v1/change/requests/${request.eng.id}/screen`, { decision: "APPROVED" })).status, 404);
    assert.equal((await h.api("nobody", "POST", `/api/v1/change/orders/${order.eng.id}/decide`, { decision: "APPROVED" })).status, 403);
  });

  test("notices are filtered by department too", async () => {
    assert.equal((await h.api("mfg", "GET", "/api/v1/change/notices")).status, 200);
    assert.equal((await h.api("nobody", "GET", "/api/v1/change/notices")).status, 403);
  });

  test("a share opens one order, its affected items follow, and a block hides it again", async () => {
    const mfgUser = h.people.mfg;
    const share = await h.api("custadmin", "POST", "/api/v1/access/shares", { objectType: "change_order", objectId: order.eng.id, subjectType: "user", subjectId: mfgUser.id, canView: true });
    assert.equal(share.status, 201, JSON.stringify(share.body));
    assert.equal((await h.api("mfg", "GET", `/api/v1/change/orders/${order.eng.id}`)).status, 200);
    assert.equal((await h.api("mfg", "GET", `/api/v1/change/orders/${order.eng.id}/affected-items`)).status, 200);
    assert.ok(titles(await h.api("mfg", "GET", "/api/v1/change/orders?pageSize=200")).includes("Order eng"));
    assert.equal((await h.api("mfg", "POST", `/api/v1/change/orders/${order.eng.id}/affected-items`, { object_type: "pdm_item", object_id: "Y" })).status, 403, "view only");
    assert.equal((await h.api("custadmin", "DELETE", `/api/v1/access/shares/${share.body.id}`)).status, 200);
    assert.equal((await h.api("mfg", "GET", `/api/v1/change/orders/${order.eng.id}`)).status, 404);

    // a block hides an order from someone who would otherwise see it
    const englead = h.people.englead;
    const block = await h.api("custadmin", "POST", "/api/v1/access/shares", { objectType: "change_order", objectId: order.design.id, subjectType: "user", subjectId: englead.id, effect: "deny", canView: true });
    assert.equal(block.status, 201);
    assert.equal((await h.api("englead", "GET", `/api/v1/change/orders/${order.design.id}`)).status, 404);
    assert.ok(!titles(await h.api("englead", "GET", "/api/v1/change/orders?pageSize=200")).includes("Order design"));
    assert.equal((await h.api("custadmin", "DELETE", `/api/v1/access/shares/${block.body.id}`)).status, 200);
  });
});
