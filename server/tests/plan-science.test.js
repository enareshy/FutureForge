// D4: the textbook formulas behind the suggested planning values. Pure functions, no database.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { abcClassify, economicOrderQuantity, meanAndDeviation, reorderPoint, safetyStock, zScore } from "../services/advanced-planning/science.ts";

const near = (actual, expected, tolerance = 0.005) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not within ${tolerance} of ${expected}`);

describe("plan science", () => {
  test("economic order quantity: D = 1000 a year, S = 10 an order, H = 0.5 a unit a year gives 200", () => {
    assert.equal(economicOrderQuantity(1000, 10, 0.5), 200);
    near(economicOrderQuantity(12000, 25, 2) ?? 0, 547.72, 0.01); // sqrt(2 * 12000 * 25 / 2)
  });

  test("economic order quantity gives nothing when the inputs cannot give one", () => {
    assert.equal(economicOrderQuantity(0, 10, 0.5), null);
    assert.equal(economicOrderQuantity(1000, 10, 0), null);
    assert.equal(economicOrderQuantity(Number.NaN, 10, 0.5), null);
    assert.equal(economicOrderQuantity(1000, -1, 0.5), null);
  });

  test("z of the usual service levels matches the normal table", () => {
    near(zScore(0.9) ?? 0, 1.2816, 0.0005);
    near(zScore(0.95) ?? 0, 1.6449, 0.0005);
    near(zScore(0.975) ?? 0, 1.96, 0.0005);
    near(zScore(0.99) ?? 0, 2.3263, 0.0005);
    near(zScore(0.5) ?? 1, 0, 1e-9);
    near(zScore(0.01) ?? 0, -2.3263, 0.0005); // the low tail
    assert.equal(zScore(1), null);
    assert.equal(zScore(0), null);
  });

  test("safety stock: 95 percent service, demand 20 a day with deviation, 9 days of lead time gives 98.7", () => {
    near(safetyStock(0.95, 20, 9) ?? 0, 98.69, 0.05); // 1.6449 * 20 * sqrt(9)
    assert.equal(safetyStock(0.95, 0, 9), 0);
    assert.equal(safetyStock(1.2, 20, 9), null);
    assert.equal(safetyStock(0.95, -1, 9), null);
  });

  test("reorder point is the demand over the lead time plus the safety stock", () => {
    near(reorderPoint(50, 9, 98.69) ?? 0, 548.69, 0.005);
    assert.equal(reorderPoint(50, 9, -1), null);
  });

  test("mean and sample deviation", () => {
    const r = meanAndDeviation([2, 4, 4, 4, 5, 5, 7, 9]);
    assert.equal(r.mean, 5);
    near(r.deviation, 2.138, 0.001); // sample (n - 1) deviation
    assert.deepEqual(meanAndDeviation([7]), { mean: 7, deviation: 0 });
    assert.deepEqual(meanAndDeviation([]), { mean: 0, deviation: 0 });
  });

  test("ABC: the items making up the first 80 percent are A, up to 95 percent B, the rest C; no value is C", () => {
    const classes = abcClassify([{ id: "e", value: 4 }, { id: "a", value: 50 }, { id: "c", value: 10 }, { id: "b", value: 30 }, { id: "d", value: 6 }, { id: "z", value: 0 }]);
    assert.deepEqual(["a", "b", "c", "d", "e", "z"].map((k) => classes.get(k)), ["A", "A", "B", "B", "C", "C"]);
  });

  test("ABC: one item of all the value is A", () => {
    assert.equal(abcClassify([{ id: "only", value: 10 }]).get("only"), "A");
  });
});
