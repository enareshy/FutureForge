import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({ properties: { get: vi.fn(), set: vi.fn() } }));

import { properties } from "../api.js";
import CustomPropertiesPanel from "./CustomPropertiesPanel.jsx";

const DEFS = [
  { id: 1, code: "hazard_class", label: "Hazard class", data_type: "list", options: ["none", "flammable"], required: false, scope: "global" },
  { id: 2, code: "cost_centre", label: "Cost centre", data_type: "text", options: [], required: true, scope: "customer" },
];

beforeEach(() => vi.clearAllMocks());

describe("custom properties panel", () => {
  it("shows nothing when the record kind has no properties", async () => {
    properties.get.mockResolvedValue({ definitions: [], values: {} });
    const { container } = render(<CustomPropertiesPanel kind="pdm_item" recordId={5} />);
    await waitFor(() => expect(properties.get).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the global and the customer's own fields, and saves what was typed", async () => {
    properties.get.mockResolvedValue({ definitions: DEFS, values: { hazard_class: null, cost_centre: null } });
    properties.set.mockResolvedValue({ definitions: DEFS, values: { hazard_class: "flammable", cost_centre: "CC-1" } });
    const user = userEvent.setup();
    render(<CustomPropertiesPanel kind="pdm_item" recordId={5} label="item P-1" />);
    await user.type(await screen.findByLabelText(/Cost centre/), "CC-1");
    await user.selectOptions(screen.getByLabelText(/Hazard class/), "flammable");
    await user.click(screen.getByRole("button", { name: "Save properties" }));
    await waitFor(() => expect(properties.set).toHaveBeenCalledWith("pdm_item", 5, { hazard_class: "flammable", cost_centre: "CC-1" }));
    expect(await screen.findByText("Saved.")).toBeInTheDocument();
  });

  it("shows the server's refusal", async () => {
    properties.get.mockResolvedValue({ definitions: DEFS, values: {} });
    properties.set.mockRejectedValue(new Error("Cost centre is required"));
    const user = userEvent.setup();
    render(<CustomPropertiesPanel kind="pdm_item" recordId={5} />);
    await user.click(await screen.findByRole("button", { name: "Save properties" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Cost centre is required");
  });
});
