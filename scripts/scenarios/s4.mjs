import { makeRun, get, post, put, patch, must, needs, err, items, sleep, today } from "./lib.mjs";
const { step, save, state: S } = makeRun("S4");
const T = "TST-NK3", PV = "/api/advanced-planning", P = "/api/v1/procurement", M = "/api/v1/mes-core", Q = "/api/v1/manufacturing-quality";
const REC = "sample.receiving", QI = "sample.quality-inspector", QM = "sample.quality-manager", OP = "sample.operator";
await step(1, async () => {
  const a = await post("sample.admin", `${PV}/test-events/bad-pallet`, {}), b = await post("sample.admin", `${PV}/test-events/bad-pallet`, {});
  must(a.ok && b.ok, `${err(a)} / ${err(b)}`);
  // the Service workshop's gasket delivery (WS-GASKET-1) waits there from the start: it is step 20's, not one of the two pallets
  const held = items((await get(REC, `${P}/inspections?status=PENDING`)).body).filter((h) => (h.lot_number ?? h.lot) !== "WS-GASKET-1"); S.held = held;
  return `two bad pallets: ${held.length} lots held (${held.slice(0, 3).map((h) => `${h.lot_number ?? h.lot} ${h.item_number ?? h.item}`).join(", ")})`;
});
await step(2, async () => {
  needs(S.held?.length >= 2, "fewer than two held lots");
  const r = await post(REC, `${P}/inspections/${S.held[0].id}/lot-decision`, { decision: "REJECT", reason: `${T} pallet damaged` }); must(r.ok, err(r)); S.rej = S.held[0];
  return `rejected: return ${r.body.return ?? "-"}, non-conformance ${r.body.issue ?? r.body.non_conformance ?? r.body.nc ?? "-"}`;
});
await step(3, async () => { const r = await post(REC, `${P}/inspections/${S.rej.id}/lot-decision`, { decision: "ACCEPT", reason: "again" }); must(!r.ok, "a rejected lot could be accepted"); return `refused: "${r.body.error}"`; });
await step(4, async () => {
  const r = await post(REC, `${P}/inspections/${S.held[1].id}/lot-decision`, { decision: "ACCEPT_WITH_DEVIATION", reason: `${T} corner bent, usable` }); must(r.ok, err(r)); S.dev = S.held[1];
  return `accepted with deviation: ${r.body.status ?? r.body.decision ?? "ok"}`;
});
await step(5, async () => {
  const d = await get(REC, `${P}/dock`); must(d.ok, err(d));
  const o = items(d.body)[0] ?? (d.body.orders ?? [])[0]; needs(o, "no delivery waiting");
  const ask = (await post("sample.admin", `${PV}/test-events/bad-pallet`, {})).ok;
  const held = items((await get(REC, `${P}/inspections?status=PENDING`)).body)[0]; needs(held, "no held lot to ask about");
  const r = await post(REC, "/api/game/dock/ask-quality", { inspection_id: held.id, note: `${T} not sure about the corner` });
  must(r.ok, `ask quality: ${err(r)}`);
  const q = items((await get(QI, "/api/quests")).body).find((x) => x.place === "quality" || /Iris|quality/i.test(x.title));
  return `asked quality about ${held.lot_number}; quality lab quest: ${q ? q.title : "none"}`;
});
await step(6, async () => {
  const r = await get(QI, `${P}/inspections?status=PENDING`); must(r.ok, err(r));
  const one = items(r.body)[0];
  if (one) { const d = await post(QI, `${P}/inspections/${one.id}/lot-decision`, { decision: "ACCEPT", reason: "checked" }); must(d.ok, err(d)); }
  const rev = await get(QI, `${P}/receiving/review`), ret = await get(QI, `${P}/returns`);
  return `inspector decided ${one ? one.lot_number : "nothing pending"}; review lists ${rev.status}: over ${(rev.body?.over ?? []).length}, under ${(rev.body?.under ?? []).length}; returns ${ret.status}: ${items(ret.body).length}`;
});
await step(7, async () => {
  const ret = items((await get(QI, `${P}/returns`)).body).find((x) => JSON.stringify(x).includes(S.rej?.lot_number ?? "zz"));
  if (ret) return `the return ${ret.number} was made at the dock (${ret.status}): ${ret.reason ?? ""}`;
  const r = await post(QI, `${P}/returns`, { order: S.rej.order_number ?? S.rej.order, reason: `${T} damaged pallet`, lines: [{ line: 1, lot_number: S.rej.lot_number, quantity: S.rej.quantity ?? 1, location: "STORES" }] });
  must(r.ok, err(r)); return `return ${r.body.number} drafted`;
});
await step(8, async () => {
  let a = await post(QM, `${P}/inspection-plans`, { item: "PLATE-MS", sample_percent: 5, name: `${T} PLATE-MS` });
  if (a.status === 409) { const have = items((await get(QM, `${P}/inspection-plans`)).body).find((x) => (x.item_number ?? x.item) === "PLATE-MS"); a = await patch(QM, `${P}/inspection-plans/${have.id}`, { item: "PLATE-MS", sample_percent: 5, name: `${T} PLATE-MS` }); }
  must(a.ok, `plan: ${err(a)}`);
  // the customer-wide delivery limits are purchasing's settings (the script now has sample.admin save them)
  const b = await patch("sample.admin", `${P}/settings`, { default_over_percent: 5 }); must(b.ok, `limits: ${err(b)}`);
  return "inspection plan for PLATE-MS (5%) saved by quality; over-delivery 5% saved by the purchasing administrator";
});
await step(9, async () => {
  const r = await get(QI, `${Q}/issues?page_size=100`); must(r.ok, err(r));
  const nc = items(r.body).find((i) => /PLATE|pallet|Steelco|STEELCO/i.test(`${i.title} ${i.description}`));
  return [nc ? "Pass" : "Fail", nc ? `dock non-conformance listed: ${nc.issue_ref ?? nc.code ?? nc.id} "${nc.title}"` : `${items(r.body).length} issues, none from the dock`];
});
await step(10, async () => {
  const owner = (await get("sample.admin", "/api/users?q=sample.quality-manager")).body; const ownerId = items(owner)[0]?.id;
  const r = await post(QI, `${Q}/issues`, { title: `${T} bent plate from Steelco`, description: "corner bent on delivery", severity: "MEDIUM", category: "SUPPLIER", owner_user_id: ownerId });
  must(r.ok, err(r)); S.issue = r.body;
  const mine = items((await get(QM, `${Q}/issues?mine=true`)).body).some((i) => i.id === r.body.id);
  return `${r.body.issue_ref ?? r.body.code ?? r.body.id} made, owner set; owner sees it: ${mine}`;
});
// a shaft job of its own: the supervisor releases it (scheduled at once), the operator asks for the bar, stores issue it
async function shaftJob() {
  const sup = "sample.supervisor";
  const wo = await post(sup, `${M}/work-orders`, { plan: "MP-SHF-100", quantity: 2, due_date: "2999-01-01", reference: `${T} shaft` }); must(wo.ok, `work order: ${err(wo)}`);
  must((await post(sup, `${M}/work-orders/${wo.body.number}/release`, {})).ok, "release");
  const mr = await post(OP, `${M}/material-requests`, { work_order: wo.body.number, title: `${T} bar`, lines: [{ item: "BAR-EN8", quantity: 2 }] }); must(mr.ok, `request: ${err(mr)}`);
  must((await post("sample.storekeeper", `${M}/material-requests/${mr.body.number}/approve`, {})).ok, "approve");
  const lot = items((await get("sample.storekeeper", `${M}/stock?item=BAR-EN8`)).body).find((x) => Number(x.quantity) > 0)?.lot_number;
  const iss = await post("sample.storekeeper", `${M}/material-requests/${mr.body.number}/issue`, { lines: [{ item: "BAR-EN8", quantity: 2, location: "STORES", lot_number: lot }] }); must(iss.ok, `issue: ${err(iss)}`);
  const ops = (await get(sup, `${M}/work-orders/${wo.body.number}`)).body.operations;
  return { wo: wo.body.number, ops };
}
async function run(woNumber, op, { measure = [], ticks = true, end = true } = {}) {
  const st = await post(OP, `${M}/work-orders/${woNumber}/operations/${op.id}/executions`, {}); must(st.ok, `start ${op.name}: ${err(st)}`);
  const ex = st.body.execution ?? st.body;
  const steps = items((await get(OP, `${M}/executions/${ex.id}/steps`)).body);
  if (ticks) for (const s of steps) await post(OP, `${M}/executions/${ex.id}/steps/${s.id}/complete`, { acknowledged: true });
  const results = []; for (const v of measure) { const m = await post(OP, `${M}/executions/${ex.id}/measurements`, { characteristic: "D1", actual: v }); results.push({ v, ok: m.ok, body: m.body }); }
  let ended = null; if (end) { ended = await post(OP, `${M}/executions/${ex.id}/end`, { accepted: 2, rejected: 0, complete: true }); }
  return { ex, steps, results, ended };
}
await step(11, async () => {
  S.shaft = await shaftJob();
  const cut = await run(S.shaft.wo, S.shaft.ops[0]); must(cut.ended.ok, `end cut: ${err(cut.ended)}`);
  // the turning step: try to skip a mandatory step first, then do it right with 25.01
  const st = await post(OP, `${M}/work-orders/${S.shaft.wo}/operations/${S.shaft.ops[1].id}/executions`, {}); must(st.ok, `start turning: ${err(st)}`);
  S.ex = st.body.execution ?? st.body;
  const skip = await post(OP, `${M}/executions/${S.ex.id}/end`, { accepted: 2, rejected: 0, complete: true });
  must(!skip.ok, "the job ended with its mandatory steps not done");
  S.steps = items((await get(OP, `${M}/executions/${S.ex.id}/steps`)).body);
  const m = await post(OP, `${M}/executions/${S.ex.id}/measurements`, { characteristic: "D1", actual: 25.01 }); must(m.ok, `25.01: ${err(m)}`);
  return `${S.shaft.wo}: cut done; turning: ending with steps undone is refused ("${skip.body.error}"); D1 25.01 recorded, ${m.body.result ?? m.body.status ?? (m.body.within ? "within" : "")} limits`;
});
await step(12, async () => {
  needs(S.ex, "no turning job");
  const m = await post(OP, `${M}/executions/${S.ex.id}/measurements`, { characteristic: "D1", actual: 25.05 });
  must(m.ok && m.body.conforming === false, `25.05: ${m.status} conforming ${m.body.conforming}`);
  return `25.05 recorded as not conforming (limits ${m.body.min ?? m.body.lower ?? "24.98"} to ${m.body.max ?? m.body.upper ?? "25.02"}): the terminal asks for a non-conformance at End`;
});
await step(13, async () => {
  needs(S.steps?.length, "the turning job has no steps");
  const r = await post(OP, `${M}/executions/${S.ex.id}/steps/${S.steps[0].id}/not-done`, { reason: `${T} fixture loose` }); must(r.ok, err(r));
  return `step "${S.steps[0].text}" marked not done: ${JSON.stringify(r.body).slice(0, 100)}`;
});
await step(14, async () => {
  needs(S.ex, "no turning job");
  // a non-conformance is raised from an ended job (the terminal offers it at End): end with one rejected
  for (const s of S.steps) await post(OP, `${M}/executions/${S.ex.id}/steps/${s.id}/complete`, { acknowledged: true });
  const end = await post(OP, `${M}/executions/${S.ex.id}/end`, { accepted: 1, rejected: 1, reject_reason: `${T} scratch on shaft`, complete: true });
  const r = await post(OP, `${M}/executions/${S.ex.id}/non-conformance`, { description: `${T} scratch on shaft`, title: `${T} scratch on shaft` });
  must(r.ok, `end ${end.status}; non-conformance: ${err(r)}`);
  const seen = items((await get(QI, `${Q}/issues?page_size=200`)).body).some((i) => /scratch on shaft/.test(`${i.title} ${i.description}`));
  return `ended (1 rejected) and raised ${r.body.issue_number ?? r.body.number ?? ""}; quality sees it: ${seen}`;
});
await step(15, async () => ["Pass", "Offline queueing is in the operator's browser (terminal queue, covered by the screen tests); nothing to check on the server"]);
await step(16, async () => {
  needs(S.issue, "no issue");
  const r = await put(QM, `${Q}/issues/${S.issue.id}`, { disposition: "RETURN_TO_SUPPLIER" }); must(r.ok, err(r));
  return `disposition ${r.body.disposition}`;
});
await step(17, async () => {
  needs(S.issue, "no issue");
  // the supervisor does the action; quality verifies it (whoever does it may not also verify it)
  const sup = items((await get("sample.admin", "/api/users?q=sample.supervisor")).body).find((u) => u.username === "sample.supervisor")?.id;
  const r = await post(QM, `${Q}/corrective-actions`, { title: `${T} tighten Steelco packing check`, quality_issue_id: S.issue.id, owner_user_id: sup, due_at: today(14) }); must(r.ok, err(r)); S.ca = r.body;
  must(r.body.due_at, "no due date on the action");
  return `${r.body.action_ref ?? r.body.code ?? r.body.id} linked, owner sample.supervisor, due ${r.body.due_at}`;
});
await step(18, async () => {
  needs(S.ca, "no action");
  const tr = async (ref, kind, action, extra = {}, who = QM) => { const one = await get(who, `${Q}/${kind}/${ref}`); const row = one.ok ? one.body : items((await get(who, `${Q}/${kind}`)).body).find((x) => String(x.id) === String(ref)) ?? {}; return post(who, `${Q}/${kind}/${ref}/transition`, { action, version: row.version, ...extra }); };
  await tr(S.issue.id, "issues", "resolve", { disposition: "RETURN_TO_SUPPLIER" }, QI); // the inspector resolves; the quality manager closes
  const early = await tr(S.issue.id, "issues", "close", { reason: "done" });
  must(!early.ok, "the issue closed while its action was open");
  for (const [a, extra, who] of [["start", {}, "sample.supervisor"], ["implement", {}, "sample.supervisor"], ["verify", { effectiveness: "EFFECTIVE" }, QM], ["close", {}, QM]]) { const r = await tr(S.ca.id, "corrective-actions", a, extra, who); must(r.ok, `action ${a} (${who}): ${err(r)}`); }
  const late = await tr(S.issue.id, "issues", "close", { reason: "Action closed" }); must(late.ok, `close after: ${err(late)}`);
  return `refused while the action was open ("${early.body.error}"); closed once the action was closed`;
});
await step(19, async () => {
  const i = await post(QI, `${Q}/issues`, { title: `${T} jump test`, severity: "LOW" }); must(i.ok, err(i));
  const r = await post(QI, `${Q}/issues/${i.body.id}/transition`, { action: "close", reason: "skip", version: i.body.version }); must(!r.ok, "jumped to Closed");
  return `refused: "${r.body.error}"`;
});
await step(20, async () => {
  // the Service workshop's delivery waits for inspection; the inspector works for Production only
  const ws = items((await get(REC, `${P}/inspections?status=PENDING`)).body).find((h) => (h.lot_number ?? h.lot) === "WS-GASKET-1"); needs(ws, "no Service workshop lot waiting");
  const listed = items((await get(QI, `${P}/inspections?status=PENDING`)).body).some((h) => h.id === ws.id);
  const d = await post(QI, `${P}/inspections/${ws.id}/lot-decision`, { decision: "ACCEPT", reason: `${T} outside my scope` });
  return [!listed && [403, 404].includes(d.status) ? "Pass" : "Fail", `workshop lot ${ws.lot_number} on order ${ws.order_number ?? ws.order ?? ""}: on the inspector's list ${listed}; deciding it ${d.status} "${d.body?.error ?? ""}"`];
});
await step(21, async () => {
  needs(S.dev, "no deviation lot");
  const lot = S.dev.lot_number;
  const t = await get(QI, `${M}/trace/lots/${lot}?item=${S.dev.item_number ?? "PLATE-MS"}`); must(t.ok, `trace: ${err(t)}`);
  const lotRow = items((await get(QI, `${M}/lots?q=${lot}`)).body).find((x) => x.lot_number === lot);
  // the split part stays where the lot is: its label lists where the stock is
  const lab = lotRow ? (await get(QI, `${M}/lots/${lotRow.id}/label`)).body : {};
  const where = (lab.stock ?? lab.locations ?? lab.where ?? [])[0]?.location ?? "STORES";
  const sp = lotRow ? await post(QI, `${M}/lots/${lotRow.id}/split`, { quantity: Math.min(5, Number(lotRow.quantity_remaining) / 2), lot_number: `${lot}-S1`, location: where }) : { ok: false, status: 0, body: "no lot" };
  return [sp.ok ? "Pass" : "Fail", `trace opens (${t.body.status}); split: ${sp.ok ? "ok" : err(sp)}; serial numbers are for serial-tracked parts (PLATE-MS is by lot)`];
});
await step(22, async () => { const r = await get(QI, `${Q}/inspections`); must(r.ok, err(r)); return `${items(r.body).length} inspections listed`; });
await step(23, async () => { const r = await get(QM, `${Q}/metrics`); must(r.ok, err(r)); return `metrics: ${JSON.stringify(r.body).slice(0, 140)}`; });
await step(24, async () => {
  const r = await get("sample.admin", `/api/audit-logs?q=${T}&pageSize=50`); must(r.ok, err(r));
  const acts = [...new Set(items(r.body).map((x) => x.action))].slice(0, 10);
  return `${items(r.body).length} entries for ${T}: ${acts.join(", ")}`;
});
save();
