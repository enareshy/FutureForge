import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { migrate, openTestDatabase, run, queryOne } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { inTenant, selectTenant, currentTenantId } from "./tenant-session.js";
import { invalidateCapabilities } from "../services/deployment/cache.js";
import { ENFORCED_MODULE_FEATURES } from "../services/deployment/constants.js";

// Edition entitlement is enforced by the API itself for PDM, BOM and Change
// Management. The edition is a property of the deployment (one profile row), so
// these tests drive it through the deployment feature ledger - the single source
// of truth - and check every route behind the three routers.

const MODULES = [
  { feature: "pdm", prefixes: ["/api/pdm", "/api/v1/pdm"], read: "/api/v1/pdm/metrics", write: ["POST", "/api/v1/pdm/items"] },
  { feature: "bom", prefixes: ["/api/bom", "/api/v1/bom"], read: "/api/v1/bom/metrics", write: ["POST", "/api/v1/bom/boms"] },
  { feature: "change_management", prefixes: ["/api/change", "/api/v1/change"], read: "/api/v1/change/requests", write: ["POST", "/api/v1/change/requests"] },
];

function listen(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

function request(port, method, path, { token, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          "Content-Type": "application/json",
          ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...headers,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          let parsed = data;
          try {
            parsed = data ? JSON.parse(data) : null;
          } catch {
            parsed = data;
          }
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const notEntitled = (res, feature) =>
  res.status === 403 && res.body?.details?.reason === "feature_not_entitled" && res.body?.details?.feature === feature;

describe("edition entitlement enforcement (PDM, BOM, Change Management)", () => {
  let db;
  let app;
  let server;
  let port;
  const extraServers = [];
  let admin;
  let entitledUser; // valid IAM on all three modules, not a platform administrator
  let plainUser; // no IAM on these modules
  let otherTenantUser; // valid IAM, different tenant
  let helix;
  let other;
  let n = 0;

  // Each app instance has its own API rate limiter (300/min). Everything below talks to
  // the one test database, but through a fresh instance whenever one has served ~200
  // requests, so the limiter never gets in the way of what is being tested.
  function rotating({ fresh = false } = {}) {
    // `fresh` starts on a new instance, so a sweep never shares the main instance's budget.
    let current = fresh ? { port, count: Infinity } : { port, count: 0 };
    return async (method, path, { token, body, headers } = {}) => {
      if (current.count >= 200) {
        const started = await listen(createApp(db));
        extraServers.push(started.server);
        current = { port: started.port, count: 0 };
      }
      current.count += 1;
      return request(current.port, method, path, { token, body, headers });
    };
  }
  let send;
  const call = (method, path, token, body, headers) => send(method, path, { token, body, headers });
  const uid = (p) => `${p}-${Date.now().toString(36)}-${(n += 1)}`;
  const setFeature = async (code, enabled) => {
    const res = await call("PUT", `/api/deployment/features/${code}`, admin, { enabled });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  };
  const setAll = async (enabled) => {
    for (const m of MODULES) await setFeature(m.feature, enabled);
  };

  async function makeUser(tenantId) {
    const name = uid("usr");
    // Set-up inside another customer selects it on the admin's session first: a request cannot name its own customer.
    const org = await inTenant(call, admin, tenantId, () =>
      call("POST", "/api/organizations", admin, { code: uid("o"), name: "Org", kind: "company", parent_id: tenantId })
    );
    const res = await inTenant(call, admin, tenantId, () =>
      call("POST", "/api/users", admin, {
        username: name,
        email: `${name}@example.test`,
        employee_id: name,
        display_name: name,
        password: "Sturdy-Pass-123!",
        organization_id: org.body.id,
      })
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return { ...res.body, password: "Sturdy-Pass-123!" };
  }

  async function grantModules(user) {
    const role = await call("POST", "/api/roles", admin, { code: uid("role"), name: "Engineering modules" });
    assert.equal(role.status, 201, JSON.stringify(role.body));
    for (const resource of ["iam.pdm", "iam.bom", "iam.change"]) {
      for (const action of ["read", "create", "update", "delete"]) {
        const found = await call("GET", `/api/permissions?q=${encodeURIComponent(resource)}&action=${action}&pageSize=100`, admin);
        const permission = found.body.items.find((p) => p.resource_code === resource && p.action === action);
        assert.ok(permission, `${resource}:${action} exists`);
        const g = await call("POST", `/api/roles/${role.body.id}/permissions`, admin, { permission_id: permission.id });
        assert.equal(g.status, 201, JSON.stringify(g.body));
      }
    }
    const a = await call("POST", `/api/roles/${role.body.id}/users`, admin, { userId: user.id, organizationId: 0 });
    assert.equal(a.status, 200, JSON.stringify(a.body));
    const login = await call("POST", "/api/auth/login", null, { username: user.username, password: user.password });
    assert.equal(login.status, 200);
    return login.body.token;
  }

  // Each app instance has its own API rate limiter (300/min), so a full-route sweep
  // is spread over fresh instances that share the one test database.
  function sweeper() {
    const sendOn = rotating({ fresh: true });
    return (method, path, token) => sendOn(method, path, { token });
  }

  // The router mounted at exactly this prefix (not the generic /api/v1 mount that every
  // /api/v1/... path also passes through).
  function moduleRouterLayer(prefix) {
    const generic = prefix.replace(/[^/]+$/, "no-such-module") + "/x";
    return app._router.stack.find(
      (l) => l.handle.stack && l.regexp.test(`${prefix}/x`) && !l.regexp.test(generic) && l.handle.stack.some((s) => s.route)
    );
  }

  function routesOf(prefix) {
    const layer = moduleRouterLayer(prefix);
    assert.ok(layer, `router mounted at ${prefix}`);
    const found = [];
    for (const s of layer.handle.stack) {
      if (!s.route) continue;
      for (const method of Object.keys(s.route.methods)) {
        if (method === "_all") continue;
        const path = (prefix + (s.route.path === "/" ? "" : s.route.path)).replace(/:[A-Za-z0-9_]+/g, "1");
        found.push({ method: method.toUpperCase(), path });
      }
    }
    return found;
  }

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    app = createApp(db);
    const started = await listen(app);
    server = started.server;
    port = started.port;
    send = rotating();
    admin = (await call("POST", "/api/auth/login", null, { username: "admin", password: "HelixAdmin!42" })).body.token;
    plainUser = (await call("POST", "/api/auth/login", null, { username: "j.patel", password: "HelixUser!42" })).body.token;
    const tenants = await call("GET", "/api/tenants", admin);
    helix = tenants.body.items.find((t) => t.code === "helix");
    const created = await call("POST", "/api/tenants", admin, { code: "ent-other", name: "Entitlement Other Co" });
    assert.equal(created.status, 201);
    other = created.body;
    entitledUser = await grantModules(await makeUser(helix.id));
    otherTenantUser = await grantModules(await makeUser(other.id));
    await setAll(true);
  });

  after(() => {
    server?.close();
    for (const s of extraServers) s.close();
  });

  describe("structure: nothing can be reached around the gate", () => {
    test("the enforced list and the mounts agree", () => {
      // The three core modules are covered in detail below; modules added by scripts/new-module.js are enforced the
      // same way and are covered by their own contract test, so here they only need a strict gate on a mount.
      const core = MODULES.map((m) => m.feature);
      for (const feature of core) assert.ok(ENFORCED_MODULE_FEATURES.includes(feature), `${feature} is enforced`);
      const gated = new Set();
      for (const layer of app._router.stack) {
        if (layer.handle?.entitlementGate && layer.handle.strictEntitlement) gated.add(layer.handle.entitlementGate);
      }
      for (const feature of ENFORCED_MODULE_FEATURES) assert.ok(gated.has(feature), `${feature} is enforced but no mount is gated by it`);
    });

    test("every mount of the three routers is authenticated, then entitlement-gated (strictly), then the router", () => {
      for (const { feature, prefixes } of MODULES) {
        for (const prefix of prefixes) {
          const layers = app._router.stack.filter((l) => l.regexp.test(`${prefix}/x`) && l.regexp.source.includes(prefix.slice(1).split("/").join("\\/")));
          const routerIndex = layers.findIndex((l) => l.handle.stack && l.handle.stack.some((s) => s.route));
          assert.ok(routerIndex >= 2, `${prefix}: router preceded by two layers`);
          const gate = layers[routerIndex - 1].handle;
          assert.equal(gate.entitlementGate, feature, `${prefix} gate feature`);
          assert.equal(gate.strictEntitlement, true, `${prefix} gate is strict`);
          assert.equal(typeof layers[routerIndex - 2].handle, "function", `${prefix} authentication layer`);
        }
      }
    });

    test("each router object is mounted only behind its gate (no second, ungated path to the same routes)", () => {
      const byPrefix = Object.fromEntries(MODULES.flatMap((m) => m.prefixes.map((p) => [p, routesOf(p).length])));
      assert.ok(byPrefix["/api/v1/pdm"] > 100 && byPrefix["/api/v1/bom"] > 80 && byPrefix["/api/v1/change"] > 30, JSON.stringify(byPrefix));
      assert.equal(byPrefix["/api/pdm"], byPrefix["/api/v1/pdm"]);

      const owned = new Set();
      for (const { prefixes } of MODULES) {
        for (const prefix of prefixes) {
          const layer = moduleRouterLayer(prefix);
          for (const s of layer.handle.stack) if (s.route) owned.add(s.route);
        }
      }
      for (const layer of app._router.stack) {
        if (!layer.handle.stack) continue;
        const isOwner = MODULES.some((m) => m.prefixes.some((p) => moduleRouterLayer(p) === layer));
        if (isOwner) continue;
        for (const s of layer.handle.stack) assert.ok(!owned.has(s.route), `route ${s.route?.path} also reachable at ${layer.regexp}`);
      }
    });
  });

  describe("authorization semantics", () => {
    test("entitled edition + valid IAM permission -> allowed, on both path families", async () => {
      for (const m of MODULES) {
        for (const prefix of m.prefixes) {
          const path = m.read.replace(/^\/api(\/v1)?\/[a-z]+/, prefix);
          const res = await call("GET", path, entitledUser);
          assert.equal(res.status, 200, `${path} -> ${res.status} ${JSON.stringify(res.body)?.slice(0, 120)}`);
        }
      }
    });

    test("valid IAM permission does not override a missing entitlement - for any role, on every kind of request", async () => {
      for (const m of MODULES) {
        await setFeature(m.feature, false);
        try {
          for (const token of [entitledUser, admin]) {
            for (const prefix of m.prefixes) {
              const res = await call("GET", m.read.replace(/^\/api(\/v1)?\/[a-z]+/, prefix), token);
              assert.ok(notEntitled(res, m.feature), `${prefix} GET -> ${res.status}`);
            }
            const [method, path] = m.write;
            const write = await call(method, path, token, { name: "x" });
            assert.ok(notEntitled(write, m.feature), `${path} ${method} -> ${write.status}`);
            const upd = await call("PUT", `${path}/1`, token, { name: "x" });
            assert.ok(notEntitled(upd, m.feature), `${path}/1 PUT -> ${upd.status}`);
            const del = await call("DELETE", `${path}/1`, token);
            assert.ok(notEntitled(del, m.feature), `${path}/1 DELETE -> ${del.status}`);
          }
        } finally {
          await setFeature(m.feature, true);
        }
      }
    });

    test("entitled edition + missing IAM permission -> denied for the right reason", async () => {
      for (const m of MODULES) {
        const res = await call("GET", m.read, plainUser);
        assert.equal(res.status, 403, m.read);
        assert.equal(res.body.error, "Forbidden");
        assert.notEqual(res.body.details?.reason, "feature_not_entitled");
      }
    });

    test("the four failures stay distinct: 401 authentication, 403 IAM, 403 entitlement, 403 tenant scope", async () => {
      const m = MODULES[0];
      assert.equal((await call("GET", m.read)).status, 401);
      assert.equal((await call("GET", m.read, "not-a-real-token")).status, 401);
      const iam = await call("GET", m.read, plainUser);
      assert.equal(iam.status, 403);
      assert.equal(iam.body.details?.reason, "forbidden" in (iam.body.details || {}) ? iam.body.details.reason : iam.body.details?.reason);
      assert.notEqual(iam.body.details?.reason, "feature_not_entitled");
      // A tenant scope failure: this user may not move its session into another customer.
      const scope = await call("POST", `/api/tenants/${other.id}/select`, entitledUser);
      assert.equal(scope.status, 403);
      assert.equal(scope.body.error, "Cannot switch to another tenant");
      await setFeature(m.feature, false);
      try {
        const ent = await call("GET", m.read, entitledUser);
        assert.ok(notEntitled(ent, m.feature));
      } finally {
        await setFeature(m.feature, true);
      }
    });

    test("an unauthenticated caller gets 401 and learns nothing about the edition", async () => {
      await setAll(false);
      try {
        for (const m of MODULES) {
          for (const path of [m.read, m.write[1]]) {
            const res = await call("GET", path);
            assert.equal(res.status, 401, path);
            assert.equal(res.body.details ?? null, null);
          }
        }
      } finally {
        await setAll(true);
      }
    });

    test("the denial names the feature and is audited against the actor", async () => {
      await setFeature("bom", false);
      try {
        const res = await call("GET", "/api/v1/bom/boms", entitledUser);
        assert.equal(res.status, 403);
        assert.equal(res.body.details.feature, "bom");
        assert.ok(res.body.request_id);
      } finally {
        await setFeature("bom", true);
      }
      const log = await call("GET", "/api/audit-logs?action=deployment.feature.denied&pageSize=100", admin);
      assert.ok(log.body.items.some((e) => e.details?.feature === "bom" && e.details?.path?.includes("/api/v1/bom/boms")));
    });
  });

  describe("platform administrator", () => {
    test("is not exempt from the commercial entitlement (the documented policy has no bypass)", async () => {
      await setFeature("pdm", false);
      try {
        for (const prefix of MODULES[0].prefixes) {
          assert.ok(notEntitled(await call("GET", `${prefix}/metrics`, admin), "pdm"), prefix);
        }
      } finally {
        await setFeature("pdm", true);
      }
    });

    test("can still manage the entitlement itself, because the deployment API is not a gated module", async () => {
      await setFeature("pdm", false);
      const state = await call("GET", "/api/deployment/features/pdm", admin);
      assert.equal(state.status, 200);
      assert.equal(state.body.enabled, false);
      await setFeature("pdm", true);
      assert.equal((await call("GET", "/api/v1/pdm/metrics", admin)).status, 200);
    });
  });

  describe("tenants share the deployment's entitlement", () => {
    test("the edition is one deployment-wide profile, not a per-tenant setting", async () => {
      const profile = queryOne(db, "SELECT COUNT(*) AS c FROM deployment_profile");
      assert.equal(Number(profile.c), 1);
      const a = await call("GET", "/api/deployment/capabilities", entitledUser);
      const b = await call("GET", "/api/deployment/capabilities", otherTenantUser);
      assert.equal(a.status, 200);
      assert.deepEqual(a.body.features, b.body.features);
    });

    test("every tenant is allowed when entitled and denied when not, with their own data scope", async () => {
      for (const token of [entitledUser, otherTenantUser]) {
        assert.equal((await call("GET", "/api/v1/pdm/metrics", token)).status, 200);
      }
      await setFeature("pdm", false);
      try {
        for (const token of [entitledUser, otherTenantUser]) {
          assert.ok(notEntitled(await call("GET", "/api/v1/pdm/metrics", token), "pdm"));
        }
      } finally {
        await setFeature("pdm", true);
      }
    });

    test("a tenant cannot name another tenant to reach its modules", async () => {
      // Naming another customer is ignored: the answer is exactly the one the user gets without naming anyone.
      const plain = await call("GET", "/api/v1/pdm/metrics", otherTenantUser);
      const named = await call("GET", "/api/v1/pdm/metrics", otherTenantUser, null, { "X-Tenant-Id": String(helix.id) });
      assert.equal(named.status, plain.status);
      assert.notEqual(named.body?.error, "Cannot override tenant context");
      const viaQuery = await call("GET", `/api/v1/pdm/metrics?tenantId=${helix.id}`, otherTenantUser);
      assert.equal(viaQuery.status, plain.status);
      // Moving the session itself is refused for a user who is not a platform administrator.
      assert.equal((await call("POST", `/api/tenants/${helix.id}/select`, otherTenantUser)).status, 403);
    });
  });

  describe("direct requests cannot go around the gate", () => {
    test("path spelling, session header style, and tenant hints make no difference", async () => {
      await setFeature("bom", false);
      try {
        const variants = [
          ["GET", "/API/V1/BOM/metrics", admin],
          ["GET", "/api/v1/bom/metrics/", admin],
          ["GET", "/api/v1/bom/metrics?tenantId=" + helix.id, admin],
          ["GET", "/api/bom/metrics", admin],
        ];
        for (const [method, path, token] of variants) {
          const res = await call(method, path, token);
          assert.ok(notEntitled(res, "bom"), `${path} -> ${res.status}`);
        }
        const viaHeader = await call("GET", "/api/v1/bom/metrics", null, null, { "X-Session-Token": admin });
        assert.ok(notEntitled(viaHeader, "bom"), "X-Session-Token");
        const viaTenant = await call("GET", "/api/v1/bom/metrics", admin, null, { "X-Tenant-Id": String(helix.id) });
        assert.ok(notEntitled(viaTenant, "bom"), "X-Tenant-Id");
      } finally {
        await setFeature("bom", true);
      }
    });

    test("disabling one module leaves the others available", async () => {
      await setFeature("bom", false);
      try {
        assert.equal((await call("GET", "/api/v1/pdm/metrics", entitledUser)).status, 200);
        assert.equal((await call("GET", "/api/v1/change/requests", entitledUser)).status, 200);
        assert.ok(notEntitled(await call("GET", "/api/v1/bom/metrics", entitledUser), "bom"));
      } finally {
        await setFeature("bom", true);
      }
    });

    test("modules outside the three are not newly gated by this change", async () => {
      await setAll(false);
      try {
        const search = await call("GET", "/api/search/metrics", admin);
        assert.notEqual(search.body?.details?.reason, "feature_not_entitled");
        assert.equal((await call("GET", "/api/authentication/providers")).status, 200);
      } finally {
        await setAll(true);
      }
    });
  });

  describe("every route behind the three routers", () => {
    for (const m of MODULES) {
      test(`${m.feature}: all routes, all methods, both path families, deny when not entitled`, async () => {
        const routes = m.prefixes.flatMap(routesOf);
        assert.ok(routes.length > 30, `${m.feature} route count ${routes.length}`);
        const sweep = sweeper();
        await setFeature(m.feature, false);
        const leaks = [];
        try {
          for (const { method, path } of routes) {
            const res = await sweep(method, path, admin);
            if (!notEntitled(res, m.feature)) leaks.push(`${method} ${path} -> ${res.status}`);
          }
        } finally {
          await setFeature(m.feature, true);
        }
        assert.deepEqual(leaks, [], `${leaks.length} of ${routes.length} routes were reachable without entitlement`);
      });

      test(`${m.feature}: the read routes are not blocked by the gate when entitled`, async () => {
        const routes = m.prefixes.flatMap(routesOf).filter((r) => r.method === "GET");
        const sweep = sweeper();
        const blocked = [];
        for (const { method, path } of routes) {
          const res = await sweep(method, path, admin);
          if (notEntitled(res, m.feature) || res.status === 401) blocked.push(`${path} -> ${res.status}`);
        }
        assert.deepEqual(blocked, []);
      });
    }
  });

  describe("fail closed", () => {
    test("an entitlement missing from the ledger denies; it is never treated as 'unknown, so allow'", async () => {
      const row = queryOne(db, "SELECT * FROM deployment_features WHERE feature_code = 'bom'");
      run(db, "DELETE FROM deployment_features WHERE feature_code = 'bom'");
      invalidateCapabilities(db);
      try {
        const res = await call("GET", "/api/v1/bom/metrics", admin);
        assert.ok(notEntitled(res, "bom"), `status ${res.status}`);
        const ws = await call("GET", "/api/workspace", admin);
        assert.equal(ws.body.capabilities.bom, false);
        assert.equal(ws.body.capabilities.bom_metrics, false);
        // The lenient rule still applies to modules that do not enforce (unchanged behaviour).
        assert.equal((await call("GET", "/api/v1/pdm/metrics", admin)).status, 200);
      } finally {
        run(
          db,
          `INSERT INTO deployment_features (feature_code, name, category, description, enabled, min_edition, allowed_modes, notes, sort_order)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [row.feature_code, row.name, row.category, row.description, row.enabled, row.min_edition, row.allowed_modes, row.notes, row.sort_order]
        );
        invalidateCapabilities(db);
      }
      assert.equal((await call("GET", "/api/v1/bom/metrics", admin)).status, 200);
    });

    test("when the entitlement cannot be read at all the request is refused with a 503, not allowed", async () => {
      run(db, "ALTER TABLE deployment_features RENAME TO deployment_features_unavailable");
      invalidateCapabilities(db);
      try {
        for (const m of MODULES) {
          const res = await call("GET", m.read, admin);
          assert.equal(res.status, 503, `${m.read} -> ${res.status}`);
          assert.equal(res.body.details.reason, "entitlement_unverifiable");
          assert.equal(res.body.details.feature, m.feature);
        }
      } finally {
        run(db, "ALTER TABLE deployment_features_unavailable RENAME TO deployment_features");
        invalidateCapabilities(db);
      }
      assert.equal((await call("GET", "/api/v1/pdm/metrics", admin)).status, 200);
    });
  });

  describe("workspace availability matches enforcement", () => {
    const MAP = [
      ["pdm", ["pdm", "pdm_metrics"], "/api/v1/pdm/metrics"],
      ["bom", ["bom", "bom_metrics"], "/api/v1/bom/metrics"],
      ["change_management", ["change"], "/api/v1/change/requests"],
    ];

    test("entitled: both the workspace and the API say yes", async () => {
      const caps = (await call("GET", "/api/workspace", entitledUser)).body.capabilities;
      for (const [, keys, path] of MAP) {
        for (const key of keys) assert.equal(caps[key], true, key);
        assert.equal((await call("GET", path, entitledUser)).status, 200, path);
      }
    });

    test("not entitled: both the workspace and the API say no, for every module", async () => {
      for (const [feature, keys, path] of MAP) {
        await setFeature(feature, false);
        try {
          const caps = (await call("GET", "/api/workspace", entitledUser)).body.capabilities;
          for (const key of keys) assert.equal(caps[key], false, key);
          assert.ok(notEntitled(await call("GET", path, entitledUser), feature), path);
        } finally {
          await setFeature(feature, true);
        }
      }
    });

    test("a capability that is on in the workspace is never refused by the API for entitlement", async () => {
      const caps = (await call("GET", "/api/workspace", admin)).body.capabilities;
      for (const [feature, keys, path] of MAP) {
        if (keys.every((k) => caps[k])) assert.ok(!notEntitled(await call("GET", path, admin), feature), path);
      }
    });

    test("the home page asks for nothing from a module that is off: no counts or records are requested", async () => {
      await setFeature("pdm", false);
      try {
        const body = (await call("GET", "/api/workspace", entitledUser)).body;
        assert.deepEqual(Object.keys(body).sort(), ["capabilities", "home", "tenant", "user"]); // home: the person's persona and start screen (D1), no module data
        assert.equal(body.capabilities.pdm_metrics, false);
      } finally {
        await setFeature("pdm", true);
      }
    });
  });

  describe("existing IAM and tenant behaviour is unchanged", () => {
    test("a user without permission is still refused by IAM and nobody is refused for entitlement when entitled", async () => {
      assert.equal((await call("GET", "/api/v1/pdm/metrics", plainUser)).status, 403);
      assert.equal((await call("GET", "/api/v1/pdm/metrics", entitledUser)).status, 200);
    });

    test("switching customer remains a platform-administrator privilege", async () => {
      assert.equal((await inTenant(call, admin, other.id, () => call("GET", "/api/v1/pdm/metrics", admin))).status, 200);
      assert.equal((await call("POST", `/api/tenants/${other.id}/select`, entitledUser)).status, 403);
    });

    test("a tenant switch is audited once, not twice", async () => {
      const count = async () => {
        const res = await call("GET", "/api/audit-logs?action=tenant.context.switch&pageSize=100", admin);
        return res.body.total ?? res.body.items.length;
      };
      const before = await count();
      const home = await currentTenantId(call, admin);
      await selectTenant(call, admin, other.id);
      const after = await count();
      await selectTenant(call, admin, home);
      assert.equal(after - before, 1);
    });
  });
});
