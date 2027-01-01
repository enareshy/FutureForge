// S11 A contract from enquiry to margin: sales opens a project, quotes in it and wins it; engineering adds its requirement and copies a product for
// it; planning makes its work; buying shares purchases with it; finance records a cost; the project page shows cost, margin and the graph; reporting
// and search find it; the sales head closes it and a closed project takes nothing new.
import { makeRun, get, post, must, needs, err, items, sleep, today } from "./lib.mjs";
const { step, save, state: S } = makeRun("S11");
const T = "TST-NK3", J = "/api/v1/projects", AP = "/api/advanced-planning", M = "/api/v1/mes-core", RP = "/api/v1/reporting";
const L300 = () => ({ model: "PX-300", quantity: 2, options: { motor: "M110", seal: "MECH", casing: "SS" } });

await step(1, async () => {
  const pl = Number(items((await get("sample.admin", "/api/users?q=sample.planner&page_size=5")).body).find((u) => u.username === "sample.planner")?.id ?? 0) || null;
  const r = await post("sample.sales", J, { name: `${T} Lakeside pumps`, customer: `${T} Lakeside Utilities`, contract_ref: `${T}-LK-1`, due_date: today(60), manager_user_id: pl });
  must(r.ok, err(r)); S.p = r.body;
  return `${r.body.number} ${r.body.status}, manager ${r.body.manager?.name ?? "none"}`;
});
await step(2, async () => {
  const q = await post("sample.sales", "/api/sales/quotes", { project_id: S.p.id, lines: [L300()] }); must(q.ok, err(q)); S.q = q.body;
  const s = await post("sample.sales", `/api/sales/quotes/${q.body.number}/submit`, {}); must(s.ok, err(s));
  const p = (await get("sample.sales", `${J}/${S.p.number}`)).body;
  return [q.body.customer === S.p.customer && p.status === "QUOTED" ? "Pass" : "Fail", `${q.body.number} for ${q.body.customer} (the project's customer); project ${p.status}`];
});
await step(3, async () => {
  const a = await post("sample.sales-head", `/api/sales/quotes/${S.q.number}/approve`, {}); must(a.ok, err(a)); S.orders = a.body.orders;
  const d = (await get("sample.sales", `${AP}/demand/${a.body.orders[0].demand_number}`)).body;
  const p = (await get("sample.sales", `${J}/${S.p.number}`)).body;
  return [d.project?.number === S.p.number && p.status === "WON" ? "Pass" : "Fail", `orders ${a.body.orders.map((o) => o.demand_number).join(", ")} in ${d.project?.number}; project ${p.status}`];
});
await step(4, async () => {
  const r = await post("sample.product-engineer", "/api/v1/requirements/requirements", { title: `${T} Lakeside: 40 m head at 30 l/s`, requirement_type: "functional_requirement", priority: "HIGH", source: "CUSTOMER", project_id: S.p.id });
  must(r.ok, err(r)); return `${r.body.requirement_number} in ${r.body.project?.number}`;
});
await step(5, async () => {
  const c = await post("sample.product-engineer", `${J}/${S.p.number}/products/copy`, { item: "SHF-100" }); must(c.ok, err(c)); S.copy = c.body;
  const prods = (await get("sample.sales", `${J}/${S.p.number}/products`)).body;
  const usesPx300 = prods.used.some((u) => u.item.item_number === "PX-300");
  return [usesPx300 ? "Pass" : "Fail", `copied SHF-100 as ${c.body.item.item_number} (plan ${c.body.plan?.code ?? "none"}); uses PX-300 of ${prods.used.find((u) => u.item.item_number === "PX-300")?.owner_project?.number ?? "-"} unchanged`];
});
await step(6, async () => {
  const run = await post("sample.planner", `${AP}/plan-runs`, {}); must(run.ok, err(run));
  const ids = S.orders.map((o) => o.demand_number);
  const make = items((await get("sample.planner", `${AP}/planned-orders?kind=MAKE&item=PX-300&status=PROPOSED&page_size=100`)).body).find((o) => (o.pegging ?? []).some((p) => ids.includes(p.number)));
  needs(make, "no planned make order for the project's orders");
  const rel = await post("sample.planning-head", `${AP}/planned-orders/${make.number}/release`, {}); must(rel.ok, err(rel)); S.wos = rel.body.created.numbers;
  const wo = (await get("sample.supervisor", `${M}/work-orders/${S.wos[0]}`)).body;
  return [wo.project?.number === S.p.number ? "Pass" : "Fail", `${S.wos.join(", ")} for ${wo.project?.number}`];
});
await step(7, async () => {
  const ids = S.orders.map((o) => o.demand_number);
  const buy = items((await get("sample.planner", `${AP}/planned-orders?kind=BUY&status=PROPOSED&page_size=200`)).body).find((o) => (o.pegging ?? []).some((p) => ids.includes(p.number)));
  needs(buy, "no planned buy order for the project's parts");
  const rel = await post("sample.planning-head", `${AP}/planned-orders/${buy.number}/release`, {}); must(rel.ok, err(rel));
  return `requisition ${rel.body.created.number} for ${buy.item_number ?? buy.item}: one shared purchase, the project's planned share kept`;
});
await step(8, async () => {
  const r = await post("sample.finance", `${J}/${S.p.number}/expenses`, { spent_on: today(0), kind: "FREIGHT", description: `${T} delivery to Lakeside`, amount: 420, supplier: "Haulers" });
  must(r.ok, err(r)); return `${r.body.kind} ${r.body.amount}`;
});
await step(9, async () => {
  const c = (await get("sample.planner", `${J}/${S.p.number}/cost`)).body;
  const ok = c.contract.won > 0 && c.other.actual === 420 && c.total.planned >= c.total.actual && typeof c.margin.planned === "number";
  return [ok ? "Pass" : "Fail", `value ${c.currency} ${c.contract.won}; cost actual ${c.total.actual} (other ${c.other.actual}), planned ${c.total.planned}; margin planned ${c.margin.planned} (${c.margin.planned_percent}%)`];
});
await step(10, async () => {
  const g = (await get("sample.admin", `${J}/${S.p.number}/graph`)).body;
  const kinds = [...new Set(g.nodes.map((n) => n.type))];
  const ok = ["project", "sales_quote", "ap_demand", "requirement", "pdm_item", "mes_work_order", "project_expense"].every((k) => kinds.includes(k));
  return [ok ? "Pass" : "Fail", `${g.nodes.length} records in ${g.stages.filter((s) => s.count).map((s) => s.label).join(", ")}`];
});
await step(11, async () => {
  const p = (await get("sample.planner", `${J}/${S.p.number}/progress`)).body;
  return `work orders ${p.work_orders.done}/${p.work_orders.total} done, ${p.work_orders.late} late; orders ${JSON.stringify(p.orders.by_status)}`;
});
await step(12, async () => {
  const r = await post("sample.planning-head", `${RP}/query/execute`, { query: { entity: "project", filters: [{ attribute: "number", operator: "EQ", value: S.p.number }], columns: ["number", "status", "contract_value", "cost_actual", "margin_planned"] } });
  must(r.ok, err(r)); const row = (r.body.rows ?? r.body.items ?? [])[0];
  return [row ? "Pass" : "Fail", row ? `reporting: ${row.number} ${row.status} value ${row.contract_value}, cost ${row.cost_actual}` : "no row"];
});
await step(13, async () => {
  let hit = null;
  for (let i = 0; i < 60 && !hit; i++) { hit = items((await get("sample.sales", `/api/search?q=${encodeURIComponent(`${T}-LK-1`)}&page_size=20`)).body).find((x) => x.object_type === "project"); if (!hit) await sleep(1000); }
  return [hit ? "Pass" : "Fail", hit ? `search finds ${hit.code} by its contract number` : "not found by its contract number (the index may still be catching up)"];
});
await step(14, async () => {
  const c = await post("sample.sales-head", `${J}/${S.p.number}/close`, { reason: `${T} delivered and paid` }); must(c.ok, err(c));
  const q = await post("sample.sales", "/api/sales/quotes", { project_id: S.p.id, lines: [L300()] });
  return [c.body.status === "CLOSED" && q.status === 409 ? "Pass" : "Fail", `closed; a new quote in it: ${q.status} "${q.body?.error ?? ""}"`];
});
save();
