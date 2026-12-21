// The sample-company control panel (D12): what lets a presenter show the product the same way every time. Only for the sample customer (the customers the platform
// administrator named in planning.test_event_tenants) and only for its administrator:
//   - status: what the company holds now against what the seed gave it, so "ready to present" is a fact, not a hope;
//   - two more scripted events next to the D5/D9 ones (a new customer enquiry; a truck with a bad pallet), each through the module's own interface so the same
//     events, alerts and live messages come as from real work;
//   - reset to the start: the seeder's own --reset, run as its own process (it removes this customer and nothing else, then builds it again). People sign in again afterwards.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { writeAuditAsync } from "../audit.js";
import { testEventsAllowed } from "../advanced-planning/alerts.ts";
import { dockList } from "../procurement/path.ts";
import * as Orders from "../procurement/orders.js";
import * as Inspection from "../procurement/inspection.js";
import { createQuote } from "../sales/quotes.ts";
import { listModels } from "../sales/configurator.ts";

type Db = any;
const num = (x: unknown) => Number(x ?? 0);

/** What is counted, by name: the rows each department works on, plus three states a scripted event changes without adding a row. */
const TABLES: Array<[string, string, string]> = [
  ["items", "Parts", "pdm_items"], ["boms", "Bills of material", "bom_headers"], ["plans", "Process plans", "mes_process_plans"], ["vendors", "Suppliers", "mes_vendors"],
  ["purchase_orders", "Purchase orders", "proc_orders"], ["requisitions", "Purchase requests", "proc_requisitions"], ["customer_orders", "Customer orders", "ap_demand"],
  ["quotes", "Quotes", "sales_quotes"], ["planned_orders", "Planned orders", "ap_planned_orders"], ["work_orders", "Work orders", "mes_work_orders"],
  ["stock_movements", "Stock movements", "mes_stock_movements"], ["lots", "Lots", "mes_lots"], ["inspections", "Lot inspections", "proc_receipt_inspections"],
  ["dispatch_lists", "Shipments", "mes_dispatch_lists"], ["quality_issues", "Quality issues", "quality_issues"], ["plan_previews", "Plan previews", "plan_previews"],
  ["alerts", "Plan alerts", "plan_alerts"], ["simulations", "Simulations", "plan_simulations"], ["personas", "Personas", "personas"],
  // the 3D factory (D8): a draft saved or a layout published in the walkthrough's Edit scene shows here, and the reset takes it back
  ["layouts", "Factory layouts (published and drafts)", "factory_layouts"], ["layout_versions", "Factory layout versions", "factory_layout_versions"],
];
const STATES: Array<[string, string, string]> = [
  ["machines_down", "Machines out of service", "SELECT count(*) AS n FROM mes_resources WHERE tenant_id = ? AND resource_type = 'MACHINE' AND status <> 'ACTIVE'"],
  ["deliveries_moved", "Deliveries with a new date", "SELECT count(*) AS n FROM proc_order_schedules WHERE tenant_id = ? AND confirmed_date IS NOT NULL AND confirmed_date <> '' AND confirmed_date <> due_date"],
  ["alerts_open", "Plan alerts open", "SELECT count(*) AS n FROM plan_alerts WHERE tenant_id = ? AND status = 'open'"],
];

export const labelsOfCounts = (): Record<string, string> => Object.fromEntries([...TABLES, ...STATES].map(([k, l]) => [k, l]));

/** The company's numbers right now. */
export async function currentCounts(db: Db, tenant: number): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [key, , table] of TABLES) out[key] = num((await queryOneAsync(db, `SELECT count(*) AS n FROM ${table} WHERE tenant_id = ?`, [tenant]))?.n);
  for (const [key, , sql] of STATES) out[key] = num((await queryOneAsync(db, sql, [tenant]))?.n);
  return out;
}

const baselineKey = (code: string) => `sample.baseline.${code}`;

/** Called by the seeder when the company is built: these numbers are "the start". */
export async function recordBaseline(db: Db, tenant: number, code: string) {
  const value = JSON.stringify(await currentCounts(db, tenant));
  await runAsync(db, "INSERT INTO platform_settings (key, value, feature, description) VALUES (?, ?, 'sample', 'What the sample company held when it was built (the control panel compares against it)') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [baselineKey(code), value]);
}

// ── Reset (its own process: the seeder removes this customer, so it cannot run inside the customer's own request) ──
interface ResetState { state: "idle" | "running" | "done" | "failed"; started_at: string | null; finished_at: string | null; lines: string[] }
const reset: ResetState = { state: "idle", started_at: null, finished_at: null, lines: [] };
/** How the last reset went (the panel shows it; it lives in this server, so it can be read after the old customer is gone). */
export const resetState = (): ResetState => ({ ...reset, lines: [...reset.lines] });
const scriptsDir = fileURLToPath(new URL("../../../scripts/sample/", import.meta.url));
const seederPath = `${scriptsDir}cli.ts`;
const livePath = `${scriptsDir}living-factory.ts`;

/** The seeder runs as its own process: it is pointed at the very database and schema this server uses (not whatever the shell's settings name). */
export function sameDatabase(db: Db, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const name = db?.__config?.database;
  if (!name) return {};
  const out: Record<string, string> = { PGDATABASE: String(name) };
  if (db.__schema) out.HELIX_DB_SCHEMA = String(db.__schema);
  if (env.DATABASE_URL) {
    try { const u = new URL(env.DATABASE_URL); u.pathname = `/${name}`; out.DATABASE_URL = u.toString(); } catch { /* a URL that cannot be read is left as it is */ }
  }
  return out;
}

/** The reset needs the sample's own settings (the password of the sample users and a platform administrator to build with); without them it says so instead of failing half way. */
export function resetConfigured(env: NodeJS.ProcessEnv = process.env): { ok: boolean; missing: string[] } {
  const missing = ["SAMPLE_PASSWORD", "SAMPLE_ADMIN_PASSWORD"].filter((k) => !env[k]);
  return { ok: missing.length === 0, missing };
}

/**
 * Reset to the start, in two steps that are their own processes: the seeder (removes this customer and builds it again), then the living-factory loader (people, stores and the
 * released jobs the shop-floor scene needs) through this server's own interface. When both are done the company's numbers are recorded as "the start" again.
 */
export async function startReset(db: Db, tenant: number, actor: any, ip: string | null, port: number | null = null) {
  if (!(await testEventsAllowed(db, tenant))) throw new HttpError(403, "The sample panel is only available in the sample company");
  if (reset.state === "running") throw new HttpError(409, "A reset is already running");
  const cfg = resetConfigured();
  if (!cfg.ok) throw new HttpError(409, `The reset is not set up on this server: set ${cfg.missing.join(" and ")} (the sample users' password and a platform administrator's password)`);
  const code = (await queryOneAsync(db, "SELECT code FROM organizations WHERE id = ?", [tenant]))?.code as string;
  await writeAuditAsync(db, { actor, action: "sample.reset.start", resourceType: "sample", resourceId: String(tenant), ip, details: {} });
  Object.assign(reset, { state: "running", started_at: new Date().toISOString(), finished_at: null, lines: [] });
  const keep = (b: Buffer) => { for (const l of String(b).split(/\r?\n/).filter(Boolean)) { reset.lines.push(l.slice(0, 300)); if (reset.lines.length > 40) reset.lines.shift(); } };
  const finish = (state: "done" | "failed", why?: string) => { if (why) keep(Buffer.from(why)); Object.assign(reset, { state, finished_at: new Date().toISOString() }); };
  const step = (script: string, args: string[]) => new Promise<number>((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { env: { ...process.env, ...sameDatabase(db), SAMPLE_USER: "sample.admin" }, windowsHide: true });
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.on("error", (e) => { keep(Buffer.from(String(e.message))); resolve(1); });
    child.on("exit", (c) => resolve(c ?? 1));
  });
  void (async () => {
    if ((await step(seederPath, ["--reset"])) !== 0) return finish("failed", "The sample company could not be rebuilt.");
    if (port && (await step(livePath, ["--base", `http://127.0.0.1:${port}`])) !== 0) return finish("failed", "The company was rebuilt, but the living-factory data could not be loaded.");
    try {
      const fresh = await queryOneAsync(db, "SELECT id FROM organizations WHERE code = ? AND kind = 'tenant'", [code]);
      if (fresh) await recordBaseline(db, Number(fresh.id), code);
    } catch (e: any) { return finish("failed", `The start could not be recorded: ${String(e?.message ?? e)}`); }
    finish("done");
  })();
  return { ...reset };
}

/** The panel: is this the sample company, how it differs from the start, which events there are, how a reset is going. */
export async function panelStatus(db: Db, tenantId: number) {
  const tenant = Number(tenantId);
  const allowed = await testEventsAllowed(db, tenant);
  if (!allowed) return { allowed: false };
  const code = (await queryOneAsync(db, "SELECT code FROM organizations WHERE id = ?", [tenant]))?.code as string;
  const now = await currentCounts(db, tenant);
  let start: Record<string, number> | null = null;
  try {
    const row = await queryOneAsync(db, "SELECT value FROM platform_settings WHERE key = ?", [baselineKey(code)]);
    start = row ? JSON.parse(row.value) : null;
  } catch { start = null; }
  const labels = labelsOfCounts();
  const differences = start ? Object.keys(now).filter((k) => (start as any)[k] !== undefined && now[k] !== (start as any)[k]).map((k) => ({ key: k, label: labels[k] ?? k, now: now[k], start: (start as any)[k] })) : [];
  return { allowed: true, code, counts: now, start, differences, at_start: Boolean(start) && differences.length === 0, reset: { ...reset, ...resetConfigured() } };
}

// ── The two scripted events ──────────────────────────────────────────────────────────

const ENQUIRERS = ["Riverbend Water Works", "Northfield Irrigation", "Lakeside Chemicals", "Hilltop Dairies", "Greenacre Farms"];

/** "New customer enquiry": a customer asks for pumps. It arrives as a draft quote (through the quotes' own create), for the sales person to price and send. */
export async function newEnquiry(db: Db, tenantId: number, body: { customer?: string; model?: string; quantity?: number } = {}, actor: any = null, ip: string | null = null) {
  const tenant = Number(tenantId);
  if (!(await testEventsAllowed(db, tenant))) throw new HttpError(403, "Test events are only available in the sample company");
  const models = await listModels(db, tenant);
  const model = body.model ? models.find((m: any) => String(m.item ?? m.code ?? m.model).toUpperCase() === String(body.model).toUpperCase()) : models[0];
  if (!model) throw new HttpError(409, "There is no pump model to quote");
  const made = num((await queryOneAsync(db, "SELECT count(*) AS n FROM sales_quotes WHERE tenant_id = ?", [tenant]))?.n);
  const customer = String(body.customer ?? "").trim() || ENQUIRERS[made % ENQUIRERS.length];
  const quantity = Number(body.quantity) > 0 ? Math.trunc(Number(body.quantity)) : 3;
  const ref = String((model as any).item ?? (model as any).code ?? (model as any).model);
  const quote: any = await createQuote(db, tenant, { customer, notes: "Customer enquiry (sample event)", lines: [{ model: ref, options: {}, quantity }] }, actor, ip);
  await writeAuditAsync(db, { actor, action: "sample.event", resourceType: "sales_quote", resourceId: quote.number, ip, details: { event: "new_enquiry", customer } });
  return { quote: quote.number, customer, model: ref, quantity, status: quote.status };
}

/**
 * "Truck arrives with a bad pallet": an open delivery on a sent order is received for real (a lot is booked in), and the item has a full inspection, so the lot waits on the dock
 * for the receiving person to reject it (the lot is held back from stock; the supplier gets a return). The inspection plan is made when the item has none.
 */
export async function badPallet(db: Db, tenantId: number, body: { order?: string } = {}, actor: any = null, ip: string | null = null) {
  const tenant = Number(tenantId);
  if (!(await testEventsAllowed(db, tenant))) throw new HttpError(403, "Test events are only available in the sample company");
  const dock = (await dockList(db, tenant)).items as any[];
  const wanted = body.order ? dock.filter((d) => d.order === body.order) : dock;
  const place = await queryOneAsync(db, "SELECT code FROM mes_stock_locations WHERE tenant_id = ? AND status = 'ACTIVE' ORDER BY (CASE WHEN lower(code) LIKE '%goods%' OR lower(code) LIKE '%dock%' OR lower(code) LIKE '%store%' THEN 0 ELSE 1 END), code LIMIT 1", [tenant]);
  if (!place) throw new HttpError(409, "There is no stock location to book the pallet into");
  for (const d of wanted) {
    const lines = await queryAllAsync(
      db,
      `SELECT l.line_no, i.item_number, SUM(s.quantity - s.received_quantity) AS open FROM proc_orders o JOIN proc_order_lines l ON l.order_id = o.id JOIN proc_order_schedules s ON s.order_line_id = l.id JOIN pdm_items i ON i.id = l.item_id
        WHERE o.tenant_id = ? AND o.number = ? AND s.quantity - s.received_quantity > 0 GROUP BY l.line_no, i.item_number ORDER BY l.line_no`,
      [tenant, d.order]
    );
    for (const line of lines) {
      try {
        const have = await queryOneAsync(db, "SELECT p.id FROM proc_inspection_plans p JOIN pdm_items i ON i.id = p.item_id WHERE p.tenant_id = ? AND i.item_number = ?", [tenant, line.item_number]);
        if (!have) await Inspection.savePlan(db, tenant, { item: line.item_number, name: `Incoming ${line.item_number}`, sample_percent: 100 }, actor, ip);
        const quantity = Math.max(1, Math.min(num(line.open), 30));
        const lot = `BAD-${Date.now().toString(36).toUpperCase()}`;
        const out: any = await Orders.receive(db, tenant, d.order, { line: Number(line.line_no), quantity, lot_number: lot, location: place.code }, actor, ip);
        if (!out?.inspection_id) continue; // not held for inspection: a bad pallet would go to stock, so try the next delivery
        await writeAuditAsync(db, { actor, action: "sample.event", resourceType: "proc_order", resourceId: d.order, ip, details: { event: "bad_pallet", item: line.item_number, lot } });
        return { order: d.order, line_no: Number(line.line_no), item: line.item_number, lot_number: lot, quantity, inspection_id: out.inspection_id, vendor: d.vendor_name };
      } catch { /* a line that cannot be received this way (lot or serial rules): try the next */ }
    }
  }
  throw new HttpError(409, "No open delivery could be received as a held lot");
}
