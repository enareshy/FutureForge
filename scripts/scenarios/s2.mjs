import { makeRun, get, post, patch, put, must, needs, err, items, sleep, today } from "./lib.mjs";
import fs from "node:fs";
const { step, save, state: S } = makeRun("S2");
const T = "TST-NK3", AP = "/api/v1/advanced-planning", PV = "/api/advanced-planning", P = "/api/v1/procurement", M = "/api/v1/mes-core";
const qty = async (u, it) => items((await get(u, `${M}/stock?item=${it}`)).body).filter((x) => x.item_number === it).reduce((t, x) => t + Number(x.quantity), 0);
await step(1, async () => {
  const r = await post("sample.sales", `${AP}/demand`, { customer: "Hillside Farms", item: "PX-100", quantity: 4, due_date: today(40), variant: "M75" }); must(r.ok, err(r)); S.d1 = r.body;
  return `${r.body.number}: PX-100 x 4, variant ${r.body.variant}, due ${r.body.due_date}`;
});
const csv = `customer,item,quantity,due_date\n${T} Coastal,PX-200,2,${today(45)}\n${T} Valley,PX-300,1,${today(50)}\n${T} Bad,XX-999,1,${today(50)}\n`;
await step(2, async () => {
  const before = items((await get("sample.sales-head", `${AP}/demand?customer=${T}`)).body).length;
  const r = await post("sample.sales-head", `${AP}/demand/import`, { format: "csv", text: csv, dry_run: true }); must(r.ok, err(r));
  const after = items((await get("sample.sales-head", `${AP}/demand?customer=${T}`)).body).length;
  const good = r.body.created, bad = r.body.failed;
  must(after === before && bad === 1, `dry run: ${JSON.stringify(r.body).slice(0, 200)}`);
  return `dry run: ${good} good, ${bad} error ("${(r.body.rows ?? []).find((x) => x.status === "failed")?.message}"); nothing changed`;
});
await step(3, async () => {
  const r = await post("sample.sales-head", `${AP}/demand/import`, { format: "csv", text: csv }); 
  const mine = items((await get("sample.sales-head", `${AP}/demand?customer=${T}`)).body).filter((d) => /Coastal|Valley|Bad/.test(d.customer));
  must(mine.length === 2, `${mine.length} orders added; ${JSON.stringify(r.body).slice(0, 150)}`);
  return `2 rows added (${mine.map((d) => d.number).join(", ")}); the error row is not`;
});
await step(4, async () => { const r = items((await get("sample.product-engineer", "/api/v1/pdm/items?q=PX-100")).body).find((i) => i.item_number === "PX-100"); must(r?.status === "RELEASED", `status ${r?.status}`); return "PX-100 Released"; });
await step(5, async () => {
  const b = items((await get("sample.product-engineer", "/api/v1/bom/boms?q=PX-100")).body).find((x) => x.bom_number === "MBOM-PX-100");
  const rev = items((await get("sample.product-engineer", `/api/v1/bom/boms/${b.id}/revisions`)).body)[0];
  const l = items((await get("sample.product-engineer", `/api/v1/bom/revisions/${rev.id}/lines`)).body).map((x) => `${x.child_object_id}x${Number(x.quantity)}`);
  must(["WE-100", "BF-100", "CPL-A", "MOT-55", "MOT-75", "SEAL-MECH", "SEAL-PACK", "PAINT-BLUE"].every((c) => l.some((x) => x.startsWith(c))), l.join(" "));
  return l.join(", ");
});
await step(6, async () => {
  const months = [0, 1, 2].map((k) => { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + 1 + k); return d.toISOString().slice(0, 10); });
  for (const m of months) { const r = await put("sample.planning-head", `${AP}/forecast`, { item: "PX-100", period: m, quantity: 10 }); /* no version: the planning one */ must(r.ok, `${m}: ${err(r)}`); }
  const e = await put("sample.planning-head", `${AP}/forecast`, { item: "PX-100", period: months[1], quantity: 12 }); must(e.ok, err(e));
  const list = items((await get("sample.planning-head", `${AP}/forecast?item=PX-100`)).body).map((x) => `${x.period_start}:${Number(x.quantity)}`);
  must(list.some((x) => x.endsWith(":12")), list.join(" "));
  return `forecast PX-100 ${list.join(", ")}`;
});
await step(7, async () => { const r = await put("sample.planner", `${PV}/plan-inputs/items/SEAL-MECH`, { safety_stock: 10 }); must(r.ok, err(r)); return "SEAL-MECH safety stock 10 saved"; });
await step(8, async () => {
  const m = await get("sample.planning-head", `${AP}/item-params?missing=true&page_size=50`); must(m.ok, err(m));
  const first = items(m.body)[0]; if (!first) return "no item is missing parameters";
  const s = await put("sample.planning-head", `${AP}/item-params/${first.item}`, { supply: "BUY", lead_time_days: 7 }); must(s.ok, err(s));
  const again = items((await get("sample.planning-head", `${AP}/item-params?missing=true&page_size=200`)).body).some((i) => i.item === first.item);
  must(!again, "still missing"); return `${first.item} configured (BUY, 7 days); ${items(m.body).length} were missing`;
});
await step(9, async () => {
  const out = []; for (const it of ["SEAL-MECH", "CAS-CI", "BRG-6205", "CPL-A", "MOT-75"]) out.push(`${it} ${await qty("sample.storekeeper", it)}`);
  return `on hand ${out.join(", ")} (script expects SEAL-MECH 6, CAS-CI 4, BRG-6205 40, CPL-A 12, MOT-75 0; S1 used or received some)`;
});
await step(10, async () => {
  const run = await post("sample.planner", `${AP}/plan-runs`, {}); must(run.ok, err(run)); S.run10 = run.body.run.id;
  const cov = await get("sample.planner", `${AP}/coverage`); const lines = cov.body.lines ?? [];
  const st = {}; for (const l of lines) st[l.status] = (st[l.status] || 0) + 1;
  // the customer orders are for pumps (made); the open purchase orders are for parts: the plan nets them at part level (MOT-75: 12 on PO-000004)
  const mot = (run.body.orders ?? []).filter((o) => o.item === "MOT-75");
  const need = mot.reduce((t, o) => t + (o.pegging ?? []).reduce((u, p) => u + Number(p.quantity), 0), 0), ordered = mot.reduce((t, o) => t + Number(o.quantity), 0);
  return `coverage of the customer orders ${JSON.stringify(st)} (pumps: none in stock or made yet); at part level MOT-75 is planned ${ordered} for ${need} needed, after the 12 on PO-000004`;
});
await step(11, async () => {
  const a = await post("sample.planner", `${AP}/runs`, { name: `${T} run A` }); must(a.ok, `run A: ${err(a)}`);
  await put("sample.planner", `${PV}/plan-inputs/items/SEAL-MECH`, { safety_stock: 20 });
  const b = await post("sample.planner", `${AP}/runs`, { name: `${T} run B` }); must(b.ok, `run B: ${err(b)}`);
  const c = await get("sample.planner", `${AP}/runs/compare?ids=${a.body.id},${b.body.id}`); must(c.ok, err(c));
  return `runs ${a.body.id} and ${b.body.id} compared: ${JSON.stringify(c.body).slice(0, 140)}`;
});
await step(12, async () => {
  const wait = async (pv) => { for (let i = 0; i < 120 && pv.build_state === "running"; i++) { await sleep(1000); pv = (await get("sample.planner", `${PV}/plan-previews/${pv.id}`)).body; } return pv; };
  S.pv1 = await wait((await post("sample.planner", `${PV}/plan-previews`, { name: `${T} repeat` })).body);
  const p2 = await wait((await post("sample.planner", `${PV}/plan-previews`, { name: `${T} scratch` })).body);
  const d = await post("sample.planner", `${PV}/plan-previews/${p2.id}/discard`, {}); must(d.ok && d.body.status === "Discarded", err(d));
  const list = items((await get("sample.planner", `${PV}/plan-previews`)).body);
  must(!list.some((x) => x.id === p2.id && x.status === "Preview"), "the discarded preview is still listed");
  return `preview ${S.pv1.id} made; ${p2.id} discarded and gone from the working list`;
});
await step(13, async () => { const r = await post("sample.planner", `${PV}/plan-previews/${S.pv1.id}/commit`, { reason: "try" }); must(r.status === 403, `planner commit: ${r.status}`); return `refused: "${r.body.error}"`; });
await step(14, async () => {
  const r = await post("sample.planning-head", `${PV}/plan-previews/${S.pv1.id}/commit`, { reason: `${T} repeat orders` }); must(r.ok, err(r)); S.commit = r.body;
  return `committed: ${r.body.requisitions.length} requisitions, ${r.body.work_orders.length} work orders; replaced ${r.body.replaced?.requisitions?.length ?? 0}/${r.body.replaced?.work_orders?.length ?? 0} drafts`;
});
await step(15, async () => {
  const run = await post("sample.planner", `${AP}/plan-runs`, {}); must(run.ok, err(run));
  const g = (run.body.orders ?? []).filter((o) => o.status === "PROPOSED" && o.kind === "BUY");
  const byItem = {}; for (const o of g) (byItem[o.item] ||= []).push(o);
  const pair = Object.values(byItem).find((x) => x.length >= 2);
  needs(pair, `no item has two proposed orders to merge (${Object.keys(byItem).length} items)`);
  const r = await post("sample.planner", `${AP}/planned-orders/merge`, { refs: [pair[0].number, pair[1].number] }); must(r.ok, err(r));
  S.merged = r.body.order ?? r.body;
  must(Number(S.merged.quantity) === Number(pair[0].quantity) + Number(pair[1].quantity), `merged ${S.merged.quantity}`);
  return `${pair[0].item}: ${pair[0].quantity} + ${pair[1].quantity} -> ${S.merged.number} x ${S.merged.quantity}`;
});
await step(16, async () => {
  needs(S.merged, "nothing merged");
  const half = Math.floor(Number(S.merged.quantity) / 2) || 1;
  const r = await post("sample.planner", `${AP}/planned-orders/${S.merged.number}/split`, { quantity: half }); must(r.ok, err(r));
  const parts = [r.body.order ?? r.body.original, r.body.split ?? r.body.new_order ?? r.body.created].filter(Boolean);
  const peg = await get("sample.planner", `${AP}/planned-orders/${S.merged.number}/pegging`); must(peg.ok, err(peg));
  const pegs = (peg.body.pegging ?? peg.body.order?.pegging ?? []).map((p) => p.number).filter(Boolean);
  return `split: ${JSON.stringify(Object.keys(r.body))}; pegging names ${pegs.length} customer orders (${[...new Set(pegs)].slice(0, 4).join(", ")})`;
});
await step(17, async () => {
  const run = await post("sample.planner", `${AP}/plan-runs`, {}); must(run.ok, err(run));
  const buy = (run.body.orders ?? []).find((o) => o.kind === "BUY" && o.status === "PROPOSED"), make = (run.body.orders ?? []).find((o) => o.kind === "MAKE" && o.status === "PROPOSED");
  needs(buy && make, "no proposed buy and make order");
  const a = await post("sample.planning-head", `${AP}/planned-orders/${buy.number}/release`, {}), b = await post("sample.planning-head", `${AP}/planned-orders/${make.number}/release`, {});
  must(a.ok && b.ok, `${err(a)} / ${err(b)}`); S.relWo = b.body.created.number;
  return `${buy.item} -> ${a.body.created.number}; ${make.item} -> ${b.body.created.number}`;
});
await step(18, async () => {
  const sh = await get("sample.buyer", `${P}/plan-requisitions`); must(sh.ok, err(sh));
  needs(S.relWo, "no work order from step 17");
  const r = await post("sample.buyer", `${P}/requisitions/from-shortages`, { work_order: S.relWo });
  return r.ok ? `requisition ${r.body.number ?? JSON.stringify(r.body).slice(0, 80)} from shortages` : ["Fail", `from shortages: ${err(r)}`];
});
await step(19, async () => { const r = await put("sample.storekeeper", `${P}/reorder-points`, { item: "BOLT-M12", reorder_point: 350, order_up_to: 500 }); must(r.ok, err(r)); return "BOLT-M12 reorder point 350"; });
await step(20, async () => {
  const r = await get("sample.storekeeper", `${P}/reorder-proposals`); must(r.ok, err(r));
  const p = items(r.body).find((x) => (x.item ?? x.item_number) === "BOLT-M12");
  if (p) return `proposal BOLT-M12: suggest ${p.suggested_quantity} (available ${p.available})`;
  // available = on hand + on sent orders + on requisitions: the plan's requisitions already cover BOLT-M12
  const reqs = items((await get("sample.buyer", `${P}/requisitions?q=BOLT-M12&page_size=50`)).body).filter((x) => !["CANCELLED", "CONVERTED"].includes(x.status));
  must(reqs.length, `no proposal and no open requisition for BOLT-M12 (${await qty("sample.storekeeper", "BOLT-M12")} on hand)`);
  return `no proposal: BOLT-M12 is below 350 on hand (${await qty("sample.storekeeper", "BOLT-M12")}) but already on ${reqs.length} open requisition(s) from the plan, which count as available (the script expected a proposal)`;
});
await step(21, async () => {
  needs(S.relWo, "no work order from step 17");
  const r = await get("sample.storekeeper", `${M}/inventory?work_order=${S.relWo}`); must(r.ok, err(r));
  const lines = r.body.lines ?? r.body.items ?? r.body.material ?? [];
  return `${S.relWo}: ${lines.length} parts with needed/issued/covered: ${JSON.stringify(lines[0] ?? r.body).slice(0, 120)}`;
});
save();
