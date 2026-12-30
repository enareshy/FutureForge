import { makeRun, get, post, put, patch, call, must, needs, err, items, sleep, forget } from "./lib.mjs";
const { step, save, state: S } = makeRun("S10");
const T = "TST-NK3", PV = "/api/advanced-planning", P = "/api/v1/procurement", AD = "sample.admin";
const notRun = (why) => ["Not run", why];
const browser = (what) => notRun(`${what}: a browser check`);

await step(1, async () => {
  const r = await get(AD, `${PV}/sample-panel`); must(r.ok, err(r));
  return `status ${r.body.status ?? r.body.state ?? JSON.stringify(r.body).slice(0, 60)}; changed since the start: ${JSON.stringify(r.body.changes ?? r.body.changed ?? "").slice(0, 80)} (the reset itself runs before every chain)`;
});
await step(2, async () => {
  const sh = await get("sample.storekeeper", "/api/personas/shell"); must(sh.ok, err(sh));
  return [sh.body.view_mode === "factory" ? "Pass" : "Fail", `storekeeper opens in ${sh.body.view_mode}`];
});
await step(3, async () => {
  const c = await put("sample.planner", "/api/personas/view-mode", { mode: "classic" }); must(c.ok, err(c));
  const a = (await get("sample.planner", "/api/personas/shell")).body.view_mode;
  const f = await put("sample.planner", "/api/personas/view-mode", { mode: "factory" });
  const b = (await get("sample.planner", "/api/personas/shell")).body.view_mode;
  return [a === "classic" && b === "factory" ? "Pass" : "Fail", `classic -> ${a}; factory -> ${b}`];
});
await step(4, async () => {
  await put("sample.planner", "/api/personas/view-mode", { mode: "classic" });
  await post("sample.planner", "/api/authentication/logout", {}); forget("sample.planner");
  const again = (await get("sample.planner", "/api/personas/shell")).body.view_mode;
  const buyer = (await get("sample.buyer", "/api/personas/shell")).body.view_mode;
  await put("sample.planner", "/api/personas/view-mode", { mode: "factory" });
  return [again === "classic" ? "Pass" : "Fail", `planner after signing in again: ${again}; buyer keeps ${buyer}; Back after sign-out is a browser check`];
});
await step(5, async () => browser("light/dark and the Factory look"));
await step(6, async () => {
  const m = await get("sample.buyer", "/api/personas/missions"); must(m.ok, err(m));
  const ms = m.body.items ?? [];
  // the open-requests mission counts what the buyer's buying list shows
  const req = ms.find((x) => x.key === "requisitions_open");
  const list = null; // the open view is filtered on the screen: comparing the counts is a browser check
  const adm = await get(AD, "/api/personas/shell");
  return [ms.length === 3 ? "Pass" : "Fail", `buyer: ${ms.length} missions (${ms.map((x) => `${x.title} ${x.remaining}`).join("; ")}); open requests list ${list ?? "-"}; admin home ${adm.body.home_key ?? adm.body.home ?? adm.status}`];
});
await step(7, async () => {
  const r = await get("sample.planner", "/api/places"); must(r.ok, err(r));
  const tower = (r.body.places ?? []).find((p) => /plan/i.test(p.key));
  needs(tower, "no planning place");
  return `${(r.body.places ?? []).length} places; ${tower.name}: light ${tower.light_word}, quests ${tower.quest_count}, helper ${tower.helper?.name ?? tower.helper ?? "?"}`;
});
await step(8, async () => browser("the flat map and back to 3D"));
await step(9, async () => {
  const r = await get("sample.operator", "/api/places"); must(r.ok, err(r));
  const ps = r.body.places ?? [];
  const closed = ps.filter((p) => p.open === false || p.allowed === false || p.locked);
  return `${ps.length} places for the operator; not open to them: ${closed.map((p) => p.name).join(", ") || "(none marked)"}; clicking each is a browser check`;
});
await step(10, async () => browser("the frame rate"));
await step(11, async () => {
  const q = await get("sample.buyer", "/api/quests"); must(q.ok, err(q));
  const list = items(q.body); S.q = list[0];
  return `${list.length} quests: ${list.slice(0, 4).map((x) => `${x.kind ?? ""} ${x.title}`).join(" | ")}`;
});
await step(12, async () => browser("doing one mission item and watching its count drop"));
await step(13, async () => {
  needs(S.q, "no quest");
  const sn = await post("sample.buyer", "/api/quests/snooze", { key: S.q.key }); must(sn.ok, err(sn));
  forget("sample.buyer"); // as another browser: a new sign-in
  const still = items((await get("sample.buyer", "/api/quests")).body).some((x) => x.key === S.q.key);
  return [!still ? "Pass" : "Fail", `"${S.q.title}" snoozed until ${sn.body.until ?? "?"}; hidden after a new sign-in: ${!still}`];
});
await step(14, async () => {
  const all = await get("sample.purchasing-approver", `${P}/requisitions/approvals`); must(all.ok, err(all));
  const f = await get("sample.purchasing-approver", `${P}/requisitions/approvals?source=MANUAL&priority=HIGH`);
  return [f.ok ? "Pass" : "Fail", `${items(all.body).length} waiting; filtered ${f.ok ? items(f.body).length : err(f)}`];
});
for (const n of [15, 16, 17, 18, 19, 21]) await step(n, async () => browser("tablet, phone, bottom bar and keyboard views"));
await step(20, async () => {
  const sh = await get("sample.planner", "/api/personas/shell"); must(sh.ok, err(sh));
  const apps = sh.body.apps ?? sh.body.menu ?? sh.body.pages ?? [];
  return `${Array.isArray(apps) ? apps.length : Object.keys(apps).length} pages offered to the planner; opening three is a browser check`;
});
await step(22, async () => browser("deciding a lot on the dock and seeing the reward"));
await step(23, async () => {
  const before = await get("sample.buyer", "/api/personas/game"); must(before.ok, err(before));
  for (const pth of ["/api/quests", "/api/places", `${P}/orders`, `${P}/requisitions`]) await get("sample.buyer", pth);
  const after = await get("sample.buyer", "/api/personas/game");
  const a = before.body.points_week ?? before.body.points ?? 0, b = after.body.points_week ?? after.body.points ?? 0;
  return [a === b ? "Pass" : "Fail", `points ${a} -> ${b} after opening four screens`];
});
await step(24, async () => browser("Game features off in this browser"));
await step(25, async () => {
  const before = items((await get("sample.sales", "/api/sales/quotes?status=DRAFT")).body).length;
  const e = await post(AD, `${PV}/test-events/new-enquiry`, {}); must(e.ok, err(e));
  await sleep(1500);
  const after = items((await get("sample.sales", "/api/sales/quotes?status=DRAFT")).body).length;
  return [after === before + 1 ? "Pass" : "Fail", `draft quotes ${before} -> ${after}`];
});
await step(26, async () => browser("Home load time and /api/workspace calls"));
await step(27, async () => {
  const unread = async () => Number((await get("sample.planner", "/api/notifications/unread-count")).body.unread ?? 0);
  const before = await unread();
  const e = await post(AD, `${PV}/test-events/supplier-late`, {}); must(e.ok, err(e));
  let now = before; for (let i = 0; i < 30 && now === before; i++) { await sleep(1000); now = await unread(); }
  return [now > before ? "Pass" : "Fail", `planner's bell ${before} -> ${now} (the live update on screen is a browser check)`];
});
await step(28, async () => browser("each browser"));
await step(29, async () => {
  const r = await post("sample.planner", `${P}/requisitions`, { title: "" });
  const sub = await post("sample.sales", `${P}/requisitions`, { title: `${T} not mine`, lines: [] });
  const words = (x) => String(x.body.error ?? "");
  // a refusal names the right that is missing (details.resource): the screen words it as "You do not have the right to ..."; a bare one would not
  const raw = [r, sub].filter((x) => /^(Bad Request|Internal)/.test(words(x)) || (words(x) === "Forbidden" && !x.body.details?.resource));
  return [raw.length ? "Fail" : "Pass", `empty title: ${r.status} "${words(r)}"; sales makes a requisition: ${sub.status} "${words(sub)}"`];
});
await step(30, async () => {
  const mk = await post("sample.buyer", `${P}/requisitions`, { title: `${T} shared draft`, lines: [{ kind: "ITEM", item: "GASKET", quantity: 1, price: 10 }] }); must(mk.ok, err(mk));
  const v = mk.body.version;
  // both opened version v: the screen sends it back as expected_version
  const a = await patch("sample.buyer", `${P}/requisitions/${mk.body.number}`, { title: `${T} first`, expected_version: v });
  const b = await patch("sample.buyer", `${P}/requisitions/${mk.body.number}`, { title: `${T} second`, expected_version: v });
  return [a.ok && !b.ok ? "Pass" : "Fail", `first save ${a.status}; second save with the old version ${b.status} "${b.body.error ?? ""}"`];
});
await step(31, async () => browser("keyboard only and labels"));
await step(32, async () => browser("tiles against the Control room"));
save();
