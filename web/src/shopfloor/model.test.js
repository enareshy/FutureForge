import { describe, expect, it } from "vitest";
import { buildEndBody, buildManualBody, formatMinutes, judge, localToIso, materialItems, parseLots, parseSerials, pauseNeedsReason, runMinutes, stateOf, unmeasured } from "./model.js";

const item = (over = {}) => ({
  balance: { available: 10 },
  characteristics: [],
  produces: null,
  activity_kind: null,
  raw_material: [],
  ...over,
});

describe("formatMinutes", () => {
  it("shows hours and minutes", () => {
    expect(formatMinutes(0)).toBe("0h 00m");
    expect(formatMinutes(125)).toBe("2h 05m");
    expect(formatMinutes(59.6)).toBe("1h 00m");
    expect(formatMinutes(undefined)).toBe("0h 00m");
    expect(formatMinutes(-5)).toBe("0h 00m");
  });
});

describe("runMinutes", () => {
  const started = "2031-01-01T08:00:00Z";
  it("is the time since the start less the pauses", () => {
    expect(runMinutes({ started_at: started, paused_minutes: 20 }, new Date("2031-01-01T10:00:00Z"))).toBe(100);
  });
  it("stands still while paused", () => {
    expect(runMinutes({ started_at: started, paused: true, run_minutes: 42 }, new Date("2031-01-01T12:00:00Z"))).toBe(42);
  });
  it("is zero with no execution", () => {
    expect(runMinutes(null)).toBe(0);
  });
});

describe("stateOf", () => {
  it("tells running, paused, ready and blocked apart", () => {
    expect(stateOf({ open_execution: { paused: false } })).toBe("running");
    expect(stateOf({ open_execution: { paused: true } })).toBe("paused");
    expect(stateOf({ ready: true })).toBe("ready");
    expect(stateOf({ ready: false })).toBe("blocked");
  });
});

describe("pauses, serials, lots and measurements", () => {
  it("only setup and break need no reason", () => {
    expect(pauseNeedsReason("SETUP")).toBe(false);
    expect(pauseNeedsReason("BREAK")).toBe(false);
    expect(pauseNeedsReason("WAITING_MATERIAL")).toBe(true);
  });
  it("splits serials typed or scanned and drops repeats", () => {
    expect(parseSerials("A1, A2\nA3  A1")).toEqual(["A1", "A2", "A3"]);
    expect(parseSerials("")).toEqual([]);
  });
  it("reads lots as NUMBER=QUANTITY per line", () => {
    expect(parseLots("PAL-1=40\nPAL-2: 10")).toEqual([{ lot_number: "PAL-1", quantity: 40 }, { lot_number: "PAL-2", quantity: 10 }]);
  });
  it("lists the mandatory characteristics nobody has measured", () => {
    const it1 = item({ characteristics: [{ ref: "D1", mandatory: true, measured: 0 }, { ref: "D2", mandatory: true, measured: 2 }, { ref: "D3", mandatory: false, measured: 0 }] });
    expect(unmeasured(it1)).toEqual(["D1"]);
  });
  it("judges a reading against its limits", () => {
    const c = { min: 9.9, max: 10.1 };
    expect(judge(c, "10")).toBe("ok");
    expect(judge(c, 10.2)).toBe("out");
    expect(judge(c, "")).toBeNull();
    expect(judge(c, "abc")).toBeNull();
  });
  it("offers the items the operation consumes, once each", () => {
    expect(materialItems({ raw_material: [{ item: "NUT" }, { item: "BOLT" }, { item: "NUT" }] })).toEqual(["NUT", "BOLT"]);
  });
});

describe("buildEndBody", () => {
  it("builds a plain End", () => {
    expect(buildEndBody({ accepted: "4", rejected: "" }, item())).toEqual({ body: { accepted: 4, rejected: 0 } });
  });
  it("wants a reason for a rejection", () => {
    expect(buildEndBody({ accepted: 3, rejected: 1 }, item()).errors[0]).toMatch(/why/);
    expect(buildEndBody({ accepted: 3, rejected: 1, reject_reason: "burr" }, item()).body).toMatchObject({ rejected: 1, reject_reason: "burr" });
  });
  it("needs one serial number per accepted unit, or generation", () => {
    const serial = item({ produces: { mode: "SERIAL" } });
    expect(buildEndBody({ accepted: 3, serials: "A1 A2" }, serial).errors[0]).toMatch(/3 accepted need 3 serial numbers; 2 entered/);
    expect(buildEndBody({ accepted: 3, serials: "A1 A2 A3" }, serial).body.serials).toEqual(["A1", "A2", "A3"]);
    expect(buildEndBody({ accepted: 3, generate: true }, serial).body.generate_serials).toBe(true);
    expect(buildEndBody({ accepted: 1.5, serials: "A1" }, serial).errors.join(" ")).toMatch(/whole/);
    expect(buildEndBody({ accepted: 0 }, serial).body).toEqual({ accepted: 0, rejected: 0 }); // nothing accepted, nothing to number
  });
  it("lets a lot item split into lots that add up", () => {
    const lot = item({ produces: { mode: "LOT" } });
    expect(buildEndBody({ accepted: 5 }, lot).body).toEqual({ accepted: 5, rejected: 0 }); // the default lot
    expect(buildEndBody({ accepted: 5, lots: "PAL-1=3\nPAL-2=2" }, lot).body.lots).toHaveLength(2);
    expect(buildEndBody({ accepted: 5, lots: "PAL-1=3" }, lot).errors[0]).toMatch(/add up to 3, but 5/);
    expect(buildEndBody({ accepted: 5, lots: "PAL-1" }, lot).errors[0]).toMatch(/number and a quantity/);
  });
  it("closing short needs a reason, and mandatory measurements must be done", () => {
    const op = item({ characteristics: [{ ref: "D1", mandatory: true, measured: 0 }] });
    const result = buildEndBody({ accepted: 4, complete: true }, op);
    expect(result.errors.join(" ")).toMatch(/closing the operation short/);
    expect(result.errors.join(" ")).toMatch(/Measure D1/);
    const done = buildEndBody({ accepted: 10, complete: true }, item());
    expect(done.body).toEqual({ accepted: 10, rejected: 0, complete: true });
  });
  it("asks for the password of work that is signed off at End", () => {
    const signed = item({ activity_kind: { requires_buyoff: true } });
    expect(buildEndBody({ accepted: 1 }, signed).errors[0]).toMatch(/password/);
    expect(buildEndBody({ accepted: 1, password: "secret" }, signed).body.password).toBe("secret");
  });
});

describe("buildManualBody", () => {
  const good = { started_at: "2026-11-30T08:00", ended_at: "2026-11-30T10:00", accepted: 5, entry_reason: "Paper traveller" };
  it("turns the operator's clock times into instants", () => {
    const result = buildManualBody(good, item());
    expect(result.body.started_at).toBe(localToIso("2026-11-30T08:00"));
    expect(result.body).toMatchObject({ accepted: 5, entry_reason: "Paper traveller" });
  });
  it("catches the obvious mistakes", () => {
    expect(buildManualBody({ ...good, started_at: "" }, item()).errors[0]).toMatch(/started/);
    expect(buildManualBody({ ...good, ended_at: "2026-11-30T07:00" }, item()).errors[0]).toMatch(/after it started/);
    expect(buildManualBody({ ...good, started_at: "2099-01-01T08:00", ended_at: "2099-01-01T09:00" }, item()).errors[0]).toMatch(/future/);
    expect(buildManualBody({ ...good, ended_at: "2026-12-02T09:00" }, item()).errors[0]).toMatch(/24 hours/);
    expect(buildManualBody({ ...good, entry_reason: "x" }, item()).errors.join(" ")).toMatch(/why the times/);
    expect(buildManualBody({ ...good, rejected: 1 }, item()).errors.join(" ")).toMatch(/why the rejected/);
  });
});

describe("suggestedQuantity and heldStep", () => {
  const withMaterial = { quantity: 10, balance: { available: 4 }, raw_material: [{ item: "NUT-M8", per_unit: 2, required: 20 }] };
  it("suggests per-unit times what is still to make", async () => {
    const { suggestedQuantity } = await import("./model.js");
    expect(suggestedQuantity(withMaterial, "NUT-M8")).toBe(8);
    expect(suggestedQuantity({ ...withMaterial, balance: undefined }, "NUT-M8")).toBe(20);
    expect(suggestedQuantity(withMaterial, "OTHER")).toBeNull();
  });
  it("finds the step that holds the rest", async () => {
    const { heldStep } = await import("./model.js");
    expect(heldStep([{ seq: 1, done: true }, { seq: 2, not_done: true, done: false }, { seq: 3 }]).seq).toBe(2);
    expect(heldStep([{ seq: 1, done: true }])).toBeNull();
  });
});
