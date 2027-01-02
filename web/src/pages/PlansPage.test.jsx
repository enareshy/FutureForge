import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  mes: {
    plans: vi.fn(), plan: vi.fn(), createPlan: vi.fn(), deletePlan: vi.fn(), planStep: vi.fn(), planCoverage: vi.fn(), planOperations: vi.fn(), addOperation: vi.fn(),
    addOperationResource: vi.fn(), removeOperationResource: vi.fn(), addOperationMaterial: vi.fn(), characteristics: vi.fn(), addCharacteristic: vi.fn(), deleteCharacteristic: vi.fn(),
    planSteps: vi.fn(), addPlanStep: vi.fn(), deletePlanStep: vi.fn(), factoryTree: vi.fn(),
  },
  bom: { boms: vi.fn() },
}));

import { bom, mes } from "../api.js";
import { MemoryRouter } from "react-router-dom";
import PlansPage from "./PlansPage.jsx";

const plan = (over = {}) => ({ id: 1, code: "PP-1", revision: 1, name: "Pump", description: "", status: "DRAFT", totals: { operations: 1 }, revisions: [{ id: 1, revision: 1, status: "DRAFT" }], ...over });
const op = (over = {}) => ({ id: 11, code: "OP10", name: "Turn", setup_minutes: 20, run_minutes_per_unit: 4, instructions: "Clamp", inspection_required: true, produces_item: false, resources: [{ id: 5, resource_code: null, resource_type: "OPERATOR", skill: "cnc", quantity: 1 }], materials: [], ...over });

beforeEach(() => {
  vi.clearAllMocks();
  mes.plans.mockResolvedValue({ items: [plan()], total: 1 });
  bom.boms.mockResolvedValue({ items: [
    { id: 70, bom_number: "MBOM-PX-300", name: "Manufacturing BOM of PX-300", bom_type: "MBOM", status: "RELEASED", current_revision_id: 691 },
    { id: 71, bom_number: "MBOM-TST-NK3-BRK-01", name: "TST-NK3 bracket", bom_type: "MBOM", status: "RELEASED", current_revision_id: 705 },
  ] });
  mes.plan.mockResolvedValue(plan());
  mes.planOperations.mockResolvedValue({ items: [op()], total: 1 });
  mes.planCoverage.mockResolvedValue({ total: 0, assigned: 0, unassigned: [] });
  mes.characteristics.mockResolvedValue({ items: [{ id: 3, ref: "DIA-62", description: "", min: 61.95, max: 62.05, uom: "mm", mandatory: true }] });
  mes.planSteps.mockResolvedValue({ items: [{ id: 7, seq: 1, text: "Wear gloves", safety: true, mandatory: true, document: null }] });
  mes.factoryTree.mockResolvedValue({ items: [{ id: 1, code: "SITE", name: "Plant", node_type: "SITE", children: [{ id: 4, code: "C1", name: "Cell", node_type: "CELL", children: [] }] }] });
  for (const k of ["createPlan", "deletePlan", "planStep", "addOperation", "addOperationResource", "removeOperationResource", "addOperationMaterial", "addCharacteristic", "deleteCharacteristic", "addPlanStep", "deletePlanStep"]) mes[k].mockResolvedValue({});
});

const openPlan = async (user) => {
  render(<MemoryRouter><PlansPage /></MemoryRouter>);
  await user.click(await screen.findByRole("button", { name: "PP-1" }));
  return screen.findByRole("region", { name: "Plan PP-1" });
};

describe("PlansPage", () => {
  it("starts a plan for an item with its manufacturing bill picked from a list, not typed as a number", async () => {
    mes.createPlan.mockResolvedValue({ id: 2 });
    const user = userEvent.setup();
    render(<MemoryRouter><PlansPage /></MemoryRouter>);
    await user.click(await screen.findByRole("button", { name: "New plan" }));
    const form = screen.getByRole("region", { name: "New plan" });
    const bill = await within(form).findByLabelText("Manufacturing bill (BOM)");
    expect(within(bill).getByRole("option", { name: "MBOM-PX-300 · Manufacturing BOM of PX-300" })).toBeInTheDocument();
    expect(within(form).queryByLabelText(/MBOM revision/)).toBeNull();
    await user.type(within(form).getByLabelText("Code"), "MP-TST-NK3-BRK-01");
    await user.type(within(form).getByLabelText("Name"), "TST-NK3 bracket");
    await user.type(within(form).getByLabelText("Item it makes (item number)"), "TST-NK3-BRK-01");
    await waitFor(() => expect(bill).toHaveValue("705"), { timeout: 2000 });
    await user.click(within(form).getByRole("button", { name: "Start plan" }));
    await waitFor(() => expect(mes.createPlan).toHaveBeenCalledWith({ code: "MP-TST-NK3-BRK-01", name: "TST-NK3 bracket", description: "", item: "TST-NK3-BRK-01", mbom_revision_id: 705 }));
    expect(bom.boms).toHaveBeenCalledWith(expect.stringContaining("bom_type=MBOM"));
  });


  it("lists plans through the server and starts one after checking the form", async () => {
    mes.createPlan.mockResolvedValue({ id: 2 });
    const user = userEvent.setup();
    render(<MemoryRouter><PlansPage /></MemoryRouter>);
    const table = await screen.findByRole("table", { name: "Process plans" });
    expect(within(table).getByText("Pump")).toBeInTheDocument();
    await user.type(screen.getByLabelText("Search plans"), "pump");
    await waitFor(() => expect(mes.plans).toHaveBeenLastCalledWith("?q=pump&latest_only=true"));
    await user.click(screen.getByRole("button", { name: "New plan" }));
    const form = screen.getByRole("region", { name: "New plan" });
    await user.click(within(form).getByRole("button", { name: "Start plan" }));
    expect(await screen.findByText("Give the plan a code.")).toBeInTheDocument();
    expect(mes.createPlan).not.toHaveBeenCalled();
    await user.type(within(form).getByLabelText("Code"), "PP-2");
    await user.type(within(form).getByLabelText("Name"), "Valve");
    await user.click(within(form).getByRole("button", { name: "Start plan" }));
    await waitFor(() => expect(mes.createPlan).toHaveBeenCalledWith({ code: "PP-2", name: "Valve", description: "" }));
    await waitFor(() => expect(mes.plan).toHaveBeenCalledWith(2));
  });

  it("a draft shows its operations with needs, dimensions and steps, and can be released", async () => {
    const user = userEvent.setup();
    const detail = await openPlan(user);
    const o = await within(detail).findByRole("region", { name: "Operation OP10" });
    expect(within(within(o).getByRole("list", { name: "Needs of OP10" })).getByText(/1 × operator \(skill: cnc\)/)).toBeInTheDocument();
    expect(await within(await within(o).findByRole("list", { name: "Dimensions of OP10" })).findByText(/DIA-62/)).toBeInTheDocument();
    expect(await within(await within(o).findByRole("list", { name: "Steps of OP10" })).findByText(/Wear gloves/)).toBeInTheDocument();
    await user.click(within(detail).getByRole("button", { name: "Release" }));
    await waitFor(() => expect(mes.planStep).toHaveBeenCalledWith(1, "release"));
  });

  it("adds an operation at a work centre after checking, and removes a need", async () => {
    const user = userEvent.setup();
    const detail = await openPlan(user);
    const form = await within(detail).findByRole("region", { name: "Add an operation" });
    await user.click(within(form).getByRole("button", { name: "Add operation" }));
    expect(await within(form).findByText("Give the operation a name.")).toBeInTheDocument();
    await user.type(within(form).getByLabelText("Name"), "Drill");
    await user.selectOptions(within(form).getByLabelText("Work centre"), "4");
    await user.type(within(form).getByLabelText("Run minutes per unit"), "2");
    await user.click(within(form).getByRole("button", { name: "Add operation" }));
    await waitFor(() => expect(mes.addOperation).toHaveBeenCalledWith(1, { name: "Drill", node_id: 4, setup_minutes: 0, run_minutes_per_unit: 2, instructions: "", inspection_required: false, produces_item: false }));
    await user.click(within(detail).getByRole("button", { name: /Remove need 1 × operator/ }));
    await waitFor(() => expect(mes.removeOperationResource).toHaveBeenCalledWith(1, "OP10", 5));
  });

  it("adds a need, a dimension and a safety step to an operation", async () => {
    const user = userEvent.setup();
    const detail = await openPlan(user);
    const needs = await within(detail).findByRole("group", { name: "Add a need to OP10" });
    await user.selectOptions(within(needs).getByLabelText("Type"), "MACHINE");
    await user.type(within(needs).getByLabelText("Skill (operator)"), "x");
    await user.click(within(needs).getByRole("button", { name: "Add need" }));
    expect(await screen.findByText("A skill can only be asked of an operator.")).toBeInTheDocument();
    await user.clear(within(needs).getByLabelText("Skill (operator)"));
    await user.click(within(needs).getByRole("button", { name: "Add need" }));
    await waitFor(() => expect(mes.addOperationResource).toHaveBeenCalledWith(1, "OP10", { resource_type: "MACHINE", quantity: 1 }));
    const dims = within(detail).getByRole("group", { name: "Add a dimension to OP10" });
    await user.type(within(dims).getByLabelText("Reference"), "LEN-120");
    await user.type(within(dims).getByLabelText("Lower limit"), "119.8");
    await user.type(within(dims).getByLabelText("Upper limit"), "120.2");
    await user.click(within(dims).getByRole("button", { name: "Add dimension" }));
    await waitFor(() => expect(mes.addCharacteristic).toHaveBeenCalledWith(1, "OP10", { ref: "LEN-120", description: "", min: 119.8, max: 120.2, uom: "mm", mandatory: true }));
    const steps = within(detail).getByRole("group", { name: "Add a step to OP10" });
    await user.type(within(steps).getByLabelText("Step"), "Fit the guard");
    await user.click(within(steps).getByLabelText("Safety step"));
    await user.click(within(steps).getByRole("button", { name: "Add step" }));
    await waitFor(() => expect(mes.addPlanStep).toHaveBeenCalledWith(1, "OP10", { text: "Fit the guard", safety: true, mandatory: true }));
  });

  it("a released revision is frozen: no editing, but it can be revised", async () => {
    mes.plan.mockResolvedValue(plan({ status: "RELEASED", revisions: [{ id: 1, revision: 1, status: "RELEASED" }] }));
    mes.planStep.mockResolvedValue({ id: 9 });
    const user = userEvent.setup();
    const detail = await openPlan(user);
    expect(await within(detail).findByText(/revision is frozen/)).toBeInTheDocument();
    expect(within(detail).queryByRole("region", { name: "Add an operation" })).toBeNull();
    expect(within(detail).queryByRole("button", { name: "Release" })).toBeNull();
    await user.click(within(detail).getByRole("button", { name: "Revise" }));
    await waitFor(() => expect(mes.planStep).toHaveBeenCalledWith(1, "revise"));
    await waitFor(() => expect(mes.plan).toHaveBeenCalledWith(9));
  });

  it("shows MBOM lines not yet assigned and assigns one to an operation", async () => {
    mes.planCoverage.mockResolvedValue({ total: 2, assigned: 1, unassigned: [{ line_id: 41, find_number: "20", child_object_id: "WASHER", quantity: 2 }] });
    const user = userEvent.setup();
    const detail = await openPlan(user);
    const cov = await within(detail).findByRole("region", { name: "MBOM coverage" });
    expect(within(cov).getByText("1 of 2 MBOM lines are assigned to an operation.")).toBeInTheDocument();
    await user.selectOptions(within(cov).getByLabelText("Operation for WASHER"), "OP10");
    await user.click(within(cov).getByRole("button", { name: "Assign WASHER" }));
    await waitFor(() => expect(mes.addOperationMaterial).toHaveBeenCalledWith(1, "OP10", { bom_line_id: 41 }));
  });

  it("shows the server's refusal when a release fails", async () => {
    mes.planStep.mockRejectedValue(Object.assign(new Error("Every operation needs an active work centre"), { status: 409, method: "POST" }));
    const user = userEvent.setup();
    const detail = await openPlan(user);
    await user.click(within(detail).getByRole("button", { name: "Release" }));
    expect(await screen.findByText(/Every operation needs an active work centre/)).toBeInTheDocument();
  });
});
