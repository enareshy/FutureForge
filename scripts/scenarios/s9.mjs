import { makeRun, get, post, put, patch, call, must, needs, err, items, sleep, BASE, forget } from "./lib.mjs";
const { step, save, state: S } = makeRun("S9");
const T = "TST-NK3", AD = "sample.admin", NEWPW = "Sample!Pass42";
const notRun = (why) => ["Not run", why];
const user = async (name) => items((await get(AD, `/api/users?q=${encodeURIComponent(name)}`)).body).find((u) => u.username === name);
const signIn = async (username, password) => { const r = await fetch(`${BASE}/api/authentication/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password }) }); return { status: r.status, body: await r.json().catch(() => ({})) }; };

await step(1, async () => {
  const r = await post(AD, "/api/users", { username: "tst.nk3.buyer", display_name: `${T} Buyer`, email: "tst.nk3@example.com", employee_id: "TSTNK3-01", password: NEWPW });
  must(r.ok, err(r)); S.u = r.body.user ?? r.body;
  return `${S.u.username} ${S.u.status}`;
});
await step(2, async () => {
  needs(S.u, "no user");
  const ps = items((await get(AD, "/api/personas")).body);
  const buyer = ps.find((p) => p.code === "buyer"), qi = ps.find((p) => p.code === "quality_inspector");
  const add = await post(AD, `/api/personas/${buyer.id}/people`, { user_id: S.u.id }); must(add.ok, `add to buyer: ${err(add)}`);
  const cp = await post(AD, `/api/personas/${qi.id}/copy`, { name: `${T} inspector-lite`, code: "tst_nk3_inspector_lite" }); must(cp.ok, `copy: ${err(cp)}`);
  const copy = cp.body.persona ?? cp.body;
  // a persona's places come from its roles: one role is taken off the copy (returns at the dock)
  const roles = (copy.roles ?? qi.roles).filter((r) => r.code !== "persona.quality-inspector.returns").map((r) => r.id);
  const up = await put(AD, `/api/personas/${copy.id}/roles`, { role_ids: roles });
  const c2 = items((await get(AD, "/api/personas")).body).find((p) => p.id === copy.id);
  return [up.ok && c2.roles.length === qi.roles.length - 1 ? "Pass" : "Fail", `user in buyer persona; copy ${copy.code}: roles ${qi.roles.length} -> ${c2.roles.length}${up.ok ? "" : ` (${err(up)})`}`];
});
await step(3, async () => {
  needs(S.u, "no user");
  forget("tst.nk3.buyer");
  const sh = await get("tst.nk3.buyer", "/api/personas/shell"); must(sh.ok, err(sh));
  const adminPage = await get("tst.nk3.buyer", "/api/users"); const decide = await get("tst.nk3.buyer", "/api/v1/manufacturing-quality/issues");
  return [!adminPage.ok && !decide.ok ? "Pass" : "Fail", `home ${sh.body.home_key ?? sh.body.home ?? "?"}; users list ${adminPage.status}; quality issues ${decide.status}`];
});
await step(4, async () => {
  needs(S.u, "no user");
  const r = await post(AD, "/api/roles", { code: `tst_nk3_stock_read_${Date.now() % 100000}`, name: `${T} read-only stock`, description: "stock read only" }); must(r.ok, `role: ${err(r)}`);
  const role = r.body.role ?? r.body;
  let perm = null;
  for (let pg = 1; pg <= 40 && !perm; pg++) { const l = items((await get(AD, `/api/permissions?page=${pg}&pageSize=100`)).body); if (!l.length) break; perm = l.find((x) => x.code === "iam.mes-core.inventory:read"); }
  needs(perm, "no stock read permission in the catalogue");
  const g = await post(AD, `/api/roles/${role.id}/permissions`, { permission_id: perm.id, effect: "allow" });
  const a = await post(AD, `/api/users/${S.u.id}/roles`, { roleId: role.id, organizationId: 0 });
  forget("tst.nk3.buyer");
  const see = await get("tst.nk3.buyer", "/api/v1/mes-core/stock/locations");
  const change = await post("tst.nk3.buyer", "/api/v1/mes-core/stock/locations", { code: "TSTNK3-NOPE", name: "nope" });
  return [g.ok && a.ok && see.ok && !change.ok ? "Pass" : "Fail", `grant ${g.ok ? "ok" : err(g)}; given ${a.ok ? "ok" : err(a)}; stock read ${see.status}; change ${change.status}`];
});
await step(5, async () => {
  const g = await post(AD, "/api/groups", { code: `tst_nk3_testers_${Date.now() % 100000}`, name: `${T} testers` }); must(g.ok, err(g));
  const grp = g.body.group ?? g.body;
  const a = await user("sample.planner"), b = await user("sample.buyer");
  for (const u of [a, b]) { const m = await post(AD, `/api/groups/${grp.id}/members`, { userId: u.id, user_id: u.id }); must(m.ok, `member: ${err(m)}`); }
  const rm = await call(AD, "DELETE", `/api/groups/${grp.id}/members/${b.id}`); must(rm.ok, `remove: ${err(rm)}`);
  const left = (await get(AD, `/api/groups/${grp.id}`)).body;
  const members = left.members ?? items((await get(AD, `/api/groups/${grp.id}/members`)).body);
  return `members now ${members.map((m) => m.username).join(", ")}`;
});
await step(6, async () => {
  const op = await user("sample.operator");
  const r = await get(AD, `/api/v1/access/explain?userId=${op.id}&resource=iam.mes-core.inventory&action=update`); must(r.ok, err(r));
  return `operator, stock update: ${JSON.stringify(r.body).slice(0, 200)}`;
});
await step(7, async () => {
  const s = await user("sample.sales");
  let r = await post(AD, "/api/authorization/check", { userId: s.id, resource: "iam.procurement.orders", action: "read" });
  return [r.ok ? "Pass" : "Fail", `sales reads purchase orders: ${r.ok ? JSON.stringify(r.body).slice(0, 120) : err(r)}`];
});
await step(8, async () => notRun("authenticator enrolment needs a phone app (a browser check)"));
await step(9, async () => {
  needs(S.u, "no user");
  const pol = await get(AD, "/api/password-policy"); must(pol.ok, err(pol));
  // the new user changes their own password while signed in (Your account): the policy applies, then the new one works and the old one not
  const me = await signIn("tst.nk3.buyer", NEWPW); must(me.status === 200, `sign in: ${me.status}`);
  const change = async (next) => { const r = await fetch(`${BASE}/api/authentication/password`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${me.body.token}` }, body: JSON.stringify({ current_password: NEWPW, new_password: next }) }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  const weak = await change("abc"), good = await change("Fresh!Pass77");
  const oldPw = await signIn("tst.nk3.buyer", NEWPW), newPw = await signIn("tst.nk3.buyer", "Fresh!Pass77");
  forget("tst.nk3.buyer");
  return [weak.status === 400 && good.status === 200 && oldPw.status === 401 && newPw.status === 200 ? "Pass" : "Fail", `policy ${JSON.stringify(pol.body).slice(0, 80)}; 'abc' ${weak.status === 400 ? `refused: "${weak.body.error}"` : weak.status}; changed ${good.status}; old password ${oldPw.status}, new ${newPw.status}`];
});
await step(10, async () => {
  let last = null;
  for (let i = 0; i < 6; i++) last = await signIn("sample.storekeeper", "wrong-password");
  const right = await signIn("sample.storekeeper", NEWPW);
  const sk = await user("sample.storekeeper");
  const un = await post(AD, `/api/users/${sk.id}/unlock`, {});
  const again = await signIn("sample.storekeeper", NEWPW);
  return [right.status !== 200 && un.ok && again.status === 200 ? "Pass" : "Fail", `after 6 wrong: "${last.body.error}"; right password while locked ${right.status} "${right.body.error ?? ""}"; unlock ${un.status}; then ${again.status}`];
});
await step(11, async () => {
  const fp = await fetch(`${BASE}/api/authentication/password-reset/request`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "nobody.here", email: "nobody@example.com" }) });
  const fpb = await fp.json().catch(() => ({}));
  const fp2 = await fetch(`${BASE}/api/authentication/password-reset/request`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "sample.planner" }) });
  const fpb2 = await fp2.json().catch(() => ({}));
  const w = await signIn("sample.planner", "wrong");
  const same = fp.status === fp2.status && JSON.stringify(fpb) === JSON.stringify(fpb2);
  return [same && w.status === 401 ? "Pass" : "Fail", `forgot password: same answer for a real and an unknown user: ${same} (${fp.status} "${fpb.message ?? fpb.error ?? ""}"); wrong password: "${w.body.error}"; Show password is a browser check`];
});
await step(12, async () => {
  const a = await signIn("sample.admin", NEWPW); const t2 = a.body.token;
  const mine = await get(AD, "/api/sessions"); must(mine.ok, err(mine));
  // the second browser's sign-in is the newest one that is not this browser's
  const other = items(mine.body).filter((x) => !x.current && !x.revoked_at).sort((x, y) => String(y.created_at).localeCompare(String(x.created_at)))[0];
  needs(other, `no other session in ${JSON.stringify(mine.body).slice(0, 120)}`);
  const rv = await call(AD, "DELETE", `/api/sessions/${other.public_id ?? other.id}`);
  const after = await fetch(`${BASE}/api/auth/me`, { headers: { Authorization: `Bearer ${t2}` } });
  return [after.status === 401 ? "Pass" : "Fail", `revoke ${rv.status}; the other sign-in then gets ${after.status}`];
});
await step(13, async () => { const r = await get(AD, "/api/authentication/providers/admin"); return [r.ok ? "Pass" : "Fail", `providers ${r.ok ? items(r.body).length : err(r)}`]; });
await step(14, async () => {
  const tree = await get(AD, "/api/organizations/tree"); must(tree.ok, err(tree));
  // a department sits under the company's organization, a plant or a site (not under the tenant itself)
  const flat = []; const walk = (n) => { if (!n) return; flat.push(n); (n.children ?? []).forEach(walk); };
  (items(tree.body).length ? items(tree.body) : tree.body.tree ?? (Array.isArray(tree.body) ? tree.body : [])).forEach(walk);
  const root = flat.find((n) => ["company", "site", "plant", "organization"].includes(String(n.kind ?? n.type).toLowerCase()));
  let parent = root;
  if (!parent) {
    // the company has no organization level yet (only the tenant): it is made first, as a department cannot sit right under the tenant
    const ten = flat[0]; needs(ten, "no tree");
    const o = await post(AD, "/api/organizations", { code: "tstnk3-org", name: `${T} company`, kind: "organization", parent_id: ten.id }); must(o.ok, `organization level: ${err(o)}`);
    parent = o.body.organization ?? o.body; S.madeOrg = true;
  }
  // a department is the lowest level: the new node is a plant, and its child the department
  const d = await post(AD, "/api/organizations", { code: "tstnk3-plant", name: `${T} plant`, kind: "plant", parent_id: parent.id }); must(d.ok, `plant: ${err(d)}`);
  const dep = d.body.organization ?? d.body;
  // a child of a department is whatever level the company's tree allows below it
  const c = await post(AD, "/api/organizations", { code: "tstnk3-dept", name: `${T} department`, kind: "department", parent_id: dep.id });
  const off = await post(AD, `/api/organizations/${dep.id}/deactivate`, {}), on = await post(AD, `/api/organizations/${dep.id}/activate`, {});
  return [c.ok && off.ok && on.ok && !S.madeOrg ? "Pass" : "Fail", `${S.madeOrg ? "an organization level had to be made first (the company had only the tenant); " : `under ${root.code} (${root.kind}); `}plant ${dep.code}; department under it ${c.ok ? "made" : err(c)}; deactivate ${off.status}; activate ${on.status}`];
});
await step(15, async () => notRun("settings by scope: a browser check of the settings screen"));
// a property on items is a custom property (Configuration > Custom properties): that is what the item's Properties tab shows; a metadata attribute is not
await step(16, async () => {
  const r = await post(AD, "/api/v1/properties/definitions", { object_kind: "pdm_item", code: "tst_nk3_colour", label: `${T} colour`, data_type: "list", options: ["red", "blue"] });
  S.prop = r.body.definition ?? r.body;
  return [r.ok ? "Pass" : "Fail", r.ok ? `property ${S.prop.code}: list ${(S.prop.options ?? []).join(", ")}` : err(r)];
});
await step(17, async () => {
  needs(S.prop?.code, "no property");
  const PE = "sample.product-engineer", ITEM = `/api/v1/properties/pdm_item/PDM-ITEM-${T}-BRK-01`;
  const shown = await get(PE, ITEM); must(shown.ok, err(shown));
  const field = (shown.body.definitions ?? []).find((d) => d.code === S.prop.code);
  must(field, "the property does not show on the item");
  const blue = await put(PE, ITEM, { values: { [S.prop.code]: "blue" } }); must(blue.ok, `blue: ${err(blue)}`);
  const green = await put(PE, ITEM, { values: { [S.prop.code]: "green" } });
  const kept = (await get(PE, ITEM)).body.values?.[S.prop.code];
  return [green.status === 400 && kept === "blue" ? "Pass" : "Fail", `shows on the item; blue saved; green ${green.status} ${String(green.body?.error ?? "").slice(0, 60)}; value ${kept}`];
});
for (const n of [18, 19, 20, 21, 22, 23, 25, 27]) await step(n, async () => notRun("configuration pages: a browser check that each page opens"));
await step(24, async () => notRun("export and import dry run: a browser check"));
await step(26, async () => {
  const r = await get(AD, "/api/jobs?status=FAILED"); must(r.ok, err(r));
  const f = items(r.body)[0];
  if (!f) return `no failed job to retry; ${JSON.stringify(r.body.counts ?? r.body.total ?? "").slice(0, 80)}`;
  const rt = await post(AD, `/api/jobs/${f.id}/retry`, {});
  return [rt.ok ? "Pass" : "Fail", `failed job ${f.id} retried: ${rt.status}`];
});
await step(28, async () => notRun("edition restriction by typing a page address: a browser check"));
await step(29, async () => notRun("every menu entry: a browser walk"));
await step(30, async () => notRun("a second tenant: left out of the scripted run so the demo installation stays as it is"));
for (const n of [31, 32, 33, 34]) await step(n, async () => notRun("needs the second tenant of step 30"));
await step(35, async () => notRun("covered role by role by S1-S8 (each refusal and each allowed step is in those results)"));
await step(36, async () => {
  needs(S.u, "no user");
  const off = await post(AD, `/api/users/${S.u.id}/deactivate`, {}); const s1 = await signIn("tst.nk3.buyer", NEWPW);
  const on = await post(AD, `/api/users/${S.u.id}/activate`, {}); const s2 = await signIn("tst.nk3.buyer", "Fresh!Pass77"); // the password step 9 changed it to
  return [off.ok && s1.status !== 200 && on.ok && s2.status === 200 ? "Pass" : "Fail", `inactive sign-in ${s1.status} "${s1.body.error ?? ""}"; active again ${s2.status}`];
});
await step(37, async () => {
  const F = "/api/files";
  const f = items((await get("sample.product-engineer", `${F}?q=TST-NK3`)).body)[0]; needs(f, "no file");
  const co = await post("sample.product-engineer", `${F}/${f.id}/checkout`, {});
  const fr = await post(AD, `${F}/${f.id}/lock/force-release`, { reason: `${T} left locked` });
  return [fr.ok ? "Pass" : "Fail", `checked out ${co.status}; force release ${fr.ok ? "done" : err(fr)}`];
});
save();
