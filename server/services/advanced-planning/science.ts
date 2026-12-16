// The textbook formulas behind the suggested planning values (D4). Pure functions: numbers in, numbers out, nothing read from a database.
// A suggestion is shown beside the value a person typed and is only used when they tap it; the inputs (ordering cost, holding cost,
// service level) are the customer's settings, never fixed here.

const finite = (x: number) => Number.isFinite(x);

/**
 * Economic order quantity: the order size that makes ordering cost plus holding cost lowest, sqrt(2 * D * S / H).
 * @param annualDemand D, units a year; @param orderCost S, cost of placing one order; @param holdingCostPerUnit H, cost of holding one unit for a year
 * @returns the quantity, or null when the inputs cannot give one (no demand, no holding cost)
 */
export function economicOrderQuantity(annualDemand: number, orderCost: number, holdingCostPerUnit: number): number | null {
  if (![annualDemand, orderCost, holdingCostPerUnit].every(finite)) return null;
  if (annualDemand <= 0 || orderCost < 0 || holdingCostPerUnit <= 0) return null;
  return Math.sqrt((2 * annualDemand * orderCost) / holdingCostPerUnit);
}

/** The z value of a service level (the share of cycles without a stock-out, 0 to 1): the inverse of the standard normal distribution (Acklam's approximation, error below 1.2e-9). */
export function zScore(serviceLevel: number): number | null {
  if (!finite(serviceLevel) || serviceLevel <= 0 || serviceLevel >= 1) return null;
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const low = 0.02425;
  if (serviceLevel < low) {
    const q = Math.sqrt(-2 * Math.log(serviceLevel));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (serviceLevel > 1 - low) {
    const q = Math.sqrt(-2 * Math.log(1 - serviceLevel));
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  const q = serviceLevel - 0.5;
  const r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/**
 * Safety stock for demand that varies: z * sigma * sqrt(L), with sigma the standard deviation of the demand per period and L the lead time in the same periods.
 * @param serviceLevel 0 to 1 (0.95 for 95 percent)
 */
export function safetyStock(serviceLevel: number, demandStdDev: number, leadTimePeriods: number): number | null {
  const z = zScore(serviceLevel);
  if (z === null || !finite(demandStdDev) || !finite(leadTimePeriods) || demandStdDev < 0 || leadTimePeriods < 0) return null;
  return Math.max(0, z * demandStdDev * Math.sqrt(leadTimePeriods));
}

/** Reorder point: the demand during the lead time plus the safety stock. */
export function reorderPoint(demandPerPeriod: number, leadTimePeriods: number, safety: number): number | null {
  if (![demandPerPeriod, leadTimePeriods, safety].every(finite) || demandPerPeriod < 0 || leadTimePeriods < 0 || safety < 0) return null;
  return demandPerPeriod * leadTimePeriods + safety;
}

/** Mean and sample standard deviation (n - 1) of a series; both 0 for fewer than two values. */
export function meanAndDeviation(values: number[]): { mean: number; deviation: number } {
  const n = values.length;
  if (!n) return { mean: 0, deviation: 0 };
  const mean = values.reduce((t, v) => t + v, 0) / n;
  if (n < 2) return { mean, deviation: 0 };
  return { mean, deviation: Math.sqrt(values.reduce((t, v) => t + (v - mean) ** 2, 0) / (n - 1)) };
}

export type AbcClass = "A" | "B" | "C";

/**
 * ABC classification by yearly usage value: items are ranked from the highest value; those that together make up the first `aShare` of the total are A, those up to
 * `bShare` are B, the rest C. An item with no value is C. Shares are fractions (0.8 and 0.95).
 */
export function abcClassify(items: Array<{ id: string; value: number }>, aShare = 0.8, bShare = 0.95): Map<string, AbcClass> {
  const out = new Map<string, AbcClass>();
  const ranked = items.filter((i) => finite(i.value) && i.value > 0).sort((x, y) => y.value - x.value || x.id.localeCompare(y.id));
  const total = ranked.reduce((t, i) => t + i.value, 0);
  let before = 0;
  for (const i of ranked) {
    // an item belongs to A when the value ranked above it is still below the A share (so the item that crosses the line is still A)
    out.set(i.id, before < aShare * total - 1e-9 ? "A" : before < bShare * total - 1e-9 ? "B" : "C");
    before += i.value;
  }
  for (const i of items) if (!out.has(i.id)) out.set(i.id, "C");
  return out;
}
