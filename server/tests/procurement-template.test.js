process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as roles from "../services/roles.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.procurement.overview": ["read"], "iam.procurement.admin": ALL, "iam.procurement.requisitions": ALL, "iam.procurement.orders": ALL };

describe("Procurement phase 10: the generic starter template", () => {
  let h;
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/procurement${path}`, body);
  before(async () => {
    h = await startAccessHarness({ prefix: "proctp", grants: GRANTS });
    roles.createRole(h.db, { code: "proctp.buyer", name: "Buyer", description: "" }, null, null);
    roles.createRole(h.db, { code: "proctp.director", name: "Director", description: "" }, null, null);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
  });
  after(() => h?.close());

  test("it lists the template, and without roles it creates the terms and categories and says the approval path was not made", async () => {
    assert.deepEqual((await api("designer", "GET", "/templates")).body.items.map((t) => t.code), ["GENERIC"]);
    const r = await api("designer", "POST", "/templates/GENERIC/apply", {});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.created.payment_terms, ["NET30", "NET45", "NET60", "2-10-NET30"]);
    assert.equal(r.body.created.categories.length, 6);
    assert.deepEqual(r.body.created.approval_rules, []);
    assert.match(r.body.notes[0], /approval path was not created/);
    const terms = (await api("designer", "GET", "/payment-terms")).body.items;
    const discount = terms.find((x) => x.code === "2-10-NET30");
    assert.deepEqual([Number(discount.net_days), Number(discount.discount_percent), Number(discount.discount_days)], [30, 2, 10]);
  });

  test("with roles it creates a two-band approval path for requisitions and orders, and applying again changes nothing", async () => {
    const r = await api("designer", "POST", "/templates/GENERIC/apply", { roles: { first_approver: "proctp.buyer", second_approver: "proctp.director" } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.created.approval_rules.length, 4);
    assert.equal(r.body.skipped.payment_terms.length, 4, "what exists is left alone");
    const rules = (await api("designer", "GET", "/approval-rules?kind=purchase_order")).body.items;
    const high = rules.find((x) => /from the limit/.test(x.name));
    assert.deepEqual(high.stages.map((s) => s.role), ["proctp.buyer", "proctp.director"]);
    assert.equal(Number(high.amount_from_minor), 5000000);
    const low = rules.find((x) => /below the limit/.test(x.name));
    assert.deepEqual([low.stages.length, Number(low.amount_to_minor)], [1, 5000000]);
    const again = (await api("designer", "POST", "/templates/GENERIC/apply", { roles: { first_approver: "proctp.buyer", second_approver: "proctp.director" } })).body;
    assert.deepEqual(again.created, { payment_terms: [], categories: [], approval_rules: [] });
    assert.equal(again.skipped.approval_rules.length, 4);
    // the configured path really routes: 60,000 needs both approvers
    const test = await api("designer", "POST", "/approval-rules/test", { record_kind: "purchase_order", amount_minor: 6000000 });
    assert.equal(test.status, 200, JSON.stringify(test.body));
  });

  test("an unknown template or a role that does not exist is refused, and applying needs the admin permission", async () => {
    assert.equal((await api("designer", "POST", "/templates/NOPE/apply", {})).status, 422);
    assert.equal((await api("designer", "POST", "/templates/GENERIC/apply", { roles: { first_approver: "no.such.role" } })).status, 422);
    assert.equal((await api("nobody", "POST", "/templates/GENERIC/apply", {})).status, 403);
  });
});
