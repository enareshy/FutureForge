process.env.FILE_STORAGE_PROVIDER = "memory";

// What a customer administrator configures: document numbers in their own format, and the setup guide that says what is still missing.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { run } from "../db.js";
import { nextNumber } from "../services/procurement/requisitions.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.procurement.overview": ["read"], "iam.procurement.admin": ALL, "iam.procurement.vendors": ALL, "iam.mes-core.overview": ["read"], "iam.pdm.items": ["read"] };

describe("Procurement customer configuration", () => {
  let h;
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/procurement${path}`, body);
  before(async () => {
    h = await startAccessHarness({ prefix: "proccfg", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
  });
  after(() => h?.close());

  test("numbers start in the shipped format and follow the customer's own once it is set", async () => {
    const shipped = (await api("designer", "GET", "/numbering")).body.items;
    assert.deepEqual(shipped.map((i) => [i.key, i.example, i.shipped]), [["REQ", "REQ-000001", true], ["RQT", "RQT-000001", true], ["PO", "PO-000001", true], ["INV", "INV-000001", true], ["PAY", "PAY-000001", true], ["RTV", "RTV-000001", true]]);
    assert.equal(await nextNumber(h.db, h.tenant, "purchase_order", "PO"), "PO-000001");
    const set = await api("designer", "PUT", "/numbering", { items: [{ key: "PO", prefix: "pur", digits: 5 }, { key: "INV", prefix: "BILL", digits: 8 }] });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.deepEqual(set.body.items.filter((i) => !i.shipped).map((i) => [i.key, i.prefix, i.digits, i.example]), [["PO", "PUR", 5, "PUR-00001"], ["INV", "BILL", 8, "BILL-00000001"]]);
    assert.equal(await nextNumber(h.db, h.tenant, "purchase_order", "PO"), "PUR-00002", "the counter carries on, nothing is reused");
    assert.equal(await nextNumber(h.db, h.tenant, "invoice", "INV"), "BILL-00000001");
    assert.equal(await nextNumber(h.db, h.tenant, "requisition", "REQ"), "REQ-000001", "kinds left alone keep the shipped format");
    const back = await api("designer", "PUT", "/numbering", { items: [{ key: "PO", prefix: "PO", digits: 6 }] });
    assert.equal(back.body.items.find((i) => i.key === "PO").shipped, true);
    assert.equal(await nextNumber(h.db, h.tenant, "purchase_order", "PO"), "PO-000003");
  });

  test("a bad format is refused with the reason, and only an administrator may change it", async () => {
    const put = (items) => api("designer", "PUT", "/numbering", { items });
    assert.equal((await put([{ key: "PO", prefix: "9X", digits: 6 }])).status, 422);
    assert.equal((await put([{ key: "PO", prefix: "PO-", digits: 6 }])).status, 422);
    assert.equal((await put([{ key: "PO", prefix: "PO", digits: 2 }])).status, 422);
    assert.equal((await put([{ key: "PO", prefix: "PO", digits: 11 }])).status, 422);
    assert.equal((await put([{ key: "NOPE", prefix: "AB", digits: 6 }])).status, 422);
    const dup = await put([{ key: "PO", prefix: "REQ", digits: 6 }]);
    assert.equal(dup.status, 422);
    assert.match(dup.body.error, /each kind needs its own/);
    assert.equal((await api("designer", "PUT", "/numbering", {})).status, 422);
    assert.equal((await api("nobody", "PUT", "/numbering", { items: [{ key: "PO", prefix: "ZZ", digits: 6 }] })).status, 403);
  });

  test("the setup guide says what is missing, and counts it done when it is configured", async () => {
    const first = (await api("designer", "GET", "/setup")).body;
    const by = (b) => Object.fromEntries(b.items.map((i) => [i.key, i]));
    assert.equal(first.ready, false);
    assert.equal(by(first)["po-rules"].done, false);
    assert.equal(by(first)["po-rules"].link, "/procurement/approval-setup");
    assert.equal(by(first).mail.done, false);
    assert.match(by(first).mail.detail, /No mail provider/);
    assert.ok(first.required_total >= 5 && first.required_done < first.required_total);
    run(h.db, "INSERT INTO proc_payment_terms (tenant_id, code, name, net_days) VALUES (?, 'N30', 'Net 30', 30)", [h.tenant]);
    run(h.db, "INSERT INTO mes_vendors (tenant_id, organization_id, code, name, status) VALUES (?, ?, 'CF-V1', 'Config vendor', 'QUALIFIED')", [h.tenant, h.DESIGN]);
    run(h.db, "INSERT INTO notification_providers (code, name, channel, type, enabled, tenant_id, last_test_status, config_json, secrets_enc) VALUES ('cust-smtp', 'Customer mail', 'email', 'smtp', 1, ?, 'ok', '{}', '')", [h.tenant]);
    const next = (await api("designer", "GET", "/setup")).body;
    assert.equal(by(next).terms.done, true);
    assert.equal(by(next).vendors.done, true);
    assert.match(by(next).vendors.detail, /1 vendor\(s\), 1 qualified/);
    assert.equal(by(next).mail.done, true);
    assert.match(by(next).mail.detail, /cust-smtp \(smtp\) tested OK/);
    assert.ok(next.required_done > first.required_done);
    assert.match(by(next).numbering.detail, /own formats/, "the invoice format set earlier is still in use");
  });
});
