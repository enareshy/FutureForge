// The planning engine (pure): turns the shortfalls of the coverage view into planned orders, with pegging (which demand lines each order serves).
//   problem = { today, bucket: "day"|"week", lines: [{ demandId, number, item, shortfall, due_date, priority }],
//               params: { [item]: { supply: "MAKE"|"BUY"|"STOCK", lead_time_days, min_lot, lot_multiple, safety_stock, yield_percent, make_plan_code, vendor, on_hand } } }
// `on_hand` is the stock still free after coverage allocated stock to the demand. Firm planned orders are already counted as supply by coverage, so they are not
// netted again here. Nothing here refuses: missing parameters become warnings on the order.
const EPS = 1e-9;
const DAY = 86400000;
const num = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);
const round4 = (x) => Math.round(x * 1e4) / 1e4;
const ms = (date) => Date.parse(`${date}T00:00:00Z`);
const iso = (t) => new Date(t).toISOString().slice(0, 10);
const addDays = (date, n) => iso(ms(date) + n * DAY);

function bucketOf(date, bucket) {
  if (bucket !== "week") return date;
  const t = ms(date);
  return iso(t - ((new Date(t).getUTCDay() + 6) % 7) * DAY); // back to Monday
}

function lotted(gross, p) {
  let q = Math.max(gross, num(p.min_lot));
  const m = num(p.lot_multiple);
  if (m > 0) q = Math.ceil(q / m - EPS) * m;
  return round4(q);
}

export function plan(problem) {
  const { today, bucket = "week", lines = [], params = {} } = problem;
  const byItem = new Map();
  for (const l of lines) {
    const shortfall = Number(l.shortfall);
    if (!Number.isFinite(shortfall) || shortfall <= EPS) continue;
    if (!byItem.has(l.item)) byItem.set(l.item, []);
    byItem.get(l.item).push({ ...l, shortfall });
  }
  const orders = [];
  const skipped = [];
  for (const [item, all] of byItem) {
    const p = params[item];
    if (p && p.supply === "STOCK") { skipped.push({ item, reason: "item is stock-only: not planned" }); continue; }
    const q = p || { supply: "BUY" };
    const kind = q.supply === "MAKE" ? "MAKE" : "BUY";
    const yieldFraction = Math.min(1, Math.max(0.0001, num(q.yield_percent || 100) / 100));
    // Variants are planned apart (own orders, own lot surplus); the safety stock is added once for the item.
    const streams = new Map();
    for (const l of all) { const v = String(l.variant || "").trim(); const k = v.toLowerCase(); if (!streams.has(k)) streams.set(k, { variant: v, lines: [] }); streams.get(k).lines.push(l); }
    let first = true;
    for (const stream of [...streams.values()].sort((x, y) => x.variant.localeCompare(y.variant))) {
    const sorted = [...stream.lines].sort((a, b) => (a.due_date < b.due_date ? -1 : a.due_date > b.due_date ? 1 : a.demandId - b.demandId));
    const buckets = new Map();
    for (const l of sorted) { const key = bucketOf(l.due_date, bucket); if (!buckets.has(key)) buckets.set(key, []); buckets.get(key).push(l); }
    let surplus = 0;
    let last = null;
    for (const key of [...buckets.keys()].sort()) {
      const need = [];
      for (const l of buckets.get(key)) {
        let rest = l.shortfall;
        if (surplus > EPS && last) {
          const use = Math.min(surplus, rest);
          surplus -= use; rest -= use;
          last.pegging.push({ demandId: l.demandId, number: l.number, quantity: round4(use) });
        }
        if (rest > EPS) need.push({ line: l, quantity: rest });
      }
      if (!need.length) continue;
      const net = need.reduce((t, n) => t + n.quantity, 0);
      const safetyGap = first ? Math.max(0, num(q.safety_stock) - num(q.on_hand)) : 0;
      const quantity = lotted((net + safetyGap) / yieldFraction, q);
      surplus += quantity * yieldFraction - net - safetyGap;
      if (surplus < EPS) surplus = 0;
      const due = need.map((n) => n.line.due_date).sort()[0];
      const warnings = [];
      if (!p) warnings.push("no planning parameters");
      if (kind === "MAKE" && !q.make_plan_code) warnings.push("no make route");
      if (kind === "BUY" && !q.vendor) warnings.push("no preferred vendor");
      const start = addDays(due, -Math.max(0, Math.round(num(q.lead_time_days))));
      if (start < today) warnings.push("starts in the past");
      last = {
        item, kind, variant: stream.variant, quantity, start_date: start, due_date: due,
        priority: Math.min(...need.map((n) => Number(n.line.priority) || 3)),
        pegging: need.map((n) => ({ demandId: n.line.demandId, number: n.line.number, quantity: round4(n.quantity) })),
        warnings, plan_code: q.make_plan_code || "", vendor: q.vendor || "",
      };
      orders.push(last);
      first = false;
    }
    }
  }
  orders.sort((a, b) => (a.due_date < b.due_date ? -1 : a.due_date > b.due_date ? 1 : a.item < b.item ? -1 : 1));
  return {
    orders, skipped,
    kpis: {
      orders: orders.length, make: orders.filter((o) => o.kind === "MAKE").length, buy: orders.filter((o) => o.kind === "BUY").length,
      late_starts: orders.filter((o) => o.warnings.includes("starts in the past")).length, warnings: orders.reduce((t, o) => t + o.warnings.length, 0),
    },
  };
}
