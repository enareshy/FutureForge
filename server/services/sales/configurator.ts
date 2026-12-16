// The configurator (D3): which models a customer quotes, their option groups and options (data a customer edits), and what a choice of options means:
// whether the combination is allowed (the rules of the versioning variants), the bill of materials and the routing it resolves to.
//
// A model is an item that is made (its released process plan names its bill of materials). An option names two things: `variant_code`, the versioning
// variant whose rules decide if it may be combined with the other choices, and `bom_variant`, the variant code the bill's lines carry for it. A bill line
// with no variant is standard; a line with a variant is used only when an option carries that variant; a line may name the standard lines it takes the
// place of (attributes.replaces), so choosing stainless takes out the cast-iron casing.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { writeAuditAsync } from "../audit.js";
import { evaluateVariantAsync } from "../versioning/variants.js";
import { loadBoms, loadParams } from "../advanced-planning/bom.js";

type Db = any;
const bad = (message: string) => new HttpError(422, message);
const num = (x: unknown) => Number(x ?? 0);
const upper = (x: unknown) => String(x ?? "").trim().toUpperCase();

export interface OptionDef { code: string; name: string; variant_code: string; bom_variant: string; is_default: boolean; active: boolean; sort_order: number }
export interface GroupDef { code: string; name: string; required: boolean; sort_order: number; options: OptionDef[] }
export interface ModelDef { id: number; item: string; item_name: string; name: string; active: boolean; groups: GroupDef[] }

// ── Set-up: models, groups and options ───────────────────────────────────────────────────────────────────────────

async function itemByNumber(db: Db, tenant: number, number: unknown) {
  const key = String(number ?? "").trim();
  if (!key) throw bad("item is required");
  const row = await queryOneAsync(db, "SELECT id, item_number, name FROM pdm_items WHERE tenant_id = ? AND lower(item_number) = lower(?)", [tenant, key]);
  if (!row) throw bad(`item ${key} is not one of the customer's items`);
  return row;
}

export async function listModels(db: Db, tenantId: number, { includeInactive = false }: { includeInactive?: boolean } = {}): Promise<ModelDef[]> {
  const tenant = Number(tenantId);
  const models = await queryAllAsync(db, `SELECT m.id, m.name, m.active, i.item_number, i.name AS item_name FROM sales_models m JOIN pdm_items i ON i.id = m.item_id WHERE m.tenant_id = ?${includeInactive ? "" : " AND m.active"} ORDER BY i.item_number`, [tenant]);
  const groups = await queryAllAsync(db, "SELECT id, model_id, code, name, required, sort_order FROM sales_option_groups WHERE tenant_id = ? ORDER BY sort_order, id", [tenant]);
  const options = await queryAllAsync(db, "SELECT group_id, code, name, variant_code, bom_variant, is_default, active, sort_order FROM sales_options WHERE tenant_id = ? ORDER BY sort_order, id", [tenant]);
  return models.map((m: any) => ({
    id: Number(m.id), item: m.item_number, item_name: m.item_name, name: m.name, active: m.active === true,
    groups: groups.filter((g: any) => Number(g.model_id) === Number(m.id)).map((g: any) => ({
      code: g.code, name: g.name, required: g.required === true, sort_order: Number(g.sort_order),
      options: options.filter((o: any) => Number(o.group_id) === Number(g.id)).map((o: any) => ({ code: o.code, name: o.name, variant_code: o.variant_code, bom_variant: o.bom_variant, is_default: o.is_default === true, active: o.active === true, sort_order: Number(o.sort_order) })),
    })),
  }));
}

export async function getModel(db: Db, tenantId: number, ref: unknown): Promise<ModelDef> {
  const key = String(ref ?? "").trim().toLowerCase();
  const found = (await listModels(db, tenantId, { includeInactive: true })).find((m) => m.item.toLowerCase() === key || m.name.toLowerCase() === key || String(m.id) === key);
  if (!found) throw new HttpError(404, `${ref} is not a model that can be quoted`);
  return found;
}

/** Saves a model with all its groups and options (the body replaces what was there). */
export async function saveModel(db: Db, tenantId: number, body: any = {}, actor: any = null, ip: string | null = null): Promise<ModelDef> {
  const tenant = Number(tenantId);
  const item = await itemByNumber(db, tenant, body.item);
  const name = String(body.name ?? item.name).trim();
  if (!name) throw bad("name is required");
  const groups = Array.isArray(body.groups) ? body.groups : [];
  const seenGroups = new Set<string>();
  for (const g of groups) {
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(String(g.code ?? ""))) throw bad(`group code ${JSON.stringify(g.code)} must be lower case letters, digits and underscores, starting with a letter`);
    if (seenGroups.has(g.code)) throw bad(`group ${g.code} is listed twice`);
    seenGroups.add(g.code);
    if (!String(g.name ?? "").trim()) throw bad(`group ${g.code} needs a name`);
    const options = Array.isArray(g.options) ? g.options : [];
    if (!options.length) throw bad(`group ${g.code} needs at least one option`);
    const codes = new Set<string>();
    for (const o of options) {
      const code = String(o.code ?? "").trim();
      if (!code || !String(o.name ?? "").trim()) throw bad(`every option of ${g.code} needs a code and a name`);
      if (codes.has(code)) throw bad(`option ${code} is listed twice in ${g.code}`);
      codes.add(code);
    }
    if (options.filter((o: any) => o.is_default === true).length > 1) throw bad(`group ${g.code} has more than one default option`);
  }
  await transactionAsync(db, async () => {
    const existing = await queryOneAsync(db, "SELECT id FROM sales_models WHERE tenant_id = ? AND item_id = ?", [tenant, Number(item.id)]);
    let id: number;
    if (existing) {
      id = Number(existing.id);
      await runAsync(db, "UPDATE sales_models SET name = ?, active = ?, updated_at = now() WHERE id = ?", [name, body.active !== false, id]);
      await runAsync(db, "DELETE FROM sales_option_groups WHERE model_id = ?", [id]);
    } else {
      id = Number((await runAsync(db, "INSERT INTO sales_models (tenant_id, item_id, name, active) VALUES (?, ?, ?, ?)", [tenant, Number(item.id), name, body.active !== false])).lastInsertId);
    }
    let gi = 0;
    for (const g of groups) {
      const made = await runAsync(db, "INSERT INTO sales_option_groups (tenant_id, model_id, code, name, required, sort_order) VALUES (?, ?, ?, ?, ?, ?)", [tenant, id, g.code, String(g.name).trim(), g.required !== false, g.sort_order ?? (gi += 1)]);
      let oi = 0;
      for (const o of g.options) {
        await runAsync(db, "INSERT INTO sales_options (tenant_id, group_id, code, name, variant_code, bom_variant, is_default, active, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [tenant, Number(made.lastInsertId), String(o.code).trim(), String(o.name).trim(), String(o.variant_code ?? "").trim(), String(o.bom_variant ?? "").trim(), o.is_default === true, o.active !== false, o.sort_order ?? (oi += 1)]);
      }
    }
  });
  await writeAuditAsync(db, { actor, action: "sales.model.save", resourceType: "sales_model", resourceId: item.item_number, ip, details: { item: item.item_number, groups: groups.length } });
  return getModel(db, tenant, item.item_number);
}

// ── Costs and rates (inputs of the cost of a quote) ──────────────────────────────────────────────────────────────

export async function listCosts(db: Db, tenantId: number) {
  const items = await queryAllAsync(db, "SELECT i.item_number, i.name, c.standard_cost FROM sales_item_costs c JOIN pdm_items i ON i.id = c.item_id WHERE c.tenant_id = ? ORDER BY i.item_number", [Number(tenantId)]);
  const rates = await queryAllAsync(db, "SELECT n.code, n.name, r.rate_per_hour FROM sales_centre_rates r JOIN mes_factory_nodes n ON n.id = r.node_id WHERE r.tenant_id = ? ORDER BY n.code", [Number(tenantId)]);
  return { items: items.map((r: any) => ({ item: r.item_number, name: r.name, standard_cost: num(r.standard_cost) })), work_centres: rates.map((r: any) => ({ work_centre: r.code, name: r.name, rate_per_hour: num(r.rate_per_hour) })) };
}

/** body: { items: [{ item, standard_cost }], work_centres: [{ work_centre, rate_per_hour }] } — each row is added or replaced. */
export async function saveCosts(db: Db, tenantId: number, body: any = {}, actor: any = null, ip: string | null = null) {
  const tenant = Number(tenantId);
  const items = Array.isArray(body.items) ? body.items : [];
  const centres = Array.isArray(body.work_centres) ? body.work_centres : [];
  const amount = (v: unknown, label: string) => { const n = Number(v); if (!Number.isFinite(n) || n < 0 || n > 1e12) throw bad(`${label} must be a number, zero or more`); return n; };
  await transactionAsync(db, async () => {
    for (const r of items) {
      const item = await itemByNumber(db, tenant, r.item);
      await runAsync(db, "INSERT INTO sales_item_costs (tenant_id, item_id, standard_cost) VALUES (?, ?, ?) ON CONFLICT (tenant_id, item_id) DO UPDATE SET standard_cost = excluded.standard_cost, updated_at = now()", [tenant, Number(item.id), amount(r.standard_cost, `standard_cost of ${r.item}`)]);
    }
    for (const r of centres) {
      const node = await queryOneAsync(db, "SELECT id FROM mes_factory_nodes WHERE tenant_id = ? AND upper(code) = upper(?)", [tenant, String(r.work_centre ?? "")]);
      if (!node) throw bad(`work centre ${r.work_centre} does not exist`);
      await runAsync(db, "INSERT INTO sales_centre_rates (tenant_id, node_id, rate_per_hour) VALUES (?, ?, ?) ON CONFLICT (tenant_id, node_id) DO UPDATE SET rate_per_hour = excluded.rate_per_hour, updated_at = now()", [tenant, Number(node.id), amount(r.rate_per_hour, `rate_per_hour of ${r.work_centre}`)]);
    }
  });
  await writeAuditAsync(db, { actor, action: "sales.costs.save", resourceType: "sales_costs", resourceId: String(tenant), ip, details: { items: items.length, work_centres: centres.length } });
  return listCosts(db, tenant);
}

// ── What a choice of options means ───────────────────────────────────────────────────────────────────────────────

export interface Problem { rule: string; message: string; group?: string }
export interface BomLine { level: number; parent: string; item: string; name: string; kind: "MAKE" | "BUY"; quantity: number; quantity_per_model: number }
export interface RoutingStep { item: string; plan: string; sequence: number; name: string; work_centre: string; work_centre_name: string; node_id: number | null; setup_minutes: number; run_minutes_per_unit: number; quantity_per_model: number }
/** One made item of the resolved structure and its lines as chosen; `configured` when the choice made it differ from the standard bill (it then needs its own planning item). */
export interface MadeNode { item: string; plan_code: string; phantom: boolean; lines: Array<{ child: string; quantity: number }>; configured: boolean }

/** The options chosen, completed with the defaults, or the problems found with them. */
export async function checkSelection(db: Db, tenantId: number, model: ModelDef, chosen: Record<string, unknown> = {}) {
  const tenant = Number(tenantId);
  const problems: Problem[] = [];
  const selection: Array<{ group: string; group_name: string; option: string; name: string; variant_code: string; bom_variant: string }> = [];
  for (const key of Object.keys(chosen ?? {})) if (!model.groups.some((g) => g.code === key)) problems.push({ rule: "unknown_group", message: `${key} is not something that can be chosen on ${model.name}`, group: key });
  for (const g of model.groups) {
    const active = g.options.filter((o) => o.active);
    let code = chosen?.[g.code] === undefined || chosen?.[g.code] === null || chosen?.[g.code] === "" ? "" : String(chosen[g.code]);
    if (!code) code = active.find((o) => o.is_default)?.code ?? "";
    if (!code) {
      if (g.required) problems.push({ rule: "required", message: `Choose ${g.name.toLowerCase()}`, group: g.code });
      continue;
    }
    const o = active.find((x) => x.code.toLowerCase() === code.toLowerCase());
    if (!o) { problems.push({ rule: "not_offered", message: `${code} is not offered for ${g.name.toLowerCase()} on ${model.name}`, group: g.code }); continue; }
    selection.push({ group: g.code, group_name: g.name, option: o.code, name: o.name, variant_code: o.variant_code, bom_variant: o.bom_variant });
  }
  if (!problems.length) {
    // The rules of the variants of the chosen options, judged on everything chosen together.
    const facts: Record<string, string> = { model: model.item };
    for (const s of selection) facts[s.group] = s.option;
    const reported = new Set<string>();
    for (const s of selection) {
      if (!s.variant_code) continue;
      const row = await queryOneAsync(db, "SELECT variant_ref FROM versioning_variants WHERE code = ? AND (tenant_id = ? OR tenant_id IS NULL) AND status = 'active' ORDER BY tenant_id NULLS LAST LIMIT 1", [s.variant_code, tenant]);
      if (!row) { problems.push({ rule: "variant_missing", message: `The rules for ${s.name} (${s.variant_code}) are not set up`, group: s.group }); continue; }
      const result = await evaluateVariantAsync(db, row.variant_ref, { ...facts, options: selection.map((x) => x.option) });
      if (result.applicable) continue;
      const names = new Map((result.variant?.rules ?? []).map((r: any) => [r.code, r.name]));
      for (const r of result.results.filter((x: any) => x.applies === false)) {
        const id = `${s.variant_code}/${r.rule}`;
        if (reported.has(id)) continue;
        reported.add(id);
        problems.push({ rule: r.rule, message: String(names.get(r.rule) ?? r.rule), group: s.group });
      }
    }
  }
  return { valid: problems.length === 0, problems, selection };
}

async function plansOf(db: Db, tenant: number, codes: string[]) {
  if (!codes.length) return new Map<string, any[]>();
  const marks = codes.map(() => "?").join(",");
  const plans = await queryAllAsync(db, `SELECT DISTINCT ON (upper(code)) id, upper(code) AS code FROM mes_process_plans WHERE tenant_id = ? AND upper(code) IN (${marks}) AND status = 'RELEASED' ORDER BY upper(code), revision DESC`, [tenant, ...codes]);
  const out = new Map<string, any[]>();
  if (!plans.length) return out;
  const ops = await queryAllAsync(db, `SELECT o.plan_id, o.sequence, o.name, o.node_id, o.setup_minutes, o.run_minutes_per_unit, n.code AS node_code, n.name AS node_name FROM mes_operations o LEFT JOIN mes_factory_nodes n ON n.id = o.node_id WHERE o.plan_id IN (${plans.map(() => "?").join(",")}) ORDER BY o.plan_id, o.sequence`, plans.map((p: any) => Number(p.id)));
  for (const p of plans) out.set(p.code, ops.filter((o: any) => Number(o.plan_id) === Number(p.id)));
  return out;
}

/** Applies the options to a bill's lines: standard lines stay, variant lines come in when chosen, lines taken the place of go. */
export function pickLines(lines: any[], chosenVariants: Set<string>, today: string) {
  const live = lines.filter((l) => (!l.from || l.from <= today) && (!l.to || l.to >= today));
  const used = live.filter((l) => (l.variant ? chosenVariants.has(upper(l.variant)) : !l.optional));
  const replaced = new Set(used.flatMap((l) => (l.replaces ?? []).map(String)));
  return used.filter((l) => !replaced.has(l.child));
}

/**
 * Explodes the model's bill of materials as the options choose it: every level, with the made items' routing. `standard` is each made item's bill without any
 * option (what planning uses), to tell which items the choice changed.
 */
export async function resolveStructure(db: Db, tenantId: number, rootItem: string, chosenVariants: Set<string>, today = new Date().toISOString().slice(0, 10)) {
  const tenant = Number(tenantId);
  const warnings: string[] = [];
  const bom: BomLine[] = [];
  const made = new Map<string, MadeNode>();
  const names = new Map<string, string>();
  const rootRow = await queryOneAsync(db, "SELECT id, item_number, name FROM pdm_items WHERE tenant_id = ? AND lower(item_number) = lower(?)", [tenant, rootItem]);
  if (!rootRow) throw bad(`item ${rootItem} is not one of the customer's items`);
  names.set(rootRow.item_number, rootRow.name);
  const idOf = new Map<string, number>([[rootRow.item_number, Number(rootRow.id)]]);
  const loaded = new Map<string, { params: any; all: any[] }>();
  const supplyOf = (params: any) => params?.supply ?? "BUY";

  // Level by level, the bills of the made items still to be read, in a few queries each.
  let frontier: Array<{ item: string; multiplier: number; path: string[] }> = [{ item: rootRow.item_number, multiplier: 1, path: [] }];
  const nodes: Array<{ item: string; multiplier: number; level: number }> = [];
  for (let level = 0; level < 25 && frontier.length; level += 1) {
    const ids = [...new Set(frontier.map((f) => idOf.get(f.item)!).filter((id) => id != null))];
    const { byItem } = await loadParams(db, tenant, ids);
    const toRead = [...new Set(frontier.map((f) => f.item))].filter((i) => !loaded.has(i) && supplyOf(byItem[i]) === "MAKE");
    const found = toRead.length ? await loadBoms(db, tenant, toRead.map((i) => ({ item_number: i, make_plan_code: byItem[i].make_plan_code })), { withOptional: true }) : { bom: {} as any, warnings: {} as any, children: new Map() };
    for (const i of toRead) loaded.set(i, { params: byItem[i], all: found.bom[i] ?? [] });
    for (const [i, w] of Object.entries(found.warnings as Record<string, string[]>)) for (const x of w) warnings.push(`${i}: ${x}`);
    for (const [number, c] of found.children as Map<string, any>) { idOf.set(number, c.id); names.set(number, c.name); }
    const next: typeof frontier = [];
    for (const f of frontier) {
      const entry = loaded.get(f.item);
      const isMake = !!entry;
      nodes.push({ item: f.item, multiplier: f.multiplier, level });
      if (!isMake) continue;
      if (f.path.includes(f.item)) { warnings.push(`bill of materials loop at ${f.item}`); continue; }
      const chosen = pickLines(entry!.all, chosenVariants, today);
      if (!entry!.all.length) warnings.push(`${f.item} has no bill of materials`);
      const standard = pickLines(entry!.all, new Set(), today);
      const key = (ls: any[]) => ls.map((l) => `${l.child}*${l.quantity}`).sort().join("|");
      made.set(f.item, { item: f.item, plan_code: entry!.params.make_plan_code || "", phantom: entry!.params.phantom === true, lines: chosen.map((l) => ({ child: l.child, quantity: num(l.quantity) })), configured: key(chosen) !== key(standard) });
      for (const l of chosen) {
        bom.push({ level: level + 1, parent: f.item, item: l.child, name: names.get(l.child) ?? "", kind: "BUY", quantity: num(l.quantity), quantity_per_model: f.multiplier * num(l.quantity) });
        next.push({ item: l.child, multiplier: f.multiplier * num(l.quantity), path: [...f.path, f.item] });
      }
    }
    frontier = next;
  }
  // kind and names of the lines; a child that has a bill of its own is made
  for (const l of bom) { l.kind = made.has(l.item) ? "MAKE" : "BUY"; l.name = names.get(l.item) ?? l.name; }
  // A made item is configured when anything below it is.
  let changed = true;
  while (changed) {
    changed = false;
    for (const m of made.values()) if (!m.configured && m.lines.some((c) => made.get(c.child)?.configured)) { m.configured = true; changed = true; }
  }
  // The routing of every made item that is not a phantom, once per occurrence quantity.
  const codes = [...new Set([...made.values()].filter((m) => !m.phantom && m.plan_code).map((m) => m.plan_code.toUpperCase()))];
  const plans = await plansOf(db, tenant, codes);
  const routing: RoutingStep[] = [];
  const perModel = new Map<string, number>();
  for (const n of nodes) if (made.has(n.item)) perModel.set(n.item, (perModel.get(n.item) ?? 0) + n.multiplier);
  for (const m of made.values()) {
    if (m.phantom) continue;
    if (!m.plan_code) { warnings.push(`${m.item} has no make route`); continue; }
    const ops = plans.get(m.plan_code.toUpperCase());
    if (!ops) { warnings.push(`${m.item}: route ${m.plan_code} is not released`); continue; }
    for (const o of ops) routing.push({ item: m.item, plan: m.plan_code, sequence: Number(o.sequence), name: o.name, work_centre: o.node_code ?? "", work_centre_name: o.node_name ?? "", node_id: o.node_id != null ? Number(o.node_id) : null, setup_minutes: num(o.setup_minutes), run_minutes_per_unit: num(o.run_minutes_per_unit), quantity_per_model: perModel.get(m.item) ?? 0 });
  }
  return { root: rootRow.item_number, bom, made, routing, names, warnings, ids: idOf };
}

/** The configurator: is the combination allowed, and if so what it resolves to. */
export async function configure(db: Db, tenantId: number, body: any = {}) {
  const model = await getModel(db, tenantId, body.model);
  if (!model.active) throw bad(`${model.name} is not offered for quotes at the moment`);
  const checked = await checkSelection(db, tenantId, model, body.options ?? {});
  const base = { model: { item: model.item, name: model.name }, valid: checked.valid, problems: checked.problems, selection: checked.selection.map((s) => ({ group: s.group, group_name: s.group_name, option: s.option, name: s.name })) };
  if (!checked.valid) return { ...base, bom: [], routing: [], warnings: [] };
  const variants = new Set(checked.selection.map((s) => upper(s.bom_variant)).filter(Boolean));
  const r = await resolveStructure(db, tenantId, model.item, variants);
  return { ...base, bom: r.bom, routing: r.routing, warnings: r.warnings };
}
