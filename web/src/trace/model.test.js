import { describe, expect, it } from "vitest";
import { listQuery, nodeLabel, parseLabel, statusLabel, summarizeBackward, summarizeForward } from "./model.js";

const lot = (over = {}) => ({ type: "lot", id: 1, item_number: "NUT-M8", lot_number: "RCV-1", status: "AVAILABLE", ...over });
const serial = (n, over = {}) => ({ type: "serial", id: n, item_number: "SHAFT", serial_number: `SN-${n}`, status: "FINISHED", used_in: [], ...over });

describe("labels", () => {
  it("names a node", () => {
    expect(nodeLabel(lot())).toBe("NUT-M8 lot RCV-1");
    expect(nodeLabel(serial(5))).toBe("SHAFT serial SN-5");
    expect(nodeLabel(null)).toBe("");
  });
  it("reads scanned lot and serial labels, and refuses the rest", () => {
    expect(parseLabel("LOT:NUT-M8:RCV-1")).toEqual({ kind: "lot", item: "NUT-M8", number: "RCV-1" });
    expect(parseLabel(" ser:PUMP:SN-1 ")).toEqual({ kind: "serial", item: "PUMP", number: "SN-1" });
    expect(parseLabel("LOC:STORES")).toBeNull();
    expect(parseLabel("hello")).toBeNull();
    expect(parseLabel("")).toBeNull();
  });
  it("words a status", () => {
    expect(statusLabel("IN_PROCESS")).toBe("In process");
  });
});

describe("summarizeForward", () => {
  it("counts the work orders, units and lots a recall reaches, however deep", () => {
    const top = lot({ id: 9, lot_number: "TOP" });
    const node = {
      ...lot(),
      forward: [
        { work_order: "WO-1", produced: [serial(1, { used_in: [{ work_order: "WO-2", produced: [top] }] }), serial(2)] },
        { work_order: "WO-1", produced: [] },
      ],
      split_into: [lot({ id: 3, lot_number: "RCV-A" })],
    };
    const s = summarizeForward(node);
    expect(s.work_orders.sort()).toEqual(["WO-1", "WO-2"]);
    expect(s.units).toBe(2);
    expect(s.lots).toBe(2); // the top lot and the part split off
  });
  it("copes with nothing", () => {
    expect(summarizeForward({ forward: [] })).toMatchObject({ units: 0, lots: 0, work_orders: [] });
    expect(summarizeForward(null).made).toEqual([]);
  });
});

describe("summarizeBackward", () => {
  it("lists every source and the work orders behind a unit", () => {
    const made_by = { work_order: "WO-2", consumed: [{ ...serial(1), made_by: { work_order: "WO-1", consumed: [lot()] } }, lot({ id: 4, lot_number: "X" })] };
    const s = summarizeBackward(made_by);
    expect(s.sources).toHaveLength(3);
    expect(s.work_orders).toEqual(["WO-2", "WO-1"]);
    expect(summarizeBackward(null)).toEqual({ work_orders: [], sources: [] });
  });
});

describe("listQuery", () => {
  it("sends only what was asked", () => {
    expect(listQuery({})).toBe("");
    expect(listQuery({ q: " rcv ", status: "AVAILABLE", expired: true })).toBe("?q=rcv&status=AVAILABLE&expired=true");
  });
});
