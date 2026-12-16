import { describe, expect, it } from "vitest";
import { editableValues, fieldText, formCustomers, valuesToSave } from "./formModel.js";

const form = {
  sections: [
    { title: "Order", fields: [{ key: "po_number", label: "PO number", editable: false, value: "PO-1" }, { key: "net_weight", label: "Net weight", type: "number", editable: true, value: 12.5 }] },
    { title: "Packing", fields: [{ key: "pallet_labels", label: "Pallet labels", type: "list", editable: true, value: ["P1", "P2"] }, { key: "note", label: "Note", type: "text", editable: true, value: null }] },
  ],
  available: [{ key: "a", customers: ["Customer A"] }, { key: "b", customers: ["Customer B"] }],
};

describe("customer form helpers", () => {
  it("shows lists one per line and an empty value as nothing", () => {
    expect(fieldText({ value: ["P1", "P2"] })).toBe("P1\nP2");
    expect(fieldText({ value: null })).toBe("");
    expect(fieldText({ value: 12.5 })).toBe("12.5");
  });

  it("offers only the typed fields for editing", () => {
    expect(editableValues(form)).toEqual({ net_weight: "12.5", pallet_labels: "P1\nP2", note: "" });
  });

  it("sends lists as lines, numbers as numbers and an empty field as a clear", () => {
    expect(valuesToSave(form, { net_weight: "412,5", pallet_labels: "PAL-1\n\n PAL-2 ", note: "  " })).toEqual({ net_weight: 412.5, pallet_labels: ["PAL-1", "PAL-2"], note: null });
  });

  it("lists the customer of the record and every customer a form names", () => {
    expect(formCustomers(form, "Customer A")).toEqual(["Customer A", "Customer B"]);
    expect(formCustomers(form, "Other Ltd")).toEqual(["Other Ltd", "Customer A", "Customer B"]);
  });
});
