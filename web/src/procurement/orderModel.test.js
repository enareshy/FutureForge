import { describe, expect, it } from "vitest";
import { fromOrder, money, toLines, typedSubtotal } from "./orderModel.js";

describe("order model", () => {
  it("turns typed prices into minor units and leaves out what is empty", () => {
    expect(toLines([{ kind: "ITEM", item: "A-1", description: "", quantity: "3", uom: "", price: "12.5", tax_code: "GST18", due_date: "2999-01-01" }, { kind: "SERVICE", item: "x", description: "Plating", quantity: "1", uom: "EA", price: "", tax_code: "", due_date: "" }]))
      .toEqual([{ kind: "ITEM", item: "A-1", description: "", quantity: 3, uom: "EA", unit_price_minor: 1250, tax_code: "GST18", due_date: "2999-01-01" }, { kind: "SERVICE", description: "Plating", quantity: 1, uom: "EA", unit_price_minor: 0 }]);
  });

  it("shows the lines of an order again as typed, and a running subtotal", () => {
    const lines = fromOrder({ lines: [{ kind: "ITEM", item_number: "A-1", description: "", quantity: 2, uom: "EA", unit_price_minor: 1999, tax_code: null, schedules: [{ due_date: "2999-02-02" }] }] });
    expect(lines[0]).toMatchObject({ item: "A-1", quantity: "2", price: "19.99", due_date: "2999-02-02" });
    expect(typedSubtotal(lines)).toBe(3998);
    expect(money(3998, "INR")).toBe("39.98 INR");
  });
});
