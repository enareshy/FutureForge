import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  requirementPdm: { meta: vi.fn(), health: vi.fn(), configuration: vi.fn(), integrationSummary: vi.fn(), allocations: vi.fn(), impact: vi.fn() },
  requirements: { list: vi.fn() },
  pdm: { items: vi.fn(), revisions: vi.fn(), datasets: vi.fn() },
  bom: { revisions: vi.fn() },
}));

import { pdm, requirementPdm, requirements } from "../api.js";
import RequirementPdmPage from "./RequirementPdmPage.jsx";

beforeEach(() => {
  vi.clearAllMocks();
  requirementPdm.meta.mockResolvedValue({ target_types: [{ code: "pdm_item" }, { code: "bom_revision" }], allocation_types: [{ code: "ALLOCATED_TO", name: "Allocated to", target_types: ["pdm_item"] }] });
  requirementPdm.health.mockResolvedValue({});
  requirementPdm.configuration.mockResolvedValue({});
  requirementPdm.integrationSummary.mockResolvedValue({});
  requirementPdm.allocations.mockResolvedValue({ items: [] });
  requirementPdm.impact.mockResolvedValue({ target_type: "pdm_item", target_id: 41, requirements: [] });
  requirements.list.mockResolvedValue({ items: [] });
  pdm.items.mockResolvedValue({ items: [{ id: 41, item_number: "PX-300", name: "PX-300 high-flow pump" }, { id: 42, item_number: "TST-NK3-BRK-01", name: "Wall bracket PX-300" }] });
});

describe("requirement / PDM impact", () => {
  it("picks what to analyse from a list by name, not by typing an id", async () => {
    const user = userEvent.setup();
    render(<RequirementPdmPage />);
    await user.click(await screen.findByRole("tab", { name: "Impact & synchronization" }));
    const kind = await screen.findByLabelText("What changed");
    expect(within(kind).getByRole("option", { name: "Item" })).toBeInTheDocument();
    expect(within(kind).getByRole("option", { name: "BOM revision" })).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("artifact id")).toBeNull();
    const target = await screen.findByLabelText("Which one");
    await waitFor(() => expect(within(target).getByRole("option", { name: "PX-300 — PX-300 high-flow pump" })).toBeInTheDocument());
    await user.selectOptions(target, "41");
    await user.click(screen.getByRole("button", { name: "Analyze impact" }));
    await waitFor(() => expect(requirementPdm.impact).toHaveBeenCalledWith("?target_type=pdm_item&target_id=41"));
  });
});
