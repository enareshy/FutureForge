import { describe, expect, it } from "vitest";
import { exponent, formatMoney, toMajor, toMinor } from "./currency.js";

describe("currency decimals", () => {
  it("knows the decimals of a currency", () => {
    expect(["INR", "USD", "JPY", "KWD", "xyz"].map(exponent)).toEqual([2, 2, 0, 3, 2]);
  });
  it("turns typed amounts into minor units and back", () => {
    expect([toMinor(12.5, "INR"), toMinor(300, "JPY"), toMinor(1.234, "KWD")]).toEqual([1250, 300, 1234]);
    expect([toMajor(1250, "INR"), toMajor(300, "JPY"), toMajor(1234, "KWD")]).toEqual([12.5, 300, 1.234]);
  });
  it("shows money with the currency's own decimals", () => {
    expect(formatMoney(125000, "INR")).toMatch(/1,?250\.00 INR$/);
    expect(formatMoney(300, "JPY")).toMatch(/^300 JPY$/);
    expect(formatMoney(1234, "KWD")).toMatch(/1\.234 KWD$/);
    expect(formatMoney(0, "")).toMatch(/^0\.00$/);
  });
});
