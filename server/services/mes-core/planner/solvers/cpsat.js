// The constraint solver client (docs/PLANNER_SOLVER.md). The planner-solver service, run beside the platform, decides the order of work orders on the machines with a
// constraint-programming model; this client sends it a reduced problem, places the order it returns with the exact list solver (so calendars, bookings, needs and
// predecessors are all still kept), and keeps the better of that and the in-process optimiser. If the service is not configured, is unreachable, slow or wrong, the run is
// not lost: the optimiser's schedule is returned and `kpis.cpsat.reason` says why.
import { listSolver } from "./list.js";
import { optimiseSolver, scoreProposal } from "./optimise.js";

const MIN = 60000;
const MAX_OPERATIONS = 3000;
const DAY_MINUTES = 7 * 24 * 60;

const clockMinutes = (hhmm) => { const [h, m] = String(hhmm || "0:0").split(":").map(Number); return (h || 0) * 60 + (m || 0); };
/** How much longer than its working time an operation takes on the wall clock: the week over the working minutes of the work centre's shifts (1 for no calendar). */
function stretch(problem, nodeId) {
  const cal = nodeId == null ? null : problem.calendars?.[nodeId];
  if (!cal || !(cal.shifts || []).length) return 1;
  let weekly = 0;
  for (const s of cal.shifts) {
    const days = String(s.weekdays || "1,2,3,4,5").split(",").filter(Boolean).length;
    let len = clockMinutes(s.end_time) - clockMinutes(s.start_time);
    if (len <= 0) len += 24 * 60; // a shift past midnight
    weekly += days * Math.max(0, len - Number(s.break_minutes || 0));
  }
  return weekly > 0 ? Math.min(20, Math.max(1, DAY_MINUTES / weekly)) : 1;
}

/** What the model needs: the operations to place (grouped by work order), what is already booked per machine, and the changeover matrix. */
function payloadFor(problem, profile) {
  const now = Date.parse(problem.now);
  const mins = (t) => Math.ceil((Date.parse(t) - now) / MIN);
  const movable = (o) => !o.frozen && (profile.mode === "REPLAN" || o.plannedStart == null) && o.status === "PENDING";
  const byWo = new Map();
  for (const o of problem.operations) { if (!byWo.has(o.workOrderId)) byWo.set(o.workOrderId, []); byWo.get(o.workOrderId).push(o); }
  const workOrders = [];
  const placing = new Set();
  for (const list of byWo.values()) {
    list.sort((a, b) => a.sequence - b.sequence);
    const ops = [];
    for (const o of list.filter(movable)) {
      const before = list.filter((x) => x.sequence < o.sequence && !movable(x) && x.plannedEnd).map((x) => mins(x.plannedEnd));
      const need = o.needs.find((n) => n.type === "MACHINE");
      const waits = profile.material === "WAIT" && o.materialReadyAt ? [mins(o.materialReadyAt)] : [];
      ops.push({ id: o.id, sequence: o.sequence, minutes: Math.max(1, o.plannedMinutes) * stretch(problem, o.nodeId), machines: need ? need.eligibleIds.map(String) : [], group: o.setupGroup || "", nodeId: o.nodeId, release: Math.max(0, ...before, ...waits) });
      placing.add(o.id);
    }
    if (ops.length) workOrders.push({ id: list[0].workOrderNumber, due: list[0].dueDate ? mins(list[0].dueDate) : null, ops });
  }
  const busy = {};
  for (const b of problem.bookings || []) {
    if (b.operationId != null && placing.has(b.operationId)) continue; // being placed again: not in the way
    const end = mins(b.end);
    if (end <= 0) continue;
    (busy[b.resourceId] ||= []).push([Math.max(0, mins(b.start)), end]);
  }
  return { workOrders, busy, changeovers: problem.changeovers || [], weights: profile.weights || undefined, timeLimitSeconds: profile.timeLimitSeconds ?? 5, seed: 1, count: placing.size };
}

export async function cpsatSolver(problem, profile = problem.profile) {
  const env = process.env;
  const url = String(env.PLANNER_SOLVER_URL || "").trim().replace(/\/+$/, "");
  const baseline = optimiseSolver(problem, { ...profile, solver: "optimise" });
  const weights = profile.weights || {};
  const baselineScore = scoreProposal(baseline, weights);
  const result = (extra) => ({ ...baseline, kpis: { ...baseline.kpis, cpsat: { used: false, baseline: baselineScore, ...extra } } });
  if (!url) return result({ reason: "the constraint solver is not configured (PLANNER_SOLVER_URL): the optimiser's schedule is used" });
  const payload = payloadFor(problem, profile);
  if (!payload.count) return result({ reason: "nothing to place: the optimiser's schedule is used" });
  if (payload.count > MAX_OPERATIONS) return result({ reason: `${payload.count} operations is more than the constraint solver is sent (${MAX_OPERATIONS}): the optimiser's schedule is used` });
  const { count, ...body } = payload;
  const timeout = Number(env.PLANNER_SOLVER_TIMEOUT_MS) || (Number(payload.timeLimitSeconds) + 20) * 1000;
  let answer;
  try {
    const res = await fetch(`${url}/solve`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.PLANNER_SOLVER_TOKEN || ""}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
    if (!res.ok) return result({ reason: `the constraint solver answered ${res.status}: the optimiser's schedule is used` });
    try { answer = await res.json(); } catch { return result({ reason: "the constraint solver's answer is not valid JSON: the optimiser's schedule is used" }); }
  } catch (error) {
    const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
    return result({ reason: timedOut ? `the constraint solver timed out after ${Math.round(timeout / 1000)} s: the optimiser's schedule is used` : `the constraint solver could not be reached (${error?.cause?.code || error?.message}): the optimiser's schedule is used` });
  }
  if (!answer || !Array.isArray(answer.sequence) || !answer.sequence.length) return result({ reason: `the constraint solver found no sequence (${answer?.status || "no status"}): the optimiser's schedule is used`, status: answer?.status });
  const candidate = listSolver(problem, { ...profile, solver: "list", rule: "SEQUENCE", sequence: answer.sequence.map(String) });
  const score = scoreProposal(candidate, weights);
  const info = { baseline: baselineScore, score, status: answer.status, objective: answer.objective ?? null, bound: answer.bound ?? null, seconds: answer.seconds ?? null };
  if (score < baselineScore) return { ...candidate, kpis: { ...candidate.kpis, optimiser: baseline.kpis.optimiser, cpsat: { used: true, ...info } } };
  return result({ ...info, reason: "the constraint solver's schedule was not better than the optimiser's: the optimiser's schedule is used" });
}
