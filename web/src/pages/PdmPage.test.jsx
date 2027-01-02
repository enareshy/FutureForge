import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => {
  const fn = () => vi.fn(async () => ({ items: [] }));
  return {
    properties: { columns: vi.fn(async () => ({ definitions: [], defaults: [], values: {} })), get: vi.fn(async () => ({ definitions: [], values: {} })), set: vi.fn() },
    access: { shares: vi.fn(async () => ({ items: [] })) },
    iam: { users: fn(), groups: fn(), roles: fn(), orgs: fn() },
    projects: { list: async () => ({ items: [{ id: 3, number: "PRJ-000003", name: "Riverside pumps", customer: "Riverside Water", status: "WON" }] }), copyProduct: vi.fn() },
    pdm: {
      meta: vi.fn(async () => ({})), health: vi.fn(async () => ({ checks: [{ name: "pdm_items", status: "ok" }, { name: "pdm_baselines", status: "ok" }] })),
      metrics: vi.fn(async () => ({ totals: { items: 2, revisions: 1, baselines: 0 } })), configuration: vi.fn(async () => ({})),
      items: vi.fn(), item: vi.fn(), revisionRules: fn(), configurationRules: fn(), baselines: fn(), validationRules: fn(), validationResults: fn(),
      itemRevisions: vi.fn(), itemStructure: vi.fn(async () => ({ nodes: [], node_count: 0 })), itemWhereUsed: vi.fn(async () => ({ nodes: [] })),
      setItemStatus: vi.fn(async () => ({})), createItem: vi.fn(), createRevision: vi.fn(async () => ({ id: 9 })), setRevisionStatus: vi.fn(async () => ({})),
      reviseRevision: vi.fn(), revisionValidate: vi.fn(), createBaseline: vi.fn(), history: fn(), seed: vi.fn(), setConfiguration: vi.fn(),
    },
  };
});

import { pdm } from "../api.js";
import PdmPage from "./PdmPage.jsx";

const HOUSING = { id: 1, item_ref: "PDM-1", item_number: "HSG-100", name: "Pump housing", item_type: "PART", status: "IN_WORK" };
const SEAL = { id: 2, item_ref: "PDM-2", item_number: "SEAL-4", name: "Seal", item_type: "PART", status: "RELEASED" };
const show = (url = "/pdm") => render(<MemoryRouter initialEntries={[url]}><PdmPage /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  pdm.items.mockResolvedValue({ items: [HOUSING, SEAL] });
  pdm.itemRevisions.mockResolvedValue({ items: [{ id: 5, revision_ref: "REV-5", revision_number: "A1", status: "DRAFT", created_at: "2026-12-01T10:00:00" }] });
});

describe("product data: items list and record", () => {
  it("lists items with type and status in words, and filters by search", async () => {
    const user = userEvent.setup();
    show();
    const table = await screen.findByRole("table", { name: "Items" });
    expect(within(table).getByText("Pump housing")).toBeInTheDocument();
    expect(within(table).getByText("In work")).toBeInTheDocument();
    await user.type(screen.getByLabelText("Search items"), "seal");
    expect(within(table).queryByText("Pump housing")).toBeNull();
    expect(within(table).getByText("Seal")).toBeInTheDocument();
  });

  it("opens an item on its revisions, and releases it from the header", async () => {
    const user = userEvent.setup();
    show();
    await user.click(await screen.findByRole("button", { name: "Open HSG-100" }));
    expect(await screen.findByRole("heading", { name: "Pump housing" })).toBeInTheDocument();
    const revisions = await screen.findByRole("table", { name: "Revisions" });
    expect(within(revisions).getByText("A1")).toBeInTheDocument();
    await user.click(within(screen.getByRole("group", { name: "Item status" })).getByRole("button", { name: "Release" }));
    await waitFor(() => expect(pdm.setItemStatus).toHaveBeenCalledWith("PDM-1", "RELEASED"));
    expect(await screen.findByText("HSG-100 is now released.")).toBeInTheDocument();
  });

  it("copies a product into a project to change it there, leaving the original", async () => {
    const { projects } = await import("../api.js");
    pdm.items.mockResolvedValue({ items: [HOUSING, SEAL] });
    pdm.item.mockResolvedValue(HOUSING);
    pdm.itemRevisions.mockResolvedValue({ items: [] });
    projects.copyProduct.mockResolvedValue({ item: { id: 7, item_number: "HSG-100-PRJ-000003", project: { number: "PRJ-000003" } }, bom: null, plan: { code: "MP-HSG-100-PRJ-000003" } });
    const user = userEvent.setup();
    show("/pdm?item=PDM-1");
    await user.click(await screen.findByRole("button", { name: "Copy for a project" }));
    const form = await screen.findByRole("form", { name: "Copy for a project" });
    await within(form).findByRole("option", { name: /PRJ-000003/ });
    await user.selectOptions(within(form).getByLabelText("Project"), "3");
    await user.click(within(form).getByRole("button", { name: "Copy it" }));
    await waitFor(() => expect(projects.copyProduct).toHaveBeenCalledWith("PRJ-000003", "HSG-100"));
  });

  it("starts a new revision with the next number filled in", async () => {
    const user = userEvent.setup();
    show("/pdm?item=PDM-1");
    await screen.findByRole("table", { name: "Revisions" });
    await user.click(screen.getByRole("button", { name: "New revision" }));
    expect(screen.getByLabelText("Revision")).toHaveValue("A2");
    await user.click(screen.getByRole("button", { name: "Create revision" }));
    await waitFor(() => expect(pdm.createRevision).toHaveBeenCalledWith("PDM-1", { revision_number: "A2" }));
  });

  it("releases a revision from its row", async () => {
    const user = userEvent.setup();
    show("/pdm?item=PDM-1");
    const revisions = await screen.findByRole("table", { name: "Revisions" });
    await user.click(within(revisions).getByRole("button", { name: "Release" }));
    await waitFor(() => expect(pdm.setRevisionStatus).toHaveBeenCalledWith("REV-5", "RELEASED"));
  });

  it("a product designed for a contract is created in its project", async () => {
    pdm.createItem.mockResolvedValue({ id: 3, item_ref: "PDM-3" });
    const user = userEvent.setup();
    show();
    await user.click(await screen.findByRole("button", { name: "New item" }));
    const form = await screen.findByRole("form", { name: "New item" });
    await user.type(within(form).getByLabelText("Item number"), "BRK-9");
    await user.type(within(form).getByLabelText("Name"), "Wall bracket");
    await within(form).findByRole("option", { name: /PRJ-000003/ });
    await user.selectOptions(within(form).getByLabelText("Project"), "3");
    await user.click(within(form).getByRole("button", { name: "Create item" }));
    await waitFor(() => expect(pdm.createItem).toHaveBeenCalledWith(expect.objectContaining({ item_number: "BRK-9", project_id: 3 })));
  });

  it("creates an item in a side panel and opens it", async () => {
    pdm.createItem.mockImplementation(async (body) => { pdm.items.mockResolvedValue({ items: [HOUSING, SEAL, { ...HOUSING, id: 3, item_ref: "PDM-3", item_number: body.item_number, name: body.name, status: "DRAFT" }] }); return { id: 3, item_ref: "PDM-3" }; });
    const user = userEvent.setup();
    show();
    await user.click(await screen.findByRole("button", { name: "New item" }));
    const form = await screen.findByRole("form", { name: "New item" });
    expect(within(form).getByRole("button", { name: "Create item" })).toBeDisabled();
    await user.type(within(form).getByLabelText("Item number"), "IMP-7");
    await user.type(within(form).getByLabelText("Name"), "Impeller");
    await user.click(within(form).getByRole("button", { name: "Create item" }));
    await waitFor(() => expect(pdm.createItem).toHaveBeenCalledWith({ item_number: "IMP-7", name: "Impeller", item_type: "PART", description: "" }));
    expect(await screen.findByRole("heading", { name: "Impeller" })).toBeInTheDocument();
  });

  it("settings sum the health checks up in one line", async () => {
    show("/pdm?view=settings");
    expect(await screen.findByText("All 2 checks pass")).toBeInTheDocument();
  });
});
