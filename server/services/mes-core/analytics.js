// Production analytics (docs/MES_CORE.md, "Analytics"): what the executions that ended in a period add up to. Yield, run and pause time, downtime
// by reason, and OEE, grouped by day, machine, operation or work order. Everything is derived from what operators recorded (and what the terminal
// stamped); machine events are not used, so a company that is not automated gets the same figures as one that is.
//
// OEE here is the usual product, with the plant's own definitions stated:
//   planned time  = elapsed time of the executions less BREAK pauses
//   availability  = run time / planned time          (run time = elapsed less every pause; setup, waiting and maintenance are downtime)
//   performance   = ideal time / run time, at most 1  (ideal = the plan's run minutes per unit x units made, accepted + rejected)
//   quality       = accepted / (accepted + rejected)
//   OEE           = availability x performance x quality   (empty when any part cannot be worked out)
// Only executions the caller may read are counted (department rules), and only ended ones: an open execution has no result yet.
import { queryAllAsync } from "../../db-async.js";
import { listFilter } from "../access-control/engine.js";
import { MES_CORE_RESOURCES as R, OBJECT_TYPES, SOURCE_MODULE } from "./constants.js";
import { invalidExecution } from "./errors.js";
import { fromStore, parseInstant, toIso, toStore } from "./time.js";

const GROUPS = ["day", "machine", "operation", "work_order"];
const DOWNTIME = ["SETUP", "WAITING_MATERIAL", "WAITING_MACHINE", "MAINTENANCE", "OTHER"];
const MAX_EXECUTIONS = 20000;
const MAX_SPAN_MS = 366 * 86_400_000;
const round = (n, d = 2) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10 ** d) / 10 ** d);
const minutes = (a, b) => Math.max(0, (fromStore(b) - fromStore(a)) / 60000);

function period({ from, to }) {
  const end = to ? parseInstantOr(to, "to") : new Date(Date.now() + 2000); // timestamps are in whole seconds: "now" must include what happened in this second
  const start = from ? parseInstantOr(from, "from") : new Date(end.getTime() - 30 * 86_400_000);
  if (start >= end) throw invalidExecution("from must be before to");
  if (end - start > MAX_SPAN_MS) throw invalidExecution("The period is at most 366 days");
  return { start, end };
}
function parseInstantOr(value, label) {
  const text = String(value).trim();
  try {
    return parseInstant(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text} 00:00` : text, label); // a bare date is midnight UTC
  } catch (error) {
    throw invalidExecution(error.message);
  }
}

const empty = () => ({ executions: 0, accepted: 0, rejected: 0, elapsed: 0, paused: 0, brk: 0, ideal: 0, downtimeBy: {} });

function figures(t) {
  const made = t.accepted + t.rejected;
  const planned = t.elapsed - t.brk;
  const run = Math.max(0, t.elapsed - t.paused);
  const availability = planned > 0 ? run / planned : null;
  const performance = run > 0 && t.ideal > 0 ? Math.min(1, t.ideal / run) : null;
  const quality = made > 0 ? t.accepted / made : null;
  const oee = availability != null && performance != null && quality != null ? availability * performance * quality : null;
  const downtime = Object.values(t.downtimeBy).reduce((a, b) => a + b, 0);
  return {
    executions: t.executions,
    accepted: round(t.accepted, 3),
    rejected: round(t.rejected, 3),
    yield: round(quality, 4),
    elapsed_minutes: round(t.elapsed),
    run_minutes: round(run),
    pause_minutes: round(t.paused),
    downtime_minutes: round(downtime),
    ideal_minutes: round(t.ideal),
    availability: round(availability, 4),
    performance: round(performance, 4),
    quality: round(quality, 4),
    oee: round(oee, 4),
  };
}

export async function productionAnalytics(db, tenantId, query = {}) {
  const groupBy = String(query.group_by || "day").trim().toLowerCase();
  if (!GROUPS.includes(groupBy)) throw invalidExecution(`group_by must be one of ${GROUPS.join(", ")}`);
  const { start, end } = period(query);
  const clauses = ["e.tenant_id = ?", "e.status = 'ENDED'", "e.ended_at >= ?", "e.ended_at < ?"];
  const params = [Number(tenantId), toStore(start), toStore(end)];
  if (query.work_order) {
    clauses.push("w.number = ?");
    params.push(String(query.work_order).trim());
  }
  if (query.operation) {
    clauses.push("o.code = ?");
    params.push(String(query.operation).trim());
  }
  if (query.machine) {
    clauses.push("EXISTS (SELECT 1 FROM mes_execution_resources x JOIN mes_resources r ON r.id = x.resource_id WHERE x.execution_id = e.id AND x.resource_type = 'MACHINE' AND r.code = ?)");
    params.push(String(query.machine).trim());
  }
  const access = await listFilter(db, { tenantId, resource: R.execution, objectType: OBJECT_TYPES.execution, orgColumn: "e.organization_id", idColumn: "e.id" });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const rows = await queryAllAsync(
    db,
    `SELECT e.id, e.started_at, e.ended_at, e.qty_accepted, e.qty_rejected, e.reject_reason, w.number AS wo_number, o.code AS op_code, p.run_minutes_per_unit,
            (SELECT string_agg(r.code, ',' ORDER BY r.code) FROM mes_execution_resources x JOIN mes_resources r ON r.id = x.resource_id WHERE x.execution_id = e.id AND x.resource_type = 'MACHINE') AS machines
     FROM mes_operation_executions e
     JOIN mes_work_orders w ON w.id = e.work_order_id
     JOIN mes_work_order_operations o ON o.id = e.work_order_operation_id
     JOIN mes_operations p ON p.id = o.plan_operation_id
     WHERE ${clauses.join(" AND ")} ORDER BY e.ended_at, e.id LIMIT ?`,
    [...params, MAX_EXECUTIONS + 1]
  );
  const truncated = rows.length > MAX_EXECUTIONS;
  const used = rows.slice(0, MAX_EXECUTIONS);
  const pauses = new Map();
  for (let i = 0; i < used.length; i += 500) {
    const ids = used.slice(i, i + 500).map((r) => Number(r.id));
    const found = await queryAllAsync(db, `SELECT execution_id, kind, started_at, ended_at FROM mes_execution_pauses WHERE execution_id IN (${ids.map(() => "?").join(",")})`, ids);
    for (const p of found) {
      if (!pauses.has(Number(p.execution_id))) pauses.set(Number(p.execution_id), []);
      pauses.get(Number(p.execution_id)).push(p);
    }
  }

  const total = empty();
  const groups = new Map();
  const reasons = new Map();
  const scrap = new Map();
  for (const row of used) {
    const elapsed = minutes(row.started_at, row.ended_at);
    const mine = { paused: 0, brk: 0, by: {} };
    for (const p of pauses.get(Number(row.id)) || []) {
      const m = minutes(p.started_at, p.ended_at || row.ended_at);
      mine.paused += m;
      if (p.kind === "BREAK") mine.brk += m;
      else mine.by[p.kind] = (mine.by[p.kind] || 0) + m;
      const r = reasons.get(p.kind) || { minutes: 0, count: 0 };
      r.minutes += m;
      r.count += 1;
      reasons.set(p.kind, r);
    }
    const accepted = Number(row.qty_accepted || 0);
    const rejected = Number(row.qty_rejected || 0);
    if (rejected > 0) {
      const why = String(row.reject_reason || "").trim().toLowerCase() || "(no reason given)";
      const entry = scrap.get(why) || { quantity: 0, count: 0 };
      entry.quantity += rejected;
      entry.count += 1;
      scrap.set(why, entry);
    }
    const ideal = Number(row.run_minutes_per_unit || 0) * (accepted + rejected);
    const keys =
      groupBy === "day" ? [String(row.ended_at).slice(0, 10)] : groupBy === "operation" ? [row.op_code] : groupBy === "work_order" ? [row.wo_number] : row.machines ? row.machines.split(",") : ["(no machine)"];
    const targets = [total, ...keys.map((k) => groups.get(k) || groups.set(k, empty()).get(k))];
    // An execution on two machines counts once in the total and in each machine's own line.
    for (const t of targets) {
      t.executions += 1;
      t.accepted += accepted;
      t.rejected += rejected;
      t.elapsed += elapsed;
      t.paused += mine.paused;
      t.brk += mine.brk;
      t.ideal += ideal;
      for (const [k, m] of Object.entries(mine.by)) t.downtimeBy[k] = (t.downtimeBy[k] || 0) + m;
    }
  }
  const lines = [...groups.entries()].map(([key, t]) => ({ key, ...figures(t) })).sort((a, b) => (groupBy === "day" ? a.key.localeCompare(b.key) : b.run_minutes - a.run_minutes));
  return {
    source_module: SOURCE_MODULE,
    from: toIso(start),
    to: toIso(end),
    group_by: groupBy,
    truncated,
    totals: figures(total),
    groups: lines,
    downtime: [...reasons.entries()]
      .filter(([kind]) => kind !== "BREAK")
      .map(([kind, r]) => ({ kind, minutes: round(r.minutes), count: r.count }))
      .sort((a, b) => b.minutes - a.minutes),
    scrap: [...scrap.entries()].map(([reason, r]) => ({ reason, quantity: round(r.quantity, 3), count: r.count })).sort((a, b) => b.quantity - a.quantity),
    definitions: { downtime_kinds: DOWNTIME, planned_time: "elapsed less BREAK pauses", oee: "availability x performance x quality" },
  };
}
