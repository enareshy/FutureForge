import { describe, expect, it } from "vitest";
import {
  ACTION_INFO, STATUS_ACTIONS, fieldEditable, isEditableStatus, isMeaningfulText, offeredActions, parseCount, resultBody, validateCounts, validateResult,
} from "./inspectionModel.js";

describe("offered actions", () => {
  it("follows the approved lifecycle per status when the record has no server list", () => {
    const names = (status) => offeredActions({ status }).actions.map((a) => a.action);
    expect(names("PLANNED")).toEqual(["start", "cancel", "waive"]);
    expect(names("IN_PROGRESS")).toEqual(["pass", "fail", "cancel", "waive"]);
    expect(names("PASSED")).toEqual(["reopen"]);
    expect(names("FAILED")).toEqual(["reopen"]);
    expect(names("WAIVED")).toEqual([]);
    expect(names("CANCELLED")).toEqual([]);
    expect(offeredActions({ status: "PLANNED" }).source).toBe("status");
  });
  it("uses the server list exactly when present, so permission is respected", () => {
    const record = { status: "IN_PROGRESS", allowed_transitions: [{ action: "pass" }, { action: "fail" }] };
    const out = offeredActions(record);
    expect(out.source).toBe("server");
    expect(out.actions.map((a) => a.action)).toEqual(["pass", "fail"]);
    expect(offeredActions({ status: "PASSED", allowed_transitions: [] }).actions).toEqual([]);
  });
  it("governed actions are cancel, waive and reopen; a failed inspection is never offered waive", () => {
    expect(Object.entries(ACTION_INFO).filter(([, i]) => i.governed).map(([k]) => k).sort()).toEqual(["cancel", "reopen", "waive"]);
    expect(STATUS_ACTIONS.FAILED).not.toContain("waive");
  });
});

describe("editable fields", () => {
  it("only PLANNED and IN_PROGRESS are editable, with the subject frozen once started", () => {
    expect(isEditableStatus("PLANNED")).toBe(true);
    expect(isEditableStatus("IN_PROGRESS")).toBe(true);
    for (const s of ["PASSED", "FAILED", "WAIVED", "CANCELLED"]) expect(isEditableStatus(s)).toBe(false);
    for (const f of ["inspection_type", "characteristic_ref", "product_object_id"]) {
      expect(fieldEditable("PLANNED", f)).toBe(true);
      expect(fieldEditable("IN_PROGRESS", f)).toBe(false);
    }
    for (const f of ["status", "performed_by", "performed_at", "version", "organization_id", "code"]) {
      expect(fieldEditable("PLANNED", f)).toBe(false);
      expect(fieldEditable("IN_PROGRESS", f)).toBe(false);
    }
  });
});

describe("counts and reasons", () => {
  it("parses form text", () => {
    expect(parseCount("")).toBeNull();
    expect(parseCount(" 5 ")).toBe(5);
    expect(Number.isNaN(parseCount("-1"))).toBe(true);
    expect(Number.isNaN(parseCount("1.5"))).toBe(true);
    expect(Number.isNaN(parseCount("abc"))).toBe(true);
  });
  it("routine counts: whole numbers, passed + failed within the sample", () => {
    expect(validateCounts({})).toEqual([]);
    expect(validateCounts({ sample_size: "10", passed_count: "6", failed_count: "4" })).toEqual([]);
    expect(validateCounts({ sample_size: "10", passed_count: "7", failed_count: "4" })).toHaveLength(1);
    expect(validateCounts({ sample_size: "x" })).toHaveLength(1);
    expect(validateCounts({ passed_count: "3" })).toHaveLength(1);
  });
  it("pass needs a full, failure-free count equal to the sample", () => {
    expect(validateResult("pass", { sample_size: "10", passed_count: "10", failed_count: "0" })).toEqual([]);
    expect(validateResult("pass", { sample_size: "10", passed_count: "9", failed_count: "0" })).toHaveLength(1);
    expect(validateResult("pass", { sample_size: "10", passed_count: "9", failed_count: "1" })).toHaveLength(1);
    expect(validateResult("pass", { sample_size: "0", passed_count: "0", failed_count: "0" }).length).toBeGreaterThan(0);
    expect(validateResult("pass", { sample_size: "10", passed_count: "", failed_count: "0" })).toHaveLength(1);
    expect(validateResult("pass", { sample_size: "10", passed_count: "11", failed_count: "0" }).length).toBeGreaterThan(0);
  });
  it("fail needs a failed item or a meaningful finding note", () => {
    expect(validateResult("fail", { sample_size: "6", passed_count: "4", failed_count: "2" })).toEqual([]);
    expect(validateResult("fail", { sample_size: "3", passed_count: "3", failed_count: "0" })).toHaveLength(1);
    expect(validateResult("fail", { sample_size: "3", passed_count: "3", failed_count: "0", finding_note: "short" })).toHaveLength(1);
    expect(validateResult("fail", { sample_size: "3", passed_count: "3", failed_count: "0", finding_note: "Scratch on one unit" })).toEqual([]);
  });
  it("a meaningful reason is at least 10 characters with a letter or digit", () => {
    expect(isMeaningfulText("Customer concession on file")).toBe(true);
    for (const t of ["", "   ", "short", "!!!!!!!!!!!!!", null, undefined]) expect(isMeaningfulText(t)).toBe(false);
  });
  it("the result body carries numbers and the note, and nothing server-owned", () => {
    expect(resultBody({ sample_size: "10", passed_count: "10", failed_count: "0", finding_note: " " })).toEqual({ sample_size: 10, passed_count: 10, failed_count: 0 });
    expect(resultBody({ sample_size: "3", passed_count: "3", failed_count: "0", finding_note: " Scratch on one unit ", performed_by: 9, status: "PASSED" })).toEqual({ sample_size: 3, passed_count: 3, failed_count: 0, finding_note: "Scratch on one unit" });
  });
});
