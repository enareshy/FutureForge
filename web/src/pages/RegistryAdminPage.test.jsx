import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  registry: {
    overview: vi.fn(), types: vi.fn(), definitions: vi.fn(), createNamespace: vi.fn(), openSandbox: vi.fn(), discardSandbox: vi.fn(),
    saveDefinition: vi.fn(), removeDefinition: vi.fn(), validate: vi.fn(), publish: vi.fn(), rollback: vi.fn(),
  },
}));

import { registry } from "../api.js";
import RegistryAdminPage from "./RegistryAdminPage.jsx";

const TYPES = [
  { key: "item", label: "Item", lifecycle: "basic", attributes: [{ key: "description", label: "Description", hidden: false, required: false }] },
  { key: "part", label: "Item", lifecycle: "basic", attributes: [{ key: "description", label: "Description", hidden: false, required: false }, { key: "unit", label: "Unit", hidden: false, required: true }] },
];
const overview = (over) => ({ has_namespace: true, namespace: "customer-1", current_version: 1, sandbox_open: false, versions: [{ version: 1, based_on: 0, published_by: "admin", notes: "first", published_at: "" }], licences: [], ...over });

beforeEach(() => {
  vi.resetAllMocks();
  registry.overview.mockResolvedValue(overview());
  registry.types.mockResolvedValue({ items: TYPES });
  registry.definitions.mockResolvedValue({ items: [] });
});

describe("RegistryAdminPage", () => {
  it("shows the live version and the types as users see them, with changes disabled until a sandbox is open", async () => {
    render(<RegistryAdminPage />);
    expect(await screen.findByTestId("version")).toHaveTextContent("1");
    const table = screen.getByRole("table", { name: "Types" });
    expect(within(table).getByText("part")).toBeInTheDocument();
    expect(within(table).getAllByText("Item").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Rename" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Roll back" })).toBeEnabled();
  });

  it("offers to create the registry when the customer has none", async () => {
    registry.overview.mockResolvedValue(overview({ has_namespace: false, namespace: null, current_version: 0, versions: [] }));
    registry.createNamespace.mockResolvedValue({});
    render(<RegistryAdminPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Create registry" }));
    expect(registry.createNamespace).toHaveBeenCalled();
  });

  it("sandbox, rename, validate, publish", async () => {
    registry.openSandbox.mockImplementation(async () => { registry.overview.mockResolvedValue(overview({ sandbox_open: true })); return {}; });
    registry.saveDefinition.mockResolvedValue({ items: [] });
    registry.validate.mockResolvedValue({ ok: true, problems: [] });
    registry.publish.mockImplementation(async () => { registry.overview.mockResolvedValue(overview({ current_version: 2 })); return { version: 2 }; });
    render(<RegistryAdminPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Open sandbox" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Publish" })).toBeInTheDocument());

    await userEvent.selectOptions(screen.getByLabelText("Type to rename"), "item");
    await userEvent.type(screen.getByLabelText("New name"), "Part");
    await userEvent.click(screen.getByRole("button", { name: "Rename" }));
    expect(registry.saveDefinition).toHaveBeenCalledWith("overlay", "label_item", expect.objectContaining({ body: expect.objectContaining({ target_type: "item", type_label: "Part" }) }));

    await userEvent.click(screen.getByRole("button", { name: "Validate" }));
    expect(await screen.findByText("The sandbox is valid.")).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Publish notes"), "call it Part");
    await userEvent.click(screen.getByRole("button", { name: "Publish" }));
    expect(registry.publish).toHaveBeenCalledWith("call it Part");
    await waitFor(() => expect(screen.getByTestId("version")).toHaveTextContent("2"));
  });

  it("hides a field and adds a field through overlays", async () => {
    registry.overview.mockResolvedValue(overview({ sandbox_open: true }));
    registry.saveDefinition.mockResolvedValue({ items: [] });
    render(<RegistryAdminPage />);
    await screen.findByRole("button", { name: "Publish" });
    await userEvent.selectOptions(screen.getByLabelText("Type with the field"), "part");
    await userEvent.selectOptions(screen.getByLabelText("Field to hide"), "description");
    await userEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(registry.saveDefinition).toHaveBeenCalledWith("overlay", "hide_part_description", expect.objectContaining({ body: expect.objectContaining({ hide: ["description"] }) }));

    await userEvent.selectOptions(screen.getByLabelText("Type to add the field to"), "part");
    await userEvent.type(screen.getByLabelText("Field name"), "Tolerance class");
    await userEvent.click(screen.getByRole("button", { name: "Add field" }));
    await waitFor(() => expect(registry.saveDefinition).toHaveBeenCalledWith("overlay", "add_part_tolerance_class", expect.objectContaining({ body: expect.objectContaining({ add_attributes: ["tolerance_class"] }) })));
    expect(registry.saveDefinition).toHaveBeenCalledWith("attribute", "tolerance_class", expect.objectContaining({ name: "Tolerance class" }));
  });

  it("shows the index limit and warns, without blocking, when too many fields are flagged heavy", async () => {
    const limit = { size_class: "S", limit: 3, source: "size_class" };
    registry.overview.mockResolvedValue(overview({ sandbox_open: true, index_limit: limit }));
    const warning = { code: "INDEX_LIMIT_EXCEEDED", kind: "attribute", key: "a, b, c, d", message: "4 fields are flagged heavy but the limit is 3 (size class S)" };
    registry.validate.mockResolvedValue({ ok: true, problems: [], warnings: [warning] });
    registry.publish.mockImplementation(async () => { registry.overview.mockResolvedValue(overview({ current_version: 2, index_limit: limit })); return { version: 2, warnings: [warning] }; });
    render(<RegistryAdminPage />);
    expect(await screen.findByText(/up to 3 per customer \(size class S\)/)).toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: "Validate" }));
    expect(await screen.findByText("The sandbox is valid.")).toBeInTheDocument();
    expect(screen.getByLabelText("Warnings")).toHaveTextContent("limit is 3");
    await userEvent.click(screen.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText(/Published version 2\. With 1 warning/)).toBeInTheDocument();
    expect(screen.getByLabelText("Warnings")).toHaveTextContent("4 fields are flagged heavy");
  });

  it("lists what is wrong when publish is refused, and rolls back", async () => {
    registry.overview.mockResolvedValue(overview({ sandbox_open: true }));
    const err = Object.assign(new Error("the sandbox has 1 problem(s)"), { details: { problems: [{ kind: "overlay", key: "bad", message: "unknown type no_such" }] } });
    registry.publish.mockRejectedValue(err);
    render(<RegistryAdminPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Publish" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("1 problem");
    expect(screen.getByText(/unknown type no_such/)).toBeInTheDocument();

    registry.overview.mockResolvedValue(overview());
    registry.rollback.mockResolvedValue({ version: 0 });
    await userEvent.click(await screen.findByRole("button", { name: "Discard sandbox" }));
    registry.discardSandbox.mockResolvedValue({});
    await userEvent.click(screen.getByRole("button", { name: "Roll back" }));
    expect(registry.rollback).toHaveBeenCalled();
  });
});
