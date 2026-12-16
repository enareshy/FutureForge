// The cost of a configured model (D3): material from the items' standard costs, plus the routing's time at each work centre's rate, plus overhead.
// Setup time is spent once per batch, so a bigger quantity costs less per unit. Whatever is missing (a standard cost, a rate) is a warning that names it,
// never a refusal. The list price is the cost plus the margin the customer's settings ask for.
import { queryAllAsync } from "../../db-async.js";
import type { BomLine, RoutingStep } from "./configurator.ts";
import type { SalesSettings } from "./settings.ts";

type Db = any;
const money = (x: number) => Math.round(x * 100) / 100;
const num = (x: unknown) => Number(x ?? 0);

export interface CostResult {
  quantity: number;
  material: number;
  labour: number;
  overhead: number;
  total_cost: number;
  unit_cost: number;
  list_price: number;
  material_lines: Array<{ item: string; name: string; quantity: number; unit_cost: number; cost: number }>;
  labour_lines: Array<{ item: string; operation: string; work_centre: string; hours: number; rate_per_hour: number; cost: number }>;
  warnings: string[];
}

export async function costOf(db: Db, tenantId: number, structure: { bom: BomLine[]; routing: RoutingStep[]; ids: Map<string, number> }, quantity: number, settings: SalesSettings): Promise<CostResult> {
  const tenant = Number(tenantId);
  const warnings: string[] = [];
  const bought = new Map<string, { name: string; quantity: number }>();
  for (const l of structure.bom) if (l.kind === "BUY") bought.set(l.item, { name: l.name, quantity: (bought.get(l.item)?.quantity ?? 0) + l.quantity_per_model });
  const ids = [...bought.keys()].map((i) => structure.ids.get(i)).filter((x): x is number => x != null);
  const costs = new Map<number, number>();
  if (ids.length) for (const r of await queryAllAsync(db, `SELECT item_id, standard_cost FROM sales_item_costs WHERE tenant_id = ? AND item_id IN (${ids.map(() => "?").join(",")})`, [tenant, ...ids])) costs.set(Number(r.item_id), num(r.standard_cost));
  const material_lines = [];
  let material = 0;
  for (const [item, b] of [...bought].sort(([a], [c]) => a.localeCompare(c))) {
    const unit = costs.get(structure.ids.get(item) ?? -1);
    if (unit === undefined) { warnings.push(`no standard cost for ${item}`); continue; }
    const cost = b.quantity * unit;
    material += cost;
    material_lines.push({ item, name: b.name, quantity: b.quantity, unit_cost: unit, cost: money(cost) });
  }
  const nodeIds = [...new Set(structure.routing.map((r) => r.node_id).filter((x): x is number => x != null))];
  const rates = new Map<number, number>();
  if (nodeIds.length) for (const r of await queryAllAsync(db, `SELECT node_id, rate_per_hour FROM sales_centre_rates WHERE tenant_id = ? AND node_id IN (${nodeIds.map(() => "?").join(",")})`, [tenant, ...nodeIds])) rates.set(Number(r.node_id), num(r.rate_per_hour));
  const labour_lines = [];
  let labour = 0;
  const unrated = new Set<string>();
  for (const step of structure.routing) {
    const minutes = step.setup_minutes + step.run_minutes_per_unit * step.quantity_per_model * quantity; // setup once per batch
    const rate = step.node_id != null ? rates.get(step.node_id) : undefined;
    if (rate === undefined) { unrated.add(step.work_centre || `${step.item} ${step.name}`); continue; }
    const cost = (minutes / 60) * rate;
    labour += cost;
    labour_lines.push({ item: step.item, operation: step.name, work_centre: step.work_centre, hours: Math.round((minutes / 60) * 100) / 100, rate_per_hour: rate, cost: money(cost) });
  }
  for (const w of [...unrated].sort()) warnings.push(`no rate per hour for work centre ${w}`);
  const overhead = (material * quantity + labour) * (settings.overhead_percent / 100);
  const total = material * quantity + labour + overhead;
  const unit = total / quantity;
  const margin = Math.min(95, Math.max(0, settings.target_margin_percent)) / 100;
  return { quantity, material: money(material * quantity), labour: money(labour), overhead: money(overhead), total_cost: money(total), unit_cost: money(unit), list_price: money(unit / (1 - margin)), material_lines, labour_lines, warnings };
}

/** Margin of a price over a cost, in percent of the price (0 when there is no price). */
export const marginOf = (unitPrice: number, unitCost: number) => (unitPrice > 0 ? Math.round(((unitPrice - unitCost) / unitPrice) * 10000) / 100 : 0);
