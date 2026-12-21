// What the simulation screens say and compare (D10): the KPIs with their words and which way is better, the what-if changes as plain-word forms,
// and the compare table that marks the better value. Pure functions, tested without a browser.

/** The headline KPIs: label, how to read it from a run's KPIs, and whether a higher or a lower value is better. */
export const KPI_ROWS = [
  { key: "throughput", label: "Units delivered per day", better: "higher", unit: "", get: (k) => k.throughput_per_day, explain: "throughput_per_day" },
  { key: "on_time", label: "Orders on time", better: "higher", unit: "%", get: (k) => k.on_time_percent, explain: "on_time_percent" },
  { key: "late", label: "Late orders", better: "lower", unit: "", get: (k) => k.late_orders, explain: "late_orders" },
  { key: "lead", label: "Lead time per order", better: "lower", unit: " h", get: (k) => k.lead_time_hours, explain: "lead_time_hours" },
  { key: "wip", label: "Work in progress (orders)", better: "lower", unit: "", get: (k) => k.wip_average, explain: "wip_average" },
  { key: "travel", label: "Travel per shift (walking + forklift)", better: "lower", unit: " m", get: (k) => k.travel_metres_per_shift, explain: "travel_metres_per_shift" },
  { key: "util", label: "Busiest station: utilisation", better: null, unit: "%", get: (k) => k.bottleneck?.utilisation_percent, explain: "utilisation" },
  { key: "bottleneck", label: "Bottleneck", better: null, unit: "", get: (k) => (!k.bottleneck ? "–" : k.bottleneck.holds_back === false ? "none (orders set the pace)" : k.bottleneck.station), explain: "bottleneck", text: true },
];

/** For each KPI row the values of the runs, and which runs have the best one (ties all win; rows with no direction or a single run mark nothing). */
export function compareRuns(runs) {
  const done = runs.filter((r) => r.kpis);
  return KPI_ROWS.map((row) => {
    const values = done.map((r) => row.get(r.kpis));
    let best = [];
    if (row.better && done.length > 1) {
      const nums = values.filter((v) => Number.isFinite(v));
      const target = row.better === "higher" ? Math.max(...nums) : Math.min(...nums);
      const distinct = new Set(nums).size > 1;
      if (distinct) best = values.map((v, i) => (v === target ? i : -1)).filter((i) => i >= 0);
    }
    return { ...row, values, best, runs: done.map((r) => r.id) };
  });
}

/** The words for a value: a number with its unit, or text as it is. */
export const show = (row, v) => (v === undefined || v === null || v === "" ? "–" : row.text ? String(v) : `${Number(v).toLocaleString(undefined, { maximumFractionDigits: 2 })}${row.unit}`);

/** The what-ifs a planner can add, each as a sentence to pick and the fields it needs. */
export const CHANGE_KINDS = [
  { kind: "move_item", label: "Move a machine or rack", fields: ["code", "x", "y"] },
  { kind: "add_machine", label: "Add a machine", fields: ["work_centre", "model", "x", "y"] },
  { kind: "add_shift", label: "Add a shift", fields: ["work_centre", "start", "end", "crew"] },
  { kind: "add_operator", label: "Add an operator", fields: ["count", "work_centre"] },
  { kind: "batch_size", label: "Change the batch size", fields: ["size", "item"] },
  { kind: "do_first", label: "Do an order first", fields: ["order", "days"] },
  { kind: "delay_supplier", label: "Delay a supplier", fields: ["days", "order"] },
];
export const MODELS = ["lathe", "mill", "saw", "weld", "paint", "assembly", "test", "conveyor", "rack"];

const numeric = new Set(["x", "y", "count", "size", "days", "crew"]);
/** A change from what was typed into its form: numbers become numbers and empty optional fields are left out. */
export function changeFrom(kind, values) {
  const def = CHANGE_KINDS.find((c) => c.kind === kind);
  const out = { kind };
  for (const f of def.fields) {
    const raw = values[f];
    if (raw === undefined || raw === null || raw === "") continue;
    out[f] = numeric.has(f) ? Number(raw) : String(raw);
  }
  return out;
}

/** The sentence for a change, the same words the server uses when it keeps the run. */
export function sentence(c) {
  if (c.text) return c.text;
  switch (c.kind) {
    case "move_item": return `Move ${c.code} to ${c.x}, ${c.y}`;
    case "add_machine": return `Add a ${c.model || "machine"} at ${c.work_centre} (${c.x}, ${c.y})`;
    case "add_shift": return `Add a shift ${c.start || "14:00"}–${c.end || "22:00"} at ${c.work_centre}`;
    case "add_operator": return `Add ${c.count || 1} operator${Number(c.count || 1) === 1 ? "" : "s"}${c.work_centre ? ` for ${c.work_centre}` : ""}`;
    case "batch_size": return `Make batches of ${c.size}${c.item ? ` for ${c.item}` : ""}`;
    case "do_first": return `Do order ${c.order} first`;
    case "delay_supplier": return `Delay ${c.order ? `the material for ${c.order}` : "every delivery"} by ${c.days} day${Number(c.days) === 1 ? "" : "s"}`;
    default: return c.kind;
  }
}

/** The what-ifs a draft layout in the builder means: machines moved and machines added, as changes to run. */
export function draftToChanges(items, nodes = []) {
  const codeOfNode = new Map(nodes.map((n) => [n.id, n.code]));
  const out = [];
  for (const it of items) {
    if (it.isNew) {
      const wc = codeOfNode.get(it.nodeId);
      if (it.isMachine !== false) out.push({ kind: "add_machine", work_centre: wc || "", model: it.model, x: it.x, y: it.y, r: it.r || 0, w: it.w, d: it.d, h: it.h, name: it.name });
    } else if (it.saved && (it.saved.x !== it.x || it.saved.y !== it.y || (it.saved.r || 0) !== (it.r || 0))) out.push({ kind: "move_item", code: it.code, x: it.x, y: it.y, r: it.r || 0 });
  }
  return out;
}

/** A name for a what-if from its changes: "Add a shift at WELD" or "3 changes". */
export const nameFor = (changes) => (!changes.length ? "Baseline" : changes.length === 1 ? sentence(changes[0]).slice(0, 60) : `${changes.length} changes`);
