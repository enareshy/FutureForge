// Tenant control plane: placement rule, cell client, provisioning/entitlements/usage against a real database with a
// scripted cell, and the HTTP API. The database is a throwaway helix_test_cp_* created on the test server.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { chooseCell, PlacementError } from "../../control-plane/placement.js";
import { createCellClient, CellError, loadCellCredentials } from "../../control-plane/cell-client.js";
import { createControlPlane } from "../../control-plane/service.js";
import { createControlPlaneApp } from "../../control-plane/app.js";
import { migrate } from "../../control-plane/db.js";

const cell = (patch) => ({ id: 1, code: "a", kind: "shared", status: "active", capacity_tenants: 10, tenants: 0, ...patch });

describe("placement", () => {
  test("shared: the active shared cell with the lowest load, never a full, draining or dedicated one", () => {
    const cells = [
      cell({ code: "a", tenants: 8 }),
      cell({ code: "b", tenants: 2 }),
      cell({ code: "c", tenants: 0, status: "draining" }),
      cell({ code: "d", tenants: 0, kind: "dedicated", capacity_tenants: 1 }),
      cell({ code: "e", tenants: 10 }),
    ];
    assert.equal(chooseCell(cells).code, "b");
  });
  test("dedicated: only an empty dedicated cell; an explicit cell must be allowed", () => {
    const cells = [cell({ code: "d1", kind: "dedicated", capacity_tenants: 1, tenants: 1 }), cell({ code: "d2", kind: "dedicated", capacity_tenants: 1 }), cell({ code: "s" })];
    assert.equal(chooseCell(cells, { kind: "dedicated" }).code, "d2");
    assert.throws(() => chooseCell(cells, { kind: "dedicated", cell: "d1" }), (e) => e.code === "cell_unavailable");
    assert.throws(() => chooseCell(cells, { kind: "shared", cell: "d2" }), PlacementError);
    assert.throws(() => chooseCell([], {}), (e) => e.code === "no_capacity");
    assert.throws(() => chooseCell(cells, { kind: "weird" }), (e) => e.code === "bad_kind");
  });
});

describe("cell client", () => {
  test("logs in once, re-logs in after a 401, and finds or creates the tenant", async () => {
    const calls = [];
    let logins = 0;
    let expire = true;
    const fetchImpl = async (url, init) => {
      const path = new URL(url).pathname + new URL(url).search;
      calls.push(`${init.method} ${path}`);
      const json = (status, body) => new Response(JSON.stringify(body), { status });
      if (path === "/api/auth/login") return json(200, { token: `t${++logins}` });
      if (expire && init.headers.authorization === "Bearer t1") {
        expire = false;
        return json(401, { error: "expired" });
      }
      if (path.startsWith("/api/tenants?q=")) return json(200, { items: [{ id: 7, code: "acme" }] });
      return json(404, { error: "no" });
    };
    const client = createCellClient({ cell: { code: "c1", api_url: "https://cell.example/" }, credentials: { username: "svc", password: "pw" }, fetchImpl });
    assert.equal((await client.ensureTenant({ code: "acme", name: "Acme" })).id, 7);
    assert.equal(logins, 2);
    await assert.rejects(client.removeModule(7, "bom"), (e) => e instanceof CellError && e.status === 404);
  });
  test("no credentials is a clear error, and credentials parse from JSON", async () => {
    const client = createCellClient({ cell: { code: "c1", api_url: "https://x.example" }, credentials: null, fetchImpl: async () => new Response("{}") });
    await assert.rejects(client.setTenantActive(1, true), /No credentials/);
    assert.deepEqual(loadCellCredentials({ CONTROL_PLANE_CELL_CREDENTIALS: '{"c1":{"username":"u","password":"p"}}' }).c1.username, "u");
    assert.throws(() => loadCellCredentials({ CONTROL_PLANE_CELL_CREDENTIALS: "{nope" }), /not valid JSON/);
  });
});

/** A scripted cell: remembers what it was told, can be switched off. */
function fakeCell() {
  const state = { down: false, tenants: new Map(), modules: new Map(), active: new Map(), removed: [], usage: { modules: { bom: { requests_read: 5, requests_write: 2, records: 40, records_day: "x" } } }, nextId: 100 };
  const guard = () => {
    if (state.down) throw new CellError("cell down");
  };
  return {
    state,
    client: {
      async ensureTenant({ code, name }) {
        guard();
        if (!state.tenants.has(code)) state.tenants.set(code, { id: state.nextId++, code, name });
        return state.tenants.get(code);
      },
      async setTenantActive(id, active) {
        guard();
        state.active.set(Number(id), active); // ids arrive as strings from the catalogue
      },
      async putModule(id, code, body) {
        guard();
        state.modules.set(`${id}:${code}`, body);
      },
      async removeModule(id, code) {
        guard();
        if (!state.modules.delete(`${id}:${code}`)) throw new CellError("gone", { status: 404 });
        state.removed.push(code);
      },
      async snapshotUsage() {
        guard();
      },
      async usage() {
        guard();
        return state.usage;
      },
    },
  };
}

describe("control plane", () => {
  let admin;
  let pool;
  let dbName;
  let service;
  let cells;
  let server;
  let base;
  const TOKEN = "t".repeat(40);

  before(async () => {
    dbName = `helix_test_cp_${randomBytes(4).toString("hex")}`;
    admin = new pg.Pool({ database: process.env.PGDATABASE || "postgres", max: 1 });
    await admin.query(`CREATE DATABASE ${dbName}`);
    pool = new pg.Pool({ database: dbName, max: 4 });
    await migrate(pool);
    await migrate(pool); // idempotent
    cells = { s1: fakeCell(), s2: fakeCell(), d1: fakeCell() };
    service = createControlPlane({ pool, cellClientFor: (c) => cells[c.code].client });
    const app = createControlPlaneApp({ service, env: { CONTROL_PLANE_ADMIN_TOKEN: TOKEN }, routeLimitPerMinute: 1000 });
    await new Promise((resolve) => (server = app.listen(0, "127.0.0.1", resolve)));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise((resolve) => server?.close(resolve));
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin?.end();
  });

  const call = async (method, path, body, token = TOKEN) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  test("the admin API needs the token; without a configured token it is closed", async () => {
    assert.equal((await call("GET", "/v1/admin/cells", undefined, null)).status, 401);
    assert.equal((await call("GET", "/v1/admin/cells", undefined, "wrong")).status, 401);
    const closed = createControlPlaneApp({ service, env: {} });
    const s = await new Promise((resolve) => {
      const srv = closed.listen(0, "127.0.0.1", () => resolve(srv));
    });
    const res = await fetch(`http://127.0.0.1:${s.address().port}/v1/admin/cells`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(res.status, 503);
    await new Promise((r) => s.close(r));
  });

  test("cells are validated and unique", async () => {
    assert.equal((await call("POST", "/v1/admin/cells", { code: "s1", kind: "shared", region: "ap-south-1", api_url: "https://s1.example", capacity_tenants: 2 })).status, 201);
    assert.equal((await call("POST", "/v1/admin/cells", { code: "s2", kind: "shared", region: "ap-south-1", api_url: "https://s2.example", capacity_tenants: 2 })).status, 201);
    assert.equal((await call("POST", "/v1/admin/cells", { code: "d1", kind: "dedicated", region: "ap-south-1", api_url: "https://d1.example" })).status, 201);
    assert.equal((await call("POST", "/v1/admin/cells", { code: "s1", kind: "shared", region: "x", api_url: "https://x.example" })).status, 409);
    assert.equal((await call("POST", "/v1/admin/cells", { code: "bad", kind: "shared", region: "x", api_url: "ftp://x" })).status, 400);
    assert.equal((await call("POST", "/v1/admin/cells", { code: "bad", kind: "shared", placement: "dedicated-account", region: "x", api_url: "https://x.example" })).status, 400);
    const list = (await call("GET", "/v1/admin/cells")).body.items;
    assert.deepEqual(list.map((c) => c.code), ["d1", "s1", "s2"]);
  });

  test("a new customer is placed, created in the cell and given its modules", async () => {
    const res = await call("POST", "/v1/admin/tenants", { slug: "acme", name: "Acme Ltd", modules: [{ module_code: "bom" }, { module_code: "mes", source: "trial", valid_to: "2027-01-31" }] });
    assert.equal(res.status, 201);
    assert.equal(res.body.status, "active");
    assert.equal(res.body.cell.code, "s1"); // both empty: tie goes to the lower code
    assert.deepEqual(res.body.entitlements.map((e) => [e.module_code, e.sync_state]), [["bom", "synced"], ["mes", "synced"]]);
    const remote = cells.s1.state.tenants.get("acme");
    assert.equal(remote.name, "Acme Ltd");
    assert.deepEqual(cells.s1.state.modules.get(`${remote.id}:mes`), { enabled: true, source: "trial", valid_from: null, valid_to: "2027-01-31" });
  });

  test("the next customer goes to the emptier cell; a full pool refuses; dedicated needs a dedicated cell", async () => {
    assert.equal((await call("POST", "/v1/admin/tenants", { slug: "beta", name: "Beta" })).body.cell.code, "s2");
    assert.equal((await call("POST", "/v1/admin/tenants", { slug: "gamma", name: "Gamma" })).body.cell.code, "s1");
    assert.equal((await call("POST", "/v1/admin/tenants", { slug: "delta", name: "Delta" })).body.cell.code, "s2");
    const full = await call("POST", "/v1/admin/tenants", { slug: "epsilon", name: "Epsilon" });
    assert.equal(full.status, 409);
    assert.equal(full.body.code, "no_capacity");
    const reg = await call("POST", "/v1/admin/tenants", { slug: "defence-co", name: "Defence Co", kind: "dedicated" });
    assert.equal(reg.body.cell.code, "d1");
    assert.equal((await call("POST", "/v1/admin/tenants", { slug: "second-ded", name: "Second" , kind: "dedicated" })).status, 409);
    assert.equal((await call("POST", "/v1/admin/tenants", { slug: "acme", name: "Again" })).status, 409);
    assert.equal((await call("POST", "/v1/admin/tenants", { slug: "X", name: "bad slug" })).status, 400);
  });

  test("a cell that is down leaves the customer 'failed' with the reason, and reconcile finishes it later", async () => {
    await call("PUT", "/v1/admin/cells/s1/status", { status: "draining" });
    await call("PUT", "/v1/admin/cells/s2/status", { status: "active" });
    await call("POST", "/v1/admin/cells", { code: "s3", kind: "shared", region: "ap-south-2", api_url: "https://s3.example", capacity_tenants: 5 });
    cells.s3 = fakeCell();
    cells.s3.state.down = true;
    const res = await call("POST", "/v1/admin/tenants", { slug: "late", name: "Late Ltd", modules: [{ module_code: "bom" }] });
    assert.equal(res.status, 201);
    assert.equal(res.body.cell.code, "s3");
    assert.equal(res.body.status, "failed");
    assert.match(res.body.last_error, /cell down/);
    assert.equal(res.body.entitlements[0].sync_state, "pending");
    assert.deepEqual((await call("GET", "/v1/route/late", undefined, null)).status, 503);

    cells.s3.state.down = false;
    const out = (await call("POST", "/v1/admin/reconcile")).body;
    assert.ok(out.provisioned >= 1);
    const after = (await call("GET", "/v1/admin/tenants/late")).body;
    assert.equal(after.status, "active");
    assert.equal(after.last_error, null);
    assert.equal(after.entitlements[0].sync_state, "synced");
    const events = (await call("GET", "/v1/admin/tenants/late/events")).body.items.map((e) => e.action);
    assert.ok(events.includes("tenant.provision_failed") && events.includes("tenant.provisioned"));
  });

  test("entitlement changes reach the cell; a failed push stays pending and is retried; removal deletes it there", async () => {
    const remoteId = cells.s1.state.tenants.get("acme").id;
    const disabled = await call("PUT", "/v1/admin/tenants/acme/modules/bom", { enabled: false });
    assert.equal(disabled.body.entitlements.find((e) => e.module_code === "bom").sync_state, "synced");
    assert.equal(cells.s1.state.modules.get(`${remoteId}:bom`).enabled, false);

    cells.s1.state.down = true;
    const queued = await call("PUT", "/v1/admin/tenants/acme/modules/plm", {});
    assert.equal(queued.body.entitlements.find((e) => e.module_code === "plm").sync_state, "failed");
    cells.s1.state.down = false;
    assert.ok((await call("POST", "/v1/admin/reconcile")).body.entitlements >= 1);
    assert.ok(cells.s1.state.modules.has(`${remoteId}:plm`));

    const removed = await call("DELETE", "/v1/admin/tenants/acme/modules/plm");
    assert.equal(removed.body.entitlements.some((e) => e.module_code === "plm"), false);
    assert.deepEqual(cells.s1.state.removed, ["plm"]);
    assert.equal((await call("DELETE", "/v1/admin/tenants/acme/modules/plm")).status, 404);
    assert.equal((await call("PUT", "/v1/admin/tenants/acme/modules/bom", { source: "gift" })).status, 400);
    assert.equal((await call("PUT", "/v1/admin/tenants/acme/modules/bom", { valid_from: "2027-02-01", valid_to: "2027-01-01" })).status, 400);
  });

  test("routing tells a browser where to go, and nothing else", async () => {
    const ok = await call("GET", "/v1/route/acme", undefined, null);
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, { cell: "s1", region: "ap-south-1", api_url: "https://s1.example" });
    assert.equal((await call("GET", "/v1/route/nobody", undefined, null)).status, 404);
  });

  test("suspend is applied in the cell first, blocks routing, and resume restores it", async () => {
    const remoteId = cells.s1.state.tenants.get("acme").id;
    assert.equal((await call("POST", "/v1/admin/tenants/acme/suspend")).body.status, "suspended");
    assert.equal(cells.s1.state.active.get(remoteId), false);
    assert.equal((await call("GET", "/v1/route/acme", undefined, null)).status, 403);
    cells.s1.state.down = true;
    assert.equal((await call("POST", "/v1/admin/tenants/acme/resume")).status, 502);
    assert.equal((await call("GET", "/v1/admin/tenants/acme")).body.status, "suspended"); // unchanged: the cell did not accept it
    cells.s1.state.down = false;
    assert.equal((await call("POST", "/v1/admin/tenants/acme/resume")).body.status, "active");
    assert.equal(cells.s1.state.active.get(remoteId), true);
  });

  test("usage is pulled from the cell and reported: counters summed over the period, gauges latest", async () => {
    const pulled = await call("POST", "/v1/admin/tenants/acme/usage/pull");
    assert.equal(pulled.body.stored, 6); // 3 metrics x 2 days (the *_day marker is not a metric)
    cells.s1.state.usage = { modules: { bom: { requests_read: 3, records: 55 } } };
    await call("POST", "/v1/admin/tenants/acme/usage/pull");
    const day = new Date().toISOString().slice(0, 10);
    const from = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
    const report = (await call("GET", `/v1/admin/tenants/acme/usage?from=${from}&to=${day}`)).body;
    assert.equal(report.modules.bom.requests_read, 3 + 3); // today's and yesterday's pull, each replaced by the second pull
    assert.equal(report.modules.bom.records, 55);
    assert.equal((await call("GET", "/v1/admin/tenants/acme/usage?from=junk")).status, 400);
  });

  describe("moving a customer to another cell", () => {
    const remote = (cell, slug) => cells[cell].state.tenants.get(slug)?.id;

    test("a full or unknown target is refused and the customer is not touched", async () => {
      const id = remote("s1", "acme");
      assert.equal((await call("POST", "/v1/admin/tenants/acme/move", { cell: "s2" })).status, 409); // s2 is full
      assert.equal((await call("POST", "/v1/admin/tenants/acme/move", { cell: "nowhere" })).status, 404);
      assert.equal((await call("POST", "/v1/admin/tenants/acme/move", { cell: "s1" })).status, 409); // already there
      assert.equal((await call("POST", "/v1/admin/tenants/acme/move", {})).status, 400);
      assert.equal((await call("GET", "/v1/admin/tenants/acme")).body.status, "active");
      assert.equal(cells.s1.state.active.get(id), true);
    });

    test("starting suspends the customer in its cell, says it is moving, and allows only one move at a time", async () => {
      const id = remote("s1", "acme");
      const started = await call("POST", "/v1/admin/tenants/acme/move", { cell: "s3", note: "to the Hyderabad pair" });
      assert.equal(started.status, 201, JSON.stringify(started.body));
      assert.deepEqual([started.body.move.from, started.body.move.to, started.body.move.state], ["s1", "s3", "started"]);
      assert.equal(started.body.tenant.status, "moving");
      assert.equal(cells.s1.state.active.get(id), false, "no writes in the old cell while the data moves");
      assert.equal((await call("GET", "/v1/route/acme", undefined, null)).status, 503);
      assert.equal((await call("POST", "/v1/admin/tenants/acme/move", { cell: "s3" })).status, 409);
      assert.equal((await call("GET", "/v1/admin/tenants/acme/moves")).body.items[0].state, "started");
    });

    test("completing needs the target cell to be ready, and to know the customer as the operator says", async () => {
      cells.s3.state.down = true;
      const down = await call("POST", "/v1/admin/tenants/acme/move/complete", {});
      assert.equal(down.status, 502);
      cells.s3.state.down = false;
      cells.s3.state.tenants.set("acme", { id: 555, code: "acme", name: "Acme Ltd" }); // restored from the backup
      assert.equal((await call("POST", "/v1/admin/tenants/acme/move/complete", { cell_tenant_id: 999 })).status, 502);
      assert.equal((await call("GET", "/v1/admin/tenants/acme")).body.status, "moving", "nothing changed by the refusals");
    });

    test("completing switches the customer to the target cell, resumes it there, pushes the entitlements and keeps the old copy suspended", async () => {
      const oldId = remote("s1", "acme");
      const done = await call("POST", "/v1/admin/tenants/acme/move/complete", { cell_tenant_id: 555 });
      assert.equal(done.status, 200, JSON.stringify(done.body));
      assert.equal(done.body.status, "active");
      assert.equal(done.body.cell.code, "s3");
      assert.equal(cells.s3.state.active.get(555), true);
      assert.ok(done.body.entitlements.length >= 1 && done.body.entitlements.every((e) => e.sync_state === "synced"));
      assert.ok([...cells.s3.state.modules.keys()].some((k) => k.startsWith("555:")), "entitlements were pushed to the new cell");
      assert.equal(cells.s1.state.active.get(oldId), false, "the old copy stays suspended until an operator removes it");
      const route = await call("GET", "/v1/route/acme", undefined, null);
      assert.equal(route.status, 200);
      assert.equal(route.body.api_url, "https://s3.example");
      const actions = (await call("GET", "/v1/admin/tenants/acme/events")).body.items.map((e) => e.action);
      assert.ok(actions.includes("tenant.move_started") && actions.includes("tenant.move_completed"));
      assert.equal((await call("GET", "/v1/admin/tenants/acme/moves")).body.items[0].state, "completed");
      assert.equal((await call("POST", "/v1/admin/tenants/acme/move/complete", {})).status, 409, "a move is completed once");
    });

    test("cancelling puts the customer back in its own cell", async () => {
      const id = remote("s2", "beta");
      assert.equal((await call("POST", "/v1/admin/tenants/beta/move", { cell: "s3" })).status, 201);
      assert.equal(cells.s2.state.active.get(id), false);
      const back = await call("POST", "/v1/admin/tenants/beta/move/cancel");
      assert.equal(back.status, 200, JSON.stringify(back.body));
      assert.equal(back.body.status, "active");
      assert.equal(back.body.cell.code, "s2");
      assert.equal(cells.s2.state.active.get(id), true);
      assert.equal((await call("GET", "/v1/route/beta", undefined, null)).status, 200);
      assert.equal((await call("POST", "/v1/admin/tenants/beta/move/cancel")).status, 409, "nothing left to cancel");
    });

    test("a customer whose old cell will not suspend it is not marked as moving", async () => {
      cells.s2.state.down = true;
      assert.equal((await call("POST", "/v1/admin/tenants/delta/move", { cell: "s3" })).status, 502);
      cells.s2.state.down = false;
      assert.equal((await call("GET", "/v1/admin/tenants/delta")).body.status, "active");
    });
  });
});
