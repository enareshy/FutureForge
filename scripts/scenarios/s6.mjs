import { makeRun, get, post, put, patch, must, needs, err, items, sleep, today } from "./lib.mjs";
const { step, save, state: S } = makeRun("S6");
const T = "TST-NK3", PV = "/api/advanced-planning", M = "/api/v1/mes-core", AD = "sample.admin", SUP = "sample.supervisor";
await step(1, async () => {
  const s = await get(AD, `${M}/world/state`), sc = await get(AD, `${M}/world/scene`), o = await get(AD, `${M}/world/orders`);
  must(s.ok && sc.ok && o.ok, `${err(s)} ${err(sc)} ${err(o)}`);
  const states = {}; for (const m of (s.body.machines ?? s.body.resources ?? [])) states[m.state ?? m.status] = (states[m.state ?? m.status] || 0) + 1;
  const first = items(o.body)[0]; const flow = first ? await get(AD, `${M}/world/flow/${first.number}`) : null;
  return `machines ${JSON.stringify(states)}; ${items(o.body).length} orders; route of ${first?.number}: ${flow?.status}`;
});
await step(2, async () => {
  const r = await post(AD, `${PV}/test-events/machine-down`, { machine: "PAINT-1" }); must(r.ok, err(r)); S.down = r.body; // the paint booth: the one machine of its centre, so its work cannot move elsewhere
  return `down: ${r.body.machine ?? r.body.resource ?? JSON.stringify(r.body).slice(0, 80)}`;
});
await step(3, async () => {
  let a = null; for (let i = 0; i < 30 && !a; i++) { a = items((await get("sample.planner", `${PV}/alerts?status=open`)).body).find((x) => /machine|down|PAINT|stopp/i.test(`${x.title} ${x.cause}`)); if (!a) await sleep(1000); }
  needs(a, "no alert for the machine");
  S.alert = a; return `"${a.title}" — ${a.cause}`;
});
await step(4, async () => {
  const wos = items((await get(SUP, `${M}/work-orders?status=RELEASED&page_size=50`)).body);
  let moved = null;
  for (const w of wos) {
    const ops = (await get(SUP, `${M}/work-orders/${w.number}`)).body.operations ?? [];
    const op = ops.find((o) => o.status === "PENDING"); if (!op) continue;
    const at = new Date(Date.now() + 3 * 86400000); at.setUTCHours(14, 0, 0, 0);
    const r = await post(SUP, `${M}/work-orders/${w.number}/operations/${op.id}/schedule`, { start: at.toISOString() });
    if (r.ok) { moved = `${w.number} ${op.code} -> ${r.body.operation.planned_start}`; break; }
  }
  must(moved, "no operation could be moved");
  return moved;
});
await step(5, async () => {
  const out = []; for (const st of ["RELEASED", "DRAFT"]) out.push(`${st} ${(await get(SUP, `${M}/work-orders?status=${st}&page_size=1`)).body.total}`);
  const od = await get(SUP, `${M}/work-orders?overdue=true&page_size=1`);
  return `${out.join(", ")}, overdue ${od.body.total ?? od.status}`;
});
await step(6, async () => {
  // a maintenance request for the machine that is down (a service request names a machine or a finished unit)
  const r = await post("sample.maintenance", `${M}/service/requests`, { title: `${T} booth fan failed`, description: `${T} booth fan failed`, priority: 2, machine: "PAINT-1" });
  must(r.ok, err(r)); S.sr = r.body; return `${r.body.number} ${r.body.status} for ${r.body.machine?.code} ${r.body.machine?.name} (${r.body.machine?.status})`;
});
await step(7, async () => {
  needs(S.sr, "no request");
  const seen = [];
  for (const s of ["plan", "start", "actions", "complete"]) { const r = await post("sample.maintenance", `${M}/service/requests/${S.sr.number}/${s}`, s === "plan" ? { planned_start: new Date().toISOString() } : s === "actions" ? { kind: "REPAIR", note: "fan bearing replaced", minutes: 40 } : s === "complete" ? { summary: "fan replaced" } : {}); must(r.ok, `${s}: ${err(r)}`); seen.push(r.body.status ?? `work ${r.body.kind}`); }
  return `status ${seen.join(" -> ")}`;
});
await step(8, async () => {
  const r = await post(AD, `${PV}/test-events/machine-up`, {}); must(r.ok, err(r));
  let open = true; for (let i = 0; i < 60 && open; i++) { await sleep(1000); open = S.alert ? items((await get("sample.planner", `${PV}/alerts?status=open`)).body).some((a) => a.id === S.alert.id) : false; }
  return [open ? "Fail" : "Pass", `machine back up; the alert ${open ? "is still open" : "cleared by itself"}`];
});
await step(9, async () => { const r = await get(SUP, `${M}/analytics/production`); must(r.ok, err(r)); return `analytics: ${Object.keys(r.body).slice(0, 8).join(", ")}`; });
await step(10, async () => { const r = await get(SUP, `${M}/resources?resource_type=OPERATOR&page_size=50`); must(r.ok, err(r)); const n = items(r.body); return `${n.length} operators: ${n.slice(0, 4).map((x) => x.name).join(", ")}`; });
await step(11, async () => {
  const site = items((await get(AD, `${M}/factory/nodes?node_type=SITE`)).body)[0] ?? (await get(AD, `${M}/factory/nodes/MAIN`)).body;
  const hol = new Date(Date.now() + 20 * 86400000).toISOString().slice(0, 10);
  const c = await post(AD, `${M}/factory/nodes/${site.id ?? "MAIN"}/calendar-exceptions`, { date: hol, reason: `${T} holiday` });
  const l = await post(AD, `${M}/stock/locations`, { code: `${T}-RACK-1`, name: `${T} rack` });
  must(c.ok && l.ok, `closed date ${err(c)}; location ${err(l)}`);
  return `closed ${hol}; location ${T}-RACK-1`;
});
await step(12, async () => {
  const site = (await get(AD, `${M}/factory/nodes/MAIN`)).body;
  const d = await post(AD, `${M}/layouts/site/${site.id}/draft`, {}); must(d.ok, `draft: ${err(d)}`);
  const lay = d.body; const objs = lay.objects ?? [];
  const m = objs.find((o) => o.type === "machine"), other = objs.find((o) => o.type === "machine" && o !== m);
  const moved = objs.map((o) => (o === m ? { ...o, x: other.x, y: other.y } : o));
  const bad = await put(AD, `${M}/layouts/${lay.id}`, { version: lay.version, objects: moved, name: `${T} moved mill` });
  const issues = bad.body?.issues ?? [];
  const pub = await post(AD, `${M}/layouts/${lay.id}/publish`, { version: bad.body?.version ?? lay.version });
  const good = await put(AD, `${M}/layouts/${lay.id}`, { version: bad.body?.version ?? lay.version, objects: objs, name: `${T} moved mill` });
  return [issues.length && !pub.ok && good.ok ? "Pass" : "Fail", `clash: ${issues.length} problem(s); publish ${pub.ok ? "allowed (should be refused)" : "refused"}; undone and saved as draft ${good.status}`];
});
await step(13, async () => {
  const st = (await get(AD, `${PV}/simulation/status`)).body;
  if (!st?.configured || !st?.ready) return ["Blocked", `the simulator is not running on the demo: ${JSON.stringify(st).slice(0, 100)}`];
  const opts = (await get(AD, `${PV}/simulation/options`)).body;
  const layout = opts?.layouts?.draft ? "draft" : "published";
  const start = async (name, lay) => { const r = await post(AD, `${PV}/simulation/runs`, { name, days: 30, layout: lay }); must(r.ok, `${name}: ${err(r)}`); return r.body; };
  const wait = async (run) => { let r = run; for (let i = 0; i < 120 && !["Done", "Failed", "Cancelled"].includes(r.status); i++) { await sleep(2000); r = (await get(AD, `${PV}/simulation/runs/${run.id}`)).body; } return r; };
  const base = await wait(await start("As it is", "published"));
  const moved = await wait(await start(`${T} moved mill`, layout));
  must(base.status === "Done" && moved.status === "Done", `runs: as it is ${base.status}${base.error ? " " + base.error : ""}, moved ${moved.status}${moved.error ? " " + moved.error : ""}`);
  const log = await get(AD, `${PV}/simulation/runs/${moved.id}/log`);
  const pv = await post(AD, `${PV}/simulation/runs/${moved.id}/plan-preview`, {});
  return [log.ok && pv.ok ? "Pass" : "Fail", `both runs done (layout ${layout}); replay ${(log.body?.events ?? []).length} events; plan preview ${pv.ok ? (pv.body.number ?? pv.body.id ?? "made") : err(pv)}`];
});
await step(14, async () => {
  const site = (await get(AD, `${M}/factory/nodes/MAIN`)).body;
  const n = await post(AD, `${M}/factory/nodes`, { node_type: "CELL", code: "TST-NK3-CELL", name: `${T} cell`, parent_id: site.id });
  return [n.ok ? "Pass" : "Fail", n.ok ? `cell ${n.body.code} under Main plant` : err(n)];
});
await step(15, async () => {
  const PI = "sample.maintenance"; // maintenance runs the predictions (persona.maintenance.predictions); the model set-up stays the administrator's
  const s = await post(PI, "/api/v1/predictive-intelligence/use-cases/seed", {});
  const uc = items((await get(PI, "/api/v1/predictive-intelligence/use-cases")).body)[0];
  needs(uc, `no use case: seed ${err(s)}`);
  const a = await post(PI, `/api/v1/predictive-intelligence/use-cases/${uc.code ?? uc.id}/evaluations`, {});
  return [a.ok ? "Pass" : "Fail", `use cases seeded ${s.status}; assessment of ${uc.code}: ${a.ok ? "ran" : err(a)}`];
});
await step(16, async () => {
  // predictions are about engineering records (product revision, change, operation, MBOM revision): one is run on the change of S5
  const ch = items((await get("sample.product-engineer", "/api/v1/change/requests?q=TST-NK3&page_size=5")).body)[0]; needs(ch, "no change from S5");
  const run = await post("sample.maintenance", "/api/v1/predictive-intelligence/predictions", { use_case: "ENGINEERING_CHANGE_RISK", subject_type: "CHANGE", subject_ref: ch.number }); must(run.ok, `run: ${err(run)}`);
  const p = run.body.prediction;
  const e = await get("sample.maintenance", `/api/v1/predictive-intelligence/predictions/${p.id ?? p.prediction_ref}/explanation`); must(e.ok, err(e));
  return `explanation: ${JSON.stringify(e.body).slice(0, 120)}`;
});
await step(17, async () => { const r = await get("sample.executive", `${PV}/control-tower`); must(r.ok, err(r)); return "control tower data for the large screen (layout is the browser's)"; });
await step(18, async () => {
  // the wall screen (/team?tv=1) shows the board from the missions answer: departments, not people
  const r = await get("sample.executive", "/api/personas/missions"); must(r.ok, err(r));
  const b = r.body.board; needs(b?.enabled, "the team board is switched off");
  const people = JSON.stringify(b.departments ?? []).match(/sample\.[a-z-]+/g);
  must(!people, `people on the board: ${people}`);
  return `team board: ${(b.departments ?? []).map((d) => `${d.label} ${d.points_today}`).join(", ")}`;
});
save();
