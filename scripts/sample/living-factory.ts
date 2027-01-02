// npm run sample:live [-- --simulate] [-- --base http://127.0.0.1:3001]
//
// Brings the sample company to life for the living factory (D9), through the public API only (no direct database writes):
//   - people: operators, a forklift driver, an inspector and a maintenance technician, as OPERATOR resources with metadata.role
//   - places: a Stores area with three racks, a goods-in dock and a break area, each with a place in the layout
//   - work: released work orders scheduled onto the machines with their operators, and one operation started
//   - the setting that keeps the people on shift in the sample company (it has no shift calendar worth waiting for)
// With --simulate it then plays the machine simulator: it posts STATE events for the machines every few seconds, the same events a real machine sends,
// so the sample factory keeps moving. Stop it with Ctrl+C. This repository has no earlier simulator; this is it.
// SAMPLE_PASSWORD is the password of sample.admin.
import { buildPlan } from "../../web/src/factory/model.js";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const opt = (name: string, fallback: string) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : fallback; };
const base = opt("--base", process.env.API_BASE ?? "http://127.0.0.1:3001");
const user = process.env.SAMPLE_USER ?? "sample.admin";
const password = process.env.SAMPLE_PASSWORD ?? "";
if (!password) { console.error("Set SAMPLE_PASSWORD (the password of sample.admin), then run this again."); process.exit(2); }

let token = "";
async function call(method: string, path: string, body?: unknown, ok: number[] = [200, 201]) {
  const res = await fetch(`${base}${path}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
  if (!ok.includes(res.status)) throw Object.assign(new Error(`${method} ${path} -> ${res.status} ${json?.error ?? json?.message ?? text.slice(0, 120)}`), { status: res.status });
  return json;
}
const find = async (path: string) => { try { return await call("GET", path); } catch { return null; } };
const ensure = async (path: string, make: () => Promise<any>) => (await find(path)) ?? (await make());
const MES = "/api/mes-core";

const login = await call("POST", "/api/auth/login", { username: user, password });
token = login.token;
const me = await call("GET", "/api/auth/me");
const myId = Number(me?.user?.id ?? me?.id);
console.log(`Signed in as ${user}.`);

// the plant as the screen sees it, to put Stores where there is room
const tree = (await call("GET", `${MES}/factory/tree`)).items ?? [];
const resources = (await call("GET", `${MES}/resources?limit=500`)).items ?? [];
const root = tree[0];
const boxes = buildPlan(root, resources);
const nodes = boxes.filter((b: any) => b.kind === "node");
const site = nodes[0];
const bottom = Math.max(...nodes.map((n: any) => n.y + n.d));
const machines = resources.filter((r: any) => r.resource_type === "MACHINE" && r.status !== "RETIRED");
console.log(`${machines.length} machines in ${nodes.length} areas; the plant is ${site.w} x ${site.d} m.`);

const stores = await ensure(`${MES}/factory/nodes/STORES`, () => call("POST", `${MES}/factory/nodes`, { node_type: "AREA", code: "STORES", name: "Stores", parent_id: root.id, metadata: { layout: { x: 2, y: Math.round(bottom - site.y + 2), w: Math.max(40, Math.round(site.w - 4)), d: 12 } } }));
const fixture = (code: string, name: string, model: string, zone: string, x: number, y: number, w: number, d: number) =>
  ensure(`${MES}/resources/${code}`, () => call("POST", `${MES}/resources`, { code, name, resource_type: "FIXTURE", node_id: stores.id, metadata: { layout: { x, y, w, d, h: 2.4, model, zone } } }));
await fixture("RACK-A", "Rack A", "rack", "storage", 2, 2, 6, 1.2);
await fixture("RACK-B", "Rack B", "rack", "storage", 12, 2, 6, 1.2);
await fixture("RACK-C", "Rack C", "rack", "storage", 22, 2, 6, 1.2);
await fixture("DOCK", "Goods in", "conveyor", "goods_in", 32, 2, 6, 1.5);
await fixture("BREAK", "Break area", "assembly", "break", 42, 2, 3, 1.5);
console.log("Stores: three racks, goods in and a break area.");

// Anita is the sample operator's own sign-in (sample.operator), so the walkthrough's shop-floor scene finds her jobs on that person's screen with no fix by hand.
// Outside the sample company (no such user) she is whoever runs this, as before.
const operatorUser = ((await find(`/api/users?q=${encodeURIComponent("sample.operator")}&limit=5`))?.items ?? []).find((u: any) => u.username === "sample.operator");
const anitaUser = operatorUser ? Number(operatorUser.id) : myId;
const people: Array<[string, string, string, number | null]> = [
  ["OP-ANITA", "Anita Rao", "operator", anitaUser], ["OP-RAVI", "Ravi Kumar", "operator", null], ["OP-MEERA", "Meera Iyer", "operator", null], ["OP-SAM", "Sam Joseph", "operator", null],
  ["FK-DEV", "Dev Patel", "forklift", null], ["QI-LAKSHMI", "Lakshmi Nair", "inspector", null], ["MT-ARJUN", "Arjun Singh", "maintenance", null],
];
const operatorIds: number[] = [];
for (const [code, name, role, userId] of people) {
  const r = await ensure(`${MES}/resources/${code}`, () => call("POST", `${MES}/resources`, { code, name, resource_type: "OPERATOR", node_id: root.id, ...(userId ? { user_id: userId } : {}), metadata: { role } }));
  // a roster made by an earlier run keeps its person, but is linked to the right sign-in
  if (userId && Number(r.user_id ?? 0) !== userId) await call("PATCH", `${MES}/resources/${code}`, { user_id: userId });
  if (role === "operator") operatorIds.push(Number(r.id));
}
console.log(`${people.length} people on the roster.`);

// the sample people stay on shift whatever the clock says: the sample seed sets that (living.always_on_tenants, a system-only setting)

// work: a few orders from the released plans (made once; running this again schedules what is still unscheduled), each operation on its machine and an operator
const plans = ((await find(`${MES}/process-plans?limit=50`))?.items ?? []).filter((p: any) => p.status === "RELEASED").slice(0, 3);
// each order is made for one of the company's open customer orders (its number is the reference, its date the due date), so an alert about these jobs names a real
// customer order ("customer order DM-000001"), not a label; they are found again by their name
const NAME = "Living factory: ";
const mine = ((await find(`${MES}/work-orders?limit=200`))?.items ?? []).filter((w: any) => String(w.name ?? "").startsWith(NAME) || w.reference === "Living factory sample");
const demand = (((await find("/api/v1/advanced-planning/demand"))?.items ?? []) as any[]).filter((d) => !/CLOSED|CANCEL|FULFIL|DONE/i.test(String(d.status ?? ""))).sort((a, b) => String(a.due_date).localeCompare(String(b.due_date)));
const orders: any[] = mine.length ? mine : [];
if (!orders.length) {
  for (const [i, plan] of plans.entries()) {
    try {
      const forOrder = demand.length ? demand[i % demand.length] : null;
      const wo = await call("POST", `${MES}/work-orders`, { plan: plan.code, quantity: 5, priority: 3, name: `${NAME}${plan.name}`, reference: forOrder?.number ?? "Living factory sample", ...(forOrder?.due_date ? { due_date: String(forOrder.due_date).slice(0, 10) } : {}) });
      await call("POST", `${MES}/work-orders/${wo.number}/release`, { schedule: false }); // each operation is booked below, with its machine and operator
      orders.push(wo);
    } catch (e) { console.log(`Plan ${plan.code}: ${(e as Error).message}`); }
  }
}
let n = 0;
let at = Date.now() + 10 * 60_000;
for (const wo of orders) {
  const full = await call("GET", `${MES}/work-orders/${wo.number}`);
  for (const [i, op] of (full.operations ?? []).entries()) {
    const machine = machines.find((m: any) => m.node_id === op.node_id) ?? machines[i % machines.length];
    const ref = `OP${op.sequence ?? op.id}`;
    try {
      await call("POST", `${MES}/work-orders/${wo.number}/operations/${ref}/schedule`, { start: new Date(at).toISOString(), resource_ids: [Number(machine.id), operatorIds[(n + i) % operatorIds.length]], allow_overlap: true });
      at += 30 * 60_000;
    } catch (e) { if (!/already/i.test((e as Error).message)) console.log(`  ${wo.number} ${ref}: ${(e as Error).message}`); }
  }
  // No job is started here: a running job holds its machine until someone ends it, and the sample company is there to be tested (a tester's own job on the
  // same machine could not start). The jobs are booked with their machine and operator and wait on the operators' screens.

  n += 1;
}
console.log(`${n} work orders scheduled.`);

if (flag("--simulate")) {
  console.log("Machine simulator running (Ctrl+C to stop). It posts STATE events like a real machine.");
  const states = ["RUN", "RUN", "RUN", "IDLE", "SETUP", "RUN"];
  let tick = 0;
  const source = "sample-simulator";
  const timer = setInterval(async () => {
    tick += 1;
    const events = machines.map((m: any, i: number) => ({ source, event_id: `${m.code}-${Date.now()}-${tick}`, machine: m.code, type: "STATE", state: states[(tick + i * 2) % states.length], ts: new Date().toISOString() }));
    try { await call("POST", `${MES}/intake/events`, { events }); } catch (e) { console.log(`simulator: ${(e as Error).message}`); }
  }, 8000);
  process.on("SIGINT", () => { clearInterval(timer); process.exit(0); });
}
