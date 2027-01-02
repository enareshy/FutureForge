// Is the sample company ready for a manual run of the scenario workbook? Run it right after a reset (Control room > Sample company panel > Reset):
//   node scripts/scenarios/ready.mjs
// It only reads (and signs in); nothing is changed. Each line is OK or MISSING with what to do. The API address: SCENARIO_API (default :3002).
import { get, items, token, BASE } from "./lib.mjs";


const USERS = ["sample.admin", "sample.executive", "sample.sales", "sample.sales-head", "sample.product-engineer", "sample.planner", "sample.planning-head", "sample.buyer",
  "sample.purchasing-approver", "sample.receiving", "sample.storekeeper", "sample.supervisor", "sample.operator", "sample.quality-inspector", "sample.quality-manager",
  "sample.dispatcher", "sample.maintenance", "sample.finance"];
const M = "/api/v1/mes-core", P = "/api/v1/procurement";
let missing = 0;
const line = (ok, what, fix = "") => { if (!ok) missing += 1; console.log(`${ok ? "OK     " : "MISSING"} ${what}${!ok && fix ? ` -> ${fix}` : ""}`); };
const signIn = async (username, password) => (await fetch(`${BASE}/api/authentication/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password }) })).status;

// people: every sample user and the platform administrator can sign in, and lands on their persona
// (one sign-in each: the sign-in limit is 10 a minute per person)
for (const u of USERS) {
  let signed = true;
  try { await token(u); } catch (e) { signed = String(e.message); }
  const shell = signed === true ? await get(u, "/api/personas/shell") : { ok: false };
  line(signed === true && shell.ok, `${u} signs in and has a persona`, signed === true ? "the persona is missing: reset the sample company" : `${signed.slice(0, 90)}: reset the sample company (a password may have been changed in S9)`);
}
line((await signIn("admin", "HelixAdmin!42")) === 200, "admin (platform administrator) signs in", "check the platform administrator's password");

// the company's tree and where people work
const tree = JSON.stringify((await get("sample.admin", "/api/organizations/tree")).body ?? {});
line(["sample-pumps-ltd", "sample-pumps-main", "sample-pumps-production", "sample-pumps-service"].every((c) => tree.includes(c)), "tree: Sample Pumps Ltd > Main plant > Production, Service workshop", "reset the sample company");
line(!tree.includes("tstnk3"), "no TST-NK3 organizations left from an earlier run (S9 step 14)", "reset, or use a new suffix (TST-NK4)");

// projects (S11): the sample company's contracts
const projectList = items((await get("sample.sales", "/api/v1/projects?page_size=50")).body);
line(["Northern Water Board pumps", "Hillside Farms pumps", "Valley Irrigation enquiry"].every((n) => projectList.some((p) => p.name === n)), `projects: ${projectList.map((p) => `${p.number} ${p.name} (${p.status.toLowerCase()})`).join(", ")}`, "reset the sample company");
line(!projectList.some((p) => /TST-NK3/.test(p.name)), "no TST-NK3 project left from an earlier run (S11)", "reset, or use a new suffix");

// S1 / S2: quoting, demand, the margin rule
const models = items((await get("sample.sales", "/api/sales/models")).body);
line(models.some((m) => /PX-300/.test(JSON.stringify(m))), `quotable models (${models.length}), PX-300 among them (S1)`, "reset the sample company");
const sales = (await get("sample.sales", "/api/sales/settings")).body ?? {};
line(Number(sales.min_margin_percent) === 22 && Number(sales.target_margin_percent) === 25, `quotes: target margin ${sales.target_margin_percent}%, minimum ${sales.min_margin_percent}% (a 5% discount needs the sales head: S1 step 5)`, "a changed sales setting: reset");
const demand = (await get("sample.planner", "/api/advanced-planning/demand?page_size=200")).body;
line(items(demand).length >= 5, `customer orders for the planner: ${items(demand).length} (S1, S2)`);

// buying: vendors, orders (one late, two in transit), approval rules (S3, S7)
const orders = (await get("sample.buyer", `${P}/orders?page_size=200`)).body;
line(Number(orders?.total ?? items(orders).length) >= 8, `purchase orders: ${orders?.total ?? items(orders).length} (seven of the plant, one of the Service workshop)`);
const late = (await get("sample.buyer", `${P}/orders?view=late&page_size=50`)).body;
line(Number(late?.total ?? items(late).length) >= 1, `late purchase orders: ${late?.total ?? items(late).length} (S3, S8)`);
const vendors = items((await get("sample.buyer", `${P}/vendors?page_size=50`)).body);
line(["STEELCO", "MOTORX", "SEALTEC", "CASTWELL"].every((c) => vendors.some((v) => v.code === c)), `vendors: ${vendors.map((v) => `${v.code} ${v.status}`).join(", ")}`);
line(!vendors.some((v) => /TSTNK3/i.test(v.code)), "no TST-NK3 vendor left from an earlier run (S7)", "reset, or use a new suffix");
for (const kind of ["requisition", "purchase_order"]) {
  const rules = items((await get("sample.admin", `${P}/approval-rules?kind=${kind}`)).body);
  line(rules.length > 0, `approval rule for ${kind.replace("_", " ")}s: the purchasing approver (S1 step 26, S7)`);
}

// receiving and quality (S4): the Service workshop's lot, and the inspector who works for Production only
const pendingRec = items((await get("sample.receiving", `${P}/inspections?status=PENDING`)).body);
const ws = pendingRec.find((h) => (h.lot_number ?? h.lot) === "WS-GASKET-1");
line(Boolean(ws), "the Service workshop's gasket lot WS-GASKET-1 waits for inspection (S4 step 20)", "reset the sample company");
const pendingQi = items((await get("sample.quality-inspector", `${P}/inspections?status=PENDING`)).body);
line(ws && !pendingQi.some((h) => h.id === ws.id), "the quality inspector does not see it (works for Production only)");
line(pendingRec.length - (ws ? 1 : 0) === 0, `no other lot waiting at the dock (${pendingRec.length - (ws ? 1 : 0)}): S4 step 1 makes two`, "a bad pallet was pressed already: reset, or count the extra lots");

// the factory (S6, S10): machines up, work centres, shifts
const machines = items((await get("sample.supervisor", `${M}/resources?resource_type=MACHINE&page_size=100`)).body).filter((m) => m.resource_type === "MACHINE");
line(machines.length >= 8 && machines.every((m) => m.status === "ACTIVE"), `machines: ${machines.length}, ${machines.filter((m) => m.status !== "ACTIVE").map((m) => `${m.code} ${m.status}`).join(", ") || "all running"} (S6 takes PAINT-1 down)`, "press Machine back up in the Sample company panel, or reset");
const service = (await get("sample.maintenance", `${M}/service/requests?page_size=1`)).body;
line(Number(service?.total ?? 0) === 0, `service requests: ${service?.total ?? 0} (S6 logs the first)`);

// engineering (S5)
const items5 = await get("sample.product-engineer", "/api/v1/pdm/items/PX-200");
line(items5.ok, "PX-200 and its BOM for the seal change (S5)");
const baselines = items((await get("sample.product-engineer", "/api/v1/pdm/baselines?page_size=50")).body);
line(!baselines.some((b) => /TST-NK3/.test(`${b.baseline_number} ${b.name}`)), "no TST-NK3 baseline left from an earlier run (S5)", "reset, or use a new suffix");

// the plan: S2, S3, S6 and S10 need a committed plan (S1 steps 24-25 make it)
const panel = (await get("sample.admin", "/api/v1/advanced-planning/sample-panel")).body ?? {};
line(panel.reset?.state === "done" || panel.reset?.state === "idle" || !panel.reset, `sample panel: reset ${panel.reset?.state ?? "not run"}`);

console.log(missing ? `\n${missing} thing(s) missing` : "\nReady for a manual run: start with S1 (its steps 24-25 commit the plan that S2, S3, S6 and S10 use).");
process.exit(missing ? 1 : 0);
