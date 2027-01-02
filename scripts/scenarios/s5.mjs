import { makeRun, get, post, put, patch, rawPost, must, needs, err, items, sleep, today, call } from "./lib.mjs";
const { step, save, state: S } = makeRun("S5");
const T = "TST-NK3", PE = "sample.product-engineer", QM = "sample.quality-manager", C = "/api/v1/change", K = "/api/v1/classification", V = "/api/v1/verification-validation", MC = "/api/mes-core", F = "/api/files";
const firstOfNextMonth = (() => { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + 1); return d.toISOString().slice(0, 10); })();
const itemId = async (n) => items((await get(PE, `/api/v1/pdm/items?q=${n}`)).body).find((i) => i.item_number === n)?.id;
await step(1, async () => {
  const r = await post(PE, "/api/v1/pdm/baselines", { baseline_number: "TST-NK3-BL-1", name: `${T} BL before seal change`, item: "PX-200" });
  must(r.ok, err(r)); S.bl = r.body;
  const rel = await post(PE, `/api/v1/pdm/baselines/${r.body.id}/release`, {}); must(rel.ok, `release: ${err(rel)}`);
  const chk = await post(PE, "/api/v1/pdm/validation/run", { scope: "TENANT" });
  const n = rel.body.member_count ?? r.body.member_count ?? 0;
  must(n > 1, `the baseline holds ${n} member(s)`);
  return `baseline ${r.body.baseline_ref}: ${n} items (PX-200 and its parts), ${rel.body.status}; check everything ${chk.ok ? "ran" : err(chk)}`;
});
await step(2, async () => {
  const r = await post(PE, `${C}/requests`, { title: `${T} change seal on PX-200`, priority: "HIGH", reason: "packed gland leaks", description: "packed gland leaks", category: "OTHER" });
  must(r.ok, err(r)); S.cr = r.body;
  const imp = await get(PE, `${C}/impact?objectType=pdm_item&objectId=SEAL-PACK`); must(imp.ok, `impact: ${err(imp)}`);
  must(JSON.stringify(imp.body).includes("PX-200"), `SEAL-PACK is used in: ${JSON.stringify(imp.body).slice(0, 120)}`);
  return `${r.body.request_number ?? r.body.number}; Find affected assemblies for SEAL-PACK lists PX-200 (the parts go on the change order, step 4)`;
});
await step(3, async () => {
  needs(S.cr, "no request");
  const ref = S.cr.request_number ?? S.cr.number ?? S.cr.id;
  const sub = await post(PE, `${C}/requests/${ref}/submit`); must(sub.ok, `submit: ${err(sub)}`);
  // the change board decides: not the engineer who asked (separation of duties); the quality manager sits on it
  for (const code of ["screen", "approve"]) {
    const steps = (await get(QM, `${C}/requests/${ref}/steps`)).body.steps ?? [];
    const s = steps.find((x) => x.code === code || x.verb === code); needs(s, `the board has no "${code}" step (it has ${steps.map((x) => x.code).join(", ") || "none"})`);
    const r = await post(QM, `${C}/requests/${ref}/steps/${s.code}`, { reason: "board agrees" }); must(r.ok, `${code}: ${err(r)}`);
  }
  const h = (await get(PE, `${C}/requests/${ref}/history`)).body;
  const st = (await get(PE, `${C}/requests/${ref}`)).body.status; must(st === "APPROVED", `status ${st}`);
  const rows = items(h).length ? items(h) : (h.history ?? []);
  return `status ${st}; history ${rows.length} entries, each with who and when (${rows.slice(-1).map((x) => `${x.action ?? x.event ?? x.to_status} by ${x.actor_username ?? x.actor_name ?? x.actor_id ?? "?"} at ${x.created_at ?? x.at}`).join("")})`;
});
await step(4, async () => {
  needs(S.cr, "no request");
  const ref = S.cr.request_number ?? S.cr.number ?? S.cr.id;
  const r = await post(PE, `${C}/orders`, { title: `${T} seal change`, change_request_id: S.cr.id, effective_strategy: "DATE", effective_context: { date: firstOfNextMonth } }); must(r.ok, `order: ${err(r)}`);
  const o = r.body.order ?? r.body; needs(o?.order_number ?? o?.number, "no change order"); S.co = o;
  const num = o.order_number ?? o.number;
  for (const [item, what] of [["PX-200", "NEW_REVISION"], ["SEAL-PACK", "OBSOLETE"]]) {
    const a = await post(PE, `${C}/orders/${num}/affected-items`, { object_type: "pdm_item", object_id: item, disposition: what, notes: "seal change" }); must(a.ok, `add ${item}: ${err(a)}`);
  }
  const aff = items((await get(PE, `${C}/orders/${num}/affected-items`)).body);
  const eff = (await get(PE, `${C}/orders/${num}`)).body;
  return `${num} from ${ref}; takes effect ${eff.effective_context?.date ?? "(no date)"}; affects ${aff.map((a) => `${a.object_id ?? a.item_number} (${a.disposition ?? a.change_type})`).join(", ")}`;
});
await step(5, async () => {
  needs(S.co, "no order");
  const num = S.co.order_number ?? S.co.number;
  const aff = items((await get(PE, `${C}/orders/${num}/affected-items`)).body); must(aff.length, "no affected items");
  const imp = await get(PE, `${C}/impact?objectType=pdm_item&objectId=SEAL-PACK`); must(imp.ok, `impact: ${err(imp)}`);
  return `what happens: ${aff.map((a) => `${a.object_id ?? a.item_number}: ${a.disposition ?? a.change_type}`).join("; ")}; impact of SEAL-PACK reaches ${items(imp.body).map((x) => x.item_number ?? x.object_id ?? x.parent_item_number).filter(Boolean).join(", ") || JSON.stringify(imp.body).slice(0, 100)}`;
});
await step(6, async () => {
  const bom = items((await get(PE, "/api/v1/bom/boms?q=PX-200")).body).find((b) => b.bom_number === "MBOM-PX-200");
  const rev = items((await get(PE, `/api/v1/bom/boms/${bom.id}/revisions`)).body).find((r) => r.status === "RELEASED");
  const next = await post(PE, `/api/v1/bom/revisions/${rev.id}/revise`, { revision_number: "A2" }); must(next.ok, `revise: ${err(next)}`);
  S.newRev = next.body.revision ?? next.body; S.oldRev = rev;
  const lines = items((await get(PE, `/api/v1/bom/revisions/${S.newRev.id}/lines`)).body);
  const pack = lines.find((l) => l.child_object_id === "SEAL-PACK"); if (pack) { const d = await call(PE, "DELETE", `/api/v1/bom/lines/${pack.id}`); must(d.ok, `remove SEAL-PACK: ${err(d)}`); }
  // SEAL-MECH becomes the standard seal: its line stops being an option (or is added when the bill has none)
  const mech = lines.find((l) => l.child_object_id === "SEAL-MECH");
  const std = mech
    ? await patch(PE, `/api/v1/bom/lines/${mech.id}`, { optional: false, variant_code: "", variant_id: null, version: mech.version })
    : await post(PE, `/api/v1/bom/revisions/${S.newRev.id}/lines`, { child_object_id: "SEAL-MECH", quantity: 1, uom: "EA" });
  must(std.ok, `SEAL-MECH standard: ${err(std)}`);
  const old = await post(PE, `/api/v1/bom/revisions/${rev.id}/lines`, { child_object_id: "SEAL-MECH", quantity: 1, uom: "EA" });
  must(!old.ok, "the released revision took a new line");
  return `draft ${S.newRev.revision_number ?? "A2"}: SEAL-PACK removed, SEAL-MECH standard (${std.body.optional ? "still optional" : "not optional"}); the released one refuses changes (${old.status})`;
});
await step(7, async () => {
  needs(S.newRev, "no draft");
  for (const st of ["IN_REVIEW", "RELEASED"]) { const r = await post(PE, `/api/v1/bom/revisions/${S.newRev.id}/status`, { status: st }); must(r.ok, `${st}: ${err(r)}`); }
  const old = (await get(PE, `/api/v1/bom/revisions/${S.oldRev.id}`)).body;
  must(old.status === "SUPERSEDED", `old revision ${old.status}`);
  return `new revision released; old is ${old.status}`;
});
await step(8, async () => {
  // a class lives in a classification (scheme): the sample company starts with none, so the first one is made here
  let scheme = items((await get(PE, `${K}/classifications`)).body)[0];
  if (!scheme) { const sc = await post(PE, `${K}/classifications`, { code: "PARTS", name: "Parts" }); must(sc.ok, `scheme: ${err(sc)}`); scheme = sc.body; await post(PE, `${K}/classifications/${scheme.id}/approve`, {}); }
  const ch = await post(PE, `${K}/characteristics`, { code: "TST-NK3-BORE", name: "Bore", data_type: "ENUMERATION", unit: "mm" }); must(ch.ok, `characteristic: ${err(ch)}`);
  for (const v of ["25", "40"]) { const av = await post(PE, `${K}/characteristics/${ch.body.id}/allowed-values`, { code: `D${v}`, display_name: `${v} mm` }); must(av.ok, `value ${v}: ${err(av)}`); }
  const c = await post(PE, `${K}/classes`, { code: "TST-NK3-BRG", name: `${T} bearings`, classification_id: scheme.id }); must(c.ok, `class: ${err(c)}`);
  const l = await post(PE, `${K}/classes/${c.body.id}/characteristics`, { characteristic_id: ch.body.id, required: true }); must(l.ok, `link: ${err(l)}`);
  const ac = await post(PE, `${K}/classes/${c.body.id}/status`, { status: "ACTIVE" }); must(ac.ok, `approve: ${err(ac)}`);
  S.cls = ac.body; S.bore = ch.body;
  return `class ${c.body.code} in ${scheme.code}, bore (mm) with values 25 and 40; status ${ac.body.status}`;
});
await step(9, async () => {
  needs(S.cls, "no class");
  const a = await post(PE, `${K}/assignments`, { object_type: "pdm_item", object_id: String(await itemId("BRG-6205")), class_id: S.cls.id, values: { [S.bore.code]: "D25" } }); must(a.ok, err(a));
  const asg = a.body.assignment ?? a.body;
  const v = await post(PE, `${K}/assignments/${asg.id}/validate`, {}); must(v.ok, `validate: ${err(v)}`);
  const ok = v.body.valid ?? v.body.ok ?? !(v.body.errors ?? v.body.issues ?? []).length;
  must(ok, `validation: ${JSON.stringify(v.body).slice(0, 160)}`);
  return `BRG-6205 in ${S.cls.code} with bore 25 mm; validation passes`;
});
await step(10, async () => {
  const req = await post(PE, "/api/v1/requirements/requirements", { title: `${T} no leak at 10 bar`, requirement_type: "functional_requirement", priority: "HIGH" }); must(req.ok, `requirement: ${err(req)}`); S.req = req.body;
  const plan = (await get(PE, `${MC}/process-plans/MP-PX-200`)).body;
  const op = items((await get(PE, `${MC}/process-plans/${plan.id}/operations`)).body).find((o) => /test/i.test(`${o.name ?? ""} ${o.code ?? ""} ${o.operation_code ?? ""}`));
  needs(op, `no TEST operation on ${plan.plan_number ?? "MP-PX-200"}`);
  const RM = "/api/v1/requirement-manufacturing";
  const al = await post(PE, `${RM}/allocations`, { requirement_id: req.body.id, target_type: "operation", target_id: String(op.id) }); must(al.ok, `allocation: ${err(al)}`);
  const cov = await get(PE, `${RM}/requirements/${req.body.id}/coverage`); must(cov.ok, `coverage: ${err(cov)}`);
  const ctq = await get(PE, `${RM}/ctq/coverage`);
  const sw = await post(PE, `${RM}/gaps/sweep`, {});
  const gaps = await get(PE, `${RM}/gaps`);
  return [ctq.ok && sw.ok && gaps.ok ? "Pass" : "Fail", `${req.body.requirement_number} allocated to ${op.name ?? op.code}; coverage ${JSON.stringify(cov.body).slice(0, 80)}; CTQ coverage ${ctq.status}; gap sweep ${sw.status}; gaps ${gaps.ok ? items(gaps.body).length + " listed" : err(gaps)}`];
});
await step(11, async () => {
  needs(S.req, "no requirement");
  const tc = await post(QM, `${V}/test-cases`, { name: `${T} pressure test PX-200`, steps: [{ action: "Pressurise to 10 bar", expected: "No leak" }, { action: "Hold 5 min", expected: "No drop" }] }); must(tc.ok, `test case: ${err(tc)}`);
  const ln = await post(QM, `${V}/test-cases/${tc.body.id}/requirements`, { requirement_id: S.req.id }); must(ln.ok, `link: ${err(ln)}`);
  for (const st of ["IN_REVIEW", "APPROVED"]) { const cur = (await get(QM, `${V}/test-cases/${tc.body.id}`)).body; const r = await post(QM, `${V}/test-cases/${tc.body.id}/transition`, { status: st, version: cur.version }); must(r.ok, `${st}: ${err(r)}`); }
  S.tc = (await get(QM, `${V}/test-cases/${tc.body.id}`)).body;
  must(S.tc.status === "APPROVED", `status ${S.tc.status}`);
  return `test case ${S.tc.code} with 2 steps, linked to ${S.req.requirement_number}; ${S.tc.status}`;
});
await step(12, async () => {
  needs(S.tc, "no test case");
  const pr = await post(QM, `${V}/test-cases/${S.tc.id}/procedures`, { name: `${T} pressure procedure` }); must(pr.ok, `procedure: ${err(pr)}`);
  const ex = await post(QM, `${V}/executions`, { test_case_id: S.tc.id, procedure_id: pr.body.id ?? pr.body.procedure?.id, requirement_ids: [S.req.id] }); must(ex.ok, `plan: ${err(ex)}`);
  const go = async (st) => { const e = (await get(QM, `${V}/executions/${ex.body.id}`)).body; const r = await post(QM, `${V}/executions/${ex.body.id}/transition`, { status: st, version: e.version }); must(r.ok, `${st}: ${err(r)}`); };
  await go("READY"); await go("IN_PROGRESS");
  const res = await post(QM, `${V}/executions/${ex.body.id}/results`, { outcome: "PASS", result_level: "OVERALL", requirement_id: S.req.id }); must(res.ok, `result: ${err(res)}`);
  await go("COMPLETED");
  const cov = await get(QM, `${V}/requirements/${S.req.id}/coverage`); must(cov.ok, `coverage: ${err(cov)}`);
  return `procedure, run ${ex.body.execution_ref ?? ex.body.id} completed with Pass; ${S.req.requirement_number} coverage ${JSON.stringify(cov.body).slice(0, 120)}`;
});
await step(13, async () => {
  const plan = (await get(PE, `${MC}/process-plans/MP-PX-200`)).body;
  const r = await post(PE, `${MC}/process-plans/${plan.id}/revise`, {}); must(r.ok, `revise: ${err(r)}`); S.planRev = r.body;
  const ops = items((await get(PE, `${MC}/process-plans/${r.body.id}/operations`)).body);
  const op = ops.find((o) => /assem/i.test(`${o.name} ${o.code}`)) ?? ops[0]; needs(op, "no operation");
  const steps = items((await get(PE, `${MC}/process-plans/${r.body.id}/operations/${op.id}/steps`)).body);
  const text = "Fit the mechanical seal SEAL-MECH; check it turns freely";
  const ch = steps[0]
    ? await patch(PE, `${MC}/process-plans/${r.body.id}/operations/${op.id}/steps/${steps[0].id}`, { text })
    : await post(PE, `${MC}/process-plans/${r.body.id}/operations/${op.id}/steps`, { text });
  must(ch.ok, `step text: ${err(ch)}`);
  const rel = await post(PE, `${MC}/process-plans/${r.body.id}/release`, {}); must(rel.ok, `release: ${err(rel)}`);
  const now = (await get(PE, `${MC}/process-plans/${r.body.id}`)).body;
  return `revision ${r.body.revision}: ${op.code} step "${text}"; released on MBOM revision ${now.mbom_revision_id}${S.newRev ? (Number(now.mbom_revision_id) === Number(S.newRev.id) ? " (the new one)" : " (NOT the new one)") : ""}; old revision ${plan.revision} kept`;
});
await step(14, async () => {
  needs(S.planRev, "no new revision");
  const old = items((await get(PE, `${MC}/process-plans?code=MP-PX-200&all=true`)).body).find((p) => p.revision < S.planRev.revision) ?? null;
  const r = old ? await post(PE, `${MC}/process-plans/${old.id}/obsolete`, {}) : null;
  const wo = await post("sample.supervisor", "/api/v1/mes-core/work-orders", { plan: `MP-PX-200`, revision: old?.revision, quantity: 1 });
  return [r?.ok ? "Pass" : "Fail", `old revision ${old ? old.revision : "?"}: obsolete ${r ? r.status : "-"}; superseded already: ${old?.status}`];
});
async function upload(name, fileId = null) {
  const fol = items((await get(PE, `/api/folders?q=${T}`)).body)[0] ?? (await post(PE, "/api/folders", { name: T })).body;
  const pdf = Buffer.from(`%PDF-1.4\n${name} ${fileId ? "v2" : "v1"}\n%%EOF\n`);
  const init = await post(PE, `${F}/uploads`, { name, size: pdf.length, mime_type: "application/pdf", folder_id: fol.id ?? fol.folder?.id, ...(fileId ? { file_id: fileId } : {}) });
  const done = await rawPost(PE, `${F}/uploads/${init.body.upload.upload_id}/complete`, pdf, "application/pdf");
  return done.body.file ?? done.body;
}
await step(15, async () => {
  const f = await upload(`${T} seal change.pdf`); needs(f?.id, "upload failed"); S.file = f;
  const co = await post(PE, `${F}/${f.id}/checkout`, {}); must(co.ok, `check out: ${err(co)}`);
  const v2 = await upload(`${T} seal change.pdf`, f.id); // a new version: an upload for this file
  S.checkedOut = true;
  const vs = items((await get(PE, `${F}/${f.id}/versions`)).body);
  must(vs.length >= 2, `${vs.length} version(s) after the second upload`);
  return `checked out; second upload kept as a new version; ${vs.length} versions`;
});
await step(16, async () => {
  needs(S.file, "no file");
  const r = await call("sample.operator", "PATCH", `${F}/${S.file.id}`, { description: "changed" });
  const ci = await post(PE, `${F}/${S.file.id}/checkin`, {}); // release the lock (step 15's last action, done after this try)
  must(!r.ok, "the operator changed a file checked out by the engineer");
  return `refused: ${r.status} ${err(r)}; engineer checked in ${ci.status}`;
});
await step(17, async () => {
  needs(S.file, "no file");
  const vs = items((await get(PE, `${F}/${S.file.id}/versions`)).body);
  needs(vs.length >= 2, "only one version");
  const first = vs[vs.length - 1];
  const r = await post(PE, `${F}/${S.file.id}/versions/${first.version_number ?? first.version ?? first.id}/restore`, {}); must(r.ok, err(r));
  return `version ${first.version_number ?? first.version} restored; ${items((await get(PE, `${F}/${S.file.id}/versions`)).body).length} versions listed`;
});
await step(18, async () => {
  needs(S.file, "no file");
  const op = items((await get("sample.admin", "/api/users?q=sample.operator")).body).find((u) => u.username === "sample.operator");
  let g = null;
  for (const permission of ["view_metadata", "view_content", "download"]) { g = await post(PE, `${F}/permissions`, { resource_type: "file", resource_id: S.file.id, principal_type: "user", principal_id: op?.id, permission, effect: "allow" }); if (!g.ok) break; }
  const a = await get("sample.operator", `${F}/${S.file.id}`), b = await get("sample.sales", `${F}/${S.file.id}`);
  return [g.ok && a.ok && !b.ok ? "Pass" : "Fail", `grant ${g.ok ? "made" : err(g)}; operator reads ${a.status}; sales ${b.status}`];
});
await step(19, async () => {
  needs(S.file, "no file");
  const d = await call(PE, "DELETE", `${F}/${S.file.id}`, {}); const r = await post(PE, `${F}/${S.file.id}/restore`, {});
  must(d.ok && r.ok, `${err(d)} / ${err(r)}`); return `deleted and restored with ${items((await get(PE, `${F}/${S.file.id}/versions`)).body).length} versions`;
});
await step(20, async () => {
  const f = await upload(`${T} work instruction.pdf`);
  const co = await post(PE, `${F}/${f.id}/checkout`, {}), ci = await post(PE, `${F}/${f.id}/checkin`, {});
  const ar = await patch(PE, `${F}/${f.id}`, { status: "ARCHIVED" }); const rs = await post(PE, `${F}/${f.id}/restore`, {});
  return `check out ${co.status}, in ${ci.status}, archive ${ar.status}, restore ${rs.status}`;
});
await step(21, async () => { const it = items((await get(PE, "/api/v1/pdm/items?q=PX-200")).body).find((i) => i.item_number === "PX-200"); const co = items((await get(PE, `${C}/orders?item=PX-200`)).body); return `PX-200 ${it.status}; ${co.length} change orders touch it`; });
await step(22, async () => {
  const p = await post("sample.planner", "/api/advanced-planning/plan-previews", { name: `${T} after seal change` }); must(p.ok, err(p));
  let pv = p.body; for (let i = 0; i < 120 && pv.build_state === "running"; i++) { await sleep(1000); pv = (await get("sample.planner", `/api/advanced-planning/plan-previews/${pv.id}`)).body; }
  return `preview ${pv.id} ${pv.build_state}; the seal change is in force from ${firstOfNextMonth} only after the change order is released`;
});
await step(23, async () => {
  const r = await post(PE, "/api/v1/digital-thread/traverse", { root: `pdm_item:${await itemId("PX-200")}`, max_depth: 3, direction: "BOTH" }); must(r.ok, err(r));
  return `thread from PX-200: ${[...new Set((r.body.nodes ?? []).map((n) => n.object_type))].join(", ")}`;
});
await step(24, async () => { const r = await get("sample.admin", "/api/v1/standards-exchange/formats"); return [r.ok ? "Pass" : "Fail", `formats: ${r.ok ? items(r.body).map((f) => f.code ?? f.name).slice(0, 6).join(", ") : err(r)}`]; });
save();
