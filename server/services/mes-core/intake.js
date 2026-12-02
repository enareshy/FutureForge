// Machine events (docs/MES_EXECUTION_PROPOSAL.md, step E6b): what a machine, a gateway or a terminal tells MES, however it arrives (the HTTP intake,
// or messages drained from the event bus), in one envelope:
//
//   { source, event_id, machine, type, ts, ... }
//     type STATE      state: RUN | IDLE | SETUP | STOP | FAULT
//     type COUNT      good, bad: pieces since the last count (an operator typing counts at a terminal sends the same, source "operator")
//     type TELEMETRY  metrics: { name: number, ... }, stored in the telemetry store
//
// Machine events never start or stop an execution: operators sign in as themselves and start and end their own work (or enter it by hand). What the
// machine says is attached to the execution that was using the machine at that moment, so End can show what the machine counted next to what
// the operator reports, and the machine's own availability can be read.
// An event with the same source and event id is accepted once (a redelivered message is a duplicate, not a second count). A message that cannot be
// accepted is answered and kept in mes_intake_rejects; nothing is dropped silently.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { guardRecord } from "../access-control/engine.js";
import { writeAuditAsync } from "../audit.js";
import { MACHINE_STATES, MES_CORE_RESOURCES as R, OBJECT_TYPES, SOURCE_MODULE } from "./constants.js";
import { invalidIntake, resourceNotFound } from "./errors.js";
import { BUCKETS, resolveTelemetryStore } from "./telemetry-store.js";
import { fromStore, parseInstant, toIso, toStore } from "./time.js";
import * as v from "./validation.js";

const bad = (message, details) => invalidIntake(message, details);
const MAX_BATCH = 500;
const FUTURE_SKEW_MS = 5 * 60_000;
const maxAgeDays = () => (Number(process.env.MES_INTAKE_MAX_AGE_DAYS) > 0 ? Number(process.env.MES_INTAKE_MAX_AGE_DAYS) : 30);
const METRIC = /^[A-Za-z][A-Za-z0-9_.\-]{0,59}$/;

/** Check one envelope; returns what is needed to store it, or throws a reason. */
function normalize(evt, now) {
  if (!evt || typeof evt !== "object" || Array.isArray(evt)) throw new Error("an event must be an object");
  const source = String(evt.source ?? "").trim();
  const eventId = String(evt.event_id ?? "").trim();
  if (!source || source.length > 60) throw new Error("source is required (up to 60 characters)");
  if (!eventId || eventId.length > 100) throw new Error("event_id is required (up to 100 characters)");
  const machine = String(evt.machine ?? "").trim().toUpperCase();
  if (!machine) throw new Error("machine is required (the resource code)");
  const type = String(evt.type ?? "").trim().toUpperCase();
  if (!["STATE", "COUNT", "TELEMETRY"].includes(type)) throw new Error("type must be STATE, COUNT or TELEMETRY");
  let ts;
  try {
    ts = parseInstant(evt.ts, "ts");
  } catch (error) {
    throw new Error(error.message);
  }
  if (ts.getTime() > now.getTime() + FUTURE_SKEW_MS) throw new Error("ts is in the future");
  if (now.getTime() - ts.getTime() > maxAgeDays() * 86_400_000) throw new Error(`ts is more than ${maxAgeDays()} days old`);
  const out = { source, eventId, machine, type, ts };
  if (type === "STATE") {
    out.state = String(evt.state ?? "").trim().toUpperCase();
    if (!MACHINE_STATES.includes(out.state)) throw new Error(`state must be one of ${MACHINE_STATES.join(", ")}`);
  } else if (type === "COUNT") {
    out.good = Number(evt.good ?? 0);
    out.bad = Number(evt.bad ?? 0);
    if (![out.good, out.bad].every((n) => Number.isFinite(n) && n >= 0)) throw new Error("good and bad must be numbers of zero or more");
    if (out.good === 0 && out.bad === 0) throw new Error("a count needs good or bad above 0");
  } else {
    const entries = Object.entries(evt.metrics && typeof evt.metrics === "object" ? evt.metrics : {});
    if (!entries.length || entries.length > 50) throw new Error("metrics must hold 1 to 50 readings");
    out.metrics = entries.map(([name, value]) => {
      if (!METRIC.test(name)) throw new Error(`metric name "${String(name).slice(0, 30)}" is not valid`);
      if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`metric ${name} must be a number`);
      return [name, value];
    });
  }
  return out;
}

async function machineByCode(db, tenantId, code) {
  return queryOneAsync(db, "SELECT * FROM mes_resources WHERE tenant_id = ? AND code = ? AND resource_type = 'MACHINE' AND status <> 'RETIRED'", [Number(tenantId), code]);
}

/** The execution that was using the machine at that moment, if any. */
async function executionUsing(db, tenantId, resourceId, ts) {
  const row = await queryOneAsync(
    db,
    `SELECT e.id FROM mes_execution_resources x JOIN mes_operation_executions e ON e.id = x.execution_id
     WHERE e.tenant_id = ? AND x.resource_id = ? AND e.started_at <= ? AND (e.ended_at IS NULL OR e.ended_at >= ?) ORDER BY e.id DESC LIMIT 1`,
    [Number(tenantId), resourceId, toStore(ts), toStore(ts)]
  );
  return row ? Number(row.id) : null;
}

async function reject(db, tenantId, evt, reason) {
  const source = typeof evt?.source === "string" ? evt.source.slice(0, 60) : "";
  const eventId = evt?.event_id == null ? "" : String(evt.event_id).slice(0, 100);
  await runAsync(db, "INSERT INTO mes_intake_rejects (tenant_id, source, event_id, reason, payload_json, received_at) VALUES (?, ?, ?, ?, ?, ?)", [Number(tenantId), source, eventId, reason, JSON.stringify(evt ?? null).slice(0, 4000), nowIso()]);
}

/** Accept a batch of machine events. `actor` is the posting user (checked against the machine's department); null for the system (the bus consumer). */
export async function ingestEvents(db, tenantId, events, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!Array.isArray(events) || !events.length) throw bad("events must be a list with at least one event");
  if (events.length > MAX_BATCH) throw bad(`At most ${MAX_BATCH} events in one request`, { received: events.length });
  const store = resolveTelemetryStore(db);
  const now = new Date();
  const results = [];
  for (let i = 0; i < events.length; i += 1) {
    const evt = events[i];
    const outcome = { index: i, event_id: evt?.event_id == null ? null : String(evt.event_id), status: "accepted" };
    try {
      const n = normalize(evt, now);
      const machine = await machineByCode(db, tenant, n.machine);
      if (!machine) throw new Error(`no active machine with code ${n.machine}`);
      if (actor) {
        try {
          await guardRecord(db, { tenantId: tenant, resource: R.intake, action: "create", objectType: OBJECT_TYPES.resource, row: machine });
        } catch (error) {
          if (error?.status === 403 || error?.status === 404) throw new Error(`not allowed to report for machine ${n.machine}`);
          throw error;
        }
      }
      const executionId = await executionUsing(db, tenant, machine.id, n.ts);
      if (n.type === "TELEMETRY") {
        const points = n.metrics.map(([metric, value]) => ({ resource_id: machine.id, metric, ts: n.ts, value, source: n.source, event_id: n.eventId }));
        const stored = await store.append(tenant, points);
        if (stored.inserted === 0) outcome.status = "duplicate";
      } else {
        try {
          await runAsync(
            db,
            `INSERT INTO mes_machine_events (tenant_id, organization_id, resource_id, kind, at, state, good, bad, source, event_id, execution_id, skew_seconds, received_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [tenant, machine.organization_id, machine.id, n.type, toStore(n.ts), n.state ?? "", n.good ?? 0, n.bad ?? 0, n.source, n.eventId, executionId, Math.round((now.getTime() - n.ts.getTime()) / 1000), nowIso()]
          );
        } catch (error) {
          if (!v.isUniqueViolation(error)) throw error;
          outcome.status = "duplicate";
        }
      }
    } catch (error) {
      outcome.status = "rejected";
      outcome.reason = error.message;
      await reject(db, tenant, evt, error.message);
    }
    results.push(outcome);
  }
  const summary = { accepted: results.filter((r) => r.status === "accepted").length, duplicate: results.filter((r) => r.status === "duplicate").length, rejected: results.filter((r) => r.status === "rejected").length };
  if (actor) await writeAuditAsync(db, { actor, action: "mes.intake.ingest", resourceType: OBJECT_TYPES.resource, resourceId: 0, ip, details: summary });
  return { ...summary, results, source_module: SOURCE_MODULE };
}

/**
 * Take what is waiting on an event-bus queue and ingest it. A message is one event, or `{ events: [...] }`. The queue belongs to one customer
 * (the bus topology gives each its own), so the tenant is the caller's, never read from a message. Works with a bus adapter that offers
 * `drain(queue, limit)` (the in-memory one does; a Kafka adapter supplies the same call).
 */
export async function drainIntakeQueue(bus, db, tenantId, { queue = "mes-intake", limit = 500 } = {}) {
  if (typeof bus?.drain !== "function") throw bad("This bus adapter cannot be drained");
  const messages = await bus.drain(queue, limit);
  const events = messages.flatMap((m) => {
    const body = m?.payload ?? m;
    return Array.isArray(body?.events) ? body.events : [body];
  });
  if (!events.length) return { accepted: 0, duplicate: 0, rejected: 0, results: [], source_module: SOURCE_MODULE };
  const out = { accepted: 0, duplicate: 0, rejected: 0, results: [] };
  for (let i = 0; i < events.length; i += MAX_BATCH) {
    const part = await ingestEvents(db, tenantId, events.slice(i, i + MAX_BATCH), null, null);
    out.accepted += part.accepted;
    out.duplicate += part.duplicate;
    out.rejected += part.rejected;
    out.results.push(...part.results);
  }
  return { ...out, source_module: SOURCE_MODULE };
}

// ── Reading ───────────────────────────────────────────────────────────────────

async function machineOf(db, tenantId, ref) {
  const key = String(ref ?? "").trim();
  const row = /^[0-9]+$/.test(key)
    ? await queryOneAsync(db, "SELECT * FROM mes_resources WHERE id = ? AND tenant_id = ?", [Number(key), Number(tenantId)])
    : await queryOneAsync(db, "SELECT * FROM mes_resources WHERE code = ? AND tenant_id = ?", [key.toUpperCase(), Number(tenantId)]);
  if (!row || row.resource_type !== "MACHINE") throw resourceNotFound(ref);
  await guardRecord(db, { tenantId, resource: R.resources, action: "read", objectType: OBJECT_TYPES.resource, row });
  return row;
}

function range(from, to, defaultHours) {
  try {
    const end = to ? parseInstant(to, "to") : new Date();
    const start = from ? parseInstant(from, "from") : new Date(end.getTime() - defaultHours * 3_600_000);
    if (end <= start) throw new Error("to must be after from");
    if ((end - start) / 86_400_000 > 31) throw new Error("The range may not be longer than 31 days");
    return { start, end };
  } catch (error) {
    throw bad(error.message);
  }
}

export async function listMachineEvents(db, tenantId, ref, { kind, from, to, executionId, page, pageSize } = {}) {
  const machine = await machineOf(db, tenantId, ref);
  const clauses = ["e.resource_id = ?"];
  const params = [machine.id];
  if (kind) {
    clauses.push("e.kind = ?");
    params.push(v.oneOf(String(kind).toUpperCase(), ["STATE", "COUNT"], { label: "kind", fail: bad }));
  }
  if (from || to) {
    const { start, end } = range(from, to, 24);
    clauses.push("e.at >= ? AND e.at <= ?");
    params.push(toStore(start), toStore(end));
  }
  if (executionId) {
    clauses.push("e.execution_id = ?");
    params.push(Number(executionId));
  }
  const { limit, offset } = v.pageOf({ page, pageSize });
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c FROM mes_machine_events e WHERE ${clauses.join(" AND ")}`, params)).c);
  const rows = await queryAllAsync(db, `SELECT e.* FROM mes_machine_events e WHERE ${clauses.join(" AND ")} ORDER BY e.at DESC, e.id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  return {
    machine: machine.code,
    items: rows.map((r) => ({ id: Number(r.id), kind: r.kind, at: toIso(fromStore(r.at)), state: r.state || null, good: r.kind === "COUNT" ? Number(r.good) : null, bad: r.kind === "COUNT" ? Number(r.bad) : null, source: r.source, event_id: r.event_id, execution_id: r.execution_id == null ? null : Number(r.execution_id), skew_seconds: Number(r.skew_seconds) })),
    total,
    page: Math.floor(offset / limit) + 1,
    page_size: limit,
    source_module: SOURCE_MODULE,
  };
}

/** Minutes the machine reported in each state in a range, from its state events; time before the first known state is not counted. */
export async function machineAvailability(db, tenantId, ref, { from, to } = {}) {
  const machine = await machineOf(db, tenantId, ref);
  const { start, end } = range(from, to, 24);
  const before = await queryOneAsync(db, "SELECT state, at FROM mes_machine_events WHERE resource_id = ? AND kind = 'STATE' AND at < ? ORDER BY at DESC, id DESC LIMIT 1", [machine.id, toStore(start)]);
  const inside = await queryAllAsync(db, "SELECT state, at FROM mes_machine_events WHERE resource_id = ? AND kind = 'STATE' AND at >= ? AND at <= ? ORDER BY at, id", [machine.id, toStore(start), toStore(end)]);
  const timeline = [];
  if (before) timeline.push({ state: before.state, at: start });
  for (const e of inside) timeline.push({ state: e.state, at: fromStore(e.at) });
  const minutes = Object.fromEntries(MACHINE_STATES.map((s) => [s, 0]));
  for (let i = 0; i < timeline.length; i += 1) {
    const until = i + 1 < timeline.length ? timeline[i + 1].at : end;
    minutes[timeline[i].state] += Math.max(0, (until - timeline[i].at) / 60_000);
  }
  for (const s of MACHINE_STATES) minutes[s] = Math.round(minutes[s] * 100) / 100;
  const observed = Math.round(Object.values(minutes).reduce((a, b) => a + b, 0) * 100) / 100;
  const last = timeline.length ? timeline[timeline.length - 1] : null;
  return {
    machine: machine.code,
    from: toIso(start),
    to: toIso(end),
    minutes_by_state: minutes,
    observed_minutes: observed,
    run_percent: observed > 0 ? Math.round((minutes.RUN / observed) * 1000) / 10 : null,
    last_state: last?.state ?? null,
    source_module: SOURCE_MODULE,
  };
}

export async function machineTelemetry(db, tenantId, ref, { metric, from, to, bucket = "hour" } = {}) {
  const machine = await machineOf(db, tenantId, ref);
  if (!metric || !METRIC.test(String(metric))) throw bad("metric is required (the name of the reading)");
  if (!BUCKETS.includes(bucket)) throw bad(`bucket must be one of ${BUCKETS.join(", ")}`);
  const { start, end } = range(from, to, 24);
  const store = resolveTelemetryStore(db);
  const points = await store.query(Number(tenantId), { resourceId: machine.id, metric: String(metric), from: start, to: end, bucket });
  return { machine: machine.code, metric: String(metric), bucket, from: toIso(start), to: toIso(end), points, store: store.code, source_module: SOURCE_MODULE };
}
