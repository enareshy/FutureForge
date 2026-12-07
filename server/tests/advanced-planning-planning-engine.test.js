// The planning engine (pure): shortfalls in, planned orders with pegging out.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { plan } from "../services/advanced-planning/planning.js";

const TODAY = "2027-03-01";
const line = (demandId, item, shortfall, due_date, priority = 3) => ({ demandId, number: `DM-${demandId}`, item, shortfall, due_date, priority });
const run = (lines, params = {}, extra = {}) => plan({ today: TODAY, bucket: "week", lines, params, ...extra });
const P = (over = {}) => ({ supply: "BUY", lead_time_days: 0, min_lot: 0, lot_multiple: 0, safety_stock: 0, yield_percent: 100, make_plan_code: "", vendor: "V1", on_hand: 0, ...over });

describe("Advanced Planning: planning engine", () => {
  test("a short line with no parameters becomes a buy order for the shortfall, with a warning", () => {
    const r = run([line(1, "A", 30, "2027-04-05")]);
    assert.equal(r.orders.length, 1);
    const o = r.orders[0];
    assert.deepEqual([o.item, o.kind, o.quantity, o.due_date, o.start_date], ["A", "BUY", 30, "2027-04-05", "2027-04-05"]);
    assert.deepEqual(o.pegging, [{ demandId: 1, number: "DM-1", quantity: 30 }]);
    assert.ok(o.warnings.includes("no planning parameters"));
  });

  test("lead time moves the start back, and a start in the past is a warning counted in the kpis", () => {
    const ok = run([line(1, "A", 10, "2027-04-10")], { A: P({ lead_time_days: 5 }) });
    assert.equal(ok.orders[0].start_date, "2027-04-05");
    assert.deepEqual(ok.orders[0].warnings, []);
    const late = run([line(1, "A", 10, "2027-03-03")], { A: P({ lead_time_days: 5 }) });
    assert.equal(late.orders[0].start_date, "2027-02-26");
    assert.ok(late.orders[0].warnings.includes("starts in the past"));
    assert.equal(late.kpis.late_starts, 1);
  });

  test("minimum lot and lot multiple round the quantity up", () => {
    const p = { A: P({ min_lot: 100, lot_multiple: 25 }) };
    assert.equal(run([line(1, "A", 30, "2027-04-05")], p).orders[0].quantity, 100);
    assert.equal(run([line(1, "A", 130, "2027-04-05")], p).orders[0].quantity, 150);
  });

  test("a surplus from rounding covers the next requirement of the same item instead of being ordered again", () => {
    const r = run([line(1, "A", 30, "2027-04-05"), line(2, "A", 50, "2027-05-20")], { A: P({ min_lot: 100 }) });
    assert.equal(r.orders.length, 1);
    assert.equal(r.orders[0].quantity, 100);
    assert.deepEqual(r.orders[0].pegging.map((x) => [x.demandId, x.quantity]), [[1, 30], [2, 50]]);
    const more = run([line(1, "A", 30, "2027-04-05"), line(2, "A", 90, "2027-05-20")], { A: P({ min_lot: 100 }) });
    assert.deepEqual(more.orders.map((o) => o.quantity), [100, 100], "70 of the first lot covers part of the 90, the other 20 needs a second lot of 100");
  });

  test("yield: 40 needed at 80% yield orders 50", () => {
    assert.equal(run([line(1, "A", 40, "2027-04-05")], { A: P({ yield_percent: 80 }) }).orders[0].quantity, 50);
  });

  test("safety stock is added once per item, less the free stock", () => {
    const r = run([line(1, "A", 10, "2027-04-05"), line(2, "A", 10, "2027-06-05")], { A: P({ safety_stock: 20, on_hand: 5 }) });
    assert.deepEqual(r.orders.map((o) => o.quantity), [25, 10]);
  });

  test("a stock-only item is skipped with the reason; a make item without a route and a buy item without a vendor are warned", () => {
    const stock = run([line(1, "A", 10, "2027-04-05")], { A: P({ supply: "STOCK" }) });
    assert.deepEqual([stock.orders.length, stock.skipped], [0, [{ item: "A", reason: "item is stock-only: not planned" }]]);
    const make = run([line(1, "A", 10, "2027-04-05")], { A: P({ supply: "MAKE" }) });
    assert.deepEqual([make.orders[0].kind, make.orders[0].warnings.includes("no make route")], ["MAKE", true]);
    const buy = run([line(1, "A", 10, "2027-04-05")], { A: P({ vendor: "" }) });
    assert.ok(buy.orders[0].warnings.includes("no preferred vendor"));
  });

  test("lines in one bucket merge into one order; lines in different buckets make two; the priority is the most urgent", () => {
    const same = run([line(1, "A", 10, "2027-04-06", 4), line(2, "A", 5, "2027-04-08", 2)], { A: P() });
    assert.deepEqual([same.orders.length, same.orders[0].quantity, same.orders[0].priority, same.orders[0].due_date], [1, 15, 2, "2027-04-06"]);
    const apart = run([line(1, "A", 10, "2027-04-06"), line(2, "A", 5, "2027-04-20")], { A: P() });
    assert.equal(apart.orders.length, 2);
    const day = run([line(1, "A", 10, "2027-04-06"), line(2, "A", 5, "2027-04-07")], { A: P() }, { bucket: "day" });
    assert.equal(day.orders.length, 2);
  });

  test("items are independent and the kpis count the orders", () => {
    const r = run([line(1, "A", 10, "2027-04-06"), line(2, "B", 5, "2027-04-06")], { A: P(), B: P({ supply: "MAKE", make_plan_code: "PP-B" }) });
    assert.deepEqual([r.kpis.orders, r.kpis.make, r.kpis.buy], [2, 1, 1]);
  });

  test("empty input, and lines that are not a positive number, give nothing", () => {
    assert.deepEqual(run([]).kpis, { orders: 0, make: 0, buy: 0, late_starts: 0, warnings: 0 });
    assert.equal(run([line(1, "A", 0, "2027-04-05"), line(2, "A", -3, "2027-04-05"), line(3, "A", NaN, "2027-04-05")]).orders.length, 0);
  });

  test("lines of different variants are planned apart: own orders, own lot surplus, and the safety stock only once", () => {
    const params = { A: P({ min_lot: 100, safety_stock: 20, on_hand: 0 }) };
    const v = (id, q, variant) => ({ ...line(id, "A", q, "2027-04-05"), variant });
    const r = run([v(1, 30, "EU"), v(2, 30, "US"), v(3, 10, "")], params);
    assert.equal(r.orders.length, 3, "one order per variant, though they fall in one bucket");
    assert.deepEqual(r.orders.map((o) => o.variant).sort(), ["", "EU", "US"]);
    assert.ok(r.orders.every((o) => o.quantity === 100), "each rounds up to its own lot: the surplus of one variant is not used for another");
    const noVariants = run([line(1, "A", 30, "2027-04-05"), line(2, "A", 30, "2027-04-05")], params);
    assert.equal(noVariants.orders.length, 1, "without variants the lines still share an order");
    assert.equal(noVariants.orders[0].variant, "");
  });
});
