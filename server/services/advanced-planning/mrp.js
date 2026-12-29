// The multi-level planning engine (pure). Independent demand (customer orders and forecast) is netted against supply item by item, level by level: an item's level is
// the longest chain of parents above it in the bills of materials, so every parent is planned before its components and a component shared by several parents is netted
// once. What is short is planned with the single-level rules (plan(): lead time, lot size, yield, safety stock); each make order then asks its components for
// order quantity x quantity per, due at the order's start. A phantom assembly is never stocked or ordered: its parts pass through to the parent. Every order records
// its pegging: the root demand or forecast it serves, rolled up proportionally through the levels so the quantities add up to the order's net requirement.
import { coverage } from "./coverage.js";
import { plan } from "./planning.js";

const EPS = 1e-9;
const sameVariant = (a, b) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();
// An order's variant may name several bill variants joined with "+" (a configured pump: its motor, seal and casing). A line with no variant applies to all;
// a line with one applies when the order names it.
const variantsOf = (v) => String(v || "").split("+").map((x) => x.trim().toLowerCase()).filter(Boolean);
const variantOk = (k, variant) => !k.variant || variantsOf(variant).includes(String(k.variant).trim().toLowerCase());
// The lines an order of `variant` asks for: those its variant allows, less the lines a chosen option replaces (stainless casing instead of cast iron).
const chosenKids = (kids, variant) => {
  const ok = kids.filter((k) => variantOk(k, variant));
  const replaced = new Set(ok.filter((k) => k.variant && (k.replaces || []).length).flatMap((k) => k.replaces.map((r) => String(r).trim().toLowerCase())));
  return replaced.size ? ok.filter((k) => !replaced.has(String(k.child).trim().toLowerCase())) : ok;
};
const activeOn = (k, date) => (!k.from || !date || k.from <= date) && (!k.to || !date || date <= k.to); // a component's effectivity window
const DAY = 86400000;
const num = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);
const round4 = (x) => Math.round(x * 1e4) / 1e4;
const iso = (t) => new Date(t).toISOString().slice(0, 10);
const addDays = (date, n) => iso(Date.parse(`${date}T00:00:00Z`) + n * DAY);

/**
 * Forecast as demand: periods that started before today are ignored; a period that starts inside the time fence is reduced by the real orders due in it (never below
 * zero); beyond the fence the forecast counts in full. Returns [{ forecastId, item, quantity, due_date, period_start }].
 */
export function forecastDemand({ today, bucket = "week", fenceDays = 14, forecast = [], actual = [] }) {
  const out = [];
  const fenceEnd = addDays(today, Math.max(0, Number(fenceDays) || 0));
  for (const f of forecast) {
    const quantity = num(f.quantity);
    if (quantity <= EPS || !f.period_start) continue;
    const end = addDays(f.period_start, bucket === "week" ? 7 : 1);
    if (end <= today) continue; // a period that is over; the current one still counts
    let remaining = quantity;
    if (f.period_start < fenceEnd) remaining -= actual.filter((a) => a.item === f.item && (!f.variant || variantsOf(a.variant).includes(String(f.variant).trim().toLowerCase())) && a.due_date >= f.period_start && a.due_date < end).reduce((t, a) => t + num(a.quantity), 0);
    remaining = round4(Math.max(0, remaining));
    if (remaining > EPS) out.push({ forecastId: f.id, item: f.item, variant: f.variant || "", quantity: remaining, due_date: f.period_start < today ? today : f.period_start, period_start: f.period_start });
  }
  return out;
}

const keyOf = (r) => `${r.kind}:${r.demandId ?? ""}:${r.forecastId ?? ""}`;
function mergeRoots(entries) {
  const m = new Map();
  for (const e of entries) {
    const k = keyOf(e);
    m.set(k, m.has(k) ? { ...m.get(k), quantity: m.get(k).quantity + e.quantity } : { ...e });
  }
  return [...m.values()];
}
const rounded = (entries) => entries.map((e) => ({ ...e, quantity: round4(e.quantity) }));

/**
 * @param problem { today, bucket, demand: [{ id, number, item, quantity, due_date, priority, kind?, forecastId? }], supply: { [item]: { stock, workOrders, purchase, notes? } },
 *   params: { [item]: { supply, lead_time_days, min_lot, lot_multiple, safety_stock, yield_percent, make_plan_code, vendor, phantom? } }, bom: { [item]: [{ child, quantity }] },
 *   coproducts?: { [item]: [{ item, quantity }] }, firm?: [{ key, item, quantity, start_date, priority, roots, plan }] } firm make orders already decided: they are supply for their item (in `supply`) and still ask for their components
 */
export function mrp(problem) {
  const { today, bucket = "week", demand = [], supply: givenSupply = {}, params = {}, bom = {}, firm = [], coproducts = {} } = problem;
  // Supply is copied for the items that gain co-product output, so the caller's problem is left as it was.
  const supplyCopies = new Map();
  const supplyOf = (item) => { if (!supplyCopies.has(item)) { const g = givenSupply[item] || { stock: 0, workOrders: [], purchase: [] }; supplyCopies.set(item, { ...g, workOrders: [...(g.workOrders || [])] }); } return supplyCopies.get(item); };
  const warnings = new Set();
  const isMake = (item) => params[item]?.supply === "MAKE";
  const isPhantom = (item) => isMake(item) && params[item]?.phantom === true;

  // Components of an item with phantom assemblies flattened (quantities multiplied through).
  const kidsMemo = new Map();
  const expanding = new Set();
  function childrenOf(item) {
    if (kidsMemo.has(item) && !expanding.has(item)) return kidsMemo.get(item);
    if (expanding.has(item)) { warnings.add(`bill of materials loop at ${item}`); return []; } // a loop through phantoms
    expanding.add(item);
    kidsMemo.set(item, []);
    const merged = new Map();
    const add = (child, q, from, to, variant, replaces = []) => { const k = `${child}|${from || ""}|${to || ""}|${String(variant || "").toLowerCase()}`; merged.set(k, { child, quantity: (merged.get(k)?.quantity || 0) + q, from: from || null, to: to || null, variant: variant || "", replaces: [...new Set([...(merged.get(k)?.replaces || []), ...replaces])] }); };
    for (const c of bom[item] || []) {
      const q = num(c.quantity);
      if (q <= EPS) continue;
      if (isPhantom(c.child)) {
        if (c.child === item) { warnings.add(`bill of materials loop at ${item}`); continue; }
        for (const k of childrenOf(c.child)) {
          const from = [c.from, k.from].filter(Boolean).sort().at(-1) || null; // the narrower of the two windows
          const to = [c.to, k.to].filter(Boolean).sort()[0] || null;
          if (from && to && from > to) continue;
          if (c.variant && k.variant && !sameVariant(c.variant, k.variant)) continue; // the phantom's line and its part's line name different variants
          add(k.child, q * k.quantity, from, to, c.variant || k.variant, k.replaces || []);
        }
      } else add(c.child, q, c.from, c.to, c.variant, c.replaces || []);
    }
    const list = [...merged.values()];
    expanding.delete(item);
    kidsMemo.set(item, list);
    return list;
  }

  // An item is variant-sensitive when its bill, or the bill of anything below it, has a variant line: only then are variants planned apart.
  const sensitiveMemo = new Map();
  function sensitive(item, trail = new Set()) {
    if (sensitiveMemo.has(item)) return sensitiveMemo.get(item);
    if (trail.has(item)) return false;
    trail.add(item);
    const kidsOf = isMake(item) ? childrenOf(item) : [];
    const result = kidsOf.some((k) => k.variant) || kidsOf.some((k) => sensitive(k.child, trail));
    trail.delete(item);
    sensitiveMemo.set(item, result);
    return result;
  }

  // Independent lines. A demand for a phantom item is passed straight to its parts.
  let uid = 0;
  const lines = new Map();
  const pending = new Map();
  const addLine = (item, line) => {
    const l = { uid: ++uid, item, ...line };
    lines.set(l.uid, l);
    if (!pending.has(item)) pending.set(item, []);
    pending.get(item).push(l);
    return l;
  };
  const roots = [];
  for (const d of demand) {
    const quantity = num(d.quantity);
    if (quantity <= EPS) continue;
    const root = { demandId: d.forecastId != null ? null : d.id, forecastId: d.forecastId ?? null, number: d.number, quantity, kind: d.kind || (d.forecastId != null ? "FORECAST" : "DEMAND") };
    if (isPhantom(d.item)) {
      if (!childrenOf(d.item).length) warnings.add(`phantom assembly ${d.item} has no bill of materials: its demand is not planned`);
      for (const k of chosenKids(childrenOf(d.item).filter((x) => activeOn(x, d.due_date)), d.variant)) { addLine(k.child, { variant: d.variant || "", number: d.number, quantity: quantity * k.quantity, due_date: d.due_date, priority: d.priority ?? 3, root: [{ ...root, quantity: quantity * k.quantity }], parentKey: null, skip: d.plan === false }); roots.push(k.child); }
    } else { addLine(d.item, { variant: d.variant || "", number: d.number, quantity, due_date: d.due_date, priority: d.priority ?? 3, root: [root], parentKey: null, skip: d.plan === false }); roots.push(d.item); }
  }

  for (const f of firm) if (isMake(f.item) && !isPhantom(f.item) && num(f.quantity) > EPS) roots.push(f.item); // their components are planned too

  // Levels: the longest chain above each item; loops are cut with a warning.
  const state = new Map();
  const cut = new Set();
  const post = [];
  const kids = (item) => (isMake(item) && !isPhantom(item) ? childrenOf(item).filter((k) => !cut.has(`${item}>${k.child}`)) : []);
  // A co-product item is planned after the item whose orders yield it: an edge for the levels, but not a demand.
  const coKids = (item) => (isMake(item) && !isPhantom(item) ? (coproducts[item] || []).filter((c) => num(c.quantity) > EPS && c.item !== item && !cut.has(`${item}>${c.item}`)).map((c) => ({ child: c.item, quantity: num(c.quantity), co: true })) : []);
  const edges = (item) => [...kids(item), ...coKids(item)];
  const visit = (item) => {
    state.set(item, 1);
    for (const k of edges(item)) {
      if (state.get(k.child) === 1) { warnings.add(`bill of materials loop at ${k.child}`); cut.add(`${item}>${k.child}`); continue; }
      if (!state.has(k.child)) visit(k.child);
    }
    state.set(item, 2);
    post.push(item);
  };
  for (const item of [...new Set(roots)]) if (!state.has(item)) visit(item);
  const level = new Map(post.map((i) => [i, 0]));
  for (const item of [...post].reverse()) for (const k of edges(item)) if (!cut.has(`${item}>${k.child}`)) level.set(k.child, Math.max(level.get(k.child) || 0, (level.get(item) || 0) + 1));
  const maxLevel = post.length ? Math.max(...level.values()) : -1;

  for (const f of firm) {
    if (!isMake(f.item) || isPhantom(f.item) || num(f.quantity) <= EPS) continue;
    const net = (f.roots || []).reduce((t, r) => t + num(r.quantity), 0);
    for (const k of chosenKids(kids(f.item).filter((x) => activeOn(x, f.start_date)), f.variant)) {
      const quantity = f.quantity * k.quantity;
      addLine(k.child, { variant: f.variant || "", number: f.key, quantity, due_date: f.start_date, priority: f.priority ?? 3, root: net > EPS ? f.roots.map((r) => ({ ...r, quantity: r.quantity * quantity / net })) : [], parentKey: `#${f.key}`, skip: f.plan === false });
    }
  }

  const orders = [];
  const skipped = [];
  const purchaseUsed = new Set(); // the purchase orders the plan counts on
  const atRisk = []; // lines covered, but by supply that is late or undated: the plan holds only if that supply arrives
  let unplanned = 0;
  let n = 0;
  for (let L = 0; L <= maxLevel; L += 1) {
    const items = post.filter((i) => level.get(i) === L).sort();
    const here = items.flatMap((i) => pending.get(i) || []);
    if (!here.length) continue;
    const cov = coverage({
      today,
      demand: here.map((l) => ({ id: l.uid, number: l.number, item: l.item, quantity: l.quantity, due_date: l.due_date, priority: l.priority, variant: l.variant || "" })),
      supply: Object.fromEntries(items.map((i) => [i, supplyOf(i)])),
    });
    for (const cl of cov.lines) for (const c of cl.covered) if (c.source === "PURCHASE_ORDER") purchaseUsed.add(c.ref);
    for (const cl of cov.lines) if (cl.status === "AT_RISK") atRisk.push({ item: cl.item, due_date: cl.due_date, quantity: cl.quantity, reasons: cl.reasons || [], roots: (lines.get(cl.demandId).root || []).map((r) => r.number).filter(Boolean) });
    const stockUsed = {};
    for (const cl of cov.lines) for (const c of cl.covered) if (c.source === "STOCK") stockUsed[cl.item] = (stockUsed[cl.item] || 0) + num(c.quantity);
    const shorts = cov.lines.filter((l) => l.status === "SHORT" && l.shortfall > EPS && !lines.get(l.demandId).skip); // lines flagged plan:false are netted but not planned
    const planParams = {};
    for (const i of items) if (params[i]) planParams[i] = { ...params[i], on_hand: Math.max(0, num(supplyOf(i).stock) - (stockUsed[i] || 0)) };
    const planned = plan({ today, bucket, lines: shorts.map((s) => ({ demandId: s.demandId, number: lines.get(s.demandId).number, item: s.item, shortfall: s.shortfall, due_date: s.due_date, priority: lines.get(s.demandId).priority, variant: sensitive(s.item) ? lines.get(s.demandId).variant : "" })), params: planParams });
    for (const s of planned.skipped) { skipped.push(s); unplanned += shorts.filter((x) => x.item === s.item).length; }
    for (const o of planned.orders) {
      const key = `O${++n}`;
      const entries = [];
      const parents = new Set();
      for (const p of o.pegging) {
        const line = lines.get(p.demandId);
        const scale = line.quantity > EPS ? p.quantity / line.quantity : 0;
        for (const r of line.root) entries.push({ ...r, quantity: r.quantity * scale });
        if (line.parentKey) parents.add(line.parentKey);
      }
      const exact = mergeRoots(entries); // kept unrounded for the next level, so rounding never compounds
      const order = { ...o, key, level: L, parents: [...parents], pegging: rounded(exact), warnings: [...o.warnings] };
      if (order.kind === "MAKE" && !isPhantom(order.item) && !(bom[order.item] || []).length) order.warnings.push("no bill of materials");
      if (order.kind === "MAKE" && !order.variant && kids(order.item).some((k) => k.variant)) order.warnings.push(`variant lines of ${order.item} are not used: the demand names no variant`);
      orders.push(order);
      if (order.kind === "MAKE") for (const c of coKids(order.item)) supplyOf(c.child).workOrders.push({ ref: key, source: "CO_PRODUCT", quantity: order.quantity * c.quantity, date: order.due_date, risks: [] }); // what the order yields besides its own item
      if (order.kind === "MAKE") {
        const net = exact.reduce((t, r) => t + r.quantity, 0);
        for (const k of chosenKids(kids(order.item).filter((x) => activeOn(x, order.start_date)), order.variant)) {
          const quantity = order.quantity * k.quantity;
          addLine(k.child, { variant: order.variant || "", number: key, quantity, due_date: order.start_date, priority: order.priority, root: net > EPS ? exact.map((r) => ({ ...r, quantity: r.quantity * quantity / net })) : [], parentKey: key });
        }
      }
    }
  }
  return {
    orders, skipped, warnings: [...warnings], at_risk: atRisk, purchase_used: [...purchaseUsed],
    kpis: {
      orders: orders.length, make: orders.filter((o) => o.kind === "MAKE").length, buy: orders.filter((o) => o.kind === "BUY").length,
      late_starts: orders.filter((o) => o.warnings.includes("starts in the past")).length, warnings: orders.reduce((t, o) => t + o.warnings.length, 0), unplanned, levels: maxLevel + 1,
    },
  };
}
