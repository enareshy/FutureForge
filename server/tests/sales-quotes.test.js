// D3: quotes. Sales configures an existing model, gets a cost and a realistic promise date, and an approved quote becomes customer orders.
//   - a combination that breaks a rule is refused, naming the rule in plain words;
//   - the cost is material from standard costs plus routing hours at the work centres' rates plus overhead;
//   - the promised date moves later when the bottleneck machine is fully loaded, and names what sets it;
//   - approval by the Sales head over the value limit; it creates exactly one customer order per line, and a quote.won event;
//   - the quote prints as a PDF from the customer's template.
// Uses the sample company (PX-300 with 11 kW and a stainless casing is the example). REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, queryOne, queryAll, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { seedSampleCompany } from "../../scripts/sample/seed-sample-company.ts";
import { layIn } from "../services/sales/promise.ts";
import { wrap } from "../services/sales/pdf.ts";

const PASSWORD = "Sample!Pass42";
const ADMIN = { adminUser: "admin", adminPassword: "HelixAdmin!42" };

function request(port, method, path, { token, body, raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers: { ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        let parsed = raw ? buf : buf.toString("utf8");
        if (!raw) { try { parsed = parsed ? JSON.parse(parsed) : null; } catch { /* keep text */ } }
        resolve({ status: res.statusCode, body: parsed, type: res.headers["content-type"] });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("quotes", { timeout: 1500000 }, () => {
  let db, server, port, tenant, sales, head, admin;
  const api = (token, method, path, body, raw) => request(port, method, `/api/v1/sales${path}`, { token, body, raw });
  const PX300 = { model: "PX-300", options: { motor: "M110", seal: "MECH", casing: "SS" }, quantity: 2 };
  const login = async (username) => (await request(port, "POST", "/api/auth/login", { body: { username, password: PASSWORD } })).body.token;
  const setConfig = (key, value) => request(port, "PUT", `/api/tenants/${tenant}/config`, { token: admin, body: { values: { [key]: value } } });

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    const sample = await seedSampleCompany(db, { password: PASSWORD, ...ADMIN });
    tenant = sample.tenant_id;
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    sales = await login("sample.sales");
    head = await login("sample.sales-head");
    admin = (await request(port, "POST", "/api/auth/login", { body: { username: ADMIN.adminUser, password: ADMIN.adminPassword } })).body.token;
    // pick the sample customer for the platform administrator's calls
    run(db, "UPDATE users SET tenant_id = ? WHERE username = 'admin' AND tenant_id IS NULL", [tenant]);
  });
  after(async () => {
    server?.close();
    await db.close();
  });

  test("the models the sample company can quote, with their choices", async () => {
    const r = await api(sales, "GET", "/models");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.items.map((m) => m.item), ["PX-100", "PX-200", "PX-300"]);
    const px300 = r.body.items.find((m) => m.item === "PX-300");
    assert.deepEqual(px300.groups.find((g) => g.code === "motor").options.map((o) => o.code), ["M55", "M75", "M110"]);
    assert.equal((await api(sales, "GET", "/models")).body.items.find((m) => m.item === "PX-100").groups.find((g) => g.code === "motor").options.length, 2, "11 kW is not offered on the PX-100");
  });

  test("a valid combination resolves to its bill of materials and routing", async () => {
    const r = await api(sales, "POST", "/configure", PX300);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.valid, true, JSON.stringify(r.body.problems));
    const items = r.body.bom.map((l) => l.item);
    assert.ok(items.includes("MOT-110"), "the 11 kW motor");
    assert.ok(!items.includes("MOT-55") && !items.includes("MOT-75"), "no other motor");
    assert.ok(items.includes("CAS-SS") && !items.includes("CAS-CI"), "stainless takes the place of cast iron");
    assert.ok(items.includes("SEAL-MECH") && !items.includes("SEAL-PACK"));
    assert.ok(r.body.routing.length >= 8, `${r.body.routing.length} operations over the made items`);
    assert.ok(r.body.routing.every((s) => s.work_centre), "every step names its work centre");
    const standard = (await api(sales, "POST", "/configure", { model: "PX-300", options: {} })).body;
    assert.ok(standard.bom.map((l) => l.item).includes("CAS-CI"), "the defaults are cast iron, a 5.5 kW motor and a mechanical seal");
    assert.ok(standard.bom.map((l) => l.item).includes("MOT-55"));
  });

  test("a combination that breaks a rule is refused, with the rule in plain words", async () => {
    const r = await api(sales, "POST", "/configure", { model: "PX-300", options: { motor: "M75", seal: "PACKED", casing: "SS" } });
    assert.equal(r.status, 200);
    assert.equal(r.body.valid, false);
    assert.deepEqual(r.body.bom, []);
    assert.equal(r.body.problems[0].rule, "SEAL");
    assert.equal(r.body.problems[0].message, "Stainless needs a mechanical seal");
    const off = await api(sales, "POST", "/configure", { model: "PX-100", options: { motor: "M110" } });
    assert.equal(off.body.valid, false);
    assert.match(off.body.problems[0].message, /M110 is not offered for motor on PX-100/);
    // a quote line cannot be priced with it
    const quote = await api(sales, "POST", "/quotes", { customer: "Refusal Co", lines: [{ model: "PX-300", options: { motor: "M75", seal: "PACKED", casing: "SS" }, quantity: 1 }] });
    assert.equal(quote.status, 422);
    assert.match(quote.body.error ?? quote.body.message ?? JSON.stringify(quote.body), /Stainless needs a mechanical seal/);
  });

  test("the cost is material plus routing time at the rates plus overhead; the price follows the margin setting", async () => {
    const r = await api(sales, "POST", "/preview", PX300);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const c = r.body.breakdown.cost;
    const motor = c.material_lines.find((l) => l.item === "MOT-110");
    assert.equal(motor.unit_cost, 410);
    assert.equal(motor.quantity, 1);
    assert.ok(c.labour > 0 && c.labour_lines.every((l) => l.rate_per_hour > 0));
    assert.equal(c.overhead, Math.round((c.material + c.labour) * 0.1 * 100) / 100, "overhead is 10 percent of material and labour");
    assert.equal(c.total_cost, Math.round((c.material + c.labour + c.overhead) * 100) / 100);
    assert.equal(r.body.unit_cost, Math.round((c.total_cost / 2) * 100) / 100);
    assert.ok(Math.abs(r.body.list_price - r.body.unit_cost / 0.75) <= 0.011, "priced for the target margin of 25 percent");
    assert.ok(Math.abs(r.body.margin_percent - 25) < 0.1);
    // a larger batch spreads the set-up time: cheaper per unit
    const big = await api(sales, "POST", "/preview", { ...PX300, quantity: 20 });
    assert.ok(big.body.unit_cost < r.body.unit_cost);
    // a missing cost is a warning that names it, not a refusal
    const put = await api(head, "PUT", "/costs", { items: [{ item: "MOT-110", standard_cost: 500 }] });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    const dearer = await api(sales, "POST", "/preview", PX300);
    assert.equal(dearer.body.breakdown.cost.material_lines.find((l) => l.item === "MOT-110").unit_cost, 500);
    assert.ok(dearer.body.unit_cost > r.body.unit_cost);
    await api(head, "PUT", "/costs", { items: [{ item: "MOT-110", standard_cost: 410 }] });
  });

  test("the promised date: the earliest the material and machines allow, naming what sets it", async () => {
    const r = await api(sales, "POST", "/preview", PX300);
    assert.match(r.body.promise_date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(r.body.promise_date > new Date().toISOString().slice(0, 10), "later than today: parts take time");
    assert.ok(r.body.promise_constraint.length > 5, r.body.promise_constraint);
    assert.equal(r.body.breakdown.promise.constraint.kind, "material");
    // what sets it is a bought part: its name, the supplier and the days
    assert.match(r.body.promise_constraint, /^.+ from .+, \d+ days$/);
    // another choice has its own date and its own reason
    const other = (await api(sales, "POST", "/preview", { model: "PX-300", options: { motor: "M55", seal: "MECH", casing: "CI" }, quantity: 2 })).body;
    assert.ok(other.promise_date && other.promise_constraint, JSON.stringify(other.breakdown.promise));
  });

  test("the promised date moves later when the bottleneck machine is fully loaded", async () => {
    const free = (await api(sales, "POST", "/preview", PX300)).body;
    const rig = queryOne(db, "SELECT id FROM mes_resources WHERE tenant_id = ? AND code = 'TEST-1'", [tenant]);
    const from = new Date().toISOString().slice(0, 10);
    const to = new Date(Date.now() + 70 * 86400000).toISOString().slice(0, 10);
    run(db, "INSERT INTO mes_resource_bookings (tenant_id, resource_id, kind, start_at, end_at, notes) VALUES (?, ?, 'UNAVAILABLE', ?, ?, 'test: fully loaded')", [tenant, Number(rig.id), `${from} 00:00:00`, `${to} 00:00:00`]);
    const loaded = (await api(sales, "POST", "/preview", PX300)).body;
    assert.ok(loaded.promise_date > free.promise_date, `${loaded.promise_date} should be later than ${free.promise_date}`);
    assert.equal(loaded.breakdown.promise.constraint.kind, "capacity");
    assert.match(loaded.promise_constraint, /machine time/);
    run(db, "DELETE FROM mes_resource_bookings WHERE notes = 'test: fully loaded'");
    const again = (await api(sales, "POST", "/preview", PX300)).body;
    assert.equal(again.promise_date, free.promise_date, "when the machine is free again the date comes back");
  });

  test("laying work into free machine time (the rough-cut)", () => {
    const days = ["2027-01-01", "2027-01-02", "2027-01-03", "2027-01-04"];
    const spare = new Map([[1, [60, 0, 120, 480]]]);
    assert.equal(layIn(spare, days, 1, 50, "2027-01-01"), "2027-01-01");
    assert.deepEqual(spare.get(1), [10, 0, 120, 480], "what was used is taken off");
    assert.equal(layIn(spare, days, 1, 100, "2027-01-01"), "2027-01-03", "10 minutes on the first day, none on the second, the rest on the third");
    assert.equal(layIn(spare, days, 1, 5000, "2027-01-01"), null, "more than the window holds");
    assert.equal(layIn(spare, days, 99, 5000, "2027-01-02"), "2027-01-02", "a centre without machines holds nothing up");
  });

  test("a quote over the limit needs the Sales head; approving creates exactly one customer order per line, and quote.won", async (t) => {
    await setConfig("sales.approval_limit", 100);
    t.after(() => setConfig("sales.approval_limit", 50000));
    const made = await api(sales, "POST", "/quotes", { customer: "Harbour Water Works", notes: "Deliver to gate 3", lines: [PX300, { model: "PX-100", options: { motor: "M75" }, quantity: 3 }] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const q = made.body;
    assert.match(q.number, /^Q-\d{5}$/);
    assert.equal(q.status, "Draft");
    assert.equal(q.lines.length, 2);
    assert.equal(q.needs_head_approval, true);
    assert.ok(q.total_price > 100 && q.margin_percent > 20);
    assert.ok(q.lines.every((l) => l.promise_date && l.unit_price > 0));
    // it goes out
    const sent = await api(sales, "POST", `/quotes/${q.number}/submit`);
    assert.equal(sent.body.status, "Sent", JSON.stringify(sent.body));
    // the salesperson cannot approve it; the Sales head can
    const refused = await api(sales, "POST", `/quotes/${q.number}/approve`, {});
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.details?.reason, "approval_required");
    assert.equal(queryOne(db, "SELECT count(*)::int AS n FROM ap_demand WHERE tenant_id = ? AND external_ref = ?", [tenant, q.number]).n, 0, "nothing was created");
    const approved = await api(head, "POST", `/quotes/${q.number}/approve`, { note: "Good customer" });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.status, "Approved");
    assert.equal(approved.body.orders.length, 2);
    // exactly one customer order per line, with the quote number as the external reference, due on the promised date
    const orders = queryAll(db, "SELECT d.*, i.item_number FROM ap_demand d JOIN pdm_items i ON i.id = d.item_id WHERE d.tenant_id = ? AND d.external_ref = ? ORDER BY d.line_ref", [tenant, q.number]);
    assert.equal(orders.length, 2);
    assert.deepEqual(orders.map((o) => [o.line_ref, o.item_number, Number(o.quantity), o.status, o.customer]), [["1", "PX-300", 2, "OPEN", "Harbour Water Works"], ["2", "PX-100", 3, "OPEN", "Harbour Water Works"]]);
    assert.deepEqual(orders.map((o) => o.due_date), q.lines.map((l) => l.promise_date));
    // the orders carry what the seller wrote on the quote, not text of the system (the quote and its line are in external_ref and line_ref)
    assert.deepEqual(orders.map((o) => o.notes), ["Deliver to gate 3", "Deliver to gate 3"]);
    // the customer's choices reach planning: each order names the bill variants chosen (here its motor), so the chosen parts are planned
    assert.deepEqual(orders.map((o) => o.variant.split("+").includes(o.line_ref === "1" ? "M110" : "M75")), [true, true], JSON.stringify(orders.map((o) => o.variant)));
    // approving again cannot make more
    const twice = await api(head, "POST", `/quotes/${q.number}/approve`, {});
    assert.equal(twice.status, 409);
    assert.equal(queryOne(db, "SELECT count(*)::int AS n FROM ap_demand WHERE tenant_id = ? AND external_ref = ?", [tenant, q.number]).n, 2);
    // the event for the outbox
    const events = queryAll(db, "SELECT payload_json FROM event_outbox WHERE event_type_code = 'QuoteWon' AND tenant_id = ?", [tenant]);
    assert.equal(events.length, 1);
    const payload = JSON.parse(events[0].payload_json);
    assert.equal(payload.event ?? payload.payload?.event, "quote.won");
    // and the order is open in planning, where a planner finds it
    const planning = await request(port, "GET", `/api/v1/advanced-planning/demand?customer=${encodeURIComponent("Harbour Water Works")}`, { token: await login("sample.planner") });
    assert.equal(planning.status, 200, JSON.stringify(planning.body));
    const row = planning.body.items.find((d) => d.external_ref === q.number && d.line_ref === "1");
    assert.ok(row, "the order is in the planner's list");
    assert.equal(row.status, "OPEN");
  });

  test("whoever made a quote does not approve it unless self-approval is switched on; the Sales head always may", async () => {
    const mine = (await api(sales, "POST", "/quotes", { customer: "Own Approval Co", lines: [{ model: "PX-100", options: {}, quantity: 1 }] })).body;
    assert.equal(mine.needs_head_approval, false, mine.approval_reason);
    assert.equal((await api(sales, "GET", `/quotes/${mine.number}`)).body.may_approve, false, "the maker is not offered Approve");
    assert.equal((await api(head, "GET", `/quotes/${mine.number}`)).body.may_approve, true, "the Sales head is");
    const refused = await api(sales, "POST", `/quotes/${mine.number}/approve`, {});
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.details?.reason, "self_approval");
    assert.match(refused.body.error, /self-approval/);
    assert.equal(queryOne(db, "SELECT count(*)::int AS n FROM ap_demand WHERE tenant_id = ? AND external_ref = ?", [tenant, mine.number]).n, 0, "nothing was created");
    assert.equal((await api(head, "POST", `/quotes/${mine.number}/approve`, {})).status, 200);
  });

  test("below the limit and the lowest margin the salesperson approves (self-approval on); a low margin needs the Sales head", async () => {
    run(db, "INSERT INTO config_values (key, scope, scope_id, value, updated_at) VALUES ('sales.self_approval', 'tenant', ?, 'true', now()) ON CONFLICT (key, scope, scope_id) DO UPDATE SET value = 'true'", [tenant]);
    const small = (await api(sales, "POST", "/quotes", { customer: "Small Farm", lines: [{ model: "PX-100", options: {}, quantity: 1 }] })).body;
    assert.equal(small.needs_head_approval, false, small.approval_reason);
    assert.equal((await api(sales, "GET", `/quotes/${small.number}`)).body.may_approve, true);
    const ok = await api(sales, "POST", `/quotes/${small.number}/approve`, {});
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.orders.length, 1);
    // a line priced below the lowest margin is a recorded reason, and needs the Sales head
    const cheap = (await api(sales, "POST", "/quotes", { customer: "Bargain Hunters", lines: [{ model: "PX-100", options: {}, quantity: 1, unit_price: 100 }] })).body;
    assert.equal(cheap.needs_head_approval, true);
    assert.match(cheap.approval_reason, /margin/);
    assert.equal((await api(sales, "POST", `/quotes/${cheap.number}/approve`, {})).status, 403);
    const rejected = await api(sales, "POST", `/quotes/${cheap.number}/reject`, { note: "No" });
    assert.equal(rejected.status, 403, "rejecting is the Sales head's too");
    const no = await api(head, "POST", `/quotes/${cheap.number}/reject`, { note: "Too cheap" });
    assert.equal(no.body.status, "Rejected");
    assert.equal((await api(head, "POST", `/quotes/${cheap.number}/approve`, {})).status, 409, "a rejected quote cannot be approved");
  });

  test("a rejected quote goes back to whoever made it: they are told why, change it and send it again, or mark it lost", async () => {
    const maker = queryOne(db, "SELECT id FROM users WHERE username = 'sample.sales'");
    const q = (await api(sales, "POST", "/quotes", { customer: "Sent Back Co", lines: [{ model: "PX-100", options: {}, quantity: 1, unit_price: 100 }] })).body;
    assert.equal((await api(sales, "POST", `/quotes/${q.number}/submit`)).status, 200);
    const no = await api(head, "POST", `/quotes/${q.number}/reject`, { note: "Price is below our margin, raise it" });
    assert.equal(no.status, 200, JSON.stringify(no.body));
    assert.equal(no.body.status, "Rejected");
    assert.equal(no.body.sent_back?.by, "sample.sales-head");
    assert.equal(no.body.sent_back?.to, "sample.sales");
    assert.equal(no.body.sent_back?.reason, "Price is below our margin, raise it");
    const note = queryOne(db, "SELECT subject, body, deep_link FROM notifications WHERE recipient_id = ? AND subject LIKE ? ORDER BY id DESC LIMIT 1", [maker.id, `%${q.number}%`]);
    assert.ok(note, "the maker is told");
    assert.match(note.subject, /sent back/i);
    assert.match(note.body, /raise it/);
    assert.equal(note.deep_link, `/quotes/${q.number}`);
    // the quote list says who rejected it, and why
    const listed = (await api(sales, "GET", `/quotes?status=REJECTED&q=${q.number}`)).body.items.find((x) => x.number === q.number);
    assert.equal(listed?.sent_back?.by, "sample.sales-head");
    assert.equal(listed?.sent_back?.reason, "Price is below our margin, raise it");
    assert.equal((await api(sales, "GET", "/quotes?status=DRAFT")).body.items.every((x) => x.sent_back == null), true);
    // "sent back to me": the rejected quotes the person asking made, and no one else's
    const mine = (await api(sales, "GET", "/quotes?sent_back_to=me")).body.items;
    assert.ok(mine.some((x) => x.number === q.number), JSON.stringify(mine.map((x) => x.number)));
    assert.ok(mine.every((x) => x.status === "Rejected" && x.sent_back?.to === "sample.sales"));
    assert.equal((await api(head, "GET", "/quotes?sent_back_to=me")).body.items.some((x) => x.number === q.number), false, "not the Sales head's");
    assert.equal((await api(head, "POST", `/quotes/${q.number}/approve`, {})).status, 409, "not approved until it is sent again");
    // the maker changes it and sends it again; the approver then decides afresh
    const fixed = await api(sales, "PATCH", `/quotes/${q.number}`, { lines: [{ model: "PX-100", options: {}, quantity: 1 }] });
    assert.equal(fixed.status, 200, JSON.stringify(fixed.body));
    const again = await api(sales, "POST", `/quotes/${q.number}/submit`);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.status, "Sent");
    assert.equal(again.body.sent_back, null);
    assert.equal((await api(head, "POST", `/quotes/${q.number}/approve`, {})).status, 200);
    // a rejected quote the customer will not take is marked lost
    const other = (await api(sales, "POST", "/quotes", { customer: "Sent Back Co", lines: [{ model: "PX-100", options: {}, quantity: 1 }] })).body;
    await api(head, "POST", `/quotes/${other.number}/reject`, { note: "Customer went elsewhere" });
    const lost = await api(sales, "POST", `/quotes/${other.number}/lost`, { note: "Customer went elsewhere" });
    assert.equal(lost.status, 200, JSON.stringify(lost.body));
    assert.equal(lost.body.status, "Lost");
  });

  test("a sent-back quote waits in My work and at the Sales office for its maker until it is sent again or lost", async () => {
    const at = (token, path) => request(port, "GET", path, { token });
    const q = (await api(sales, "POST", "/quotes", { customer: "Waiting Co", lines: [{ model: "PX-100", options: {}, quantity: 1 }] })).body;
    await api(sales, "POST", `/quotes/${q.number}/submit`);
    assert.equal((await api(head, "POST", `/quotes/${q.number}/reject`, { note: "Check the delivery date" })).status, 200);
    const mine = (r) => (r.body.items ?? []).filter((i) => i.source === "sales_quote_sent_back" && i.title.includes(q.number));
    // My work: one item for the maker, linking to the quote, with the reason; none for the Sales head
    const work = await at(sales, "/api/my-work?pageSize=100");
    assert.equal(work.status, 200, JSON.stringify(work.body));
    assert.equal(mine(work).length, 1, JSON.stringify(work.body.items?.map((i) => i.title)));
    assert.equal(mine(work)[0].link, `/quotes/${q.number}`);
    assert.match(mine(work)[0].description, /Check the delivery date/);
    assert.equal(work.body.sources.sales_quote_sent_back?.status, "ok");
    assert.equal(mine(await at(head, "/api/my-work?pageSize=100")).length, 0, "not the Sales head's work");
    // a quest at the Sales office, once (the unread message about the same quote is not a second quest)
    const quests = (await at(sales, "/api/quests")).body.items.filter((x) => x.thread_ref?.type === "sales_quote" && String(x.thread_ref.id) === String(q.id));
    assert.equal(quests.length, 1, JSON.stringify(quests.map((x) => x.key)));
    assert.equal(quests[0].place, "sales");
    assert.equal(quests[0].severity, "look");
    // the counts: the maker has one sent back to them; the Sales head (the approval right) sees every quote sent back and waiting, the maker no team count
    const counts = async (token) => (await api(token, "GET", "/quotes/sent-back/counts")).body;
    const waitingNow = queryOne(db, "SELECT count(*) AS n FROM sales_quotes WHERE tenant_id = ? AND status = 'REJECTED'", [tenant]).n;
    assert.deepEqual(await counts(sales), { to_me: Number(queryOne(db, "SELECT count(*) AS n FROM sales_quotes WHERE tenant_id = ? AND status = 'REJECTED' AND created_by = ?", [tenant, queryOne(db, "SELECT id FROM users WHERE username = 'sample.sales'").id]).n), waiting: null });
    const headCounts = await counts(head);
    assert.equal(headCounts.waiting, Number(waitingNow));
    assert.ok(headCounts.waiting >= 1);
    const headOffice = (await at(head, "/api/places")).body.places.find((p) => p.key === "sales");
    assert.equal(headOffice.sent_back_waiting, Number(waitingNow), "the Sales head's Sales office counts what waits");
    assert.equal(headOffice.sent_back, 0, "nothing is sent back to the Sales head");
    // the Sales office counts it and needs a look
    const office = (await at(sales, "/api/places")).body.places.find((p) => p.key === "sales");
    assert.ok(office.sent_back >= 1, JSON.stringify(office));
    assert.ok(office.quest_count >= 1);
    assert.notEqual(office.light, "ok");
    // sent again: gone from My work, the quests and the count, and the message about it is read
    await api(sales, "POST", `/quotes/${q.number}/submit`);
    assert.equal((await counts(head)).waiting, Number(waitingNow) - 1, "sent again: one fewer waits");
    assert.equal(mine(await at(sales, "/api/my-work?pageSize=100")).length, 0);
    assert.equal((await at(sales, "/api/quests")).body.items.filter((x) => x.thread_ref?.type === "sales_quote" && String(x.thread_ref.id) === String(q.id)).length, 0);
    const makerId = queryOne(db, "SELECT id FROM users WHERE username = 'sample.sales'").id;
    const unread = () => queryAll(db, "SELECT id FROM notifications WHERE recipient_id = ? AND object_type = 'sales_quote' AND object_id = ? AND read_at IS NULL", [makerId, String(q.id)]);
    assert.equal(unread().length, 0, "the sent-back message is read once the quote is sent again");
    // marked lost after a rejection: the message is read too
    const other = (await api(sales, "POST", "/quotes", { customer: "Waiting Co", lines: [{ model: "PX-100", options: {}, quantity: 1 }] })).body;
    await api(head, "POST", `/quotes/${other.number}/reject`, { note: "Too late" });
    assert.equal(queryAll(db, "SELECT id FROM notifications WHERE recipient_id = ? AND object_type = 'sales_quote' AND object_id = ? AND read_at IS NULL", [makerId, String(other.id)]).length, 1);
    await api(sales, "POST", `/quotes/${other.number}/lost`, { note: "Too late" });
    assert.equal(queryAll(db, "SELECT id FROM notifications WHERE recipient_id = ? AND object_type = 'sales_quote' AND object_id = ? AND read_at IS NULL", [makerId, String(other.id)]).length, 0);
  });

  test("the Sales head reminds the maker of a quote sent back; not too often, not by sales, and never once it is sent again", async () => {
    const makerId = queryOne(db, "SELECT id FROM users WHERE username = 'sample.sales'").id;
    const q = (await api(sales, "POST", "/quotes", { customer: "Remind Co", lines: [{ model: "PX-100", options: {}, quantity: 1 }] })).body;
    await api(sales, "POST", `/quotes/${q.number}/submit`);
    // nothing to remind about until it is sent back
    assert.equal((await api(head, "POST", `/quotes/${q.number}/remind`, {})).status, 409);
    await api(head, "POST", `/quotes/${q.number}/reject`, { note: "Check the seal" });
    assert.equal((await api(head, "GET", `/quotes/${q.number}`)).body.may_remind, true);
    assert.equal((await api(sales, "GET", `/quotes/${q.number}`)).body.may_remind, false);
    assert.equal((await api(sales, "POST", `/quotes/${q.number}/remind`, {})).status, 403, "reminding is the Sales head's");
    const sent = await api(head, "POST", `/quotes/${q.number}/remind`, { note: "The customer called again" });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.sent_back.reminded.count, 1);
    assert.equal(sent.body.sent_back.reminded.by, "sample.sales-head");
    assert.ok(Math.abs(new Date(sent.body.sent_back.reminded.at).getTime() - Date.now()) < 120000, `a time in UTC: ${sent.body.sent_back.reminded.at}`);
    assert.equal(sent.body.may_remind, false, "not again straight away");
    assert.ok(sent.body.remind_after, "says when it may be sent again");
    const note = queryOne(db, "SELECT subject, body, deep_link, priority FROM notifications WHERE recipient_id = ? AND object_type = 'sales_quote' AND object_id = ? AND subject LIKE 'Reminder%' ORDER BY id DESC LIMIT 1", [makerId, String(q.id)]);
    assert.ok(note, "the maker has the reminder");
    assert.match(note.subject, new RegExp(`Reminder: quote ${q.number} for Remind Co is waiting for your changes`));
    assert.match(note.body, /The customer called again/);
    assert.match(note.body, /Check the seal/);
    assert.equal(note.deep_link, `/quotes/${q.number}`);
    assert.equal(note.priority, "high");
    // too soon: refused, with when it may be sent again
    const again = await api(head, "POST", `/quotes/${q.number}/remind`, {});
    assert.equal(again.status, 429, JSON.stringify(again.body));
    assert.match(again.body.error, /again after/);
    // the gap is the customer's setting: with none, a second one goes
    assert.equal((await setConfig("sales.reminder_gap_hours", 0)).status, 200);
    const second = await api(head, "POST", `/quotes/${q.number}/remind`, {});
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(second.body.sent_back.reminded.count, 2);
    // My work says it was reminded; still one quest (reminders are messages about the same quote)
    const item = (await request(port, "GET", "/api/my-work?pageSize=100", { token: sales })).body.items.find((i) => i.source === "sales_quote_sent_back" && i.title.includes(q.number));
    assert.match(item.description, /reminded 2 times/i);
    assert.equal((await request(port, "GET", "/api/quests", { token: sales })).body.items.filter((x) => x.thread_ref?.type === "sales_quote" && String(x.thread_ref.id) === String(q.id)).length, 1);
    // sent again: the reminders are read, the count starts over, and there is nothing to remind about
    await api(sales, "POST", `/quotes/${q.number}/submit`);
    assert.equal(queryAll(db, "SELECT id FROM notifications WHERE recipient_id = ? AND object_type = 'sales_quote' AND object_id = ? AND read_at IS NULL", [makerId, String(q.id)]).length, 0);
    const resent = (await api(head, "GET", `/quotes/${q.number}`)).body;
    assert.equal(resent.sent_back, null);
    assert.equal(resent.may_remind, false);
    assert.equal(queryOne(db, "SELECT reminder_count FROM sales_quotes WHERE id = ?", [q.id]).reminder_count, 0);
    // a maker who has left cannot be reminded
    const gone = (await api(sales, "POST", "/quotes", { customer: "Remind Co", lines: [{ model: "PX-100", options: {}, quantity: 1 }] })).body;
    await api(head, "POST", `/quotes/${gone.number}/reject`, { note: "Check" });
    run(db, "UPDATE users SET status = 'inactive' WHERE id = ?", [makerId]);
    try {
      const away = await api(head, "POST", `/quotes/${gone.number}/remind`, {});
      assert.equal(away.status, 409, JSON.stringify(away.body));
      assert.match(away.body.error, /can no longer be reached/);
    } finally { run(db, "UPDATE users SET status = 'active' WHERE id = ?", [makerId]); }
    await setConfig("sales.reminder_gap_hours", 4);
  });

  test("sending a quote back after changes can carry a note to the Sales head, who is told and sees it with the reason it was rejected", async () => {
    const headId = queryOne(db, "SELECT id FROM users WHERE username = 'sample.sales-head'").id;
    const toHead = (quoteId) => queryAll(db, "SELECT id, subject, body, deep_link, read_at FROM notifications WHERE recipient_id = ? AND object_type = 'sales_quote' AND object_id = ? AND subject LIKE '%back with changes%' ORDER BY id", [headId, String(quoteId)]);
    const q = (await api(sales, "POST", "/quotes", { customer: "Resend Co", lines: [{ model: "PX-100", options: {}, quantity: 1 }] })).body;
    // a first send carries no note
    const first = await api(sales, "POST", `/quotes/${q.number}/submit`, { note: "Please be quick" });
    assert.equal(first.status, 422, JSON.stringify(first.body));
    assert.match(first.body.error, /only when sending it again/);
    assert.equal((await api(sales, "POST", `/quotes/${q.number}/submit`, {})).status, 200);
    await api(head, "POST", `/quotes/${q.number}/reject`, { note: "Check the seal" });
    const again = await api(sales, "POST", `/quotes/${q.number}/submit`, { note: "Customer confirmed the seal: no change" });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.status, "Sent");
    assert.deepEqual(
      { note: again.body.resent?.note, by: again.body.resent?.by, rejected_for: again.body.resent?.rejected_for, rejected_by: again.body.resent?.rejected_by },
      { note: "Customer confirmed the seal: no change", by: "sample.sales", rejected_for: "Check the seal", rejected_by: "sample.sales-head" });
    assert.ok(again.body.resent.at);
    assert.equal((await api(head, "GET", `/quotes/${q.number}`)).body.resent?.note, "Customer confirmed the seal: no change", "the Sales head sees it on the quote");
    const listed = (await api(head, "GET", `/quotes?q=${q.number}`)).body.items.find((x) => x.number === q.number);
    assert.equal(listed.resent?.note, "Customer confirmed the seal: no change", "and in the list");
    // the Sales head is told, with the note, linking to the quote
    const told = toHead(q.id);
    assert.equal(told.length, 1);
    assert.match(told[0].subject, new RegExp(`Quote ${q.number} for Resend Co is back with changes`));
    assert.match(told[0].body, /Customer confirmed the seal: no change/);
    assert.match(told[0].body, /Check the seal/);
    assert.equal(told[0].deep_link, `/quotes/${q.number}`);
    // deciding reads it
    assert.equal((await api(head, "POST", `/quotes/${q.number}/approve`, {})).status, 200);
    assert.ok(toHead(q.id).every((n) => n.read_at), "the Sales head's message is read once they decide");
    // without a note the Sales head is still told it is back; too long a note is refused
    const other = (await api(sales, "POST", "/quotes", { customer: "Resend Co", lines: [{ model: "PX-100", options: {}, quantity: 1 }] })).body;
    await api(head, "POST", `/quotes/${other.number}/reject`, { note: "Check the motor" });
    assert.equal((await api(sales, "POST", `/quotes/${other.number}/submit`, { note: "x".repeat(1001) })).status, 422);
    const plain = await api(sales, "POST", `/quotes/${other.number}/submit`, {});
    assert.equal(plain.status, 200, JSON.stringify(plain.body));
    assert.equal(plain.body.resent?.note, "");
    assert.equal(toHead(other.id).length, 1);
    assert.doesNotMatch(toHead(other.id)[0].body, /says:/);
    // rejected again: the new reason is what it waits on; the note of the earlier round stays with its round
    await api(head, "POST", `/quotes/${other.number}/reject`, { note: "Still the motor" });
    const rejectedAgain = (await api(sales, "GET", `/quotes/${other.number}`)).body;
    assert.equal(rejectedAgain.sent_back.reason, "Still the motor");
    assert.equal(rejectedAgain.resent, null, "a quote sent back shows no resend note");
  });

  test("a draft can be changed and listed; a lost quote needs a reason", async () => {
    const q = (await api(sales, "POST", "/quotes", { customer: "Listed Co", lines: [{ model: "PX-200", options: {}, quantity: 1 }] })).body;
    const patched = await api(sales, "PATCH", `/quotes/${q.number}`, { notes: "Call back on Monday", lines: [{ model: "PX-200", options: { motor: "M75" }, quantity: 4 }] });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    assert.equal(patched.body.lines[0].quantity, 4);
    const list = await api(sales, "GET", "/quotes?status=DRAFT&q=listed");
    assert.equal(list.body.items.length, 1);
    assert.equal((await api(sales, "POST", `/quotes/${q.number}/lost`, {})).status, 422);
    assert.equal((await api(sales, "POST", `/quotes/${q.number}/lost`, { note: "Went to a competitor" })).body.status, "Lost");
    assert.equal((await api(sales, "PATCH", `/quotes/${q.number}`, { notes: "x" })).status, 409, "a closed quote is not changed");
  });

  test("the quote prints as a PDF from the customer's template", async () => {
    const q = (await api(sales, "POST", "/quotes", { customer: "Printed Pumps Ltd", lines: [PX300] })).body;
    await setConfig("sales.quote_template", JSON.stringify({ title: "Offer of supply", intro: "Dear customer, here is our offer.", terms: ["Payment in 30 days."], footer: "Sample Pumps", show_promise: true }));
    const pdf = await api(sales, "GET", `/quotes/${q.number}/pdf`, undefined, true);
    assert.equal(pdf.status, 200);
    assert.match(pdf.type, /application\/pdf/);
    const text = pdf.body.toString("latin1");
    assert.ok(text.startsWith("%PDF-1.4") && text.trimEnd().endsWith("%%EOF"));
    for (const s of ["Offer of supply", q.number, "Printed Pumps Ltd", "PX-300", "Motor", "Stainless", "Payment in 30 days."]) assert.ok(text.includes(s), `the printout has ${s}`);
    assert.ok(wrap("a long line of words that must wrap inside a narrow column", 80, 10).length > 1);
  });

  test("only people with the permission build quotes; every route is protected", async () => {
    const plain = await login("sample.operator");
    for (const [m, p] of [["GET", "/quotes"], ["POST", "/quotes"], ["POST", "/configure"], ["GET", "/costs"]]) assert.equal((await api(plain, m, p, m === "POST" ? {} : undefined)).status, 403, `${m} ${p}`);
    assert.equal((await api(sales, "GET", "/costs")).status, 403, "costs are set up by the Sales head");
    assert.equal((await api(head, "GET", "/costs")).status, 200);
    assert.equal((await api(undefined, "GET", "/quotes")).status, 401);
  });
});
