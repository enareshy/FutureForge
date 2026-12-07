import { describe, expect, it } from "vitest";
import { buildCharacteristicBody, buildNeedBody, buildOperationBody, buildPlanBody, buildStepBody, listQuery, needText, nodeOptions, planActions } from "./model.js";

describe("plans model", () => {
  it("allows by state", () => {
    expect(planActions("DRAFT")).toEqual({ edit: true, release: true, delete: true, revise: false, obsolete: false });
    expect(planActions("RELEASED")).toEqual({ edit: false, release: false, delete: false, revise: true, obsolete: true });
    expect(planActions("OBSOLETE")).toEqual({ edit: false, release: false, delete: false, revise: false, obsolete: false });
  });
  it("checks a plan", () => {
    expect(buildPlanBody({}).errors).toEqual(["Give the plan a code.", "Give the plan a name."]);
    expect(buildPlanBody({ code: "P", name: "N", mbom_revision_id: "x" }).errors).toEqual(["The MBOM revision is its number (id)."]);
    expect(buildPlanBody({ code: " PP-1 ", name: " Pump ", item: " PUMP ", mbom_revision_id: "12" }).body).toEqual({ code: "PP-1", name: "Pump", description: "", item: "PUMP", mbom_revision_id: 12 });
  });
  it("checks an operation", () => {
    expect(buildOperationBody({}).errors).toEqual(["Give the operation a name.", "Choose the work centre where it is done."]);
    expect(buildOperationBody({ name: "Turn", node_id: "3", setup_minutes: "-1" }).errors).toEqual(["Setup minutes is a number from 0."]);
    expect(buildOperationBody({ name: " Turn ", node_id: "3", run_minutes_per_unit: "4", inspection_required: true }).body).toEqual({ name: "Turn", node_id: 3, setup_minutes: 0, run_minutes_per_unit: 4, instructions: "", inspection_required: true, produces_item: false });
  });
  it("carries a setup group only when one is given", () => {
    expect(buildOperationBody({ name: "Turn", node_id: "3", setup_group: " Steel " }).body.setup_group).toBe("Steel");
    expect("setup_group" in buildOperationBody({ name: "Turn", node_id: "3", setup_group: "  " }).body).toBe(false);
  });
  it("builds what an operation needs", () => {
    expect(buildNeedBody({ resource_type: "OPERATOR", skill: "welding", quantity: "2" }).body).toEqual({ resource_type: "OPERATOR", quantity: 2, skill: "welding" });
    expect(buildNeedBody({ resource: "CNC-1" }).body).toEqual({ resource_id: "CNC-1" });
    expect(buildNeedBody({ resource: "CNC-1", quantity: "2" }).errors).toEqual(["A named resource is needed once; ask for a type to need several."]);
    expect(buildNeedBody({ resource_type: "MACHINE", skill: "x" }).errors).toEqual(["A skill can only be asked of an operator."]);
    expect(buildNeedBody({ resource_type: "TOOL", quantity: "0" }).errors).toEqual(["Quantity is a whole number from 1."]);
  });
  it("checks a dimension", () => {
    expect(buildCharacteristicBody({}).errors).toEqual(["Give the dimension a reference, like DIA-62.", "Give the lower and upper limits."]);
    expect(buildCharacteristicBody({ ref: "D", min: "5", max: "4" }).errors).toEqual(["The lower limit must not be above the upper limit."]);
    expect(buildCharacteristicBody({ ref: " DIA-62 ", min: "61.95", max: "62.05", nominal: "62", uom: "mm" }).body).toEqual({ ref: "DIA-62", description: "", min: 61.95, max: 62.05, nominal: 62, uom: "mm", mandatory: true });
  });
  it("checks a step", () => {
    expect(buildStepBody({}).errors).toEqual(["Write what the operator has to do."]);
    expect(buildStepBody({ text: " Wear gloves ", safety: true, document: " DWG-1 " }).body).toEqual({ text: "Wear gloves", safety: true, mandatory: true, document: "DWG-1" });
    expect(buildStepBody({ text: "x", mandatory: false }).body.mandatory).toBe(false);
  });
  it("lists the factory's nodes indented, and says which are work centres", () => {
    const opts = nodeOptions([{ id: 1, code: "SITE", name: "Plant", node_type: "SITE", children: [{ id: 2, code: "C1", name: "Cell", node_type: "CELL", children: [] }] }]);
    expect(opts.map((o) => [o.id, o.label, o.workCentre])).toEqual([[1, "SITE Plant", false], [2, "  C1 Cell", true]]);
  });
  it("writes the list query and a need", () => {
    expect(listQuery({ status: "DRAFT", q: " pump " })).toBe("?status=DRAFT&q=pump&latest_only=true");
    expect(listQuery({ latest: false })).toBe("");
    expect(needText({ resource_code: "CNC-1", resource_type: "MACHINE", quantity: 1 })).toBe("CNC-1");
    expect(needText({ resource_code: null, resource_type: "OPERATOR", quantity: 2, skill: "cnc" })).toBe("2 × operator (skill: cnc)");
  });
});
