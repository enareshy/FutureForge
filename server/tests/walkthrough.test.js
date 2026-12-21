// D12: the walkthrough runs end to end. Scenes 1 to 6 of docs/WALKTHROUGH_SCRIPT.md, through the same interfaces the screens use, on the sample company as the reset leaves it
// (the seed, then the living-factory loader): a quote is built and sent, approved by the sales head, a plan preview is committed by the planning head, a supplier's late
// date raises its live alert with a fix, a bad pallet is rejected at the dock, and the operator has a job to start. Nothing is fixed by hand in the database between scenes.
// Uses the sample company. REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { migrate, openTestDatabase, queryOne } from "../db.js";
import { queryOneAsync } from "../db-async.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { seedSampleCompany } from "../../scripts/sample/seed-sample-company.ts";

const PASSWORD = "Sample!Pass42";
const ADMIN = { adminUser: "admin", adminPassword: "HelixAdmin!42" };
const LIVE = fileURLToPath(new URL("../../scripts/sample/living-factory.ts", import.meta.url));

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



const until = async (check, ms = 60000, step = 100) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, step));
  }
};



describe("the walkthrough, scenes 1 to 7", { timeout: 1500000 }, () => {
  let db, server, port, tenant, tokens;
  const login = async (username) => (await request(port, "POST", "/api/auth/login", { body: { username, password: PASSWORD } })).body.token;
  const call = (who, method, path, body) => request(port, method, path, { token: tokens[who], body });
  const scene = {};

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    const sample = await seedSampleCompany(db, { password: PASSWORD, ...ADMIN });
    tenant = sample.tenant_id;
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    tokens = {};
    for (const u of ["sales", "sales-head", "planner", "planning-head", "receiving", "operator", "executive", "admin"]) tokens[u] = await login(`sample.${u}`);
    // the second half of the reset: the living-factory loader through this server's own interface
    const code = await new Promise((resolve) => {
      const child = spawn(process.execPath, [LIVE, "--base", `http://127.0.0.1:${port}`], { env: { ...process.env, SAMPLE_USER: "sample.admin", SAMPLE_PASSWORD: PASSWORD }, windowsHide: true });
      let out = "";
      child.stdout.on("data", (b) => { out += b; });
      child.stderr.on("data", (b) => { out += b; });
      child.on("exit", (c) => resolve(c === 0 ? 0 : out.slice(-800)));
    });
    assert.equal(code, 0, `the living-factory loader: ${code}`);
  });
  after(async () => {
    server?.closeAllConnections?.();
    server?.close();
    await db.close();
    // the app starts its own timers (watchers, the living factory); do not let them hold the test process open
    setTimeout(() => process.exit(process.exitCode ?? 0), 3000).unref();
  });

  test("scene 1: a customer's enquiry becomes a quote that is built and sent", async () => {
    const enquiry = await call("admin", "POST", "/api/v1/advanced-planning/test-events/new-enquiry", { customer: "Walkthrough Co" });
    assert.equal(enquiry.status, 200, JSON.stringify(enquiry.body));
    const list = (await call("sales", "GET", "/api/v1/sales/quotes?status=DRAFT")).body;
    assert.ok(list.items.some((q) => q.number === enquiry.body.quote), "the enquiry is a draft in the sales person's list");
    const mine = await call("sales", "POST", "/api/v1/sales/quotes", { customer: "Walkthrough Pumps", lines: [{ model: "PX-300", options: { motor: "M75" }, quantity: 3 }] });
    assert.equal(mine.status, 201, JSON.stringify(mine.body));
    assert.ok(mine.body.total_price > 0 && mine.body.lines[0].promise_date, "a price and a date that comes from the plan");
    const sent = await call("sales", "POST", `/api/v1/sales/quotes/${mine.body.number}/submit`, {});
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    scene.quote = sent.body;
  });

  test("scene 2: the quote is approved and one customer order is made for planning", async () => {
    const approved = await call(scene.quote.status === "PENDING_APPROVAL" ? "sales-head" : "sales-head", "POST", `/api/v1/sales/quotes/${scene.quote.number}/approve`, {});
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(String(approved.body.status).toUpperCase(), "APPROVED");
    const orders = await queryOneAsync(db, "SELECT count(*) AS n FROM ap_demand WHERE tenant_id = ? AND external_ref = ?", [tenant, scene.quote.number]);
    assert.equal(Number(orders.n), 1, "approving makes exactly one customer order per line");
  });

  test("scene 3: a plan preview is built by the planner and committed by the planning head", async () => {
    const made = await call("planner", "POST", "/api/v1/advanced-planning/plan-previews", { name: "Walkthrough plan" });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    await until(async () => (await call("planner", "GET", `/api/v1/advanced-planning/plan-previews/${made.body.id}`)).body.build_state === "ready");
    assert.equal((await call("planner", "POST", `/api/v1/advanced-planning/plan-previews/${made.body.id}/commit`, { reason: "x" })).status, 403, "a planner cannot commit");
    const done = await call("planning-head", "POST", `/api/v1/advanced-planning/plan-previews/${made.body.id}/commit`, { reason: "Walkthrough" });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.preview.status, "Committed");
    await until(() => queryOne(db, "SELECT 1 AS x FROM plan_watch_state WHERE tenant_id = ?", [tenant]));
  });

  test("scene 4: a supplier confirming late raises a live alert with a fix, and the control tower names the cause", async () => {
    const late = await call("admin", "POST", "/api/v1/advanced-planning/test-events/supplier-late", {});
    assert.equal(late.status, 200, JSON.stringify(late.body));
    const alert = await until(async () => { const r = (await call("planner", "GET", "/api/v1/advanced-planning/alerts?status=open")).body; return (r.items ?? r)[0] ?? null; });
    assert.match(alert.title, /late/i);
    const withFix = await until(async () => { const r = (await call("planner", "GET", "/api/v1/advanced-planning/alerts?status=open")).body; return (r.items ?? r).find((a) => a.fix_preview_id) ?? null; }, 90000);
    assert.ok(withFix.fix_preview_id, "a fix preview was made at once");
    const tower = (await call("executive", "GET", "/api/v1/advanced-planning/control-tower")).body;
    assert.ok(tower.headline.open_alerts.value >= 1, "the managing director's page counts the alert");
    const order = tower.late_orders.items.find((o) => o.causes.some((c) => c.text.includes(late.body.order)));
    assert.ok(order, `a late order names supplier order ${late.body.order}`);
  });

  test("scene 5: a truck arrives with a bad pallet and receiving rejects it", async () => {
    const pallet = await call("admin", "POST", "/api/v1/advanced-planning/test-events/bad-pallet", {});
    assert.equal(pallet.status, 200, JSON.stringify(pallet.body));
    const dock = (await call("receiving", "GET", "/api/v1/procurement/dock")).body;
    assert.ok(dock.items.some((d) => d.order === pallet.body.order), "the order is on the dock list");
    const rejected = await call("receiving", "POST", `/api/v1/procurement/inspections/${pallet.body.inspection_id}/lot-decision`, { decision: "REJECT", reason: "pallet damaged" });
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    assert.equal(rejected.body.status, "REJECTED");
    // D13: both really happen for the receiving person (before, the persona could decide the lot but the return and the non-conformance were refused)
    assert.deepEqual(rejected.body.decision_warnings ?? [], [], "nothing was refused");
    assert.ok(rejected.body.return, `the supplier gets a return: ${rejected.body.return_note ?? ""}`);
    assert.ok(rejected.body.quality_issue_ref, `quality gets a non-conformance: ${rejected.body.nc_error ?? ""}`);
  });

  test("scene 6: the operator has a job waiting and can open it", async () => {
    // the loader links the roster person Anita to the operator's own sign-in (D13: before, this scene needed that fixed by hand in the database)
    const anita = await queryOneAsync(db, "SELECT u.username FROM mes_resources r JOIN users u ON u.id = r.user_id WHERE r.tenant_id = ? AND r.code = 'OP-ANITA'", [tenant]);
    assert.equal(anita?.username, "sample.operator");
    const mine = (await call("operator", "GET", "/api/v1/mes-core/my-work")).body;
    assert.ok(mine.items.length >= 1, "a job is booked on the operator's machine without any fix by hand");
    // the loader has started the first job on its machine (a second start there is refused, by design), so the screen shows what the operator may open
    const job = mine.items[0];
    const open = await call("operator", "GET", `/api/v1/mes-core/work-orders/${job.work_order}/operations/${job.operation}/executions`);
    assert.equal(open.status, 200, JSON.stringify(open.body));
    const missions = (await call("operator", "GET", "/api/personas/missions")).body;
    const jobs = missions.items.find((m) => m.key === "my_jobs");
    assert.ok(jobs && jobs.remaining >= 0, "the operator's mission is the job list");
  });

  // D13: scene 7 is drawn in 3D, but what Edit does underneath is plain: it opens a draft of the published layout, and the sample panel sees it until it is thrown away
  test("scene 7: the layout editor opens a draft of the published layout; the panel sees it, and throwing it away brings the layouts back", async () => {
    const site = (await call("admin", "GET", "/api/v1/mes-core/layouts/sites")).body.items.find((x) => x.published);
    assert.ok(site, "the seed published the factory's layout");
    const published = (await call("admin", "GET", `/api/v1/mes-core/layouts/site/${site.id}/published`)).body.layout;
    const draft = await call("admin", "POST", `/api/v1/mes-core/layouts/site/${site.id}/draft`, {});
    assert.equal(draft.status, 200, JSON.stringify(draft.body).slice(0, 300));
    assert.equal(draft.body.objects.length, published.objects.length, "the draft starts as the published layout");
    assert.equal(draft.body.issues.filter((x) => x.blocking ?? x.severity === "error").length, 0, "nothing clashes in the seed's layout");
    const panel = (await call("admin", "GET", "/api/v1/advanced-planning/sample-panel")).body;
    assert.ok(panel.differences.some((d) => d.key === "layouts"), "the panel says a draft exists");
    assert.equal((await call("admin", "DELETE", `/api/v1/mes-core/layouts/${draft.body.id}`)).status, 200);
    const again = (await call("admin", "GET", "/api/v1/advanced-planning/sample-panel")).body;
    assert.ok(!again.differences.some((d) => d.key === "layouts"), "back to the published layout only");
  });
});
