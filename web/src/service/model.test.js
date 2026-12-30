import { describe, expect, it } from "vitest";
import { allowed, buildActionBody, buildPlanBody, buildRequestBody, listQuery, partText, reportRows, subjectText } from "./model.js";

describe("service model", () => {
  it("builds the list query", () => {
    expect(listQuery()).toBe("");
    expect(listQuery({ status: "OPEN,PLANNED", q: " pump ", mine: true })).toBe("?status=OPEN%2CPLANNED&q=pump&assigned=me");
  });
  it("allows by state", () => {
    expect(allowed("OPEN")).toMatchObject({ plan: true, start: true, record: false, complete: false, cancel: true });
    expect(allowed("IN_SERVICE")).toMatchObject({ plan: false, start: false, record: true, complete: true, cancel: true });
    expect(allowed("COMPLETED")).toEqual({ plan: false, start: false, record: false, complete: false, cancel: false });
  });
  it("checks a request before it is sent", () => {
    expect(buildRequestBody({ item: "PUMP" }).errors).toEqual(["Give the unit: its item and serial number.", "Give the request a title."]);
    expect(buildRequestBody({ item: " PUMP ", serial_number: "P-1 ", title: " Leak ", priority: "2" }).body).toEqual({ item: "PUMP", serial_number: "P-1", title: "Leak", description: "", customer_ref: "", priority: 2 });
  });
  it("checks a request for a machine, and names what a request is for", () => {
    expect(buildRequestBody({ for: "machine", title: "Fan" }).errors).toEqual(["Choose the machine."]);
    expect(buildRequestBody({ for: "machine", machine: "PAINT-1", item: "PUMP", serial_number: "P-1", title: "Fan" }).body).toEqual({ machine: "PAINT-1", title: "Fan", description: "", customer_ref: "", priority: 3 });
    expect(subjectText({ machine: { code: "PAINT-1", name: "Paint booth" }, serial: null })).toBe("PAINT-1 Paint booth");
    expect(subjectText({ serial: { item_number: "PUMP", serial_number: "P-1" } })).toBe("PUMP serial P-1");
    expect(reportRows({ requests: 1, by_status: {}, work_minutes: 0, actions: 0, machines: [{ code: "PAINT-1", requests: 2 }] }).at(-1)).toEqual(["Machines maintained", "PAINT-1 (2)"]);
  });
  it("builds a replacement with both parts, as lot or serial", () => {
    const form = { kind: "REPLACE", removed_item: "SEAL", removed_type: "lot", removed_number: "S-1", installed_item: "SPARE", installed_type: "serial", installed_number: "SP-9", quantity: "2", minutes: "25", find_ref: "10", note: "kit" };
    expect(buildActionBody(form).body).toEqual({ kind: "REPLACE", quantity: 2, minutes: 25, note: "kit", find_ref: "10", removed_item: "SEAL", removed_lot: "S-1", installed_item: "SPARE", installed_serial: "SP-9" });
  });
  it("asks for what each kind needs", () => {
    expect(buildActionBody({ kind: "REPLACE", removed_number: "X", removed_item: "A" }).errors).toEqual(["Say which part was put in (its item and lot or serial number)."]);
    expect(buildActionBody({ kind: "REMOVE" }).errors).toEqual(["Say which part was taken off (its item and lot or serial number)."]);
    expect(buildActionBody({ kind: "REPAIR", note: "a" }).errors).toEqual(["Say what you found or did."]);
    expect(buildActionBody({ kind: "INSPECT", note: "all good", quantity: "0" }).errors).toEqual(["Quantity must be above 0."]);
    expect(buildActionBody({ kind: "ADD", installed_number: "L1", installed_type: "lot" }).errors).toEqual(["Give the item of the part put in."]);
  });
  it("uses the main item when a part has none of its own", () => {
    expect(buildActionBody({ kind: "ADD", item: "SPARE", installed_type: "lot", installed_number: "L1", quantity: "", minutes: "" }).body).toMatchObject({ installed_item: "SPARE", installed_lot: "L1", quantity: 1, minutes: 0 });
  });
  it("builds a plan", () => {
    expect(buildPlanBody({}).errors).toEqual(["Choose when the work is planned."]);
    expect(buildPlanBody({ planned_start: "2031-03-15T09:00", plan_note: " kit " }).body.plan_note).toBe("kit");
  });
  it("writes parts and the report in words", () => {
    expect(partText({ item_number: "SEAL", lot_number: "S-1" }, 2)).toBe("SEAL lot S-1 (x2)");
    expect(partText({ item_number: "P", serial_number: "P-1" }, 1)).toBe("P serial P-1");
    expect(partText(null)).toBe("");
    expect(reportRows({ requests: 3, by_status: { COMPLETED: 2 }, average_wait_minutes: null, average_service_minutes: 40, work_minutes: 55, actions: 4 })[3]).toEqual(["Average wait before work starts", "–"]);
    expect(reportRows(null)).toEqual([]);
  });
});
