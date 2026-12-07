import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../api.js", () => ({ mes: { planningProfiles: vi.fn(), savePlanningProfile: vi.fn(), deletePlanningProfile: vi.fn(), planningSettings: vi.fn(), savePlanningSettings: vi.fn(), changeovers: vi.fn(async () => ({ items: [] })), saveChangeover: vi.fn(), deleteChangeover: vi.fn() } }));
import { mes } from "../../api.js";
import PlanningSettings from "./PlanningSettings.jsx";

const profile = { id: 4, name: "Priority first", rule: "PRIORITY", direction: "FORWARD", mode: "KEEP", material: "WARN", horizonDays: 60 };

beforeEach(() => {
  vi.clearAllMocks();
  mes.planningProfiles.mockResolvedValue({ items: [profile] });
  mes.planningSettings.mockResolvedValue({ no_date_buffer_days: 3, count_requisitions: false });
  mes.savePlanningProfile.mockResolvedValue({ ...profile, id: 9 });
  mes.deletePlanningProfile.mockResolvedValue({ deleted: true });
  mes.savePlanningSettings.mockResolvedValue({ no_date_buffer_days: 7, count_requisitions: true });
});

describe("PlanningSettings", () => {
  it("creates a profile with the chosen rule, direction, mode, material and horizon", async () => {
    render(<PlanningSettings />);
    expect(await screen.findByText("Priority first")).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Profile name"), "Rush");
    await userEvent.selectOptions(screen.getByLabelText("Rule"), "SPT");
    await userEvent.selectOptions(screen.getByLabelText("Direction"), "BACKWARD");
    await userEvent.selectOptions(screen.getByLabelText("Existing schedule"), "REPLAN");
    await userEvent.selectOptions(screen.getByLabelText("Material"), "WAIT");
    await userEvent.clear(screen.getByLabelText("Horizon (days)"));
    await userEvent.type(screen.getByLabelText("Horizon (days)"), "21");
    await userEvent.click(screen.getByRole("button", { name: "Save profile" }));
    await waitFor(() => expect(mes.savePlanningProfile).toHaveBeenCalledWith(null, { name: "Rush", rule: "SPT", direction: "BACKWARD", mode: "REPLAN", material: "WAIT", horizon_days: 21 }));
    expect(await screen.findByText("Profile saved.")).toBeInTheDocument();
  });

  it("edits an existing profile and deletes one", async () => {
    render(<PlanningSettings />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit Priority first" }));
    expect(screen.getByLabelText("Profile name")).toHaveValue("Priority first");
    await userEvent.selectOptions(screen.getByLabelText("Rule"), "EDD");
    await userEvent.click(screen.getByRole("button", { name: "Save profile" }));
    await waitFor(() => expect(mes.savePlanningProfile).toHaveBeenCalledWith(4, expect.objectContaining({ name: "Priority first", rule: "EDD" })));
    await userEvent.click(screen.getByRole("button", { name: "Delete Priority first" }));
    await waitFor(() => expect(mes.deletePlanningProfile).toHaveBeenCalledWith(4));
  });

  it("saves the buffer for orders with no confirmed date and the requisition switch", async () => {
    render(<PlanningSettings />);
    const buffer = await screen.findByLabelText("Days added to a purchase order with no confirmed date");
    await userEvent.clear(buffer);
    await userEvent.type(buffer, "7");
    await userEvent.click(screen.getByLabelText("Count approved requisitions as supply"));
    await userEvent.click(screen.getByRole("button", { name: "Save planning settings" }));
    await waitFor(() => expect(mes.savePlanningSettings).toHaveBeenCalledWith({ no_date_buffer_days: 7, count_requisitions: true }));
  });

  it("chooses the optimising solver with its time limit, and keeps the rest of the profile's options", async () => {
    mes.planningProfiles.mockResolvedValue({ items: [{ ...profile, options: { allow_overlap: true } }] });
    render(<PlanningSettings />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit Priority first" }));
    await userEvent.selectOptions(screen.getByLabelText("Solver"), "optimise");
    await userEvent.clear(screen.getByLabelText("Optimiser time limit (seconds)"));
    await userEvent.type(screen.getByLabelText("Optimiser time limit (seconds)"), "8");
    await userEvent.click(screen.getByRole("button", { name: "Save profile" }));
    await waitFor(() => expect(mes.savePlanningProfile).toHaveBeenCalledWith(4, expect.objectContaining({ options: { allow_overlap: true, solver: "optimise", time_limit_seconds: 8 } })));
  });

  it("can switch a profile back from the optimiser to the rule-based solver", async () => {
    mes.planningProfiles.mockResolvedValue({ items: [{ ...profile, options: { solver: "optimise", time_limit_seconds: 8, allow_overlap: true } }] });
    render(<PlanningSettings />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit Priority first" }));
    expect(screen.getByLabelText("Solver")).toHaveValue("optimise");
    await userEvent.selectOptions(screen.getByLabelText("Solver"), "list");
    await userEvent.click(screen.getByRole("button", { name: "Save profile" }));
    await waitFor(() => expect(mes.savePlanningProfile).toHaveBeenCalledWith(4, expect.objectContaining({ options: { allow_overlap: true } })));
  });
});
