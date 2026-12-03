import { describe, expect, it } from "vitest";
import { allowed, buildCreateBody, buildLines, listQuery, totalsRows } from "./model.js";

const goods = {
  serials: [{ id: 1, state: "FREE" }, { id: 2, state: "ON_LIST" }, { id: 3, state: "FREE" }],
  lots: [{ id: 9, lot_number: "GR-1", uom: "EA", free: 40 }],
};

describe("dispatch model", () => {
  it("builds the list query", () => {
    expect(listQuery()).toBe("");
    expect(listQuery({ status: "DRAFT,READY", q: " acme ", workOrder: " WO-1 " })).toBe("?status=DRAFT%2CREADY&q=acme&work_order=WO-1");
  });
  it("allows by state", () => {
    expect(allowed("DRAFT")).toMatchObject({ addGoods: true, release: true, dispatch: false, cancel: true });
    expect(allowed("READY")).toMatchObject({ addGoods: false, reopen: true, dispatch: true, cancel: true });
    expect(allowed("DISPATCHED")).toMatchObject({ deliver: true, cancel: false, carrier: true });
    expect(allowed("DELIVERED")).toMatchObject({ deliver: false, cancel: false, carrier: false });
  });
  it("takes ticked units that are free and lots by quantity", () => {
    expect(buildLines(goods, { serials: { 1: true, 2: true }, lots: { 9: "25" } }).lines).toEqual([{ serial_id: 1 }, { lot_id: 9, quantity: 25 }]);
  });
  it("refuses nothing picked, a bad quantity and more than is free", () => {
    expect(buildLines(goods, {}).errors).toEqual(["Pick at least one unit or give a quantity of a lot."]);
    expect(buildLines(goods, { lots: { 9: "0" } }).errors).toEqual(["Quantity of lot GR-1 must be above 0."]);
    expect(buildLines(goods, { lots: { 9: "41" } }).errors).toEqual(["Lot GR-1 has only 40 EA not yet on a list."]);
  });
  it("builds the body without empty fields", () => {
    expect(buildCreateBody({ customer: " Acme ", ship_to: "", planned_date: "2027-01-05" }, [{ serial_id: 1 }])).toEqual({ lines: [{ serial_id: 1 }], customer: "Acme", planned_date: "2027-01-05" });
  });
  it("lists the order totals", () => {
    expect(totalsRows({ ordered: 5, made: 5, on_open_lists: 4, dispatched: 0, free: 1, still_to_make: 0 })[4]).toEqual(["Free to list", 1]);
    expect(totalsRows(null)).toEqual([]);
  });
});
