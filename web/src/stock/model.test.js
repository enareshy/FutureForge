import { describe, expect, it } from "vitest";
import { REQUEST_ACTIONS, buildIssueBody, buildRequestBody, buildStockBody, parseRequestLines, stockQuery } from "./model.js";

describe("parseRequestLines", () => {
  it("reads ITEM=QUANTITY per line", () => {
    expect(parseRequestLines("NUT-M8=12\nBOLT: 5\n\n")).toEqual([{ item: "NUT-M8", quantity: 12 }, { item: "BOLT", quantity: 5 }]);
    expect(parseRequestLines("")).toEqual([]);
  });
});

describe("buildRequestBody", () => {
  it("needs a work order and good lines", () => {
    expect(buildRequestBody({ work_order: "", lines: "NUT=1" }).errors[0]).toMatch(/work order/);
    expect(buildRequestBody({ work_order: "WO-1", lines: "" }).errors[0]).toMatch(/one item per line/);
    expect(buildRequestBody({ work_order: "WO-1", lines: "NUT=0" }).errors[0]).toMatch(/above 0/);
    expect(buildRequestBody({ work_order: " WO-1 ", purpose: " First five ", lines: "NUT=12" }).body).toEqual({ work_order: "WO-1", purpose: "First five", lines: [{ item: "NUT", quantity: 12 }] });
  });
});

describe("buildStockBody", () => {
  it("builds a receipt", () => {
    expect(buildStockBody({ item: "NUT", location: "STORES", quantity: "40", lot_number: "L1" }).body).toEqual({ item: "NUT", location: "STORES", quantity: 40, lot_number: "L1" });
    expect(buildStockBody({ item: "", location: "S", quantity: 1 }).errors[0]).toMatch(/item/);
    expect(buildStockBody({ item: "N", location: "", quantity: 1 }).errors[0]).toMatch(/location/);
    expect(buildStockBody({ item: "N", location: "S", quantity: "-3" }).errors[0]).toMatch(/above 0/);
  });
  it("lets a correction take stock out, with a reason", () => {
    expect(buildStockBody({ item: "N", location: "S", quantity: "-5" }, { signed: true }).errors[0]).toMatch(/why/);
    expect(buildStockBody({ item: "N", location: "S", quantity: "-5", reason: "Cycle count" }, { signed: true }).body.quantity).toBe(-5);
    expect(buildStockBody({ item: "N", location: "S", quantity: "0", reason: "count" }, { signed: true }).errors[0]).toMatch(/other than 0/);
  });
});

describe("buildIssueBody", () => {
  it("skips empty lines and needs a location for the rest", () => {
    const rows = [{ item: "NUT", quantity: "6", location: "STORES", lot_number: "L1" }, { item: "BOLT", quantity: "", location: "" }];
    expect(buildIssueBody(rows).body).toEqual({ lines: [{ item: "NUT", location: "STORES", quantity: 6, lot_number: "L1" }] });
    expect(buildIssueBody([{ item: "NUT", quantity: "6", location: "" }]).errors[0]).toMatch(/where NUT comes from/);
    expect(buildIssueBody([{ item: "NUT", quantity: "", location: "S" }]).errors[0]).toMatch(/at least one line/);
  });
});

describe("misc", () => {
  it("builds the stock query and knows what each request state allows", () => {
    expect(stockQuery({})).toBe("");
    expect(stockQuery({ item: " NUT ", location: "S" })).toBe("?item=NUT&location=S");
    expect(REQUEST_ACTIONS.SUBMITTED).toEqual(["approve", "reject", "cancel"]);
    expect(REQUEST_ACTIONS.FULFILLED).toEqual([]);
  });
});
