// D18: event quests. An open plan alert with a fix preview returns the four steps' data (the story and its facts, what it hits, the moves) and the helper's
// pick by the rule (highest chance, then lower cost); playing the moves forward simulates each move once per (alert, moves, seed, runs) and keeps it, so
// a second press does not run again; Go by a person who may not commit sends the move to the planning head instead of committing; the event is only for
// the people the alert is for.
// REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { migrate, openTestDatabase, queryOne, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import * as personas from "../services/personas/index.ts";
import { eventFor, eventName, goMove, pickMove, playForward, runOnTime } from "../services/gameevents/index.ts";

const card = (onTime, total, value) => JSON.stringify({ currency: "EUR", orders_total: total, orders_on_time: onTime, orders_late: total - onTime, late_days_total: 0, utilisation: [], stock_value: 0, order_value: value, new_purchase_orders: 1, new_work_orders: 0, missing_costs: 0 });

describe("D18: event quests", () => {
  let db, helix, planner, head, outsider, alertId, fix, other;
  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    helix = Number(queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id);
    createApp(db); // the app's start registers the module resources the standard personas' roles need
    await personas.ensureStandardPersonas(db, helix, null);
    const all = Object.fromEntries((await personas.listPersonas(db, helix)).map((p) => [p.code, p]));
    const make = async (code, username) => { await personas.addPerson(db, helix, all[code].id, { new_user: { username, email: `${username}@example.test`, employee_id: username.replace(/\W/g, "").toUpperCase(), display_name: username, password: "Event!Pass42" } }); return { id: Number(queryOne(db, "SELECT id FROM users WHERE username = ?", [username]).id), username, display_name: username }; };
    planner = await make("planner", "ev.planner");
    head = await make("planning_head", "ev.head");
    outsider = await make("buyer", "ev.buyer");
    // the plan as it is, a ready fix and a second move a planner made
    run(db, "INSERT INTO plan_previews (tenant_id, name, status, build_state, scorecard_json) VALUES (?, 'The plan', 'Committed', 'ready', ?::jsonb)", [helix, card(8, 10, 1000)]);
    fix = Number(run(db, "INSERT INTO plan_previews (tenant_id, name, status, build_state, change_note, scorecard_json) VALUES (?, 'Fix: late castings', 'Preview', 'ready', 'Split the order', ?::jsonb)", [helix, card(9, 10, 1500)]).lastInsertId);
    const impacted = { shortages: [{ item: "CAST-IMP", quantity: 6, customer_orders: ["DM-1"], note: "PO-000001 arrives 2027-01-21, after the due date 2026-12-31" }], work_orders: [], affected_work_orders: [{ number: "WO-1", status: "RELEASED", reference: "DM-1" }], customer_orders: ["DM-1"] };
    alertId = Number(run(db, "INSERT INTO plan_alerts (tenant_id, severity, title, cause, impacted_json, personas_json, dedupe_key, fix_preview_id) VALUES (?, 'warning', 'CAST-IMP will arrive too late — customer order DM-1', 'A supplier changed a delivery date.', ?::jsonb, ?::jsonb, 'd18', ?)", [helix, JSON.stringify(impacted), JSON.stringify([all.planner.id, all.planning_head.id]), fix]).lastInsertId);
    other = Number(run(db, "INSERT INTO plan_previews (tenant_id, name, status, build_state, change_note, scorecard_json) VALUES (?, 'Overtime on the lathe', 'Preview', 'ready', 'Saturday shift', ?::jsonb)", [helix, card(9, 10, 1200)]).lastInsertId);
  });
  after(async () => {
    await db.close();
    setTimeout(() => process.exit(process.exitCode ?? 0), 3000).unref(); // the app starts its own watchers; do not let them hold the test process open
  });

  test("the event has a plain name, a goal, the story, what it hits and the moves", async () => {
    const ev = await eventFor(db, helix, planner, alertId);
    assert.equal(ev.title, "Event: Supplier storm");
    assert.equal(ev.goal, "Keep 1 customer order on time");
    assert.equal(ev.place, "buying");
    assert.equal(ev.story.says, "A supplier changed a delivery date.");
    assert.equal(ev.story.facts[0].key, "late");
    assert.match(ev.story.facts[0].value, /CAST-IMP: 21 days late \(PO-000001\)/);
    assert.deepEqual(ev.hits.map((h) => h.ref), ["DM-1"]);
    assert.equal(ev.hits[0].days_late, 21);
    assert.deepEqual(ev.moves.map((m) => m.preview_id).sort(), [fix, other].sort());
    for (const m of ev.moves) { assert.equal(m.chance, 0.9); assert.ok(m.must_agree[0].includes("commits the plan")); }
    assert.equal(eventName({ cause: "The busiest machine stopped" }).name, "Machine breakdown");
  });

  test("the helper's pick is the highest chance, then the lower cost (the server's rule)", async () => {
    const ev = await eventFor(db, helix, planner, alertId);
    assert.equal(ev.pick.preview_id, other, "same chance, 300 less than the fix");
    assert.ok(ev.moves.find((m) => m.preview_id === other).tags.includes("Suggested"));
    const m = (id, chance, cost) => ({ preview_id: id, ready: true, chance, extra_cost: cost });
    assert.equal(pickMove([m(1, 0.5, 0), m(2, 0.8, 900)], null).preview_id, 2);
    assert.equal(pickMove([m(1, 0.8, 100), m(2, 0.8, 100)], 2).preview_id, 2, "a full tie goes to the watcher's fix");
    assert.equal(pickMove([{ ...m(1, null, 0), ready: false }], null), null);
  });

  test("playing forward runs once per (alert, moves, seed, runs) and is kept; the chances then come from the runs", async () => {
    run(db, "INSERT INTO config_values (key, scope, scope_id, value) VALUES ('planning.event_runs', 'tenant', ?, '4')", [helix]);
    let calls = 0;
    const build = async () => ({ snapshot: { days: 30 } });
    // the fix keeps WO-1 on time in every run; the overtime move only in every other run
    const simulate = async () => {
      calls += 1;
      const late = calls > 4 && calls % 2 === 0;
      return { meta: { days: 30, orders: [{ number: "WO-1", due_min: 1000, release_min: 0 }] }, kpis: { lead_time_by_order: { "WO-1": late ? 20 : 10 }, late_orders: late ? 1 : 0 } };
    };
    const first = await playForward(db, helix, planner, alertId, { simulate, build, wait: true });
    assert.equal(first.state, "done");
    assert.equal(calls, 8, "4 runs for each of the two moves");
    const again = await playForward(db, helix, planner, alertId, { simulate, build, wait: true });
    assert.equal(again.reused, true);
    assert.equal(calls, 8, "not run again");
    const ev = await eventFor(db, helix, planner, alertId);
    const byId = Object.fromEntries(ev.moves.map((m) => [m.preview_id, m]));
    assert.deepEqual(byId[fix].simulated, { runs: 4, on_time_runs: 4 });
    assert.deepEqual(byId[other].simulated, { runs: 4, on_time_runs: 2 });
    assert.equal(ev.pick.preview_id, fix, "after the runs the fix has the higher chance");
    assert.equal(Number(queryOne(db, "SELECT count(*) AS n FROM event_outbox WHERE tenant_id = ? AND event_type_code = 'GameEventRunSaved'", [helix]).n), 1);
    assert.equal(runOnTime({ meta: { days: 1, orders: [{ number: "X", due_min: 10 }] }, kpis: { lead_time_by_order: {} } }, ["X"]), false, "unfinished after its due date is late");
  });

  test("Go by a person who may not commit sends the move to the planning head and commits nothing", async () => {
    const out = await goMove(db, helix, planner, alertId, { preview_id: fix });
    assert.equal(out.committed, false);
    assert.equal(out.sent_to, head.id);
    assert.equal(queryOne(db, "SELECT status FROM plan_previews WHERE id = ?", [fix]).status, "Preview", "not committed");
    const note = queryOne(db, "SELECT subject, deep_link FROM notifications WHERE recipient_id = ? ORDER BY id DESC LIMIT 1", [head.id]);
    assert.match(note.subject, /Supplier storm: please commit/);
    assert.equal(note.deep_link, `/events/${alertId}`);
    await assert.rejects(goMove(db, helix, planner, alertId, { preview_id: 999999 }), /Pick one of this event's moves/);
  });

  test("the event is only for the people the alert is for", async () => {
    await assert.rejects(eventFor(db, helix, outsider, alertId), /Event not found/);
  });
});
