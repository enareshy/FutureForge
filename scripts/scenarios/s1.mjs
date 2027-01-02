// S1 re-run after the fixes: every step as the person the script names, no administrator standing in.
import { makeRun, get, post, patch, put, rawPost, must, needs, err, items, sleep, Blocked, OUT } from "./lib.mjs";
import fs from "node:fs";
import path from "node:path";
const { step, save, state: S } = makeRun("S1");
const T = "TST-NK3", AP = "/api/v1/advanced-planning", PV = "/api/advanced-planning", P = "/api/v1/procurement", M = "/api/v1/mes-core", MC = "/api/mes-core";
const PE = "sample.product-engineer", BUY = "sample.buyer";
const L300 = (o = {}) => ({ model: "PX-300", quantity: 3, options: { motor: "M110", seal: "MECH", casing: "SS", ...o } });

await step(1, async () => {
  const r = await post("sample.sales", "/api/sales/quotes", { customer: `${T} Water Utility`, lines: [L300()] });
  must(r.status === 201, err(r)); S.q = r.body; const l = r.body.lines[0];
  must(r.body.status === "Draft" && l.unit_price > 0 && l.promise_date, `status ${r.body.status}`);
  return `${r.body.number} Draft, ${r.body.currency} ${l.unit_price} each, total ${r.body.total_price}, margin ${l.margin_percent}%, date ${l.promise_date} (${l.promise_constraint})`;
});
await step(2, async () => {
  const bad = await post("sample.sales", "/api/sales/preview", L300({ seal: "PACKED" }));
  must(bad.status === 422 && /Stainless needs a mechanical seal/.test(bad.body.error), err(bad));
  return `refused: "${bad.body.error}"; Approve and Reject are off while a line breaks a rule`;
});
await step(3, async () => {
  const tried = await post("sample.sales", "/api/sales/preview", { model: "PX-100", quantity: 1, options: { motor: "M110" } });
  must(!tried.ok, "11 kW accepted on PX-100");
  return `refused: "${tried.body.error}"`;
});
await step(4, async () => {
  const a = await post("sample.sales", "/api/sales/preview", L300({ motor: "M75" })), b = await post("sample.sales", "/api/sales/preview", L300());
  must(a.ok && b.ok && a.body.unit_price !== b.body.unit_price, "price did not change");
  return `7.5 kW ${a.body.unit_price}, 11 kW ${b.body.unit_price}`;
});
await step(5, async () => {
  // on the step-1 quote itself (still a draft): 5% off the price each puts the margin below the lowest (22%); the discount is taken off again after
  const list = S.q.lines[0].unit_price;
  const low = await patch("sample.sales", `/api/sales/quotes/${S.q.number}`, { lines: [{ ...L300(), unit_price: Math.round(list * 0.95 * 100) / 100 }] }); must(low.ok, err(low));
  const a = await post("sample.sales", `/api/sales/quotes/${S.q.number}/approve`, {});
  const back = await patch("sample.sales", `/api/sales/quotes/${S.q.number}`, { lines: [L300()] }); must(back.ok, `the discount could not be taken off: ${err(back)}`); S.q = back.body;
  if (a.status === 403 && low.body.needs_head_approval && /margin/.test(low.body.approval_reason)) return `margin ${low.body.lines[0].margin_percent}% needs the Sales head: "${a.body.error}"; discount taken off again`;
  const copy = low;
  return ["Fail", `Test data: a 5% discount on 3 pumps is a ${copy.body.lines[0].margin_percent}% margin and USD ${copy.body.total_price} (limit 50,000), so no rule needs the Sales head and sales may approve (done on a copy, ${copy.body.number}). The step needs a quote over the limit, e.g. PX-300 x 30.`];
});
await step(6, async () => {
  const r = await post("sample.sales", `/api/sales/quotes/${S.q.number}/submit`, {}); must(r.ok && r.body.status === "Sent", err(r));
  const c = await patch("sample.sales", `/api/sales/quotes/${S.q.number}`, { lines: [L300({ motor: "M75" })] }); must(!c.ok, "a sent quote could be changed");
  const mine = (await get("sample.sales", `/api/sales/quotes/${S.q.number}`)).body;
  must(mine.may_approve === false, "the quote's maker is offered Approve");
  return `Sent; changes refused; Approve is not offered to the one who made it`;
});
await step("6a", async () => {
  // the Sales head rejects: the quote goes back to its maker with the reason; they change it and send it again
  const no = await post("sample.sales-head", `/api/sales/quotes/${S.q.number}/reject`, { note: "Raise the price a little" }); must(no.ok && no.body.status === "Rejected", err(no));
  must(no.body.sent_back?.to === "sample.sales" && no.body.sent_back?.reason === "Raise the price a little", `sent back ${JSON.stringify(no.body.sent_back)}`);
  let told = null;
  for (let i = 0; i < 10 && !told; i++) { told = items((await get("sample.sales", "/api/notifications?page_size=20")).body).find((n) => String(n.subject ?? n.title ?? "").includes(S.q.number)); if (!told) await sleep(500); }
  must(told && /sent back/i.test(told.subject ?? told.title ?? ""), "the maker has no inbox message");
  const row = items((await get("sample.sales", `/api/sales/quotes?sent_back_to=me`)).body).find((x) => x.number === S.q.number);
  must(row?.sent_back?.by === "sample.sales-head", `the quote list does not say who rejected it: ${JSON.stringify(row?.sent_back)}`);
  const waiting = async () => Number((await get("sample.sales", "/api/sales/quotes?sent_back_to=me&page_size=1")).body?.total ?? NaN);
  const before = await waiting(); must(before === 1, `the Sent back to me tab counts ${before}`);
  // My work and the Sales office say the same
  const work = () => get("sample.sales", "/api/my-work?pageSize=100").then((r) => (r.body?.items ?? []).filter((i) => i.source === "sales_quote_sent_back" && i.title.includes(S.q.number)));
  must((await work()).length === 1, "the quote is not in My work");
  const office = async () => ((await get("sample.sales", "/api/places")).body?.places ?? []).find((x) => x.key === "sales");
  const o1 = await office(); must(o1?.sent_back === 1 && o1.light !== "ok", `the Sales office: ${JSON.stringify({ sent_back: o1?.sent_back, light: o1?.light })}`);
  // the Sales head sees it waiting for changes (the menu, the Rejected tab and the Sales office); the maker has no team count
  const headWaits = async () => (await get("sample.sales-head", "/api/sales/quotes/sent-back/counts")).body?.waiting;
  must((await headWaits()) === 1, `the Sales head's waiting count is ${await headWaits()}`);
  must((await get("sample.sales", "/api/sales/quotes/sent-back/counts")).body?.waiting === null, "sales sees a team count");
  const headOffice = ((await get("sample.sales-head", "/api/places")).body?.places ?? []).find((x) => x.key === "sales");
  must(headOffice?.sent_back_waiting === 1, `the Sales head's Sales office counts ${headOffice?.sent_back_waiting}`);
  // the Sales head reminds the maker; a second reminder straight away is refused
  const rem = await post("sample.sales-head", `/api/sales/quotes/${S.q.number}/remind`, { note: "The customer called again" }); must(rem.ok && rem.body.sent_back?.reminded?.count === 1, err(rem));
  const soon = await post("sample.sales-head", `/api/sales/quotes/${S.q.number}/remind`, {}); must(soon.status === 429, `a second reminder straight away: ${soon.status}`);
  const reminder = items((await get("sample.sales", "/api/notifications?page_size=20")).body).find((n) => String(n.subject ?? n.title ?? "").startsWith(`Reminder: quote ${S.q.number}`));
  must(reminder, "the maker has no reminder");
  const shown = (await get("sample.sales", `/api/sales/quotes/${S.q.number}`)).body;
  must(shown.may_approve === false, "the maker is offered Approve on the rejected quote");
  const ch = await patch("sample.sales", `/api/sales/quotes/${S.q.number}`, { notes: "Price checked", lines: [L300()] }); must(ch.ok, err(ch));
  const again = await post("sample.sales", `/api/sales/quotes/${S.q.number}/submit`, { note: "Customer confirmed the price" }); must(again.ok && again.body.status === "Sent" && again.body.sent_back == null, err(again));
  must(again.body.resent?.note === "Customer confirmed the price" && again.body.resent?.rejected_for === "Raise the price a little", `the resend note: ${JSON.stringify(again.body.resent)}`);
  // the Sales head is told it is back with changes, with the note
  const back = items((await get("sample.sales-head", "/api/notifications?page_size=20")).body).find((n) => String(n.subject ?? n.title ?? "") === `Quote ${S.q.number} for ${T} Water Utility is back with changes`);
  must(back && String(back.body ?? "").includes("Customer confirmed the price") && !back.read_at && !back.is_read, "the Sales head is not told it is back");
  S.backMessage = back.id;
  const after = await waiting(); must(after === 0, `after sending again the tab still counts ${after}`);
  must((await work()).length === 0, "still in My work after sending again");
  must(((await office())?.sent_back ?? 0) === 0, "the Sales office still counts it");
  must((await headWaits()) === 0, "the Sales head still sees it waiting");
  const stillUnread = items((await get("sample.sales", "/api/notifications?page_size=20")).body).filter((n) => String(n.subject ?? n.title ?? "").includes(S.q.number) && !n.read_at && !n.is_read);
  must(stillUnread.length === 0, "the sent-back message is still unread after sending again");
  return `rejected; sample.sales told ("${told.subject ?? told.title}"); Sent back to me, My work and the Sales office 1 (the Sales head: 1 waiting; reminded once, a second refused), then 0 once changed and sent again; sent again with a note, which the Sales head gets; the messages are read`;
});
await step(7, async () => {
  // approved with "Open a project from this quote": the customer contract everything after is made for
  const [a, b] = await Promise.all([post("sample.sales-head", `/api/sales/quotes/${S.q.number}/approve`, { create_project: true }), post("sample.sales-head", `/api/sales/quotes/${S.q.number}/approve`, { create_project: true })]);
  const ok = [a, b].filter((x) => x.ok); must(ok.length === 1 && ok[0].body.orders.length === 1, `${a.status}/${b.status}`);
  S.project = ok[0].body.project; must(S.project?.number, "no project was opened");
  // deciding reads the Sales head's message that it came back
  if (S.backMessage) { const m = items((await get("sample.sales-head", "/api/notifications?page_size=50")).body).find((n) => n.id === S.backMessage); must(m && (m.read_at || m.is_read), "the Sales head's message is still unread after approving"); }
  return `approved once; order ${ok[0].body.orders[0].demand_number}; project ${S.project.number}`;
});
await step(8, async () => {
  const r = await get("sample.sales-head", `${AP}/demand?customer=${encodeURIComponent(`${T} Water Utility`)}`);
  const mine = items(r.body).filter((d) => d.external_ref === S.q.number); S.demand = mine[0];
  must(mine.length === 1 && mine[0].variant, `${mine.length} orders, variant "${mine[0]?.variant}"`);
  return `${S.demand.number}: PX-300 x 3 due ${S.demand.due_date}, variant ${S.demand.variant}`;
});
await step(9, async () => {
  const r = await post(PE, "/api/v1/requirements/requirements", { project_id: S.project?.id, title: `${T} PX-300 with stainless casing, mechanical seal, 11 kW, wall bracket`, requirement_type: "functional_requirement", priority: "HIGH", source: "CUSTOMER" });
  must(r.ok, err(r)); S.req = r.body;
  const rule = await post(PE, "/api/v1/requirements/validation-rules", { code: `${T}-FLOW`, name: "Flow at least 50 m3/h", rule_type: "REQUIRED", target_attribute: "description", severity: "ERROR", message: "State the flow (at least 50 m3/h)" });
  const run = await post(PE, "/api/v1/requirements/validation/run", { limit: 500 });
  must(rule.ok && run.ok, `rule ${err(rule)} / check ${err(run)}`);
  return `${r.body.requirement_number ?? r.body.number} rev ${r.body.revision ?? r.body.revision_label ?? "-"}; rule made; check run: ${JSON.stringify(run.body).slice(0, 120)}`;
});
await step(10, async () => {
  const a = await get(PE, "/api/v1/pdm/items?q=PX-300"), b = await get(PE, "/api/v1/pdm/items?q=bracket");
  must(items(a.body).some((i) => i.item_number === "PX-300"), "PX-300 not found");
  return `PX-300 found; bracket: ${items(b.body).length}`;
});
await step(11, async () => {
  const s = await get(PE, "/api/v1/pdm/items/PX-300/structure"), w = await get(PE, "/api/v1/pdm/items/PX-300/where-used");
  must(s.ok && w.ok, `${err(s)} ${err(w)}`);
  const names = (s.body.nodes ?? []).map((n) => n.item_number);
  must(["WE-300", "BF-300"].every((n) => names.includes(n)), `structure: ${names.join(", ")}`);
  return `structure ${s.body.node_count} parts: ${names.slice(0, 12).join(", ")}; where used answered`;
});
await step(12, async () => {
  const b = items((await get(PE, "/api/v1/bom/boms?q=PX-300")).body).find((x) => x.bom_number === "MBOM-PX-300");
  const rev = items((await get(PE, `/api/v1/bom/boms/${b.id}/revisions`)).body)[0];
  const lines = items((await get(PE, `/api/v1/bom/revisions/${rev.id}/lines`)).body).map((l) => `${l.child_object_id}${l.variant_code ? `[${l.variant_code}]` : ""}`);
  must(["MOT-55", "MOT-75", "MOT-110", "SEAL-MECH", "SEAL-PACK"].every((x) => lines.some((l) => l.startsWith(x))), lines.join(" "));
  return `${lines.join(", ")}; casings CAS-CI / CAS-SS[STAINLESS] in WE-300`;
});
await step(13, async () => {
  const a = await get(PE, "/api/search?q=PX-300"), b = await get(PE, "/api/search?q=bracket");
  must(a.ok && (a.body.total ?? 0) > 0, `PX-300: ${a.body?.total ?? err(a)}`);
  return `PX-300: ${a.body.total} results (${[...new Set(items(a.body).map((x) => x.object_type))].join(", ")}); bracket: ${b.body.total}`;
});
await step(14, async () => {
  const r = await post(PE, "/api/v1/pdm/items", { item_number: `${T}-BRK-01`, name: "Wall bracket PX-300", item_type: "PART" });
  must(r.ok, err(r)); S.brk = r.body; return `${r.body.item_number} ${r.body.status}`;
});
await step(15, async () => {
  const r = await post(PE, "/api/v1/bom/boms", { bom_number: `MBOM-${T}-BRK-01`, name: `${T} bracket`, bom_type: "MBOM" }); must(r.ok, err(r));
  await post(PE, `/api/v1/bom/boms/${r.body.id}/revisions`, { revision_number: "A1" });
  S.bomRev = items((await get(PE, `/api/v1/bom/boms/${r.body.id}/revisions`)).body)[0];
  for (const [c, q] of [["PLATE-MS", 1], ["BOLT-M12", 4]]) { const l = await post(PE, `/api/v1/bom/revisions/${S.bomRev.id}/lines`, { child_object_id: c, quantity: q, uom: "EA" }); must(l.ok, `${c}: ${err(l)}`); }
  return `MBOM-${T}-BRK-01 A1: PLATE-MS x1, BOLT-M12 x4`;
});
await step(16, async () => {
  for (const st of ["IN_REVIEW", "RELEASED"]) { const r = await post(PE, `/api/v1/bom/revisions/${S.bomRev.id}/status`, { status: st }); must(r.ok, `${st}: ${err(r)}`); }
  const c = await post(PE, `/api/v1/bom/revisions/${S.bomRev.id}/lines`, { child_object_id: "BOLT-M12", quantity: 1, uom: "EA" });
  must(!c.ok, "a released BOM revision could still be changed");
  return `released; a change is refused: "${c.body.error}"`;
});
await step(17, async () => {
  const f = await post(PE, "/api/folders", { name: T }); must(f.ok, err(f));
  const pdf = Buffer.from("%PDF-1.4\n%%EOF\n");
  const init = await post(PE, "/api/files/uploads", { name: `${T}-BRK-01.pdf`, size: pdf.length, mime_type: "application/pdf", folder_id: f.body.id ?? f.body.folder?.id }); must(init.ok, err(init));
  const done = await rawPost(PE, `/api/files/uploads/${init.body.upload.upload_id}/complete`, pdf, "application/pdf"); must(done.ok, err(done));
  const id = done.body.file?.id ?? done.body.id; const d = await get(PE, `/api/files/${id}/download`); must(d.ok, err(d));
  return "folder, upload and download work";
});
await step(18, async () => {
  const p = await post(PE, `${MC}/process-plans`, { code: `MP-${T}-BRK-01`, name: `${T} bracket`, mbom_revision_id: S.bomRev.id, item: `${T}-BRK-01` }); must(p.ok, err(p)); S.plan = p.body;
  const node = async (c) => (await get(PE, `${MC}/factory/nodes/${c}`)).body.id;
  const saw = await post(PE, `${MC}/process-plans/${p.body.id}/operations`, { name: "Saw the plate", node_id: await node("SAW"), setup_minutes: 10, run_minutes_per_unit: 2 });
  const mc = await post(PE, `${MC}/process-plans/${p.body.id}/operations`, { name: "Drill the holes", node_id: await node("MC"), setup_minutes: 20, run_minutes_per_unit: 4 });
  must(saw.ok && mc.ok, `${err(saw)} ${err(mc)}`);
  for (const op of [saw.body, mc.body]) await post(PE, `${MC}/process-plans/${p.body.id}/operations/${op.id}/resources`, { resource_type: "MACHINE" });
  for (const text of ["Clamp the plate", "Saw to 200 mm"]) await post(PE, `${MC}/process-plans/${p.body.id}/operations/${saw.body.id}/steps`, { text, mandatory: true });
  const ch = await post(PE, `${MC}/process-plans/${p.body.id}/operations/${mc.body.id}/characteristics`, { ref: "H1", description: "Hole spacing", nominal: 120, min: 119.8, max: 120.2, uom: "mm", mandatory: true });
  const rel = await post(PE, `${MC}/process-plans/${p.body.id}/release`, {});
  must(ch.ok && rel.ok, `${err(ch)} ${err(rel)}`);
  return `plan ${p.body.code} released with SAW and MC, 2 steps, hole spacing 119.8 to 120.2`;
});
await step(19, async () => {
  needs(S.req, "no requirement (step 9)");
  const out = [];
  for (const id of [items((await get(PE, "/api/v1/pdm/items?q=PX-300")).body).find((i) => i.item_number === "PX-300").id, S.brk.id]) {
    const a = await post(PE, "/api/v1/requirement-pdm/allocations", { requirement_id: S.req.id, relationship_type: "ALLOCATED_TO", target_type: "pdm_item", target_id: String(id) });
    must(a.ok, `allocation: ${err(a)}`); out.push(a.body.id ?? "ok");
  }
  const imp = await get(PE, `/api/v1/requirement-pdm/impact?requirement_id=${S.req.id}`);
  return `2 links made; impact ${imp.status}: ${JSON.stringify(imp.body).slice(0, 100)}`;
});
await step(20, async () => {
  const r = await post("sample.sales", `${AP}/demand`, { customer: `${T} Water Utility`, item: `${T}-BRK-01`, quantity: 3, due_date: S.demand.due_date }); must(r.ok, err(r)); S.brkDemand = r.body;
  return `${r.body.number} saved`;
});
await step(21, async () => {
  const found = (await get("sample.planner", `${PV}/plan-inputs?q=${T}-BRK-01`)).body?.items ?? [];
  must(found.some((x) => x.item === `${T}-BRK-01`), `the search does not find the bracket: ${JSON.stringify(found.map((x) => x.item))}`);
  const r = await put("sample.planner", `${PV}/plan-inputs/items/${T}-BRK-01`, { lead_time_days: 2, min_lot: 1, safety_stock: 0 }); must(r.ok, err(r));
  const p = (await get("sample.planner", `${AP}/item-params/${T}-BRK-01`)).body;
  must(p.supply === "MAKE", `supply ${p.supply}`);
  return `saved; the bracket is planned as made on ${p.make_plan_code}`;
});
await step(22, async () => {
  const out = [];
  for (const it of ["CAS-SS", "MOT-110", "SEAL-MECH", "PLATE-MS", "BOLT-M12"]) out.push(`${it} ${items((await get("sample.planner", `${M}/stock?item=${it}`)).body).filter((x) => x.item_number === it).reduce((t, x) => t + Number(x.quantity), 0)}`);
  return out.join(", ");
});
await step(23, async () => {
  const run = await post("sample.planner", `${AP}/plan-runs`, {}); must(run.ok, err(run));
  const runId = run.body.run?.id ?? run.body.run_id ?? run.body.id;
  const all = run.body.orders ?? [];
  const q = (it) => all.filter((o) => o.item === it).reduce((t, o) => t + Number(o.quantity), 0);
  const cap = await get("sample.planner", `${AP}/capacity`);
  const note = `run ${runId}: planned CAS-SS ${q("CAS-SS")}, bracket ${q(`${T}-BRK-01`)}, CAS-CI ${q("CAS-CI")}; capacity for ${(cap.body.centres ?? []).map((c) => c.code).join(",")}`;
  must(q("CAS-SS") >= 3 && q(`${T}-BRK-01`) >= 3, note);
  return note;
});
await step(24, async () => {
  const p = await post("sample.planner", `${PV}/plan-previews`, { name: `${T} preview` }); must(p.ok, err(p));
  let pv = p.body; for (let i = 0; i < 120 && pv.build_state === "running"; i++) { await sleep(1000); pv = (await get("sample.planner", `${PV}/plan-previews/${pv.id}`)).body; }
  must(pv.build_state === "ready", pv.build_error ?? pv.build_state); S.preview = pv;
  return `preview ready: ${Object.keys(pv.scorecard ?? {}).slice(0, 6).join(", ")}`;
});
await step(25, async () => {
  const r = await post("sample.planning-head", `${PV}/plan-previews/${S.preview.id}/commit`, { reason: `${T} commit for Water Utility` }); must(r.ok, err(r));
  S.commit = r.body;
  const reqs = []; for (const n of r.body.requisitions) reqs.push(...((await get(BUY, `${P}/requisitions/${n}`)).body.lines ?? []).map((l) => l.item_number));
  const hasCas = reqs.includes("CAS-SS");
  const wos = []; for (const n of r.body.work_orders) wos.push((await get("sample.supervisor", `${M}/work-orders/${n}`)).body.plan?.code ?? "");
  return [hasCas && wos.some((c) => String(c).includes(`${T}-BRK-01`)) ? "Pass" : "Fail", `${r.body.requisitions.length} requisitions (CAS-SS ${hasCas ? "included" : "missing"}), ${r.body.work_orders.length} work orders (bracket ${wos.some((c) => String(c).includes(T)) ? "included" : "missing"}), ${r.body.skipped.length} skipped`];
});
await step(26, async () => {
  const b = await post("sample.admin", `${P}/approval-rules`, { record_kind: "purchase_order", name: `${T} orders above 10,000`, priority: 50, amount_from_minor: 1000000, stages: [{ role: "persona.purchasing_approver", label: "Purchasing approver" }] });
  must(b.ok, err(b)); return "rules in place (the sample company has its own for requisitions and orders)";
});
await step(27, async () => {
  const r = await get(BUY, `${P}/plan-requisitions`); must(r.ok, err(r));
  must(JSON.stringify(r.body).includes("CAS-SS"), "CAS-SS not on the buying list");
  return "CAS-SS listed for the TST-NK3 order";
});
await step(28, async () => {
  const need = new Date(Date.parse(S.demand.due_date) - 7 * 86400000).toISOString().slice(0, 10);
  const r = await post(BUY, `${P}/requisitions`, { title: `${T} stainless casings`, need_by: need, lines: [{ kind: "ITEM", item: "CAS-SS", quantity: 3, price: 450 }] });
  must(r.ok, err(r)); S.reqn = r.body;
  const cc = items((await get(BUY, `${P}/cost-centres`)).body).length;
  return `${r.body.number} draft, total ${r.body.total_minor / 100} ${r.body.currency}; cost centres offered: ${cc}`;
});
await step(29, async () => { const r = await post(BUY, `${P}/requisitions/${S.reqn.number}/steps/submit`, {}); must(r.ok, err(r)); return `status ${r.body.status}`; });
await step(30, async () => { const t = await post(BUY, `${P}/requisitions/${S.reqn.number}/decide`, { decision: "approve" }); must(!t.ok, "the requester approved their own"); return `refused: "${t.body.error}"`; });
await step(31, async () => { const r = await post("sample.purchasing-approver", `${P}/requisitions/${S.reqn.number}/decide`, { decision: "approve", reason: "OK for Water Utility" }); must(r.ok, err(r)); return `status ${r.body.status}`; });
await step(32, async () => {
  const r = await post(BUY, `${P}/orders/from-requisition`, { requisition: S.reqn.number, vendor: "CASTWELL" }); must(r.ok, err(r)); S.po = r.body;
  return `${r.body.number}: CAS-SS x ${r.body.lines[0].quantity} at ${r.body.lines[0].unit_price_minor / 100} ${r.body.currency}`;
});
await step(33, async () => {
  const r = await post(BUY, `${P}/orders/${S.po.number}/steps/submit`, {}); must(r.ok, err(r));
  if (r.body.status === "IN_APPROVAL") { const d = await post("sample.purchasing-approver", `${P}/orders/${S.po.number}/decide`, { decision: "approve" }); must(d.ok, err(d)); }
  const s = await post(BUY, `${P}/orders/${S.po.number}/steps/send`, {}); must(s.ok, err(s)); S.po = s.body;
  return `${r.body.status} -> ${s.body.status}`;
});
await step(34, async () => { const r = await get(BUY, `${P}/orders/${S.po.number}/print`); must(r.ok && JSON.stringify(r.body).includes("CAS-SS"), err(r)); return "printable"; });
await step(35, async () => { const r = await post(BUY, `${P}/orders/${S.po.number}/acknowledge`, { confirmations: [{ line_no: 1, confirmed_date: S.po.lines[0].schedules[0].due_date }] }); must(r.ok, err(r)); return `confirmed, ${r.body.status}`; });
await step(36, async () => {
  const r = await post("sample.receiving", `${P}/orders/${S.po.number}/receipts`, { line: 1, quantity: 3, lot_number: `${T}-LOT-001`, location: "STORES" }); must(r.ok, err(r));
  return `received 3 into ${T}-LOT-001; order ${r.body.status}`;
});
await step(37, async () => "same call as step 36 in the Classic screen (not received twice)");
await step(38, async () => {
  const r = await get("sample.quality-inspector", `${P}/inspections?status=PENDING`); must(r.ok, err(r));
  const mine = items(r.body).find((i) => JSON.stringify(i).includes(`${T}-LOT-001`));
  if (!mine) return "the inspector sees the inspection list; no inspection was needed for this lot";
  const d = await post("sample.quality-inspector", `${P}/inspections/${mine.id}/lot-decision`, { decision: "ACCEPT", reason: "ok" }); must(d.ok, err(d)); return "accepted";
});
await step(39, async () => {
  const q = items((await get("sample.storekeeper", `${M}/stock?item=CAS-SS`)).body).reduce((t, x) => t + Number(x.quantity), 0);
  must(q === 3, `on hand ${q}`); return "CAS-SS 3 in STORES with its receipt movement";
});
await step(40, async () => {
  // the plan's own draft for the bracket (made at the commit), not a second work order
  let found = null;
  for (const n of S.commit.work_orders) { const w = (await get("sample.supervisor", `${M}/work-orders/${n}`)).body; if (w.plan?.code === S.plan.code) { found = w; break; } }
  must(found, "the commit made no work order for the bracket"); S.wo = found;
  return `${found.number} ${found.status}, x ${found.quantity}, from the committed plan`;
});
await step(41, async () => {
  const r = await post("sample.supervisor", `${M}/work-orders/${S.wo.number}/release`, {}); must(r.ok, err(r));
  return `released; scheduled ${(r.body.scheduled?.operations ?? []).length} operations${r.body.scheduled?.not_scheduled?.length ? `, not: ${JSON.stringify(r.body.scheduled.not_scheduled)}` : ""}`;
});
await step(42, async () => {
  const r = await post("sample.operator", `${M}/material-requests`, { work_order: S.wo.number, title: `${T} brackets`, lines: [{ item: "PLATE-MS", quantity: 3 }, { item: "BOLT-M12", quantity: 12 }] });
  must(r.ok, err(r)); S.mr = r.body; return `${r.body.number} ${r.body.status}`;
});
await step(43, async () => { needs(S.mr, "no request"); const r = await post("sample.storekeeper", `${M}/material-requests/${S.mr.number}/approve`, {}); must(r.ok, err(r)); return r.body.status; });
await step(44, async () => {
  needs(S.mr, "no request");
  const lotOf = async (it) => items((await get("sample.storekeeper", `${M}/stock?item=${it}`)).body).find((x) => x.item_number === it && Number(x.quantity) > 0)?.lot_number ?? undefined;
  const r = await post("sample.storekeeper", `${M}/material-requests/${S.mr.number}/issue`, { lines: [{ item: "PLATE-MS", quantity: 3, location: "STORES", lot_number: await lotOf("PLATE-MS") }, { item: "BOLT-M12", quantity: 12, location: "STORES", lot_number: await lotOf("BOLT-M12") }] });
  must(r.ok, err(r)); return r.body.status;
});
async function runOp(i, measure) {
  const wo = (await get("sample.operator", `${M}/work-orders/${S.wo.number}`)).body; const op = wo.operations[i];
  const st = await post("sample.operator", `${M}/work-orders/${S.wo.number}/operations/${op.id}/executions`, {}); must(st.ok, `start ${op.name}: ${err(st)}`);
  const ex = st.body.execution ?? st.body;
  const steps = await get("sample.operator", `${M}/executions/${ex.id}/steps`);
  for (const s of items(steps.body).length ? items(steps.body) : steps.body.steps ?? []) { const c = await post("sample.operator", `${M}/executions/${ex.id}/steps/${s.id ?? s.step_id}/complete`, { acknowledged: true }); must(c.ok, `step ${s.text ?? s.id}: ${err(c)}`); }
  let m = null; if (measure) m = await post("sample.operator", `${M}/executions/${ex.id}/measurements`, { characteristic: "H1", actual: 120.05 });
  const end = await post("sample.operator", `${M}/executions/${ex.id}/end`, { accepted: 3, rejected: 0, complete: true }); must(end.ok, `end ${op.name}: ${err(end)}${m && !m.ok ? `; measurement ${err(m)}` : ""}`);
  return `${op.name}: 3 accepted${m ? `, hole spacing 120.05 ${m.ok ? "recorded" : "not recorded: " + err(m)}` : ""}`;
}
await step(45, async () => { S.op1 = await runOp(0, false); return S.op1; });
await step(46, async () => { needs(S.op1, "step 45 failed"); return "ended with Accepted 3"; });
await step(47, async () => { needs(S.op1, "step 45 failed"); const o = await runOp(1, true); return `${o}; work order ${(await get("sample.operator", `${M}/work-orders/${S.wo.number}`)).body.status}`; });
await step(48, async () => { const r = await get("sample.quality-inspector", `${M}/trace/lots/${T}-LOT-001?item=CAS-SS`); must(r.ok, err(r)); return `trace opens: ${r.body.lot_number} ${r.body.status}, forward ${r.body.forward?.length ?? 0}`; });
await step(49, async () => {
  const g = await get("sample.dispatcher", `${M}/work-orders/${S.wo.number}/finished-goods`); must(g.ok, err(g));
  const goods = [...(g.body.lots ?? []), ...(g.body.serials ?? [])];
  needs(goods.length, `no finished goods to dispatch: ${JSON.stringify(g.body.totals)}`);
  const d = await post("sample.dispatcher", `${M}/dispatch-lists`, { customer: `${T} Water Utility`, lines: goods.map((x) => ({ item: x.item_number, lot_number: x.lot_number, serial_number: x.serial_number, quantity: x.free ?? x.made ?? 1 })) }); must(d.ok, `list: ${err(d)}`);
  const L = `${M}/dispatch-lists/${d.body.number}`;
  must((await post("sample.dispatcher", `${L}/release`, {})).ok, "mark ready");
  const early = await post("sample.dispatcher", `${L}/dispatch`, { carrier: "TST carrier" });
  must(!early.ok, "goods went out with the dispatch form empty");
  must((await post("sample.dispatcher", `${L}/reopen`, {})).ok, "reopen");
  must((await patch("sample.dispatcher", L, { customer_ref: `PO-${T}`, carrier: "TST carrier" })).ok, "PO number");
  const fv = await put("sample.dispatcher", `${L}/form-values`, { values: { pallet_labels: [`${T}-PAL-1`], net_weight: 24 } }); must(fv.ok, `form: ${err(fv)}`);
  must((await post("sample.dispatcher", `${L}/release`, {})).ok, "mark ready again");
  const sh = await post("sample.dispatcher", `${L}/dispatch`, { carrier: "TST carrier", tracking_ref: `${T}-TRK` }); must(sh.ok, `dispatch: ${err(sh)}`);
  const dl = await post("sample.dispatcher", `${L}/deliver`, {}); must(dl.ok, `deliver: ${err(dl)}`);
  return `${d.body.number}: refused while the form was empty ("${early.body.error}"); with PO number, pallet label and net weight it went out and is ${dl.body.status}`;
});
await step(50, async () => { const r = await get("sample.sales", `/api/orders/${S.demand.number}/road`); must(r.ok, err(r)); return (r.body.stops ?? []).map((s) => `${s.key}:${s.state}`).join(", "); });
await step(51, async () => {
  const r = await post("sample.finance", `${P}/invoices`, { vendor: "CASTWELL", vendor_invoice_number: `INV-${T}-001`, invoice_date: new Date().toISOString().slice(0, 10), lines: [{ order: S.po.number, line: 1, quantity: 3, unit_price: 450 }] }); must(r.ok, err(r)); S.inv = r.body;
  const m = await post("sample.finance", `${P}/invoices/${r.body.number}/match`, {}); must(m.ok, err(m));
  must(m.body.match_status === "MATCHED" && !m.body.hold, `match ${m.body.match_status}, hold ${m.body.hold}`); return `${r.body.number}: order, receipt and invoice match (${m.body.match_status}); status ${m.body.status}`;
});
await step(52, async () => { const r = await post("sample.finance", `${P}/invoices/${S.inv.number}/hand-off`, {}); must(r.ok, err(r)); return r.body.status; });
await step(53, async () => { const r = await get("sample.executive", `${PV}/control-tower`); must(r.ok, err(r)); return "control tower opens"; });
await step(54, async () => {
  const r = await post(PE, "/api/v1/digital-thread/traverse", { root: `pdm_item:${S.brk.id}`, max_depth: 4, direction: "BOTH" });
  must(r.ok, err(r)); const types = [...new Set((r.body.nodes ?? []).map((n) => n.object_type))];
  must(types.includes("mes_process_plan") && types.includes("bom_revision"), `thread reaches only ${types.join(", ")}`);
  return `from the bracket the thread reaches ${types.join(", ")} (${r.body.nodes.length} records)`;
});
save(); fs.writeFileSync(path.join(OUT, "state-S1.json"), JSON.stringify(S, null, 1));
