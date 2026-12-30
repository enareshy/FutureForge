import { makeRun, get, post, patch, must, needs, err, items, sleep } from "./lib.mjs";
const { step, save, state: S } = makeRun("S8");
const T = "TST-NK3", PV = "/api/advanced-planning", RP = "/api/v1/reporting", M = "/api/v1/mes-core", P = "/api/v1/procurement";
const notRun = (why) => ["Not run", why];

await step(1, async () => {
  const r = await get("sample.executive", `${PV}/control-tower`); must(r.ok, err(r)); S.ct = r.body;
  const tiles = r.body.headline ?? r.body.tiles ?? {};
  const list = [...Object.entries(tiles).map(([key, v]) => ({ key, ...(v ?? { value: null }) })), ...(r.body.departments ?? []).map((d) => ({ ...d, key: `light ${d.key}` }))];
  needs(list.length, `no tiles in ${Object.keys(r.body).join(", ")}`);
  const blank = list.filter((t) => (t.value === null || t.value === undefined || t.value === "") && t.utilisation_percent == null && !t.why);
  const unlinked = list.filter((t) => !(t.route || t.link));
  must(!blank.length, `tiles with no number and no reason: ${blank.map((t) => t.key ?? t.label).join(", ")}`);
  return [unlinked.length ? "Fail" : "Pass", `${list.length} tiles and lights: ${list.map((t) => `${t.label ?? t.key} ${t.value ?? t.utilisation_percent ?? "–"}`).join("; ")}${unlinked.length ? `; without a link: ${unlinked.map((t) => t.key ?? t.label).join(", ")}` : ""}`];
});
await step(2, async () => {
  needs(S.ct, "no control tower");
  const late = S.ct.late_orders ?? [];
  const first = (Array.isArray(late) ? late : late.items ?? [])[0];
  needs(first, "no late order on the control tower");
  const key = first.key ?? first.order ?? first.number ?? first.reference;
  const r = await get("sample.executive", `${PV}/control-tower/late/${encodeURIComponent(key)}`); must(r.ok, err(r));
  return `${key}: why "${String(r.body.why ?? r.body.reason ?? "").slice(0, 80)}"; ${(r.body.work_orders ?? []).length} work orders; road ${r.body.road || r.body.links ? "yes" : "no"}`;
});
await step(3, async () => {
  // reporting reads parts, documents, changes, requirements, suppliers, quality and generic objects: purchase orders are not among its entities
  const ent = await get("sample.planning-head", `${RP}/semantic/entities`);
  const codes = items(ent.body).map((e) => e.code ?? e).join(", ") || JSON.stringify(ent.body).slice(0, 120);
  // a report that can be made (suppliers by status), used by the schedule in step 5
  const rep = await post("sample.planning-head", `${RP}/reports`, { code: "TST_NK3_SUPPLIERS", name: `${T} suppliers by status`, definition: { entity: "supplier", data_source: "", group_by: ["status"], aggregations: [{ function: "COUNT", attribute: null, alias: "value" }], visualization: { type: "BAR" } } });
  S.report = rep.ok ? (rep.body.report ?? rep.body) : null;
  return ["Fail", `(a suppliers-by-status report ${rep.ok ? "was made" : `failed: ${err(rep)}`}) a report of open purchase orders by vendor cannot be made: reporting has no purchase-order data (entities: ${codes}). The Purchase orders list itself filters by vendor and downloads a CSV.`];
});
await step(4, async () => {
  const d = await post("sample.planning-head", `${RP}/dashboards`, { code: "TST-NK3-DASH", name: `${T} dashboard`, visibility: "GLOBAL" });
  const k = await post("sample.planning-head", `${RP}/kpis`, { code: "TST-NK3-SUPPLIERS", name: `${T} suppliers`, entity: "supplier", aggregation: "COUNT", target: 1 });
  const e = k.ok ? await post("sample.planning-head", `${RP}/kpis/${k.body.code ?? k.body.id}/evaluate`, {}) : k;
  return ["Fail", `dashboard ${d.ok ? "made" : err(d)}; a KPI works (${e.ok ? `suppliers = ${JSON.stringify(e.body.value ?? e.body).slice(0, 40)}` : err(e)}) but 'late PO lines' cannot be one: reporting has no purchase-order data`];
});
await step(5, async () => {
  const r = await post("sample.planning-head", `${RP}/schedules`, { name: `${T} weekly`, target_type: "REPORT", report_code: S.report?.code ?? "TST_NK3_SUPPLIERS", frequency: "WEEKLY", day_of_week: 1, time_of_day: "08:00", format: "CSV" });
  must(r.ok, err(r));
  const s = r.body.schedule ?? r.body;
  return `schedule ${s.id ?? s.code} ${s.frequency ?? ""}, next run ${s.next_run_at ?? s.next_run ?? "?"}; job ${s.job_id ?? s.job?.id ?? "(made when it is due)"}`;
});
await step(6, async () => {
  const r = await get("sample.planner", `/api/search?q=PX-100`); must(r.ok, err(r));
  const hits = items(r.body);
  const kinds = [...new Set(hits.map((h) => h.object_type ?? h.type))];
  const sv = await post("sample.planner", "/api/search/saved", { name: `${T} pumps`, query: "PX-100", q: "PX-100" }); must(sv.ok, `save: ${err(sv)}`); S.saved = sv.body;
  const listed = items((await get("sample.planner", "/api/search/saved")).body).some((x) => x.name === `${T} pumps`);
  must(hits.length, "nothing found for PX-100");
  return `${hits.length} hits (${kinds.join(", ")}); saved search listed: ${listed}`;
});
await step(7, async () => {
  const r = await get("sample.planner", `/api/search?q=PX-100&object_types=pdm_item`); must(r.ok, err(r));
  const hits = items(r.body); const other = hits.filter((h) => (h.object_type ?? h.type) !== "pdm_item");
  must(!other.length, `other kinds in an item search: ${[...new Set(other.map((h) => h.object_type ?? h.type))]}`);
  return `${hits.length} item hits only`;
});
await step(8, async () => {
  const st = await get("admin", "/api/search/indexes/status"); must(st.ok, `status: ${err(st)}`);
  const re = await post("admin", "/api/search/indexes/reindex", {}); must(re.ok, `reindex: ${err(re)}`);
  await sleep(5000);
  const again = items((await get("sample.planner", `/api/search?q=PX-100`)).body).length;
  return `index health ${JSON.stringify(st.body).slice(0, 80)}; reindex ${re.status}; PX-100 again ${again} hits`;
});
await step(9, async () => {
  const from = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  const r = await get("sample.supervisor", `${M}/analytics/production?from=${from}&group_by=machine`); must(r.ok, err(r));
  const groups = r.body.groups ?? [];
  return `${groups.length} machines; totals ${JSON.stringify(r.body.totals ?? {}).slice(0, 100)}; downtime ${JSON.stringify(r.body.downtime ?? {}).slice(0, 60)}`;
});
await step(10, async () => {
  const sp = await get("sample.buyer", `${P}/analytics/spend`), vs = await get("sample.buyer", `${P}/analytics/vendors`);
  must(sp.ok && vs.ok, `${err(sp)} ${err(vs)}`);
  return `spend ${JSON.stringify(sp.body.total ?? sp.body.totals ?? {}).slice(0, 60)}; ${items(vs.body).length} vendor scores`;
});
for (const n of [11, 12, 13, 14, 15, 16]) await step(n, async () => notRun("the AI service is not running on this demo; the screens need it (step 11 is about what they show without it: a browser check)"));
await step(17, async () => notRun("admin pages of the AI service: needs the AI service"));
save();
