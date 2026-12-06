// The coverage engine: pure functions, no database. Demand lines are served from stock, then work orders, then purchase orders, each supply line used once.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { coverage } from "../services/advanced-planning/coverage.js";

const TODAY = "2027-03-15";
let id = 0;
const line = (item, quantity, due, extra = {}) => ({ id: ++id, number: `DM-${String(id).padStart(6, "0")}`, item, quantity, due_date: due, priority: 3, ...extra });
const wo = (ref, quantity, date, risks = []) => ({ ref, quantity, date, risks });
const po = (ref, quantity, date, risks = []) => ({ uid: `${ref}:1`, ref, quantity, date, risks });
const prob = (demand, supply) => ({ today: TODAY, demand, supply });
const by = (r) => Object.fromEntries(r.lines.map((l) => [l.number, l]));

describe("Advanced Planning: coverage engine", () => {
  test("stock covers a line fully, partly and not at all", () => {
    const a = line("X", 10, "2027-03-20"); const b = line("X", 10, "2027-03-25"); const c = line("X", 10, "2027-03-30");
    const r = coverage(prob([a, b, c], { X: { stock: 25, workOrders: [], purchase: [] } }));
    const l = by(r);
    assert.deepEqual([l[a.number].status, l[a.number].covered_quantity, l[a.number].shortfall], ["COVERED", 10, 0]);
    assert.deepEqual([l[b.number].status, l[b.number].covered_quantity], ["COVERED", 10]);
    assert.deepEqual([l[c.number].status, l[c.number].covered_quantity, l[c.number].shortfall], ["SHORT", 5, 5]);
    assert.deepEqual(l[a.number].covered, [{ source: "STOCK", ref: null, quantity: 10, date: null, risks: [] }]);
  });

  test("allocation is by due date, then priority, then number: two lines compete for one lot", () => {
    const late = line("X", 8, "2027-03-22"); const early = line("X", 8, "2027-03-20", { priority: 5 });
    let l = by(coverage(prob([late, early], { X: { stock: 10, workOrders: [], purchase: [] } })));
    assert.deepEqual([l[early.number].status, l[late.number].status, l[late.number].covered_quantity], ["COVERED", "SHORT", 2]);
    const urgent = line("Y", 8, "2027-03-20", { priority: 1 }); const normal = line("Y", 8, "2027-03-20", { priority: 3 });
    l = by(coverage(prob([normal, urgent], { Y: { stock: 8, workOrders: [], purchase: [] } })));
    assert.deepEqual([l[urgent.number].status, l[normal.number].status], ["COVERED", "SHORT"], "same date: the lower priority number first");
  });

  test("work orders then purchase orders cover the rest, and each supply line is used once", () => {
    const a = line("X", 10, "2027-03-30"); const b = line("X", 4, "2027-04-10");
    const r = coverage(prob([a, b], { X: { stock: 4, workOrders: [wo("WO-000001", 4, "2027-03-25")], purchase: [po("PO-000001", 7, "2027-03-28")] } }));
    const l = by(r);
    assert.deepEqual(l[a.number].covered.map((c) => [c.source, c.ref, c.quantity]), [["STOCK", null, 4], ["WORK_ORDER", "WO-000001", 4], ["PURCHASE_ORDER", "PO-000001", 2]]);
    assert.deepEqual([l[a.number].status, l[a.number].available_by], ["COVERED", "2027-03-28"]);
    assert.deepEqual(l[b.number].covered.map((c) => [c.ref, c.quantity]), [["PO-000001", 4]], "the 5 left on the purchase order go to the next line");
    assert.equal(l[b.number].status, "COVERED");
  });

  test("a line is AT_RISK when covered late, by undated supply or by supply with a risk, and SHORT otherwise, each with its reason", () => {
    const late = line("L", 5, "2027-03-30"); const undated = line("U", 5, "2027-03-30"); const risky = line("R", 5, "2027-03-30"); const short = line("S", 5, "2027-03-30");
    const l = by(coverage(prob([late, undated, risky, short], {
      L: { stock: 0, workOrders: [], purchase: [po("PO-1", 5, "2027-04-02")] },
      U: { stock: 0, workOrders: [wo("WO-2", 5, null)], purchase: [] },
      R: { stock: 0, workOrders: [], purchase: [po("PO-3", 5, "2027-03-20", ["unconfirmed", "vendor on hold"])] },
      S: { stock: 2, workOrders: [], purchase: [po("PO-4", 1, "2027-03-20")] },
    })));
    assert.equal(l[late.number].status, "AT_RISK");
    assert.ok(l[late.number].reasons.includes("PO-1 arrives 2027-04-02, after the due date 2027-03-30"));
    assert.equal(l[undated.number].status, "AT_RISK");
    assert.ok(l[undated.number].reasons.includes("WO-2 has no date"));
    assert.equal(l[undated.number].available_by, null);
    assert.equal(l[risky.number].status, "AT_RISK");
    assert.deepEqual(l[risky.number].reasons, ["PO-3: unconfirmed", "PO-3: vendor on hold"]);
    assert.equal(l[short.number].status, "SHORT");
    assert.deepEqual([l[short.number].covered_quantity, l[short.number].shortfall], [3, 2]);
    assert.ok(l[short.number].reasons.includes("short by 2"));
  });

  test("an item with no supply at all is SHORT with the reason, and the item's notes are carried", () => {
    const a = line("N", 5, "2027-03-30"); const b = line("Z", 5, "2027-03-30");
    const l = by(coverage(prob([a, b], { Z: { stock: 0, workOrders: [], purchase: [], notes: ["no planning parameters"] } })));
    assert.deepEqual([l[a.number].status, l[a.number].reasons], ["SHORT", ["nothing in stock or on order"]]);
    assert.deepEqual(l[b.number].reasons, ["nothing in stock or on order", "no planning parameters"]);
  });

  test("a line due in the past with enough stock is COVERED, and a line covered by stock alone is available today", () => {
    const a = line("X", 5, "2027-03-01");
    const l = by(coverage(prob([a], { X: { stock: 9, workOrders: [], purchase: [] } })));
    assert.deepEqual([l[a.number].status, l[a.number].available_by], ["COVERED", TODAY]);
  });

  test("kpis count the statuses and the output is the same for the same input", () => {
    const a = line("X", 5, "2027-03-30"); const b = line("X", 50, "2027-03-31"); const c = line("Y", 1, "2027-03-30");
    const p = prob([a, b, c], { X: { stock: 10, workOrders: [], purchase: [] }, Y: { stock: 0, workOrders: [], purchase: [po("PO-9", 1, "2027-05-01")] } });
    const r = coverage(p);
    assert.deepEqual(r.kpis, { lines: 3, covered: 1, at_risk: 1, short: 1 });
    assert.equal(JSON.stringify(coverage(p)), JSON.stringify(r));
  });
});
