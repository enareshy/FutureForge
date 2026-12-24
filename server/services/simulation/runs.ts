// Simulation runs (D10): ask the simulator service to run a scenario, keep the answer, play it back. The service is the only place the model runs; this file builds
// what it is given (snapshot.ts), watches its progress, stores the result in plan_simulations (the one table a run writes) and can hand a what-if to the plan previews.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { writeAuditAsync } from "../audit.js";
import { createPreview, saveShiftsRunning, workCentres } from "../advanced-planning/previews.ts";
import { draftPlan, publishedPlan } from "../mes-core/layouts.ts";
import { buildScenario } from "./snapshot.ts";
import { describe, type Change } from "./scenario.ts";

type Db = any;
type Any = any;
const num = (x: unknown) => Number(x ?? 0);
const parse = (v: unknown, fallback: any) => { if (v == null) return fallback; if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return fallback; } };
const pollers = new Map<number, { stop: () => void }>();

const config = () => ({ url: String(process.env.SIMULATOR_URL || "").trim().replace(/\/+$/, ""), token: String(process.env.SIMULATOR_TOKEN || "") });
export const simulatorConfigured = () => Boolean(config().url);

async function remote(path: string, init: { method?: string; body?: unknown } = {}) {
  const { url, token } = config();
  if (!url) throw new HttpError(503, "The simulator is not switched on for this installation (SIMULATOR_URL). Ask your administrator to start it.");
  let res: Response;
  try {
    res = await fetch(`${url}${path}`, { method: init.method || "GET", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: init.body === undefined ? undefined : JSON.stringify(init.body), signal: AbortSignal.timeout(60_000) });
  } catch (error: any) {
    throw new HttpError(503, `The simulator could not be reached (${error?.cause?.code || error?.message}).`);
  }
  let body: Any = null;
  try { body = await res.json(); } catch { /* an error page */ }
  return { status: res.status, body };
}

/**
 * One run to the end, answered at once (the simulator's POST /simulate), for a snapshot already built. Nothing is stored here: the caller keeps what it
 * needs (D18 keeps the share of runs that kept the impacted orders on time). The simulator is the only place the model runs.
 */
export async function simulateNow(snapshot: unknown): Promise<{ meta: Any; kpis: Any }> {
  const r = await remote("/simulate", { method: "POST", body: snapshot });
  if (r.status !== 200 || !r.body) throw new HttpError(503, `The simulator answered ${r.status}${r.body?.error ? `: ${r.body.error}` : ""}`);
  const result = r.body.result ?? r.body;
  return { meta: result.meta ?? {}, kpis: result.kpis ?? {} };
}

/** Is the simulator there? Used by the screen to say so before anyone presses Run. */
export async function simulatorStatus() {
  if (!simulatorConfigured()) return { configured: false, ready: false, message: "The simulator is not switched on for this installation." };
  try {
    const r = await remote("/healthz");
    return { configured: true, ready: r.status === 200, message: r.status === 200 ? "" : "The simulator did not answer." };
  } catch (error: any) { return { configured: true, ready: false, message: error.message }; }
}

const publicRow = (r: Any) => ({
  id: num(r.id), name: r.name, status: r.status, progress: Math.round(num(r.progress) * 1000) / 1000, days: num(r.days), seed: num(r.seed),
  changes: parse(r.changes_json, []), warnings: parse(r.warnings_json, []), messages: parse(r.messages_json, []), error: r.error || "",
  kpis: parse(r.kpis_json, null), plan_preview_id: r.plan_preview_id == null ? null : num(r.plan_preview_id),
  created_at: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at, finished_at: r.finished_at instanceof Date ? r.finished_at.toISOString() : r.finished_at ?? null,
});
const COLUMNS = "id, name, status, progress, days, seed, changes_json, warnings_json, messages_json, error, kpis_json, plan_preview_id, created_at, finished_at, remote_id";

export async function listRuns(db: Db, tenantId: number) {
  const rows = await queryAllAsync(db, `SELECT ${COLUMNS} FROM plan_simulations WHERE tenant_id = ? ORDER BY id DESC LIMIT 60`, [Number(tenantId)]);
  return { items: rows.map(publicRow) };
}

async function row(db: Db, tenant: number, id: unknown) {
  const r = await queryOneAsync(db, `SELECT ${COLUMNS} FROM plan_simulations WHERE id = ? AND tenant_id = ?`, [Number(id), tenant]);
  if (!r) throw new HttpError(404, "Simulation not found");
  // a run that was left running when the server restarted cannot finish: say so instead of showing progress forever
  if (r.status === "Running" && !pollers.has(num(r.id))) {
    await runAsync(db, "UPDATE plan_simulations SET status = 'Failed', error = 'The run was interrupted when the server restarted. Run it again.', finished_at = now() WHERE id = ? AND status = 'Running'", [num(r.id)]);
    return { ...r, status: "Failed", error: "The run was interrupted when the server restarted. Run it again." };
  }
  return r;
}

export async function getRun(db: Db, tenantId: number, id: unknown) {
  return publicRow(await row(db, Number(tenantId), id));
}

/** The event log, the meta needed to read it and the layout that was simulated: what the 3D playback needs. */
export async function runLog(db: Db, tenantId: number, id: unknown) {
  const r = await row(db, Number(tenantId), id);
  if (r.status !== "Done") throw new HttpError(409, "This simulation has no result yet");
  const full = await queryOneAsync(db, "SELECT meta_json, events_json, layout_json FROM plan_simulations WHERE id = ? AND tenant_id = ?", [num(r.id), Number(tenantId)]);
  return { id: num(r.id), name: r.name, days: num(r.days), meta: parse(full.meta_json, null), events: parse(full.events_json, []), layout: parse(full.layout_json, null) };
}

function watch(db: Db, id: number, remoteId: string) {
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    try {
      const r = await remote(`/runs/${remoteId}`);
      const b = r.body || {};
      if (r.status === 404) { await runAsync(db, "UPDATE plan_simulations SET status = 'Failed', error = 'The simulator forgot this run.', finished_at = now() WHERE id = ? AND status = 'Running'", [id]); return stop(); }
      if (b.status === "running") { await runAsync(db, "UPDATE plan_simulations SET progress = ? WHERE id = ? AND status = 'Running'", [num(b.progress), id]); return void setTimeout(tick, 400); }
      if (b.status === "done") {
        const result = b.result;
        await runAsync(db, "UPDATE plan_simulations SET status = 'Done', progress = 1, meta_json = ?::jsonb, kpis_json = ?::jsonb, events_json = ?::jsonb, finished_at = now() WHERE id = ? AND status = 'Running'", [JSON.stringify(result.meta), JSON.stringify(result.kpis), JSON.stringify(result.events), id]);
      } else if (b.status === "refused") {
        await runAsync(db, "UPDATE plan_simulations SET status = 'Refused', messages_json = ?::jsonb, error = ?, finished_at = now() WHERE id = ? AND status = 'Running'", [JSON.stringify(b.messages || []), String(b.error || ""), id]);
      } else if (b.status === "cancelled") {
        await runAsync(db, "UPDATE plan_simulations SET status = 'Cancelled', finished_at = now() WHERE id = ? AND status = 'Running'", [id]);
      } else {
        await runAsync(db, "UPDATE plan_simulations SET status = 'Failed', error = ?, finished_at = now() WHERE id = ? AND status = 'Running'", [String(b.error || "The simulator failed").slice(0, 500), id]);
      }
      stop();
    } catch (error: any) {
      await runAsync(db, "UPDATE plan_simulations SET status = 'Failed', error = ?, finished_at = now() WHERE id = ? AND status = 'Running'", [String(error?.message || error).slice(0, 500), id]).catch(() => undefined);
      stop();
    }
  };
  const stop = () => { stopped = true; pollers.delete(id); };
  pollers.set(id, { stop });
  setTimeout(tick, 200);
}

/** Start a run: the scenario is built on a copy of what the factory holds, sent to the simulator, and watched until it ends. Nothing live is changed. */
export async function startRun(db: Db, tenantId: number, body: { name?: string; days?: number; seed?: number; changes?: Change[]; layout?: "published" | "draft" } = {}, actor: any = null, ip: string | null = null) {
  const tenant = Number(tenantId);
  if (!simulatorConfigured()) throw new HttpError(503, "The simulator is not switched on for this installation (SIMULATOR_URL). Ask your administrator to start it.");
  const name = String(body.name ?? "").trim().slice(0, 80) || (body.changes?.length ? "What-if" : "Baseline");
  const built = await buildScenario(db, tenant, { days: Number(body.days ?? 30), seed: Number(body.seed ?? 1), name, changes: Array.isArray(body.changes) ? body.changes : [], layout: body.layout === "draft" ? "draft" : "published" });
  const made = await queryOneAsync(db, "INSERT INTO plan_simulations (tenant_id, name, days, seed, changes_json, warnings_json, layout_json, created_by) VALUES (?, ?, ?, ?, ?::jsonb, ?::jsonb, ?::jsonb, ?) RETURNING id", [tenant, name, built.snapshot.days, built.snapshot.seed, JSON.stringify(built.changes), JSON.stringify(built.warnings), JSON.stringify(built.layout), actor?.id ?? null]);
  const id = num(made.id);
  try {
    const sent = await remote("/runs", { method: "POST", body: built.snapshot });
    if (sent.status === 422) {
      await runAsync(db, "UPDATE plan_simulations SET status = 'Refused', messages_json = ?::jsonb, error = ?, finished_at = now() WHERE id = ?", [JSON.stringify(sent.body?.messages || []), String(sent.body?.error || ""), id]);
    } else if (sent.status !== 202 || !sent.body?.id) {
      throw new HttpError(503, `The simulator answered ${sent.status}${sent.body?.error ? `: ${sent.body.error}` : ""}`);
    } else {
      await runAsync(db, "UPDATE plan_simulations SET remote_id = ? WHERE id = ?", [String(sent.body.id), id]);
      watch(db, id, String(sent.body.id));
    }
  } catch (error: any) {
    await runAsync(db, "UPDATE plan_simulations SET status = 'Failed', error = ?, finished_at = now() WHERE id = ?", [String(error?.message || error).slice(0, 500), id]);
  }
  await writeAuditAsync(db, { actor, action: "advanced_planning.simulation.run", resourceType: "plan_simulation", resourceId: id, ip, details: { name, days: built.snapshot.days, changes: built.changes.length } });
  return getRun(db, tenant, id);
}

export async function cancelRun(db: Db, tenantId: number, id: unknown) {
  const r = await row(db, Number(tenantId), id);
  if (r.status !== "Running") return publicRow(r);
  if (r.remote_id) await remote(`/runs/${r.remote_id}`, { method: "DELETE" }).catch(() => undefined);
  await runAsync(db, "UPDATE plan_simulations SET status = 'Cancelled', finished_at = now() WHERE id = ? AND status = 'Running'", [num(r.id)]);
  pollers.get(num(r.id))?.stop();
  return getRun(db, tenantId, id);
}

/**
 * "Make this a plan preview": what in the what-if the plan can take is put to the plan previews (a shift added at a work centre switches on one of its defined
 * shifts, then the plan is worked out again); the rest is written into the preview's note. Only the plan owner commits; a changed layout is published in the plant world.
 */
export async function makePlanPreview(db: Db, tenantId: number, id: unknown, actor: any = null, ip: string | null = null) {
  const tenant = Number(tenantId);
  const run = publicRow(await row(db, tenant, id));
  if (run.status !== "Done") throw new HttpError(409, "Only a finished simulation can become a plan preview");
  const applied: string[] = [], left: string[] = [];
  let preview: Any = null;
  for (const c of run.changes as Change[]) {
    if (c.kind === "add_shift") {
      const centre = (await workCentres(db, tenant)).find((w: Any) => w.code === c.work_centre);
      if (centre && centre.shifts_defined > centre.shifts_running) {
        const out = await saveShiftsRunning(db, tenant, String(centre.node_id), { shifts_running: centre.shifts_running + 1 }, actor, ip);
        preview = out.preview;
        applied.push(`${describe(c)}: shifts running at ${c.work_centre} ${centre.shifts_running} → ${centre.shifts_running + 1}`);
        continue;
      }
      left.push(`${describe(c)}: define the shift in the factory calendar of ${c.work_centre} first, then switch it on in Planning inputs`);
    } else if (c.kind === "move_item" || c.kind === "add_machine") left.push(`${describe(c)}: a changed layout is published in the plant world, not in the plan`);
    else left.push(`${describe(c)}: not a planning input; set it where it belongs`);
  }
  const k = run.kpis;
  const note = `From simulation "${run.name}" (${run.days} days): ${k ? `${k.throughput_per_day} units a day, ${k.late_orders} late orders` : "no KPIs"}. ${applied.length ? `Applied: ${applied.join("; ")}. ` : ""}${left.length ? `Not applied: ${left.join("; ")}.` : ""}`.slice(0, 300);
  if (!preview) preview = await createPreview(db, tenant, { name: `Simulation: ${run.name}`.slice(0, 100), source: "manual", change_note: note }, actor, ip, { wait: false });
  await runAsync(db, "UPDATE plan_simulations SET plan_preview_id = ? WHERE id = ? AND tenant_id = ?", [num(preview.id), num(run.id), tenant]);
  await writeAuditAsync(db, { actor, action: "advanced_planning.simulation.plan_preview", resourceType: "plan_simulation", resourceId: num(run.id), ip, details: { preview_id: num(preview.id), applied: applied.length, left: left.length } });
  return { preview, applied, not_applied: left, note };
}

/** What the scenario screen offers to change: work centres, machines and racks with their places, open orders. */
export async function scenarioOptions(db: Db, tenantId: number) {
  const built = await buildScenario(db, Number(tenantId), { days: 1, seed: 1, name: "options" });
  const s = built.snapshot;
  // the layouts a run may use: the published one, and the draft when there is one and the caller may read it (the layout role)
  const pub = await publishedPlan(db, Number(tenantId)).catch(() => null);
  const draft = await draftPlan(db, Number(tenantId)).catch(() => null);
  return {
    layouts: { published: pub ? { version: pub.version } : null, draft: draft ? { version: draft.version, unlinked: draft.unlinked } : null },
    work_centres: s.work_centres.map((w: Any) => ({ code: w.code, name: w.name })),
    machines: built.layout.items.filter((i: Any) => i.kind === "machine").map((i: Any) => ({ code: i.code, name: i.name, work_centre: s.machines.find((m: Any) => m.code === i.code)?.wc, x: i.x, y: i.y, r: i.r, w: i.w, d: i.d, model: i.model })),
    fixtures: built.layout.items.filter((i: Any) => i.kind === "fixture").map((i: Any) => ({ code: i.code, name: i.name, zone: i.zone, model: i.model, x: i.x, y: i.y, r: i.r, w: i.w, d: i.d })),
    orders: s.orders.map((o: Any) => ({ number: o.number, item: o.item, qty: o.qty })),
    items: [...new Set(s.orders.map((o: Any) => o.item))],
    layout: built.layout,
    warnings: built.warnings,
  };
}
