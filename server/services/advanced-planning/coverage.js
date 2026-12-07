// The coverage engine: for each demand line, is it covered by stock, work in progress and purchase orders, and by when. Pure: it reads a problem and returns an answer.
// Demand is served in due-date order (then priority, then number); each line takes stock first, then work orders by date, then purchase orders by date, and every supply
// line is allocated once, so two lines are never both told the same order covers them.
const EPS = 1e-9;
const num = (x) => Number(x ?? 0);
const byDate = (a, b) => (a.date && b.date ? a.date.localeCompare(b.date) : a.date ? -1 : b.date ? 1 : 0);

/**
 * @param problem { today: "YYYY-MM-DD", demand: [{ id, number, item, quantity, due_date, priority }],
 *   supply: { [item]: { stock, workOrders: [{ ref, quantity, date|null, risks }], purchase: [{ uid, ref, quantity, date|null, risks }], notes?: string[] } } }
 */
export function coverage(problem) {
  const { today, demand = [], supply = {} } = problem;
  const pools = new Map();
  const poolOf = (item) => {
    if (!pools.has(item)) {
      const s = supply[item] || { stock: 0, workOrders: [], purchase: [] };
      pools.set(item, {
        stock: num(s.stock), notes: s.notes || [], any: num(s.stock) > EPS || (s.workOrders || []).length > 0 || (s.purchase || []).length > 0,
        workOrders: [...(s.workOrders || [])].sort(byDate).map((w, i) => ({ key: `W${i}`, variant: w.variant || "", source: w.source || "WORK_ORDER", ref: w.ref, date: w.date || null, risks: w.risks || [], left: num(w.quantity) })),
        purchase: [...(s.purchase || [])].sort(byDate).map((p) => ({ key: p.uid, variant: p.variant || "", source: p.source || "PURCHASE_ORDER", ref: p.ref, date: p.date || null, risks: p.risks || [], left: num(p.quantity) })),
      });
    }
    return pools.get(item);
  };
  const ordered = [...demand].sort((a, b) => String(a.due_date).localeCompare(String(b.due_date)) || num(a.priority) - num(b.priority) || String(a.number).localeCompare(String(b.number)));
  const lines = ordered.map((d) => {
    const pool = poolOf(d.item);
    let need = num(d.quantity);
    const covered = [];
    const take = (source, ref, date, risks, available) => {
      const got = Math.min(available, need);
      if (got <= EPS) return 0;
      covered.push({ source, ref, quantity: got, date, risks });
      need -= got;
      return got;
    };
    pool.stock -= take("STOCK", null, null, [], pool.stock);
    for (const s of [...pool.workOrders, ...pool.purchase]) { if (need <= EPS) break; if (s.variant && String(s.variant).toLowerCase() !== String(d.variant || "").toLowerCase()) continue; /* a firm order of one variant covers only that variant */ s.left -= take(s.source, s.ref, s.date, s.risks, s.left); }
    const quantity = num(d.quantity);
    const coveredQty = quantity - Math.max(0, need);
    const shortfall = need > EPS ? Math.round(need * 1e6) / 1e6 : 0;
    const reasons = [];
    let status;
    if (shortfall > 0) {
      status = "SHORT";
      if (!pool.any) reasons.push("nothing in stock or on order"); else reasons.push(`short by ${shortfall}`);
      reasons.push(...pool.notes);
    } else {
      status = "COVERED";
      for (const c of covered) {
        if (c.source === "STOCK") continue;
        if (!c.date) { status = "AT_RISK"; reasons.push(`${c.ref} has no date`); }
        else if (c.date > d.due_date) { status = "AT_RISK"; reasons.push(`${c.ref} arrives ${c.date}, after the due date ${d.due_date}`); }
        for (const r of c.risks) { status = "AT_RISK"; reasons.push(`${c.ref}: ${r}`); }
      }
    }
    let availableBy = null;
    if (shortfall <= 0) {
      const used = covered.filter((c) => c.source !== "STOCK");
      availableBy = !used.length ? today : used.some((c) => !c.date) ? null : used.map((c) => c.date).sort().at(-1);
    }
    return { demandId: d.id, number: d.number, item: d.item, quantity, due_date: d.due_date, covered, covered_quantity: Math.round(coveredQty * 1e6) / 1e6, shortfall, available_by: availableBy, status, reasons };
  });
  const count = (s) => lines.filter((l) => l.status === s).length;
  return { lines, kpis: { lines: lines.length, covered: count("COVERED"), at_risk: count("AT_RISK"), short: count("SHORT") } };
}
