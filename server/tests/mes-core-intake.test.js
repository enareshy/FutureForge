process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryOne } from "../db.js";
import { startAccessHarness } from "./access-harness.js";
import { resolveBus } from "../services/events/bus.js";
import { drainIntakeQueue } from "../services/mes-core/intake.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.mes-core.overview": ["read"],
  "iam.mes-core.factory": ALL,
  "iam.mes-core.resources": ALL,
  "iam.mes-core.plans": ALL,
  "iam.mes-core.work-orders": ALL,
  "iam.mes-core.execution": ["read", "create", "update"],
  "iam.mes-core.intake": ["create"],
};

describe("MES core: manual time entry and machine events", () => {
  let h;
  const base = "/api/v1/mes-core";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  let cell, cnc, asha;
  let day = 0;

  const order = async (quantity, { schedule = true } = {}) => {
    const created = await api("designer", "POST", "/work-orders", { plan: "PP-IN", quantity });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const wo = created.body;
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/release`)).status, 200);
    if (schedule) {
      day += 1;
      const booked = await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/schedule`, { start: `2027-10-${String(day).padStart(2, "0")}T05:00:00Z`, resource_ids: [cnc.id, asha.id], allow_overlap: true });
      assert.equal(booked.status, 200, JSON.stringify(booked.body));
    }
    return wo;
  };
  const record = (wo, body, who = "designer") => api(who, "POST", `/work-orders/${wo.id}/operations/OP10/executions/record`, body);
  const post = (events, who = "designer") => api(who, "POST", "/intake/events", { events });
  const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
  const soon = (seconds) => new Date(Date.now() + seconds * 1000).toISOString(); // after the execution started (a machine reports while it runs)

  before(async () => {
    h = await startAccessHarness({ prefix: "mesintake", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "IK-SITE", name: "Site" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "IK-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "IK-C1", name: "Cell", parent_id: area.id })).body;
    cnc = (await api("designer", "POST", "/resources", { code: "IK-CNC", name: "CNC", resource_type: "MACHINE", node_id: cell.id })).body;
    asha = (await api("designer", "POST", "/resources", { code: "IK-ASHA", name: "Asha", resource_type: "OPERATOR", node_id: cell.id, user_id: h.people.designer.id })).body;
    const plan = (await api("designer", "POST", "/process-plans", { code: "PP-IN", name: "Plan" })).body;
    await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Turn", node_id: cell.id, run_minutes_per_unit: 1 });
    await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_id: cnc.id });
    await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_type: "OPERATOR" });
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/release`)).status, 200);
  });
  after(() => h?.close());

  test("an operator can enter the times of finished work by hand; it is marked manual and keeps every rule", async () => {
    const wo = await order(5);
    const good = { started_at: "2026-11-30T08:00:00Z", ended_at: "2026-11-30T10:00:00Z", accepted: 5, entry_reason: "Paper traveller, terminal was down" };
    assert.equal((await record(wo, { ...good, entry_reason: undefined })).status, 422); // a reason
    assert.equal((await record(wo, { ...good, started_at: "2026-11-30T08:00:00" })).status, 422); // a zone
    assert.equal((await record(wo, { ...good, ended_at: "2026-11-30T07:00:00Z" })).status, 422); // before the start
    assert.equal((await record(wo, { ...good, started_at: new Date(Date.now() + 3 * 3600_000).toISOString(), ended_at: new Date(Date.now() + 4 * 3600_000).toISOString() })).status, 422); // the future
    assert.equal((await record(wo, { ...good, ended_at: "2026-12-01T09:00:00Z" })).status, 422); // longer than 24 hours
    assert.equal((await record(wo, good, "englead")).status, 409); // not assigned to the operation
    assert.equal((await record(wo, good, "nobody")).status, 403);
    const made = await record(wo, good);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const ex = made.body.execution;
    assert.deepEqual([ex.time_source, ex.status, ex.run_minutes, ex.duration, ex.entry_reason], ["MANUAL", "ENDED", 120, "2h 00m", "Paper traveller, terminal was down"]);
    assert.equal(ex.started_at, "2026-11-30T08:00:00Z");
    assert.equal(ex.operator.user_id, h.people.designer.id);
    assert.equal(made.body.operation_status, "COMPLETED");
    assert.equal(made.body.work_order_status, "COMPLETED");
    // Live work is marked as the server's.
    const live = await order(1);
    const started = await api("designer", "POST", `/work-orders/${live.id}/operations/OP10/executions`, {});
    assert.equal(started.body.execution.time_source, "SERVER");
    assert.equal((await api("designer", "POST", `/executions/${started.body.execution.id}/end`, { accepted: 1 })).status, 200);
  });

  test("entered times may not overlap the operator's or the machine's other work, and a refused entry leaves nothing behind", async () => {
    const first = await order(2);
    assert.equal((await record(first, { started_at: "2026-11-28T08:00:00Z", ended_at: "2026-11-28T10:00:00Z", accepted: 2, entry_reason: "Paper traveller" })).status, 201);
    const second = await order(3);
    const overlap = await record(second, { started_at: "2026-11-28T09:00:00Z", ended_at: "2026-11-28T11:00:00Z", accepted: 3, entry_reason: "Paper traveller" });
    assert.equal(overlap.status, 409, JSON.stringify(overlap.body));
    // More than the work order holds: refused at End, and the Start made on the way is undone.
    const tooMany = await record(second, { started_at: "2026-11-27T08:00:00Z", ended_at: "2026-11-27T09:00:00Z", accepted: 99, entry_reason: "Paper traveller" });
    assert.equal(tooMany.status, 422, JSON.stringify(tooMany.body));
    assert.equal((await api("designer", "GET", `/work-orders/${second.id}/operations/OP10/executions`)).body.items.length, 0);
    const shown = (await api("designer", "GET", `/work-orders/${second.id}`)).body;
    assert.deepEqual([shown.status, shown.operations[0].status], ["RELEASED", "PENDING"]);
    // Touching is not overlapping.
    assert.equal((await record(second, { started_at: "2026-11-28T10:00:00Z", ended_at: "2026-11-28T11:00:00Z", accepted: 3, entry_reason: "Paper traveller" })).status, 201);
  });

  let live;

  test("machine events are accepted once, linked to the execution using the machine, and never start or stop one", async () => {
    const wo = await order(10);
    const started = await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/executions`, {});
    assert.equal(started.status, 201, JSON.stringify(started.body));
    live = started.body.execution;
    assert.equal((await post([{ source: "gw1", event_id: "x", machine: "IK-CNC", type: "STATE", ts: iso(1000), state: "RUN" }], "nobody")).status, 403);
    const events = [
      { source: "gw1", event_id: "s-1", machine: "ik-cnc", type: "STATE", ts: soon(0), state: "run" },
      { source: "gw1", event_id: "c-1", machine: "IK-CNC", type: "COUNT", ts: soon(1), good: 3, bad: 1 },
      { source: "operator", event_id: "c-2", machine: "IK-CNC", type: "COUNT", ts: soon(2), good: 2 }, // typed in at a terminal
      { source: "gw1", event_id: "t-1", machine: "IK-CNC", type: "TELEMETRY", ts: soon(1), metrics: { spindle_temp: 60, spindle_rpm: 1200 } },
      { source: "gw1", event_id: "t-2", machine: "IK-CNC", type: "TELEMETRY", ts: soon(3), metrics: { spindle_temp: 64 } },
    ];
    const first = await post(events);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual([first.body.accepted, first.body.duplicate, first.body.rejected], [5, 0, 0]);
    // A redelivered message is not counted twice.
    const again = await post(events.slice(1, 3));
    assert.deepEqual([again.body.accepted, again.body.duplicate], [0, 2]);
    // What the machine counted is on the execution, next to what the operator will report; the execution is still open.
    const shown = (await api("designer", "GET", `/executions/${live.id}`)).body;
    assert.deepEqual([shown.status, shown.machine_counts], ["OPEN", { good: 5, bad: 1 }]);
    const list = (await api("designer", "GET", `/resources/IK-CNC/machine-events?execution_id=${live.id}`)).body;
    assert.equal(list.total, 3);
    assert.ok(list.items.every((e) => e.execution_id === live.id));
    assert.equal((await api("designer", "GET", "/resources/IK-CNC/machine-events?kind=STATE")).body.items[0].state, "RUN");
    // Sensor readings go to the telemetry store.
    const series = (await api("designer", "GET", `/resources/IK-CNC/telemetry?metric=spindle_temp&from=${iso(600_000)}&to=${new Date(Date.now() + 60_000).toISOString()}&bucket=hour`)).body;
    assert.equal(series.store, "postgres");
    assert.deepEqual([series.points.reduce((s, p) => s + p.count, 0), Math.min(...series.points.map((p) => p.min)), Math.max(...series.points.map((p) => p.max))], [2, 60, 64]);
    assert.equal((await api("designer", "GET", "/resources/IK-CNC/telemetry")).status, 422); // which reading?
    assert.equal((await api("designer", "GET", "/resources/IK-CNC/telemetry?metric=x&bucket=week")).status, 422);
    // The operator still ends their own work, with their own numbers.
    const ended = await api("designer", "POST", `/executions/${live.id}/end`, { accepted: 5, rejected: 1, reject_reason: "burr" });
    assert.equal(ended.status, 200, JSON.stringify(ended.body));
    assert.deepEqual(ended.body.execution.machine_counts, { good: 5, bad: 1 });
  });

  test("an event that cannot be accepted is answered and kept, never dropped", async () => {
    const bad = await post([
      { source: "gw1", event_id: "b-1", machine: "NOPE", type: "STATE", ts: iso(1000), state: "RUN" },
      { source: "gw1", event_id: "b-2", machine: "IK-ASHA", type: "STATE", ts: iso(1000), state: "RUN" }, // an operator is not a machine
      { source: "gw1", event_id: "b-3", machine: "IK-CNC", type: "STATE", ts: iso(1000), state: "DANCING" },
      { source: "gw1", event_id: "b-4", machine: "IK-CNC", type: "COUNT", ts: iso(1000), good: -1 },
      { source: "gw1", event_id: "b-5", machine: "IK-CNC", type: "COUNT", ts: iso(1000) },
      { source: "gw1", event_id: "b-6", machine: "IK-CNC", type: "STATE", ts: new Date(Date.now() + 3_600_000).toISOString(), state: "RUN" },
      { source: "gw1", event_id: "b-7", machine: "IK-CNC", type: "STATE", ts: iso(60 * 86_400_000), state: "RUN" },
      { source: "gw1", event_id: "b-8", machine: "IK-CNC", type: "STATE", ts: "yesterday", state: "RUN" },
      { source: "gw1", event_id: "b-9", machine: "IK-CNC", type: "TELEMETRY", ts: iso(1000), metrics: { "bad name": 1 } },
      { source: "gw1", event_id: "b-10", machine: "IK-CNC", type: "WHAT", ts: iso(1000) },
      { source: "", event_id: "b-11", machine: "IK-CNC", type: "STATE", ts: iso(1000), state: "RUN" },
      "not an object",
    ]);
    assert.equal(bad.status, 200, JSON.stringify(bad.body));
    assert.deepEqual([bad.body.accepted, bad.body.rejected], [0, 12]);
    assert.match(bad.body.results[0].reason, /no active machine with code NOPE/);
    const kept = await queryOne(h.db, "SELECT COUNT(*) AS c FROM mes_intake_rejects WHERE tenant_id = ?", [h.tenant]);
    assert.equal(Number(kept.c), 12);
    assert.equal((await post([])).status, 422);
    assert.equal((await post(Array.from({ length: 501 }, (_, i) => ({ source: "gw1", event_id: `n${i}` })))).status, 422);
    // A user whose department does not reach the machine cannot report for it.
    const outside = await post([{ source: "gw2", event_id: "o-1", machine: "IK-CNC", type: "STATE", ts: iso(1000), state: "RUN" }], "mfg");
    assert.ok([200, 403].includes(outside.status));
    if (outside.status === 200) assert.deepEqual([outside.body.accepted, outside.body.rejected], [0, 1]);
  });

  test("a machine's availability comes from its state events; messages on the bus are drained into the same intake", async () => {
    const on = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10); // three days ago: well inside the 30 days the intake accepts, and in the past
    const at = (time) => `${on}T${time}:00Z`;
    const states = [["08:00", "RUN"], ["09:00", "STOP"], ["09:30", "RUN"], ["10:30", "IDLE"]];
    const sent = await post(states.map(([time, state], i) => ({ source: "gw-avail", event_id: `a-${i}`, machine: "IK-CNC", type: "STATE", ts: at(time), state })));
    assert.equal(sent.body.accepted, 4, JSON.stringify(sent.body));
    const day = (await api("designer", "GET", `/resources/IK-CNC/availability?from=${at("08:00")}&to=${at("11:00")}`)).body;
    assert.deepEqual(day.minutes_by_state, { RUN: 120, IDLE: 30, SETUP: 0, STOP: 30, FAULT: 0 });
    assert.deepEqual([day.observed_minutes, day.run_percent, day.last_state], [180, 66.7, "IDLE"]);
    // A range that starts inside a state counts from its start.
    const part = (await api("designer", "GET", `/resources/IK-CNC/availability?from=${at("08:30")}&to=${at("09:30")}`)).body;
    assert.deepEqual([part.minutes_by_state.RUN, part.minutes_by_state.STOP], [30, 30]);
    assert.equal((await api("nobody", "GET", "/resources/IK-CNC/availability")).status, 403);
    assert.equal((await api("designer", "GET", "/resources/IK-ASHA/availability")).status, 404); // an operator is not a machine
    // The same envelope arrives on the bus queue.
    const bus = resolveBus(h.db, { provider: "memory" });
    await bus.enqueue("mes-intake", { events: [{ source: "kafka", event_id: "k-1", machine: "IK-CNC", type: "COUNT", ts: iso(5000), good: 4 }, { source: "kafka", event_id: "k-2", machine: "NOPE", type: "COUNT", ts: iso(5000), good: 1 }] });
    await bus.enqueue("mes-intake", { source: "kafka", event_id: "k-3", machine: "IK-CNC", type: "STATE", ts: iso(4000), state: "RUN" });
    const drained = await drainIntakeQueue(bus, h.db, h.tenant);
    assert.deepEqual([drained.accepted, drained.rejected], [2, 1]);
    assert.deepEqual((await drainIntakeQueue(bus, h.db, h.tenant)).results, []);
  });
});
