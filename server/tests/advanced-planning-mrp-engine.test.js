// The multi-level planning engine (pure): bills of materials exploded level by level, supply netted once per item, pegging rolled up to the root demand.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { forecastDemand, mrp } from "../services/advanced-planning/mrp.js";
import { plan } from "../services/advanced-planning/planning.js";
import { effectivityWindow } from "../services/advanced-planning/bom.js";

const TODAY = "2027-03-01";
const P = (over = {}) => ({ supply: "BUY", lead_time_days: 0, min_lot: 0, lot_multiple: 0, safety_stock: 0, yield_percent: 100, make_plan_code: "", vendor: "V1", phantom: false, ...over });
const MK = (over = {}) => P({ supply: "MAKE", make_plan_code: "PP", vendor: "", ...over });
const D = (id, item, quantity, due_date, extra = {}) => ({ id, number: `DM-${id}`, item, quantity, due_date, priority: 3, ...extra });
const go = (problem) => mrp({ today: TODAY, bucket: "week", demand: [], supply: {}, params: {}, bom: {}, ...problem });
const of = (r, item) => r.orders.filter((o) => o.item === item);
const sum = (xs) => Math.round(xs.reduce((t, x) => t + x, 0) * 1e4) / 1e4;

describe("Advanced Planning: forecast consumption", () => {
  const f = (id, item, period_start, quantity) => ({ id, item, period_start, quantity });
  const base = { today: TODAY, bucket: "week", fenceDays: 14 };
  test("inside the fence real orders reduce the forecast of their period; beyond it the forecast counts in full", () => {
    const r = forecastDemand({ ...base, forecast: [f(1, "A", "2027-03-08", 100), f(2, "A", "2027-04-12", 100)], actual: [{ item: "A", due_date: "2027-03-10", quantity: 30 }, { item: "A", due_date: "2027-04-14", quantity: 30 }, { item: "B", due_date: "2027-03-10", quantity: 99 }] });
    assert.deepEqual(r.map((x) => [x.forecastId, x.quantity, x.due_date]), [[1, 70, "2027-03-08"], [2, 100, "2027-04-12"]]);
  });
  test("real orders above the forecast leave nothing, a period that started before today is ignored, zero is dropped", () => {
    const r = forecastDemand({ ...base, forecast: [f(1, "A", "2027-03-08", 20), f(2, "A", "2027-02-22", 50), f(3, "A", "2027-03-15", 0)], actual: [{ item: "A", due_date: "2027-03-09", quantity: 50 }] });
    assert.deepEqual(r, []);
  });
  test("the current period still counts (due today); a fence of 0 days consumes nothing", () => {
    const r = forecastDemand({ today: "2027-03-03", bucket: "week", fenceDays: 14, forecast: [f(1, "A", "2027-03-01", 40)], actual: [] });
    assert.deepEqual(r.map((x) => [x.quantity, x.due_date, x.period_start]), [[40, "2027-03-03", "2027-03-01"]]);
    const none = forecastDemand({ today: TODAY, bucket: "week", fenceDays: 0, forecast: [f(1, "A", "2027-03-01", 40)], actual: [{ item: "A", due_date: "2027-03-02", quantity: 30 }] });
    assert.equal(none[0].quantity, 40, "no fence: real orders do not reduce it");
  });
  test("a day bucket consumes only the same day", () => {
    const r = forecastDemand({ today: TODAY, bucket: "day", fenceDays: 14, forecast: [f(1, "A", "2027-03-05", 10)], actual: [{ item: "A", due_date: "2027-03-05", quantity: 4 }, { item: "A", due_date: "2027-03-06", quantity: 4 }] });
    assert.equal(r[0].quantity, 6);
  });
});

describe("Advanced Planning: multi-level planning engine", () => {
  test("with no bills of materials it gives what single-level planning gives", () => {
    const params = { A: P({ lead_time_days: 3, min_lot: 10 }), B: P({ safety_stock: 5 }) };
    const demand = [D(1, "A", 14, "2027-04-20"), D(2, "B", 6, "2027-04-22"), D(3, "A", 9, "2027-06-01")];
    const r = go({ demand, params, supply: { B: { stock: 2, workOrders: [], purchase: [] } } });
    const single = plan({ today: TODAY, bucket: "week", lines: [{ demandId: 1, number: "DM-1", item: "A", shortfall: 14, due_date: "2027-04-20", priority: 3 }, { demandId: 2, number: "DM-2", item: "B", shortfall: 4, due_date: "2027-04-22", priority: 3 }, { demandId: 3, number: "DM-3", item: "A", shortfall: 9, due_date: "2027-06-01", priority: 3 }], params: { A: { ...params.A, on_hand: 0 }, B: { ...params.B, on_hand: 0 } } });
    const pick = (o) => [o.item, o.kind, o.quantity, o.start_date, o.due_date];
    assert.deepEqual(r.orders.map(pick).sort(), single.orders.map(pick).sort());
    assert.ok(r.orders.every((o) => o.level === 0 && o.parents.length === 0));
  });

  test("two levels: quantities multiply down, dates are offset by lead times, and the root demand is pegged", () => {
    const params = { A: MK({ lead_time_days: 2 }), B: MK({ lead_time_days: 3 }), C: P({ lead_time_days: 5 }) };
    const bom = { A: [{ child: "B", quantity: 2 }], B: [{ child: "C", quantity: 3 }] };
    const r = go({ demand: [D(1, "A", 10, "2027-04-30")], params, bom });
    const [a] = of(r, "A"); const [b] = of(r, "B"); const [c] = of(r, "C");
    assert.deepEqual([a.quantity, a.start_date, a.level], [10, "2027-04-28", 0]);
    assert.deepEqual([b.quantity, b.due_date, b.start_date, b.level], [20, "2027-04-28", "2027-04-25", 1]);
    assert.deepEqual([c.quantity, c.due_date, c.start_date, c.level, c.kind], [60, "2027-04-25", "2027-04-20", 2, "BUY"]);
    assert.deepEqual(c.pegging.map((p) => [p.demandId, p.number, p.quantity, p.kind]), [[1, "DM-1", 60, "DEMAND"]]);
    assert.deepEqual([c.parents, b.parents], [[b.key], [a.key]]);
    assert.equal(r.kpis.levels, 3);
  });

  test("a component used by two parents is netted once: stock is allocated once and the demands add up", () => {
    const params = { A: MK(), B: MK(), C: P() };
    const bom = { A: [{ child: "C", quantity: 1 }], B: [{ child: "C", quantity: 2 }] };
    const r = go({ demand: [D(1, "A", 10, "2027-04-20"), D(2, "B", 5, "2027-04-20")], params, bom, supply: { C: { stock: 15, workOrders: [], purchase: [] } } });
    assert.equal(of(r, "C").length, 1);
    assert.equal(of(r, "C")[0].quantity, 5, "10 + 10 needed, 15 in stock");
    assert.deepEqual(of(r, "C")[0].parents, [of(r, "B")[0].key], "stock covers the earlier line (the one from A); the line from B is what is short");
  });

  test("a component at two depths takes its deepest level and receives both demands", () => {
    const params = { A: MK({ lead_time_days: 1 }), B: MK({ lead_time_days: 7 }), C: P() };
    const bom = { A: [{ child: "C", quantity: 1 }, { child: "B", quantity: 1 }], B: [{ child: "C", quantity: 1 }] };
    const r = go({ demand: [D(1, "A", 10, "2027-05-20")], params, bom });
    assert.ok(of(r, "C").every((o) => o.level === 2));
    assert.equal(sum(of(r, "C").map((o) => o.quantity)), 20);
    assert.equal(of(r, "B")[0].level, 1);
  });

  test("a phantom assembly is never ordered: its parts appear at the parent's start date", () => {
    const params = { A: MK({ lead_time_days: 4 }), P: MK({ phantom: true, lead_time_days: 99 }), C: P() };
    const bom = { A: [{ child: "P", quantity: 2 }], P: [{ child: "C", quantity: 3 }] };
    const r = go({ demand: [D(1, "A", 10, "2027-05-20")], params, bom });
    assert.equal(of(r, "P").length, 0);
    const [c] = of(r, "C");
    assert.deepEqual([c.quantity, c.due_date, c.level], [60, "2027-05-16", 1]);
  });

  test("a loop in a bill of materials ends with a warning", () => {
    const params = { A: MK(), B: MK() };
    const bom = { A: [{ child: "B", quantity: 1 }], B: [{ child: "A", quantity: 1 }] };
    const r = go({ demand: [D(1, "A", 5, "2027-05-20")], params, bom });
    assert.ok(r.warnings.some((w) => /bill of materials loop at/.test(w)), JSON.stringify(r.warnings));
    assert.equal(of(r, "A").length >= 1, true);
  });

  test("a make item with no bill of materials is a leaf, with a warning on its order", () => {
    const r = go({ demand: [D(1, "A", 5, "2027-05-20")], params: { A: MK() } });
    assert.ok(of(r, "A")[0].warnings.includes("no bill of materials"));
  });

  test("supply at a lower level reduces its order, and so the orders below it", () => {
    const params = { A: MK(), B: MK(), C: P() };
    const bom = { A: [{ child: "B", quantity: 2 }], B: [{ child: "C", quantity: 3 }] };
    const r = go({ demand: [D(1, "A", 10, "2027-05-20")], params, bom, supply: { B: { stock: 15, workOrders: [], purchase: [] } } });
    assert.equal(of(r, "B")[0].quantity, 5);
    assert.equal(of(r, "C")[0].quantity, 15);
    const covered = go({ demand: [D(1, "A", 10, "2027-05-20")], params, bom, supply: { B: { stock: 0, workOrders: [{ ref: "WO-1", quantity: 20, date: "2027-04-01", risks: [] }], purchase: [] } } });
    assert.deepEqual([of(covered, "B").length, of(covered, "C").length], [0, 0]);
  });

  test("lot rounding at a sub-assembly raises the component demand: it uses the order's quantity", () => {
    const params = { A: MK(), B: MK({ min_lot: 50 }), C: P() };
    const bom = { A: [{ child: "B", quantity: 2 }], B: [{ child: "C", quantity: 3 }] };
    const r = go({ demand: [D(1, "A", 10, "2027-05-20")], params, bom });
    assert.deepEqual([of(r, "B")[0].quantity, of(r, "C")[0].quantity], [50, 150]);
  });

  test("a stock-only part is skipped and counted as unplanned", () => {
    const params = { A: MK(), B: P({ supply: "STOCK" }), C: P() };
    const bom = { A: [{ child: "B", quantity: 2 }, { child: "C", quantity: 1 }] };
    const r = go({ demand: [D(1, "A", 10, "2027-05-20")], params, bom });
    assert.deepEqual([of(r, "B").length, of(r, "C")[0].quantity, r.kpis.unplanned], [0, 10, 1]);
    assert.deepEqual(r.skipped.map((s) => s.item), ["B"]);
  });

  test("pegging is conserved through three levels, with lot rounding on the way", () => {
    const params = { A: MK({ min_lot: 10 }), B: MK(), C: MK(), D: P() };
    const bom = { A: [{ child: "B", quantity: 2 }], B: [{ child: "C", quantity: 3 }], C: [{ child: "D", quantity: 1 }] };
    const r = go({ demand: [D(1, "A", 7, "2027-06-10"), D(2, "A", 2, "2027-06-11")], params, bom });
    const [a] = of(r, "A");
    assert.deepEqual([a.quantity, sum(a.pegging.map((p) => p.quantity))], [10, 9]);
    for (const item of ["B", "C", "D"]) {
      const [o] = of(r, item);
      assert.equal(sum(o.pegging.map((p) => p.quantity)), o.quantity, `${item}: the roots add up to the net requirement`);
      assert.deepEqual(o.pegging.map((p) => p.demandId).sort(), [1, 2], item);
    }
    const d = of(r, "D")[0];
    assert.deepEqual(d.pegging.map((p) => [p.demandId, p.quantity]), [[1, 7 / 9 * 60], [2, 2 / 9 * 60]].map(([id, q]) => [id, Math.round(q * 1e4) / 1e4]));
  });

  test("forecast lines are roots with their own kind", () => {
    const r = go({ demand: [D(-1, "A", 30, "2027-06-07", { forecastId: 5, kind: "FORECAST", number: "Forecast 2027-06-07" })], params: { A: P() } });
    assert.deepEqual(of(r, "A")[0].pegging, [{ demandId: null, forecastId: 5, number: "Forecast 2027-06-07", quantity: 30, kind: "FORECAST" }]);
  });

  test("a line flagged plan:false takes its share of supply but is not planned, and asks for no components", () => {
    const params = { A: MK(), B: P() };
    const bom = { A: [{ child: "B", quantity: 1 }] };
    const r = go({ demand: [D(1, "A", 10, "2027-05-20", { plan: false }), D(2, "A", 10, "2027-05-21")], params, bom, supply: { A: { stock: 10, workOrders: [], purchase: [] } } });
    assert.deepEqual(r.orders.map((o) => [o.item, o.quantity, o.pegging.map((p) => p.demandId)]), [["A", 10, [2]], ["B", 10, [2]]], "the earlier line (not planned) took the stock; only the later one is short");
  });

  test("a firm make order is supply for its item and still asks for its components", () => {
    const params = { A: MK(), B: MK(), C: P() };
    const bom = { A: [{ child: "B", quantity: 2 }], B: [{ child: "C", quantity: 3 }] };
    const firm = [{ key: "PL-9", item: "B", quantity: 20, start_date: "2027-04-25", priority: 3, roots: [{ demandId: 1, forecastId: null, number: "DM-1", quantity: 20, kind: "DEMAND" }], plan: true }];
    const r = go({ demand: [D(1, "A", 10, "2027-05-20")], params, bom, firm, supply: { B: { stock: 0, workOrders: [{ ref: "PL-9", quantity: 20, date: "2027-04-25", risks: [] }], purchase: [] } } });
    assert.equal(of(r, "B").length, 0, "the firm order covers B");
    const [c] = of(r, "C");
    assert.deepEqual([c.quantity, c.level, c.parents, c.due_date], [60, 2, ["#PL-9"], "2027-04-25"]);
    assert.deepEqual(c.pegging.map((p) => [p.demandId, p.quantity]), [[1, 60]]);
  });

  test("demand on a phantom with no bill of materials, or on phantoms that loop, is warned and not lost silently", () => {
    const params = { A: MK({ phantom: true }), B: MK({ phantom: true }) };
    const none = go({ demand: [D(1, "A", 5, "2027-05-20")], params });
    assert.ok(none.warnings.some((w) => /phantom assembly A has no bill of materials/.test(w)), JSON.stringify(none.warnings));
    const loop = go({ demand: [D(1, "A", 5, "2027-05-20")], params, bom: { A: [{ child: "B", quantity: 1 }], B: [{ child: "A", quantity: 1 }] } });
    assert.ok(loop.warnings.some((w) => /loop/.test(w)), JSON.stringify(loop.warnings));
  });

  test("a component with an effectivity window is asked for only by orders that start inside it; windows of old and new lines choose between them", () => {
    const params = { A: MK({ lead_time_days: 2 }), C: P(), D: P() };
    const bom = { A: [{ child: "C", quantity: 1, from: null, to: "2027-05-31" }, { child: "D", quantity: 1, from: "2027-06-01", to: null }] };
    const early = go({ demand: [D(1, "A", 10, "2027-05-20")], params, bom });
    assert.deepEqual([of(early, "C").length, of(early, "D").length], [1, 0], "an order starting in May needs the old part");
    const late = go({ demand: [D(1, "A", 10, "2027-06-20")], params, bom });
    assert.deepEqual([of(late, "C").length, of(late, "D").length], [0, 1], "an order starting in June needs the new part");
  });

  test("a phantom's parts keep the narrower of its window and their own", () => {
    const params = { A: MK(), P: MK({ phantom: true }), C: P() };
    const bom = { A: [{ child: "P", quantity: 1, from: null, to: "2027-05-31" }], P: [{ child: "C", quantity: 2, from: "2027-05-01", to: null }] };
    assert.equal(of(go({ demand: [D(1, "A", 10, "2027-05-20")], params, bom }), "C")[0].quantity, 20);
    assert.equal(of(go({ demand: [D(1, "A", 10, "2027-04-20")], params, bom }), "C").length, 0, "before the part's own window");
    assert.equal(of(go({ demand: [D(1, "A", 10, "2027-06-20")], params, bom }), "C").length, 0, "after the phantom's window");
  });

  test("empty input, and lines that are not a positive number, give nothing", () => {
    assert.deepEqual(go({}).kpis, { orders: 0, make: 0, buy: 0, late_starts: 0, warnings: 0, unplanned: 0, levels: 0 });
    assert.equal(go({ demand: [D(1, "A", 0, "2027-05-01"), D(2, "A", -2, "2027-05-01"), D(3, "A", NaN, "2027-05-01")] }).orders.length, 0);
  });

  test("a variant line is asked for only by orders of that variant; lines with none are asked for by all; the order keeps its variant apart", () => {
    const params = { A: MK(), C: P(), D: P(), E: P() };
    const bom = { A: [{ child: "C", quantity: 1, variant: "EU" }, { child: "D", quantity: 1, variant: "US" }, { child: "E", quantity: 1 }] };
    const r = go({ demand: [D(1, "A", 10, "2027-05-20", { variant: "EU" }), D(2, "A", 5, "2027-05-20", { variant: "US" }), D(3, "A", 3, "2027-05-20")], params, bom });
    assert.deepEqual(of(r, "A").map((o) => [o.variant, o.quantity]).sort(), [["", 3], ["EU", 10], ["US", 5]]);
    assert.deepEqual([of(r, "C")[0].quantity, of(r, "D")[0].quantity, of(r, "E")[0].quantity], [10, 5, 18], "the generic part is needed by every variant");
    assert.ok(of(r, "A").find((o) => o.variant === "").warnings.includes("variant lines of A are not used: the demand names no variant"));
  });

  test("an order from a configured quote names several variants with +: each of its variant lines is asked for, no other", () => {
    const params = { A: { supply: "MAKE", lead_time_days: 0 }, M55: { supply: "BUY", lead_time_days: 0 }, M110: { supply: "BUY", lead_time_days: 0 }, PACKED: { supply: "BUY", lead_time_days: 0 }, CORE: { supply: "BUY", lead_time_days: 0 } };
    const bom = { A: [{ child: "M55", quantity: 1, variant: "M55" }, { child: "M110", quantity: 1, variant: "M110" }, { child: "PACKED", quantity: 1, variant: "PACKED" }, { child: "CORE", quantity: 1 }] };
    const r = go({ demand: [D(1, "A", 4, "2027-05-20", { variant: "M110+PACKED" })], params, bom });
    assert.deepEqual(["M110", "PACKED", "CORE"].map((c) => of(r, c)[0]?.quantity), [4, 4, 4]);
    assert.equal(of(r, "M55").length, 0, "the motor not chosen is not planned");
  });

  test("a chosen option replaces the line it names: a stainless order plans the stainless casing, not the cast iron one; a plain order keeps cast iron", () => {
    const params = { P: { supply: "MAKE", lead_time_days: 0 }, CI: { supply: "BUY", lead_time_days: 0 }, SS: { supply: "BUY", lead_time_days: 0 } };
    const bom = { P: [{ child: "CI", quantity: 1 }, { child: "SS", quantity: 1, variant: "STAINLESS", replaces: ["CI"] }] };
    const r = go({ demand: [D(1, "P", 3, "2027-05-20", { variant: "M110+STAINLESS" }), D(2, "P", 2, "2027-05-20")], params, bom });
    assert.equal(of(r, "SS").reduce((t, o) => t + o.quantity, 0), 3, "stainless for the stainless order");
    assert.equal(of(r, "CI").reduce((t, o) => t + o.quantity, 0), 2, "cast iron only for the plain order");
  });

  test("a variant is carried down through assemblies whose own bills have no variant lines", () => {
    const params = { TOP: MK(), A: MK(), C: P(), D: P() };
    const bom = { TOP: [{ child: "A", quantity: 1 }], A: [{ child: "C", quantity: 1, variant: "EU" }, { child: "D", quantity: 1, variant: "US" }] };
    const r = go({ demand: [D(1, "TOP", 10, "2027-05-20", { variant: "EU" }), D(2, "TOP", 4, "2027-05-20", { variant: "US" })], params, bom });
    assert.deepEqual(of(r, "TOP").map((o) => [o.variant, o.quantity]).sort(), [["EU", 10], ["US", 4]], "TOP is variant-sensitive because A below it is");
    assert.deepEqual([of(r, "C")[0].quantity, of(r, "D")[0].quantity], [10, 4]);
  });

  test("a firm order of one variant covers only demand of that variant", () => {
    const params = { A: MK(), C: P(), D: P() };
    const bom = { A: [{ child: "C", quantity: 1, variant: "X" }, { child: "D", quantity: 1, variant: "Y" }] };
    const firm = [{ key: "PL-1", item: "A", variant: "X", quantity: 10, start_date: "2027-05-10", priority: 3, roots: [{ demandId: 1, forecastId: null, number: "DM-1", quantity: 10, kind: "DEMAND" }], plan: true }];
    const supply = { A: { stock: 0, workOrders: [{ ref: "PL-1", variant: "X", quantity: 10, date: "2027-05-10", risks: [] }], purchase: [] } };
    const r = go({ demand: [D(1, "A", 10, "2027-05-20", { variant: "Y" }), D(2, "A", 10, "2027-05-20", { variant: "X" })], params, bom, firm, supply }); // Y comes first, and must not take X's firm order
    assert.deepEqual(of(r, "A").map((o) => [o.variant, o.quantity]), [["Y", 10]], "X is covered by its firm order, Y is not");
    assert.deepEqual([of(r, "C")[0].quantity, of(r, "D")[0].quantity], [10, 10], "the firm order still asks for X's part, and Y's order for Y's");
  });

  test("a co-product is supply of its own item: it covers demand for it, the rest is ordered, and it never causes the main item to be made", () => {
    const params = { A: MK(), B: P() };
    const coproducts = { A: [{ item: "B", quantity: 0.5 }] };
    const covered = go({ demand: [D(1, "A", 10, "2027-05-20"), D(2, "B", 3, "2027-05-25")], params, coproducts });
    assert.equal(of(covered, "B").length, 0, "10 of A yield 5 of B, which covers 3");
    const more = go({ demand: [D(1, "A", 10, "2027-05-20"), D(2, "B", 8, "2027-05-25")], params, coproducts });
    assert.equal(of(more, "B")[0].quantity, 3, "only the part the co-product does not cover is ordered");
    const alone = go({ demand: [D(2, "B", 8, "2027-05-25")], params, coproducts });
    assert.deepEqual([of(alone, "A").length, of(alone, "B")[0].quantity], [0, 8], "a need for B does not make A");
    assert.ok(of(more, "B")[0].level > of(more, "A")[0].level, "B is planned after A, whose orders are what yield it");
  });

  test("a co-product that arrives after the demand is due covers it at risk, and a loop of co-products ends", () => {
    const params = { A: MK({ lead_time_days: 0 }), B: P() };
    const late = go({ demand: [D(1, "A", 10, "2027-06-20"), D(2, "B", 3, "2027-05-25")], params, coproducts: { A: [{ item: "B", quantity: 1 }] } });
    assert.equal(of(late, "B").length, 0, "covered, though late: the line is at risk, not short");
    const loop = go({ demand: [D(1, "A", 5, "2027-05-20")], params: { A: MK(), B: MK() }, coproducts: { A: [{ item: "B", quantity: 1 }], B: [{ item: "A", quantity: 1 }] } });
    assert.ok(loop.warnings.some((w) => /loop/.test(w)), JSON.stringify(loop.warnings));
  });

  test("effectivity dates are read in the formats the product data accepts", () => {
    assert.deepEqual(effectivityWindow('{"start":"2027-06-01","end":"2027-12-31T10:00:00Z"}'), { from: "2027-06-01", to: "2027-12-31" });
    assert.deepEqual(effectivityWindow('{"valid_from":"June 1, 2027 00:00:00 UTC"}'), { from: "2027-06-01", to: null });
    assert.deepEqual(effectivityWindow("not json"), { from: null, to: null });
  });
});
