// Audit persistence for the Quality readiness actions (INC-20B), on PostgreSQL.
//
// The audit framework classifies an event from words in the action name, and a name containing "read" (as in
// "readiness") is taken for a READ event that the default policy does not record. A state-changing action named
// that way was silently dropped. These tests check that every readiness action that changes state leaves a row in
// audit_logs, and that a genuinely read-only request does not. REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import { migrate, queryAll, queryOne, openTestDatabase } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { eventTypeOf } from "../services/audit/validation.js";
import { Foundation, Readiness } from "../services/manufacturing-quality/index.js";

const IP = "127.0.0.1";
const API = "/api/v1/manufacturing-quality";

function request(port, method, path, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      { hostname: "127.0.0.1", port, path, method, agent: false, headers: { "Content-Type": "application/json", ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          let parsed = data;
          try { parsed = data ? JSON.parse(data) : null; } catch { parsed = data; }
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("quality readiness audit persistence (PostgreSQL)", () => {
  let db;
  let server;
  let port;
  let tenant;
  let admin;
  let token;
  const call = (method, path, body) => request(port, method, `${API}${path}`, { token, body });
  const product = () => queryOne(db, "SELECT id FROM objects WHERE tenant_id = ? ORDER BY id LIMIT 1", [tenant]);
  const auditRows = (action, ref) => queryAll(db, "SELECT * FROM audit_logs WHERE action = ? AND resource_id = ? ORDER BY id", [action, ref]);
  const qualityAuditCount = () => queryOne(db, "SELECT COUNT(*) AS c FROM audit_logs WHERE action LIKE 'manufacturing-quality.%'").c;

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    Foundation.ensureManufacturingQualityFoundation(db);
    tenant = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id;
    admin = { ...queryOne(db, "SELECT id, username FROM users WHERE username = 'admin'"), tenant_id: tenant };
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    token = (await request(port, "POST", "/api/auth/login", { body: { username: "admin", password: "HelixAdmin!42" } })).body.token;
  });
  after(() => new Promise((resolve) => server.close(resolve)));

  describe("every audit action the Quality module writes", () => {
    const dir = new URL("../services/manufacturing-quality/", import.meta.url);
    const sources = readdirSync(dir).filter((f) => f.endsWith(".js")).map((f) => [f, readFileSync(new URL(f, dir), "utf8").replace(/\r\n/g, "\n")]);

    test("none that changes state is left to the name-based classifier when the name reads as a READ", () => {
      const viaWriteAudit = [];
      for (const [file, src] of sources) {
        for (const m of src.matchAll(/writeAudit(?:Async)?\(db, \{[^}]*action: [`"]([^`"]+)[`"]/g)) viaWriteAudit.push([file, m[1]]);
      }
      assert.ok(viaWriteAudit.length > 0, "found the audit calls");
      for (const [file, action] of viaWriteAudit) {
        assert.notEqual(eventTypeOf(action), "VIEW", `${file}: ${action} would be classified as a read and dropped`);
      }
    });

    test("the readiness actions go through the explicit state-change audit entries", () => {
      const readiness = sources.find(([f]) => f === "readiness.js")[1];
      assert.doesNotMatch(readiness, /writeAudit/);
      const events = sources.find(([f]) => f === "events.js")[1];
      assert.match(events, /event_type: "CREATE"/);
      assert.match(events, /event_type: "LIFECYCLE_TRANSITION"/);
    });
  });

  describe("readiness.evaluate", () => {
    test("persists an audit row with the evaluation reference, actor, time and the result (sync)", () => {
      const p = product();
      const ev = Readiness.evaluateReadiness(db, tenant, { subject_type: "PRODUCT_REVISION", subject_ref: p.id }, admin, IP).evaluation;
      const ref = queryOne(db, "SELECT evaluation_ref FROM quality_readiness_evaluations WHERE id = ?", [ev.id]).evaluation_ref;
      const rows = auditRows("manufacturing-quality.readiness.evaluate", ref);
      assert.equal(rows.length, 1);
      const a = rows[0];
      assert.equal(a.actor_username, "admin");
      assert.equal(Number(a.actor_id), admin.id);
      assert.equal(a.event_type, "CREATE");
      assert.equal(a.resource_type, "quality_readiness_evaluation");
      assert.equal(Number(a.tenant_id), tenant);
      assert.equal(a.related_resource_type, "PRODUCT_REVISION");
      assert.equal(a.related_resource_id, String(p.id));
      assert.ok(a.created_at);
      const details = JSON.parse(a.details);
      assert.equal(details.overall_result, ev.overall_result);
      assert.equal(details.score, Number(ev.score));
      assert.match(String(a.after_values), /overall_result/);
    });

    test("persists the same through the HTTP route (asynchronous)", async () => {
      const p = product();
      const res = await call("POST", "/readiness/evaluate", { subject_type: "PRODUCT_REVISION", subject_ref: String(p.id) });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      const ref = queryOne(db, "SELECT evaluation_ref FROM quality_readiness_evaluations WHERE id = ?", [res.body.evaluation.id]).evaluation_ref;
      const rows = auditRows("manufacturing-quality.readiness.evaluate", ref);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].actor_username, "admin");
      assert.equal(rows[0].event_type, "CREATE");
    });

    test("one evaluation, one audit row", () => {
      const p = product();
      const before = qualityAuditCount();
      Readiness.evaluateReadiness(db, tenant, { subject_type: "PRODUCT_REVISION", subject_ref: p.id }, admin, IP);
      assert.equal(qualityAuditCount() - before, 1);
    });
  });

  describe("invalidation", () => {
    test("the explicit stale endpoint persists who, which evaluation, why and when", async () => {
      const p = product();
      const ev = Readiness.evaluateReadiness(db, tenant, { subject_type: "PRODUCT_REVISION", subject_ref: p.id }, admin, IP).evaluation;
      const ref = queryOne(db, "SELECT evaluation_ref FROM quality_readiness_evaluations WHERE id = ?", [ev.id]).evaluation_ref;
      const res = await call("POST", `/readiness/${ref}/stale`, { reason: "Source revision changed" });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(queryOne(db, "SELECT stale FROM quality_readiness_evaluations WHERE id = ?", [ev.id]).stale, 1);
      const [a] = auditRows("manufacturing-quality.evaluation.invalidated", ref);
      assert.ok(a, "audit row exists");
      assert.equal(a.actor_username, "admin");
      assert.equal(a.event_type, "LIFECYCLE_TRANSITION");
      assert.equal(a.reason, "Source revision changed");
      assert.ok(a.created_at);
      assert.match(JSON.stringify([a.before_values, a.after_values]), /stale/);
    });

    test("marking stale again changes nothing and writes nothing", () => {
      const p = product();
      const ev = Readiness.evaluateReadiness(db, tenant, { subject_type: "PRODUCT_REVISION", subject_ref: p.id }, admin, IP).evaluation;
      const ref = queryOne(db, "SELECT evaluation_ref FROM quality_readiness_evaluations WHERE id = ?", [ev.id]).evaluation_ref;
      Readiness.markReadinessStale(db, tenant, { subjectType: "PRODUCT_REVISION", subjectRef: String(p.id), reason: "first" }, admin, IP);
      const first = auditRows("manufacturing-quality.evaluation.invalidated", ref).length;
      Readiness.markReadinessStale(db, tenant, { subjectType: "PRODUCT_REVISION", subjectRef: String(p.id), reason: "second" }, admin, IP);
      assert.equal(first, 1);
      assert.equal(auditRows("manufacturing-quality.evaluation.invalidated", ref).length, 1);
    });
  });

  describe("read-only requests stay unaudited", () => {
    test("listing and fetching evaluations writes no Quality audit row", async () => {
      const p = product();
      const ev = Readiness.evaluateReadiness(db, tenant, { subject_type: "PRODUCT_REVISION", subject_ref: p.id }, admin, IP).evaluation;
      const ref = queryOne(db, "SELECT evaluation_ref FROM quality_readiness_evaluations WHERE id = ?", [ev.id]).evaluation_ref;
      const before = qualityAuditCount();
      assert.equal((await call("GET", "/readiness?pageSize=5")).status, 200);
      assert.equal((await call("GET", `/readiness/${ref}`)).status, 200);
      assert.equal(qualityAuditCount(), before);
    });
  });
});
