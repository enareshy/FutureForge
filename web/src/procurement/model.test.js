import { describe, expect, it } from "vitest";
import { buildBidBody, buildEventBody, buildRecommendBody, buildTechnicalBody, buildVendorBody, listQuery, money, parseLines, stepsOf, unreviewed } from "./model.js";

const lines = [{ item_number: "BEARING" }, { item_number: "SHAFT" }];

describe("procurement model", () => {
  it("says what each state allows", () => {
    expect(stepsOf("DRAFT")).toMatchObject({ edit: true, issue: true, bid: false, cancel: true });
    expect(stepsOf("RFP_ISSUED")).toMatchObject({ bid: true, close: true, issue: false });
    expect(stepsOf("UNDER_REVIEW")).toMatchObject({ review: true, recommend: true, decide: false });
    expect(stepsOf("RECOMMENDED")).toMatchObject({ decide: true, recommend: false });
    expect(stepsOf("APPROVED")).toMatchObject({ award: true, cancel: true });
    expect(stepsOf("AWARDED")).toMatchObject({ award: false, cancel: false });
    expect(stepsOf("CANCELLED").cancel).toBe(false);
  });
  it("reads lines typed as item=value", () => {
    expect(parseLines("BEARING=200\n\n SHAFT : 50 ")).toEqual([{ item: "BEARING", quantity: 200 }, { item: "SHAFT", quantity: 50 }]);
    expect(parseLines("A=1.5", "unit_price")).toEqual([{ item: "A", unit_price: 1.5 }]);
  });
  it("checks a sourcing event", () => {
    expect(buildEventBody({}).errors).toEqual(["Give the sourcing event a title.", "List what is to be bought, one item per line, like BEARING-6204=200."]);
    expect(buildEventBody({ title: "x", lines: "A=0" }).errors).toEqual(["Each line needs an item and a quantity above 0, like BEARING-6204=200."]);
    expect(buildEventBody({ title: " Parts ", scope: " s ", lines: "A=2", work_order: " WO-1 " }).body).toEqual({ title: "Parts", scope: "s", lines: [{ item: "A", quantity: 2 }], work_order: "WO-1" });
  });
  it("checks a vendor", () => {
    expect(buildVendorBody({}).errors).toHaveLength(2);
    expect(buildVendorBody({ code: " V1 ", name: " Acme " }).body).toEqual({ code: "V1", name: "Acme", contact: "" });
  });
  it("needs a price for every item of the event", () => {
    expect(buildBidBody({ prices: "BEARING=9" }, lines).errors).toEqual(["Choose the vendor that bid.", "Price every item: missing SHAFT."]);
    expect(buildBidBody({ vendor: "V1", prices: "BEARING=x\nSHAFT=3" }, lines).errors).toEqual(["Each price needs an item and a number from 0, like BEARING-6204=9.5."]);
    expect(buildBidBody({ vendor: "V1", prices: "bearing=9\nSHAFT=3", currency: "usd", lead_time_days: "14" }, lines).body).toEqual({ vendor: "V1", currency: "USD", lead_time_days: 14, notes: "", lines: [{ item: "bearing", unit_price: 9 }, { item: "SHAFT", unit_price: 3 }] });
  });
  it("checks a technical review", () => {
    expect(buildTechnicalBody("V1", {}).errors).toEqual(["Say whether the bid is technically acceptable."]);
    expect(buildTechnicalBody("V1", { acceptable: false, note: "" }).errors).toEqual(["Say why the bid is not technically acceptable."]);
    expect(buildTechnicalBody("V1", { acceptable: true, score: "150" }).errors).toEqual(["The score is from 0 to 100."]);
    expect(buildTechnicalBody("V1", { acceptable: true, score: "88", note: " ok " }).body).toEqual({ vendor: "V1", acceptable: true, score: 88, note: "ok" });
  });
  it("needs a vendor and a letter to recommend", () => {
    expect(buildRecommendBody({}).errors).toEqual(["Choose the vendor you recommend.", "Write the letter of recommendation."]);
    expect(buildRecommendBody({ vendor: "V1", recommendation: " Best " }).body).toEqual({ vendor: "V1", recommendation: "Best" });
  });
  it("lists the bids that still need a review", () => {
    const bids = [
      { vendor: { code: "A" }, technical: { acceptable: true }, commercial: { reviewed: true } },
      { vendor: { code: "B" }, technical: { acceptable: null }, commercial: { reviewed: true } },
      { vendor: { code: "C" }, technical: { acceptable: false }, commercial: { reviewed: false } },
    ];
    expect(unreviewed(bids)).toEqual(["B", "C"]);
    expect(unreviewed(undefined)).toEqual([]);
  });
  it("writes money and the list query", () => {
    expect(money(3300, "INR")).toMatch(/3,?300 INR/);
    expect(listQuery({ status: "DRAFT", q: " bear " })).toBe("?status=DRAFT&q=bear");
    expect(listQuery()).toBe("");
  });
});
