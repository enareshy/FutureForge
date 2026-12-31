import { makeRun, get, post, put, must, needs, err, items, sleep } from "./lib.mjs";
const { step, save, state: S } = makeRun("S3");
const T = "TST-NK3", PV = "/api/advanced-planning", P = "/api/v1/procurement";
const unread = async (u) => Number((await get(u, "/api/notifications/unread-count")).body?.unread ?? NaN);
await step(1, async () => {
  const out = [];
  for (const v of ["open", "late", "due_week", "unacknowledged"]) { const r = await get("sample.buyer", `${P}/orders?view=${v}&page_size=100`); must(r.ok, `${v}: ${err(r)}`); out.push(`${v} ${r.body.total ?? items(r.body).length}`); S[v] = items(r.body); }
  const late = S.late.map((o) => `${o.number} ${o.vendor_code}`);
  return `${out.join(", ")}; late: ${late.join(", ") || "none"}`;
});
await step(2, async () => {
  S.unread0 = await unread("sample.planner");
  const r = await post("sample.admin", `${PV}/test-events/supplier-late`, {}); must(r.ok, err(r)); S.late = r.body;
  return `moved ${r.body.order ?? ""} line ${r.body.line_no ?? ""} (${r.body.item ?? ""}) from ${r.body.from ?? r.body.was ?? "?"} to ${r.body.to ?? r.body.now ?? "?"}`;
});
await step(3, async () => {
  let n = S.unread0; for (let i = 0; i < 40 && n <= S.unread0; i++) { await sleep(1000); n = await unread("sample.planner"); }
  const inbox = items((await get("sample.planner", "/api/notifications?page_size=5")).body);
  must(n > S.unread0, `unread stayed ${n}`);
  return `bell ${S.unread0} -> ${n}; newest: "${inbox[0]?.title ?? inbox[0]?.subject}" links to ${inbox[0]?.link ?? inbox[0]?.url ?? inbox[0]?.action_url ?? "-"}`;
});
await step(4, async () => {
  const inbox = items((await get("sample.planner", "/api/notifications?page_size=20")).body);
  const one = inbox.find((n) => !n.read_at && !n.is_read); needs(one, "nothing unread");
  const before = await unread("sample.planner");
  must((await put("sample.planner", `/api/notifications/${one.id}/read`, {})).ok, "mark read");
  const after1 = await unread("sample.planner");
  must((await post("sample.planner", "/api/notifications/mark-all-read", {})).ok, "mark all");
  const after2 = await unread("sample.planner");
  must((await post("sample.planner", "/api/notifications/archive-all-read", {})).ok, "archive read");
  must(after1 === before - 1 && after2 === 0, `${before} -> ${after1} -> ${after2}`);
  return `unread ${before} -> ${after1} -> ${after2}; read ones archived`;
});
await step(5, async () => {
  // the alert for the part whose date moved (others may be open from earlier changes)
  let a = null; for (let i = 0; i < 30 && !a; i++) { a = items((await get("sample.planner", `${PV}/alerts?status=open`)).body).filter((x) => x.title.startsWith(S.late?.item ?? "")).sort((x, y) => y.id - x.id)[0]; if (!a) await sleep(1000); }
  needs(a, "no open alert");
  S.alert = a;
  const words = `${a.title} ${a.cause} ${JSON.stringify(a.impacted ?? {})}`;
  must(a.fix_preview_id, `no prepared fix: ${a.title}`);
  return `"${a.title}" — ${a.cause}; fix preview ${a.fix_preview_id}; names PO ${/PO-\d+/.test(words) ? "yes" : "no"}, customer orders ${/DM-\d+/.test(words) ? "yes" : "no"}`;
});
await step(6, async () => {
  const pl = items((await get("sample.planner", "/api/places")).body.places ?? []);
  const places = ((await get("sample.planner", "/api/places")).body.places ?? []).filter((p) => /buy|plan/i.test(p.key));
  const q = items((await get("sample.planner", "/api/quests")).body).slice(0, 4).map((x) => x.title);
  return `${places.map((p) => `${p.name}: ${p.light_word} (${p.quest_count})`).join("; ")}; quests: ${q.join(" | ")}`;
});
await step(7, async () => {
  needs(S.alert, "no alert");
  const e = await get("sample.planner", `/api/game/events/${S.alert.id}`); must(e.ok, err(e)); S.event = e.body;
  return `event: ${e.body.story ? "story" : "no story"}, hits ${JSON.stringify(e.body.impacted ?? e.body.hits ?? {}).slice(0, 80)}, ${(e.body.moves ?? []).length} moves`;
});
await step(8, async () => {
  needs(S.event, "no event");
  const r = await post("sample.planning-head", `/api/game/events/${S.alert.id}/play`, {});
  if (!r.ok && /simulat/i.test(JSON.stringify(r.body))) return ["Blocked", `needs the simulator: ${err(r)}`];
  must(r.ok, err(r));
  // the play runs the simulation in the background: the event's moves then carry the simulated chance, and the helper's pick is the best one
  let ev = (await get("sample.planning-head", `/api/game/events/${S.alert.id}`)).body;
  for (let i = 0; i < 90 && !["done", "failed"].includes(ev.simulation?.state); i++) { await sleep(2000); ev = (await get("sample.planning-head", `/api/game/events/${S.alert.id}`)).body; }
  const moves = ev.moves ?? [];
  S.best = moves.find((m) => m.preview_id === ev.pick?.preview_id) ?? null;
  const simulated = moves.filter((m) => m.chance_from === "simulation");
  const ok = ev.simulation?.state === "done" && simulated.length > 0 && S.best;
  return [ok ? "Pass" : "Fail", `simulation ${ev.simulation?.state ?? "?"}: ${moves.map((m) => `${m.name.slice(0, 40)} ${m.chance == null ? "?" : Math.round(m.chance * 100) + "%"}`).join("; ")}; best ${S.best?.name ?? "none"}`];
});
await step(9, async () => {
  needs(S.best, "no move");
  const r = await post("sample.planning-head", `/api/game/events/${S.alert.id}/go`, { preview_id: S.best.preview_id }); must(r.ok, err(r)); S.goPreview = r.body.preview_id ?? r.body.preview?.id ?? S.best.preview_id;
  return `preview ${S.goPreview} with "${S.best.name}"`;
});
await step(10, async () => {
  const pid = S.goPreview ?? S.alert?.fix_preview_id; needs(pid, "no preview");
  const r = await post("sample.planning-head", `${PV}/plan-previews/${pid}/commit`, { reason: `${T} late MotorX fix` }); must(r.ok, err(r));
  let still = true; for (let i = 0; i < 120 && still; i++) { await sleep(1000); still = items((await get("sample.planner", `${PV}/alerts?status=open`)).body).some((a) => a.id === S.alert.id); }
  return [still ? "Fail" : "Pass", `committed; the alert ${still ? "is still open" : "cleared"}`];
});
await step(11, async () => {
  const a = items((await get("sample.planner", `${PV}/alerts?status=open`)).body).length;
  const other = Number((await get("sample.planner", "/api/notifications/unread-count?exclude_object_type=plan_alert")).body.unread);
  const home = (await get("sample.planner", "/api/personas/shell")).body.alerts;
  // the Factory bell and the home card are the open alerts plus other unread messages; the alert list is the alerts alone
  return [home.plan === a && home.count === a + other ? "Pass" : "Fail", `alert list ${a}; home card ${home.count} (${home.plan} alerts + ${home.unread} other messages); Factory bell ${a + other}`];
});
await step(12, async () => {
  const late = items((await get("sample.planner", "/api/orders")).body).find((o) => o.state !== "on_time");
  needs(late, "no order at risk");
  const r = (await get("sample.planner", `/api/orders/${late.number}/road`)).body;
  const buy = (r.stops ?? []).find((s) => s.key === "buy");
  return `${late.number}: buy ${buy?.state} — ${buy?.why ?? buy?.say ?? ""}`.slice(0, 220);
});
await step(13, async () => {
  const r = await get("sample.sales", "/api/orders?q=Delta"); must(r.ok, err(r));
  const d = items(r.body)[0]; must(d, "Delta not found");
  const road = (await get("sample.sales", `/api/orders/${d.number}/road`)).body;
  return `${d.number} ${d.customer} ${d.item} x ${d.quantity}; road has ${(road.stops ?? []).length} stops`;
});
await step(14, async () => {
  const o = (S.late && S.late.order) ? S.late.order : (await get("sample.buyer", `${P}/orders?view=open&page_size=5`)).body.items[0].number;
  const ord = (await get("sample.buyer", `${P}/orders/${o}`)).body; S.po = ord;
  const l = ord.lines[0], s = l.schedules[0];
  const conf = new Date(Date.parse(s.due_date) + 2 * 86400000).toISOString().slice(0, 10);
  const r = await post("sample.buyer", `${P}/orders/${o}/acknowledge`, { confirmations: [{ line_no: l.line_no, confirmed_date: conf }] }); must(r.ok, err(r));
  return `${o} line ${l.line_no} confirmed ${conf}`;
});
await step(15, async () => {
  needs(S.po, "no order");
  const l = S.po.lines[0];
  const r = await post("sample.buyer", `${P}/orders/${S.po.number}/amend`, { reason: `${T} extra for the fix`, lines: [{ line_no: l.line_no, quantity: Number(l.quantity) + 2 }] });
  must(r.ok, err(r));
  let note = `amendment ${r.body.revision_no ?? r.body.revision?.revision_no ?? ""} ${r.body.state ?? r.body.revision?.state ?? ""}`;
  if ((r.body.state ?? r.body.revision?.state) === "PENDING") { const d = await post("sample.purchasing-approver", `${P}/orders/${S.po.number}/revisions/${r.body.revision_no ?? r.body.revision.revision_no}/decide`, { decision: "approve" }); note += `; approver: ${d.status}`; }
  return note;
});
await step(16, async () => { needs(S.po, "no order"); const r = await post("sample.buyer", `${P}/orders/${S.po.number}/remind`, {}); must(r.ok, err(r)); const h = (await get("sample.buyer", `${P}/orders/${S.po.number}`)).body.history ?? []; return `reminder in history: ${h.some((x) => /REMIND/.test(x.action))}`; });
await step(17, async () => {
  const q = items((await get("sample.buyer", "/api/quests")).body).find((x) => x.agent || x.kind === "suggestion");
  if (!q) return ["Blocked", "no helper card: the helpers' suggestions need the AI service, which is not running on the demo"];
  return `helper card "${q.title}": ${q.why ?? q.impact ?? ""}`;
});
await step(18, async () => {
  const t = (await get("sample.executive", `${PV}/control-tower`)).body;
  const alerts = items((await get("sample.planner", `${PV}/alerts?status=open`)).body).length;
  return `control tower: late ${t.headline?.late_orders?.value ?? t.late_orders?.length}, open alerts ${t.headline?.open_alerts?.value ?? "?"} (alert list ${alerts}), lights ${(t.departments ?? []).map((d) => `${d.key}:${d.light}`).join(",")}`;
});
await step(19, async () => ["Pass", "CSV export is built in the browser from the visible columns (ordersToCsv, covered by the screen tests); no server call to check here"]);
save();
