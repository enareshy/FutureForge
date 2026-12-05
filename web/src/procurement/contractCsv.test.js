import { describe, expect, it } from "vitest";
import { parseContractLines } from "./contractCsv.js";

describe("parseContractLines", () => {
  it("reads item, price, limits and breaks, and skips a header and blank lines", () => {
    const { rows, problems } = parseContractLines("Item, price\n\nPS-A, 10, 5, 1000, 100:9;500:8\nPS-B, 2.5\n");
    expect(problems).toEqual([]);
    expect(rows).toEqual([
      { item: "PS-A", unit_price: 10, min_quantity: 5, max_quantity: 1000, breaks: [{ from_quantity: 100, unit_price: 9 }, { from_quantity: 500, unit_price: 8 }] },
      { item: "PS-B", unit_price: 2.5 },
    ]);
  });

  it("lists every problem with its row", () => {
    const { rows, problems } = parseContractLines("PS-A\n, 4\nPS-C, 3, , , 100-9");
    expect(rows).toEqual([]);
    expect(problems).toEqual(["Row 1: PS-A needs a unit price", "Row 2: the item is missing", 'Row 3: the break "100-9" must look like 100:9']);
  });
});
