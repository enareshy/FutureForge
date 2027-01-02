// What the end-to-end scenario run (S2-S10 on the sample company) found and what was fixed: a disqualified vendor is not ordered from; a baseline made for
// an item holds the item and its parts; a change's "find affected assemblies" finds a part named as a PDM item; a deputy decides with the roles of whoever
// named them; and a process plan revised after its bill was revised again follows the released bill.
// Uses the sample company. REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryOne } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { seedSampleCompany } from "../../scripts/sample/seed-sample-company.ts";

const PASSWORD = "Sample!Pass42";
const ADMIN = { adminUser: "admin", adminPassword: "HelixAdmin!42" };
const P = "/api/v1/procurement";

function request(port, method, path, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers: { ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => { let parsed = text; try { parsed = text ? JSON.parse(text) : null; } catch { /* text */ } resolve({ status: res.statusCode, body: parsed }); });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("fixes from the scenario run", { timeout: 900000 }, () => {
  let db, server, port;
  const tokens = {};
  const as = (user) => async (method, path, body) => request(port, method, path, { token: tokens[user] ??= (await request(port, "POST", "/api/auth/login", { body: { username: user, password: PASSWORD } })).body.token, body });
  const userId = (name) => Number(queryOne(db, "SELECT id FROM users WHERE username = ?", [name]).id);
  const today = (days = 0) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    await seedSampleCompany(db, { password: PASSWORD, ...ADMIN, log: (l) => process.env.SEED_LOG && console.log(`[seed] ${l}`) });
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
  });
  after(async () => { server?.close(); await db.close(); });

  test("the buyer adds a vendor, the approver qualifies it; a disqualified vendor is not ordered from, and is again once requalified", async () => {
    const buyer = as("sample.buyer"), approver = as("sample.purchasing-approver");
    const made = await buyer("POST", `${P}/vendors`, { code: "FIXVEND", name: "Fix vendor" });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal((await buyer("POST", `${P}/vendors/FIXVEND/status`, { status: "QUALIFIED", reason: "audited" })).status, 409, "qualifying is the approver's");
    assert.equal((await approver("POST", `${P}/vendors/FIXVEND/status`, { status: "QUALIFIED", reason: "audited" })).status, 200);
    const order = { vendor: "FIXVEND", lines: [{ item: "GASKET", quantity: 1, unit_price: 10 }] };
    assert.equal((await buyer("POST", `${P}/orders`, order)).status, 201);
    const draft = await buyer("POST", `${P}/orders`, order);
    assert.equal((await approver("POST", `${P}/vendors/FIXVEND/status`, { status: "DISQUALIFIED", reason: "late twice" })).status, 200);
    const refused = await buyer("POST", `${P}/orders`, order);
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.match(refused.body.error, /disqualified and cannot be ordered from: late twice/);
    assert.equal((await buyer("POST", `${P}/orders/${draft.body.number}/steps/submit`, {})).status, 409, "a draft made before is not submitted either");
    assert.equal((await approver("POST", `${P}/vendors/FIXVEND/status`, { status: "CANDIDATE", reason: "reinstated" })).status, 200);
    assert.equal((await buyer("POST", `${P}/orders`, order)).status, 201, "a candidate can be ordered from (with a warning)");
  });

  test("a baseline made for an item holds the item and its parts", async () => {
    const eng = as("sample.product-engineer");
    const r = await eng("POST", "/api/v1/pdm/baselines", { baseline_number: "FIX-BL-1", name: "Fix baseline", item: "PX-200" });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.ok(Number(r.body.member_count) > 1, `members: ${r.body.member_count}`);
    const members = (await eng("GET", `/api/v1/pdm/baselines/${r.body.id}/members`)).body.items ?? [];
    assert.ok(members.some((m) => m.level === 0), "the item itself");
    assert.ok(members.some((m) => m.level > 0), "and its parts");
  });

  test("find affected assemblies finds a part named as a PDM item, as the change screen asks", async () => {
    const r = await as("sample.product-engineer")("GET", "/api/v1/change/impact?objectType=pdm_item&objectId=SEAL-MECH");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(Number(r.body.total) > 0, JSON.stringify(r.body).slice(0, 200));
    assert.ok(JSON.stringify(r.body).includes("PX-200"));
  });

  test("a deputy with no approval right of their own decides the stage of whoever named them, and the history says on whose behalf", async () => {
    const buyer = as("sample.buyer"), approver = as("sample.purchasing-approver"), deputy = as("sample.planning-head");
    const d = await approver("POST", `${P}/delegations`, { to_user_id: userId("sample.planning-head"), valid_from: today(0), valid_to: today(1) });
    assert.equal(d.status, 201, JSON.stringify(d.body));
    const req = await buyer("POST", `${P}/requisitions`, { title: "Fix deputy", lines: [{ kind: "ITEM", item: "GASKET", quantity: 5, price: 10 }] });
    assert.equal((await buyer("POST", `${P}/requisitions/${req.body.number}/steps/submit`, {})).status, 200);
    const inbox = await deputy("GET", `${P}/requisitions/approvals`);
    assert.ok((inbox.body.items ?? []).some((r) => r.number === req.body.number), "it is in the deputy's inbox");
    const decided = await deputy("POST", `${P}/requisitions/${req.body.number}/decide`, { decision: "approve", reason: "as deputy" });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    const stage = queryOne(db, "SELECT on_behalf_of FROM proc_requisition_stages WHERE requisition_id = ? AND state = 'approved' ORDER BY stage_no LIMIT 1", [decided.body.id]);
    assert.equal(Number(stage.on_behalf_of), userId("sample.purchasing-approver"));
    assert.equal((await as("sample.sales")("POST", `${P}/requisitions/${req.body.number}/decide`, { decision: "approve" })).status, 403, "someone who is neither approver nor deputy is still refused");
  });

  test("a process plan revised after its bill was released again follows the released bill", async () => {
    const eng = as("sample.product-engineer");
    const bom = ((await eng("GET", "/api/v1/bom/boms?q=PX-200")).body.items ?? []).find((b) => b.bom_number === "MBOM-PX-200");
    const rev = ((await eng("GET", `/api/v1/bom/boms/${bom.id}/revisions`)).body.items ?? []).find((r) => r.status === "RELEASED");
    const next = await eng("POST", `/api/v1/bom/revisions/${rev.id}/revise`, { revision_number: "FIX2" });
    assert.ok([200, 201].includes(next.status), JSON.stringify(next.body));
    const newRev = next.body.revision ?? next.body;
    for (const status of ["IN_REVIEW", "RELEASED"]) assert.equal((await eng("POST", `/api/v1/bom/revisions/${newRev.id}/status`, { status })).status, 200);
    assert.equal(queryOne(db, "SELECT status FROM bom_revisions WHERE id = ?", [rev.id]).status, "SUPERSEDED");
    const plan = (await eng("GET", "/api/mes-core/process-plans/MP-PX-200")).body;
    assert.equal(Number(plan.mbom_revision_id), Number(rev.id), "the plan was made on the old bill");
    const revised = await eng("POST", `/api/mes-core/process-plans/${plan.id}/revise`, {});
    assert.ok([200, 201].includes(revised.status), JSON.stringify(revised.body));
    assert.equal(Number(revised.body.mbom_revision_id), Number(newRev.id), "the new plan revision is on the released bill");
    const released = await eng("POST", `/api/mes-core/process-plans/${revised.body.id}/release`, {});
    assert.equal(released.status, 200, JSON.stringify(released.body));
  });
});
