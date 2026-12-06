process.env.FILE_STORAGE_PROVIDER = "memory";
// Real vendors come from their own addresses; here they share one, so the per-address request cap is raised for the run.
process.env.HELIX_API_RATE_PER_IP_PER_MINUTE ||= "100000";

// Concurrent load on the supplier portal (docs/PROCUREMENT_REMAINING_ROUND.md). Many vendors sign in and bid on one request for quotation at the same moment, each reading its
// own orders and invoices as well. Opt-in: PROC_LOAD=1 (PROC_LOAD_VENDORS sets how many, default 40; PROC_LOAD_BUDGET_MS the slowest allowed call, default 8000).
// Passing means: no call failed, every vendor's bid is stored once with its own figures, no vendor saw another's bid, and no call was slower than the budget.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryOne, run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";

const ON = process.env.PROC_LOAD === "1";
const VENDORS = Number(process.env.PROC_LOAD_VENDORS || 40);
const BUDGET_MS = Number(process.env.PROC_LOAD_BUDGET_MS || 8000);
const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.procurement.overview": ["read"], "iam.procurement.admin": ALL, "iam.procurement.vendors": ALL, "iam.procurement.vendor-portal": ALL, "iam.procurement.sourcing": ALL, "iam.procurement.orders": ALL, "iam.procurement.invoices": ALL, "iam.mes-core.overview": ["read"], "iam.pdm.items": ["read"] };
const STRONG = "correct-horse-battery";

describe("Procurement portal under concurrent load", { skip: !ON }, () => {
  let h; let rfq; const tokens = []; const timings = [];
  const api = (method, path, body) => h.api("designer", method, `/api/v1/procurement${path}`, body);
  const portal = async (name, token, method, path, body) => {
    const t0 = performance.now();
    const res = await h.raw(method, `/api/v1/portal${path}`, body ?? null, token ? { "X-Portal-Token": token } : {});
    timings.push([name, Math.round(performance.now() - t0), res.status]);
    return res;
  };

  before(async () => {
    h = await startAccessHarness({ prefix: "procld", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    // Real vendors come from their own addresses; here they share one, so the per-address attempt limit is raised for the run.
    run(h.db, "INSERT INTO platform_settings (key, value) VALUES ('auth.rate_limit_max', '100000') ON CONFLICT (key) DO UPDATE SET value = excluded.value");
    run(h.db, `INSERT INTO mes_vendors (tenant_id, organization_id, code, name, status) SELECT ?, ?, 'LD-' || lpad(g::text, 3, '0'), 'Load vendor ' || g, 'QUALIFIED' FROM generate_series(1, ?) g`, [h.tenant, h.DESIGN, VENDORS]);
    for (const n of ["LD-A", "LD-B"]) run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, n, n]);
    const made = await api("POST", "/sourcing", { title: "Load", scope: "Load test", lines: [{ item: "LD-A", quantity: 100 }, { item: "LD-B", quantity: 50 }] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    rfq = made.body.number;
    for (let i = 1; i <= VENDORS; i += 1) assert.equal((await api("POST", `/sourcing/${rfq}/bidders`, { vendor: `LD-${String(i).padStart(3, "0")}` })).status, 201);
    assert.equal((await api("PATCH", `/sourcing/${rfq}`, { bids_due: "2999-12-31T10:00:00Z" })).status, 200);
    assert.equal((await api("POST", `/sourcing/${rfq}/issue`)).status, 200);
    for (let i = 1; i <= VENDORS; i += 1) {
      const code = `LD-${String(i).padStart(3, "0")}`;
      const inv = await api("POST", `/portal/vendors/${code}/users`, { email: `u${i}@load.example`, display_name: `User ${i}` });
      assert.equal(inv.status, 201);
      const sign = await h.raw("POST", "/api/v1/portal/accept", { token: inv.body.invite_token, password: STRONG });
      assert.equal(sign.status, 201);
    }
  });
  after(() => {
    const by = new Map();
    for (const [name, ms] of timings) by.set(name, [...(by.get(name) || []), ms]);
    const p = (xs, q) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * q))];
    console.log(`\nPortal load, ${VENDORS} vendors at once (ms):\n` + [...by].map(([n, xs]) => `  ${n.padEnd(14)} n=${String(xs.length).padStart(3)}  median ${String(p(xs, 0.5)).padStart(5)}  p95 ${String(p(xs, 0.95)).padStart(5)}  max ${String(Math.max(...xs)).padStart(5)}`).join("\n"));
    h?.close();
  });

  test("every vendor signs in, reads and bids at the same moment", async () => {
    const results = await Promise.all(Array.from({ length: VENDORS }, async (_, k) => {
      const i = k + 1;
      const login = await portal("sign in", null, "POST", "/login", { email: `u${i}@load.example`, password: STRONG });
      assert.equal(login.status, 200, `login ${i}: ${JSON.stringify(login.body)}`);
      const token = login.body.token;
      assert.equal((await portal("list rfqs", token, "GET", "/rfqs")).status, 200);
      const view = await portal("open rfq", token, "GET", `/rfqs/${rfq}`);
      assert.equal(view.status, 200);
      assert.equal(view.body.my_bid, null, "no bid yet");
      const bid = await portal("bid", token, "POST", `/rfqs/${rfq}/bid`, { currency: "INR", lead_time_days: 10 + i, lines: [{ item: "LD-A", unit_price: 10 + i }, { item: "LD-B", unit_price: 20 }] });
      assert.equal(bid.status, 201, `bid ${i}: ${JSON.stringify(bid.body)}`);
      const again = await portal("open rfq", token, "GET", `/rfqs/${rfq}`);
      assert.equal(again.status, 200, `reopen ${i}: ${JSON.stringify(again.body).slice(0, 300)}`);
      assert.equal(again.body.my_bid?.total, (10 + i) * 100 + 20 * 50, `vendor ${i} sees its own figures`);
      for (const path of ["/orders", "/invoices"]) assert.equal((await portal(`list ${path.slice(1)}`, token, "GET", path)).status, 200);
      tokens.push(token);
      return i;
    }));
    assert.equal(results.length, VENDORS);
    assert.equal(queryOne(h.db, "SELECT COUNT(*) AS c FROM mes_sourcing_bids b JOIN mes_sourcing_events e ON e.id = b.event_id WHERE e.tenant_id = ? AND e.number = ?", [h.tenant, rfq]).c, VENDORS, "one bid per vendor");
    const slow = timings.filter(([, ms]) => ms > BUDGET_MS);
    assert.deepEqual(slow, [], `calls slower than ${BUDGET_MS} ms`);
    assert.ok(timings.every(([, , status]) => status < 400), "no call failed");
  });

  test("a vendor revising its bid while others bid does not disturb them", async () => {
    await Promise.all(tokens.map((token, k) => portal("revise bid", token, "POST", `/rfqs/${rfq}/bid`, { currency: "INR", lead_time_days: 5, lines: [{ item: "LD-A", unit_price: 9 }, { item: "LD-B", unit_price: 19 }] }).then((r) => assert.equal(r.status, 201, `revise ${k}`))));
    assert.equal(queryOne(h.db, "SELECT COUNT(*) AS c FROM mes_sourcing_bids b JOIN mes_sourcing_events e ON e.id = b.event_id WHERE e.tenant_id = ? AND e.number = ? AND b.total = ?", [h.tenant, rfq, 9 * 100 + 19 * 50]).c, VENDORS);
  });
});
