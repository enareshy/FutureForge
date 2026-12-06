process.env.FILE_STORAGE_PROVIDER = "memory";

// EDI with a vendor's system: the order goes to the outbox when it is sent, and acknowledgements, shipping notices and invoices come back as X12 or JSON through a key,
// becoming the same records the portal makes, for that vendor's own orders only.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, queryOne, run } from "../db.js";
import * as roles from "../services/roles.js";
import { build850, build997, parseDocument } from "../services/procurement/edi-x12.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.procurement.overview": ["read"], "iam.procurement.admin": ALL, "iam.procurement.vendors": ALL, "iam.procurement.vendor-portal": ALL, "iam.procurement.agreements": ALL,
  "iam.procurement.orders": [...ALL, "execute"], "iam.procurement.order-approval": ["execute"], "iam.procurement.receipts": ["read", "update", "execute"], "iam.procurement.invoices": ALL,
  "iam.mes-core.overview": ["read"], "iam.mes-core.factory": ALL, "iam.mes-core.inventory": ALL, "iam.mes-core.identities": ALL, "iam.mes-core.tracking": ["read", "update"], "iam.pdm.items": ["read"],
};
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10).replace(/-/g, "");
const iso = (n) => `${day(n).slice(0, 4)}-${day(n).slice(4, 6)}-${day(n).slice(6, 8)}`;

describe("Procurement EDI", () => {
  let h; let LEAD; let KEY1; let KEY2; let PO1; let PO2;
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/procurement${path}`, body);
  const edi = (key, method, path, body) => h.raw(method, `/api/v1/edi${path}`, body, key ? { "X-EDI-Key": key } : {});
  const item = (number) => Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, number, number]).lastInsertId);
  const sentOrder = async (vendor, itemNumber, { quantity = 10, price = 1000 } = {}) => {
    run(h.db, "DELETE FROM proc_approval_rules WHERE tenant_id = ? AND record_kind = 'purchase_order'", [h.tenant]);
    assert.equal((await api("designer", "POST", "/approval-rules", { record_kind: "purchase_order", name: "One", priority: 100, stages: [{ role: LEAD, label: "Lead" }] })).status, 201);
    const made = await api("designer", "POST", "/orders", { vendor, lines: [{ item: itemNumber, quantity, unit_price_minor: price, due_date: iso(20) }] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal((await api("designer", "POST", `/orders/${made.body.number}/steps/submit`, {})).status, 200);
    assert.equal((await api("englead", "POST", `/orders/${made.body.number}/decide`, { decision: "approve" })).status, 200);
    assert.equal((await api("englead", "POST", `/orders/${made.body.number}/steps/send`, {})).status, 200);
    return made.body.number;
  };

  before(async () => {
    h = await startAccessHarness({ prefix: "procedi", grants: GRANTS });
    const lead = roles.createRole(h.db, { code: "procedi.lead", name: "Lead", description: "" }, null, null);
    LEAD = "procedi.lead";
    for (const row of queryAll(h.db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code IN ('iam.procurement.order-approval', 'iam.procurement.orders') AND p.action = 'execute'")) {
      run(h.db, "INSERT INTO role_permissions (role_id, permission_id, effect, organization_id) VALUES (?, ?, 'allow', 0)", [lead.id, row.id]);
    }
    roles.assignUserRole(h.db, h.people.englead.id, lead.id, h.ENG, null, null);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    run(h.db, "INSERT INTO mes_vendors (tenant_id, organization_id, code, name, status) VALUES (?, ?, 'ED-V1', 'EDI vendor one', 'QUALIFIED'), (?, ?, 'ED-V2', 'EDI vendor two', 'QUALIFIED')", [h.tenant, h.DESIGN, h.tenant, h.DESIGN]);
    for (const n of ["ED-A", "ED-B"]) {
      item(n);
      assert.equal((await h.api("designer", "PUT", `/api/v1/mes-core/items/${n}/tracking`, { mode: "LOT", stock_controlled: true })).status, 200);
    }
  });
  after(() => h?.close());

  test("X12: an order is written and read back, and a malformed interchange is refused with the reason", () => {
    const text = build850({ number: "PO-000007", date: "2027-03-01", currency: "INR", vendor_name: "Acme", customer_name: "Us", lines: [{ line_no: 1, item: "ED-A", description: "Bolt", quantity: 10, uom: "EA", unit_price: 12.5, due_date: "2027-04-01" }] }, { sender: "US", receiver: "ACME" }, 7);
    assert.match(text, /^ISA\*00\*/);
    assert.equal(text.split("~")[0].length, 105, "the ISA segment is 105 characters before its terminator");
    assert.match(text, /BEG\*00\*SA\*PO-000007\*\*20270301/);
    assert.match(text, /PO1\*1\*10\*EA\*12\.5\*\*VP\*ED-A/);
    assert.match(text, /SE\*\d+\*0007~/);
    assert.throws(() => parseDocument("ISA*too short"), /ISA segment/);
    assert.throws(() => parseDocument(text), /not supported here/);
    assert.throws(() => parseDocument(text.replace("ST*850", "ST*855").replace(/BEG\*[^~]*~/, "")), /BAK segment is missing/);
    const ack = build997({ set: "855", group: "5", control: "0001" }, false, { sender: "US", receiver: "ACME" }, 9, "line 3 is not on this order");
    assert.match(ack, /AK5\*R/);
    assert.match(ack, /AK9\*R\*1\*1\*0/);
  });

  test("the buyer sets up a partner, shown a key once; a second setup keeps the key", async () => {
    const set = await api("designer", "PUT", "/vendors/ED-V1/edi", { format: "X12", our_id: "US", their_id: "ED1" });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    KEY1 = set.body.key;
    assert.match(KEY1, /^edi_[0-9a-f]{48}$/);
    assert.equal(queryOne(h.db, "SELECT COUNT(*) AS c FROM proc_edi_partners WHERE key_hash = ?", [KEY1]).c, 0, "only a hash is stored");
    const again = await api("designer", "PUT", "/vendors/ED-V1/edi", { their_id: "ED1" });
    assert.equal(again.body.key, undefined);
    assert.equal((await api("designer", "PUT", "/vendors/ED-V1/edi", { format: "XML" })).status, 422);
    assert.equal((await api("designer", "PUT", "/vendors/ED-V1/edi", { our_id: "a*b" })).status, 422);
    KEY2 = (await api("designer", "PUT", "/vendors/ED-V2/edi", { format: "JSON" })).body.key;
    assert.equal((await api("designer", "GET", "/edi/partners")).body.items.length, 2);
    assert.equal((await edi(null, "GET", "/outbox")).status, 401);
    assert.equal((await edi("edi_wrong", "GET", "/outbox")).status, 401);
  });

  test("a sent order lands in the partner's outbox, once, as X12 or JSON", async () => {
    PO1 = await sentOrder("ED-V1", "ED-A", { quantity: 10, price: 1250 });
    PO2 = await sentOrder("ED-V2", "ED-B", { quantity: 4, price: 5000 });
    const box1 = await edi(KEY1, "GET", "/outbox");
    assert.equal(box1.status, 200);
    assert.equal(box1.body.items.length, 1);
    assert.match(box1.body.items[0].content, new RegExp(`BEG\\*00\\*SA\\*${PO1}`));
    assert.match(box1.body.items[0].content, /PO1\*1\*10\*EA\*12\.5\*\*VP\*ED-A/);
    assert.deepEqual((await edi(KEY1, "GET", "/outbox")).body.items, [], "collected once");
    assert.equal((await edi(KEY1, "GET", "/outbox?all=1")).body.items.length, 1);
    const box2 = (await edi(KEY2, "GET", "/outbox")).body.items;
    assert.equal(box2.length, 1, "vendor two sees only its own order");
    const json = JSON.parse(box2[0].content);
    assert.deepEqual([json.type, json.number, json.lines[0].item, json.lines[0].unit_price], ["purchase_order", PO2, "ED-B", 50]);
    const listed = (await api("designer", "GET", "/edi/documents?direction=OUT")).body.items;
    assert.equal(listed.length, 2);
    assert.match((await api("designer", "GET", `/edi/documents/${listed[0].id}`)).body.content, /./);
    const again = await api("designer", "POST", `/edi/orders/${PO1}/generate`);
    assert.equal(again.status, 201);
    assert.equal((await edi(KEY1, "GET", "/outbox")).body.items.length, 1, "the buyer re-issued it");
  });

  const x12 = (set, body, sender = "ED1") => {
    const head = `ISA*00*          *00*          *ZZ*${sender.padEnd(15)}*ZZ*${"US".padEnd(15)}*270301*1200*U*00401*000000001*0*P*>~\nGS*XX*${sender}*US*20270301*1200*1*X*004010~\nST*${set}*0001~\n`;
    const segs = body.split("\n").filter(Boolean);
    return `${head}${body.split("\n").filter(Boolean).map((s) => `${s}~\n`).join("")}SE*${segs.length + 2}*0001~\nGE*1*1~\nIEA*1*000000001~\n`;
  };

  test("an X12 acknowledgement confirms the dates and is answered with a 997", async () => {
    const doc = x12("855", `BAK*00*AD*${PO1}*20270301\nPO1*1*10*EA*12.5\nACK*IA*10*EA*068*${day(25)}`);
    const res = await edi(KEY1, "POST", "/inbox", doc);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.deepEqual([res.body.status, res.body.type, res.body.record], ["applied", "855", PO1]);
    assert.match(res.body.acknowledgement, /AK5\*A/);
    const line = (await api("designer", "GET", `/orders/${PO1}`)).body;
    assert.equal(line.lines[0].schedules[0].confirmed_date, iso(25));
    assert.ok(queryOne(h.db, "SELECT COUNT(*) AS c FROM proc_portal_log WHERE tenant_id = ? AND action = 'ACKNOWLEDGE'", [h.tenant]).c >= 1, "shown in the portal log");
  });

  test("an X12 shipping notice and a JSON shipping notice both become shipping notices", async () => {
    const asn = x12("856", `BSN*00*SH-1*20270305*1000\nHL*1**S\nPRF*${PO1}\nHL*2*1*I\nLIN*1*VP*ED-A\nSN1**10*EA\nREF*LT*LOT-77`);
    const res = await edi(KEY1, "POST", "/inbox", asn);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.type, "856");
    const notices = (await api("designer", "GET", `/orders/${PO1}/asn`)).body.items;
    assert.equal(notices.length, 1);
    assert.equal(notices[0].asn_number, "SH-1");
    const json = await edi(KEY2, "POST", "/inbox", JSON.stringify({ type: "asn", order: PO2, asn_number: "J-1", lines: [{ line_no: 1, quantity: 4, lot_number: "L9" }] }));
    assert.equal(json.status, 201, JSON.stringify(json.body));
    assert.equal(json.body.acknowledgement, undefined, "JSON gets no 997");
  });

  test("an X12 invoice is captured like a portal invoice, and entered by the EDI connection", async () => {
    const inv = x12("810", `BIG*20270310*EDI-INV-1**${PO1}\nCUR*SE*INR\nIT1*1*10*EA*12.5\nTDS*12500`);
    const res = await edi(KEY1, "POST", "/inbox", inv);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.match(res.body.record, /^INV-/);
    const row = queryOne(h.db, "SELECT entered_via, vendor_invoice_number, total_minor FROM proc_invoices WHERE number = ?", [res.body.record]);
    assert.deepEqual([row.entered_via, row.vendor_invoice_number, Number(row.total_minor)], ["PORTAL", "EDI-INV-1", 12500]);
    assert.equal((await edi(KEY1, "POST", "/inbox", inv)).status, 409, "the same invoice number twice is refused");
  });

  test("a vendor cannot touch another vendor's order, and a bad document is kept and refused with a 997 saying why", async () => {
    const other = await edi(KEY2, "POST", "/inbox", x12("855", `BAK*00*AD*${PO1}*20270301\nPO1*1*10*EA*12.5\nACK*IA*10*EA*068*${day(25)}`, "ED2"));
    assert.equal(other.status, 404, JSON.stringify(other.body));
    const wrongSender = await edi(KEY1, "POST", "/inbox", x12("855", `BAK*00*AD*${PO1}*20270301\nPO1*1*10*EA*12.5\nACK*IA*10*EA*068*${day(25)}`, "SOMEONE"));
    assert.equal(wrongSender.status, 422);
    assert.match(wrongSender.body.error, /sender SOMEONE is not this partner's id/);
    assert.match(wrongSender.body.details?.acknowledgement || "", /AK5\*R/);
    assert.equal((await edi(KEY1, "POST", "/inbox", "hello")).status, 422);
    assert.equal((await edi(KEY1, "POST", "/inbox", JSON.stringify({ type: "order" }))).status, 422);
    assert.equal((await edi(KEY1, "POST", "/inbox", "")).status, 422);
    const rejected = (await api("designer", "GET", "/edi/documents?direction=IN&status=REJECTED")).body.items;
    assert.ok(rejected.length >= 3);
    assert.ok(rejected.every((d) => d.error));
  });

  test("a disabled partner or a new key stops the old key at once", async () => {
    assert.equal((await api("designer", "PUT", "/vendors/ED-V2/edi", { status: "DISABLED" })).status, 200);
    assert.equal((await edi(KEY2, "GET", "/outbox")).status, 401);
    assert.equal((await api("designer", "PUT", "/vendors/ED-V2/edi", { status: "ACTIVE" })).status, 200);
    assert.equal((await edi(KEY2, "GET", "/outbox")).status, 200);
    const fresh = await api("designer", "POST", "/vendors/ED-V1/edi/key");
    assert.equal(fresh.status, 200);
    assert.equal((await edi(KEY1, "GET", "/outbox")).status, 401);
    assert.equal((await edi(fresh.body.key, "GET", "/outbox")).status, 200);
    assert.ok(queryAll(h.db, "SELECT action FROM audit_logs WHERE action LIKE 'procurement.edi.%'").length >= 4);
    assert.equal((await h.raw("GET", "/api/v1/portal/orders", null, { "X-Portal-Token": fresh.body.key })).status, 401, "a key is not a portal token");
  });
});
