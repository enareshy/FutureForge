// D21: levels, rewards and team scores. Points come only from events already in the outbox: a decision gives the person the table's points once; a
// cleared event gives every department of the alert's personas its points once and nothing to the others; levels follow the curve and only grow; with
// the game off nothing is earned, then or later; no client call can add points; an order shipped on its date counts as on time.
// REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { migrate, openTestDatabase, queryOne, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { emitDomainEventAsync } from "../services/events/emit.js";
import * as personas from "../services/personas/index.ts";
import { processRewards, myGame, levelOf, validCurve, onTimeOrders } from "../services/missions/rewards.ts";
import { teamBoard } from "../services/missions/index.ts";
import { putValuesAsync } from "../services/config.js";

const DEF = JSON.parse(readFileSync(new URL("../services/missions/missions.json", import.meta.url), "utf8"));
function request(port, method, path, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers: { ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, (res) => {
      const chunks = []; res.on("data", (c) => chunks.push(c)); res.on("end", () => resolve({ status: res.statusCode }));
    });
    req.on("error", reject); if (payload) req.write(payload); req.end();
  });
}

describe("D21: rewards and levels", () => {
  let db, server, port, helix, admin, planner, plannerPersona, buyerPersona;
  // through the settings service, as an administrator would (it keeps its cache right)
  const setting = (key, value) => putValuesAsync(db, { scope: "tenant", scopeId: helix, values: { [key]: value } }, null, null);
  const setGame = (v) => setting("game.enabled", v === "1");
  const emit = (type, objectType, objectId, payload, actor) => emitDomainEventAsync(db, { source_module: "procurement", source_object_type: objectType, source_object_id: String(objectId), tenant_id: helix, organization_id: null, event_type_code: type, payload }, actor);
  const rewardsOf = (where, params) => Number(queryOne(db, `SELECT COALESCE(SUM(points), 0) AS n FROM reward_events WHERE tenant_id = ? AND ${where}`, [helix, ...params]).n);
  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    helix = Number(queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id);
    admin = queryOne(db, "SELECT id, username FROM users WHERE username = 'admin'");
    await personas.ensureStandardPersonas(db, helix, null);
    const all = Object.fromEntries((await personas.listPersonas(db, helix)).map((p) => [p.code, p]));
    plannerPersona = all.planner; buyerPersona = all.buyer;
    await personas.addPerson(db, helix, all.planner.id, { new_user: { username: "rw.planner", email: "rw.planner@example.test", employee_id: "RWPLANNER", display_name: "Rita Planner", password: "Reward!Pass42" } });
    planner = { id: Number(queryOne(db, "SELECT id FROM users WHERE username = 'rw.planner'").id) };
    await processRewards(db, helix); // start from here: what the seed wrote is behind the cursor
  });
  after(async () => { server?.close(); await db.close(); setTimeout(() => process.exit(process.exitCode ?? 0), 3000).unref(); });

  test("with the game off (the default for a customer) nothing is earned, then or later", async () => {
    await emit("ProcRequisitionDecided", "proc_requisition", "PR-OFF", { decision: "approve" }, planner);
    assert.equal(await processRewards(db, helix), 0);
    await setGame("1");
    assert.equal(await processRewards(db, helix), 0, "turning it on does not pay for what was done while it was off");
    assert.equal(rewardsOf("user_id = ?", [planner.id]), 0);
  });

  test("a decision gives the person the table's points, once", async () => {
    await emit("ProcRequisitionDecided", "proc_requisition", "PR-1", { decision: "approve" }, planner);
    assert.equal(await processRewards(db, helix), 1);
    assert.equal(await processRewards(db, helix), 0, "reading again gives nothing more");
    assert.equal(rewardsOf("user_id = ? AND kind = 'decision'", [planner.id]), DEF.rewards.decision.points);
    const mine = await myGame(db, helix, planner);
    assert.equal(mine.rewards[0].kind, "decision");
    assert.equal(mine.level.level, 1);
    assert.equal(mine.level.name, "Planner level 1");
  });

  test("a cleared event gives each department of the alert its points once, and none to the others", async () => {
    const alert = Number(run(db, "INSERT INTO plan_alerts (tenant_id, severity, title, cause, personas_json, dedupe_key, status) VALUES (?, 'critical', 'x', 'y', ?::jsonb, 'rw1', 'cleared')", [helix, JSON.stringify([plannerPersona.id])]).lastInsertId);
    await emit("PlanAlertCleared", "plan_alert", alert, { alert_id: alert, reason: "plan_ok", persona_ids: [plannerPersona.id] }, null);
    await processRewards(db, helix);
    assert.equal(rewardsOf("department = ? AND kind = 'event_cleared'", ["planning"]), DEF.rewards.event_cleared.points.critical);
    assert.equal(rewardsOf("department = ? AND kind = 'event_cleared'", [buyerPersona.home_key]), 0, "a department that did nothing on it");
    const dismissed = Number(run(db, "INSERT INTO plan_alerts (tenant_id, severity, title, cause, personas_json, dedupe_key, status) VALUES (?, 'warning', 'x', 'y', ?::jsonb, 'rw2', 'dismissed')", [helix, JSON.stringify([plannerPersona.id])]).lastInsertId);
    await emit("PlanAlertCleared", "plan_alert", dismissed, { alert_id: dismissed, reason: "dismissed" }, admin);
    await processRewards(db, helix);
    assert.equal(rewardsOf("department = ? AND kind = 'event_cleared'", ["planning"]), DEF.rewards.event_cleared.points.critical, "a dismissed alert earns nothing");
    const board = await teamBoard(db, helix);
    assert.ok(board.departments.find((d) => d.key === "planning").points_week >= DEF.rewards.event_cleared.points.critical, "the team board adds the department's rewards");
  });

  test("levels follow the curve and only grow; the customer's curve must grow", async () => {
    assert.deepEqual(levelOf(0, [100, 250]), { level: 1, floor: 0, next: 100 });
    assert.deepEqual(levelOf(260, [100, 250]), { level: 3, floor: 250, next: null });
    assert.ok(validCurve([100, 250, 500]));
    assert.ok(!validCurve([100, 90]));
    await setting("game.level_curve", "[1, 2]");
    await emit("ProcRequisitionDecided", "proc_requisition", "PR-2", { decision: "approve" }, planner);
    await processRewards(db, helix);
    const level = Number(queryOne(db, "SELECT level FROM person_levels WHERE tenant_id = ? AND user_id = ?", [helix, planner.id]).level);
    assert.equal(level, 3, "2 points on a [1, 2] curve");
    await setting("game.level_curve", "[100, 250]");
    await emit("ProcRequisitionDecided", "proc_requisition", "PR-3", { decision: "approve" }, planner);
    await processRewards(db, helix);
    assert.equal(Number(queryOne(db, "SELECT level FROM person_levels WHERE tenant_id = ? AND user_id = ?", [helix, planner.id]).level), 3, "a steeper curve never takes a level away");
    assert.ok(Number(queryOne(db, "SELECT count(*) AS n FROM event_outbox WHERE tenant_id = ? AND event_type_code = 'GameLevelChanged'", [helix]).n) >= 1);
  });

  test("an order shipped on or before its date is on time; later is not", () => {
    assert.deepEqual(onTimeOrders([{ number: "A", due_date: "2026-12-31" }, { number: "B", due_date: "2026-12-01" }], "2026-12-24"), ["A"]);
  });

  test("no client call can add points: the game route only reads", async () => {
    const token = (await (await fetch(`http://127.0.0.1:${port}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "rw.planner", password: "Reward!Pass42" }) })).json()).token;
    for (const method of ["POST", "PUT", "PATCH"]) assert.ok((await request(port, method, "/api/personas/game", { token, body: { points: 1000 } })).status >= 400, method);
    assert.equal(Number(queryOne(db, "SELECT points_total FROM person_levels WHERE tenant_id = ? AND user_id = ?", [helix, planner.id]).points_total), 3 * DEF.rewards.decision.points);
  });
});
