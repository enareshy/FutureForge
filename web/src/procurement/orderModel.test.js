import { describe, expect, it } from "vitest";
import { EMPTY_ORDER_LINE, fromOrder, money, orderMilestones, orderProblems, ordersToCsv, parsePastedLines, toLines, typedSubtotal } from "./orderModel.js";

describe("order model", () => {
  it("turns typed prices into minor units and leaves out what is empty", () => {
    expect(toLines([{ kind: "ITEM", item: "A-1", description: "", quantity: "3", uom: "", price: "12.5", tax_code: "GST18", due_date: "2999-01-01" }, { kind: "SERVICE", item: "x", description: "Plating", quantity: "1", uom: "EA", price: "", tax_code: "", due_date: "" }]))
      .toEqual([{ kind: "ITEM", item: "A-1", description: "", quantity: 3, uom: "EA", unit_price: 12.5, tax_code: "GST18", due_date: "2999-01-01" }, { kind: "SERVICE", description: "Plating", quantity: 1, uom: "EA", unit_price: 0 }]);
  });

  it("shows the lines of an order again as typed, and a running subtotal", () => {
    const lines = fromOrder({ lines: [{ kind: "ITEM", item_number: "A-1", description: "", quantity: 2, uom: "EA", unit_price_minor: 1999, tax_code: null, schedules: [{ due_date: "2999-02-02" }] }] });
    expect(lines[0]).toMatchObject({ item: "A-1", quantity: "2", price: "19.99", due_date: "2999-02-02" });
    expect(typedSubtotal(lines)).toBe(3998);
    expect(money(3998, "INR")).toBe("39.98 INR");
  });

  it("reads rows pasted from a spreadsheet (tabs) or a CSV, and leaves a single value to the field", () => {
    expect(parsePastedLines("BRG-1\t10\t20.5\t2999-01-10\r\nGEAR-2\t4\n")).toEqual([
      { item: "BRG-1", quantity: "10", price: "20.5", due_date: "2999-01-10" },
      { item: "GEAR-2", quantity: "4", price: "", due_date: "" },
    ]);
    expect(parsePastedLines("BRG-1, 10, 2999-01-10", ["item", "quantity", "due_date"])).toEqual([{ item: "BRG-1", quantity: "10", due_date: "2999-01-10" }]);
    expect(parsePastedLines("BRG-1")).toBeNull();
  });

  it("exports orders as CSV, quoting what needs it", () => {
    const csv = ordersToCsv([{ number: "PO-1", vendor_code: "V1", vendor_name: 'Acme, "Castings"', status_label: "Sent", total_minor: 118000, currency: "INR", next_due: "2999-01-10" }]);
    expect(csv.split("\r\n")).toEqual(["Number,Vendor code,Vendor,Status,Total,Currency,Next delivery", 'PO-1,V1,"Acme, ""Castings""",Sent,1180.00,INR,2999-01-10']);
  });

  it("says what is missing before an order can be saved", () => {
    expect(orderProblems({ vendor: "", lines: [{ ...EMPTY_ORDER_LINE }] })).toEqual(["Choose a vendor.", "Line 1: name the item."]);
    expect(orderProblems({ vendor: "V1", lines: [{ ...EMPTY_ORDER_LINE, kind: "SERVICE", description: "", quantity: "0" }] })).toEqual(["Line 1: describe the service.", "Line 1: the quantity must be more than 0."]);
    expect(orderProblems({ vendor: "V1", lines: [] })).toEqual(["Add at least one line."]);
    expect(orderProblems({ vendor: "V1", lines: [{ ...EMPTY_ORDER_LINE, item: "BRG-1" }] })).toEqual([]);
  });

  it("shows how far an order has come", () => {
    const steps = (o) => orderMilestones(o).map((s) => `${s.label}:${s.state}`);
    expect(steps({ lines: [] })).toEqual(["Created:done", "Approved:current", "Sent:todo", "Acknowledged:todo", "Received:todo", "Closed:todo"]);
    expect(steps({ approved_at: "x", sent_at: "x", lines: [{ quantity: 10, received_quantity: 4 }] })).toEqual(["Created:done", "Approved:done", "Sent:done", "Acknowledged:current", "Received:todo", "Closed:todo"]);
    expect(steps({ approved_at: "x", sent_at: "x", acknowledged_at: "x", lines: [{ quantity: 10, received_quantity: 10 }] })).toEqual(["Created:done", "Approved:done", "Sent:done", "Acknowledged:done", "Received:done", "Closed:current"]);
    expect(steps({ approved_at: "x", sent_at: "x", lines: [{ quantity: 1, received_quantity: 1 }] }), "received without an acknowledgement").toEqual(["Created:done", "Approved:done", "Sent:done", "Acknowledged:current", "Received:done", "Closed:todo"]);
    expect(orderMilestones({ mode: "ERP", lines: [] }).map((s) => s.label), "an order kept in the ERP is sent there, not by us").toEqual(["Created", "Approved", "Sent", "Acknowledged", "Received", "Closed"]);
  });
});
