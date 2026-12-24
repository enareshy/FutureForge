import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  iam: {
    groups: vi.fn(),
    orgs: vi.fn(),
    createGroup: vi.fn(),
    orgTree: vi.fn(),
    hierarchy: vi.fn(),
    createOrganization: vi.fn(),
  },
  referenceData: {
    meta: vi.fn(),
    metrics: vi.fn(),
    dashboard: vi.fn(),
    domains: vi.fn(),
    approvals: vi.fn(),
    exports: vi.fn(),
    imports: vi.fn(),
    search: vi.fn(),
    createItem: vi.fn(),
  },
}));

import { iam, referenceData } from "../api.js";
import GroupsPage from "./GroupsPage.jsx";
import OrganizationsPage from "./OrganizationsPage.jsx";
import ReferenceDataPage from "./ReferenceDataPage.jsx";
import { FeedbackProvider } from "../feedback/FeedbackProvider.jsx";

const validation = (field, msg) =>
  Object.assign(new Error("Request validation failed"), {
    status: 422,
    method: "POST",
    details: { errors: [{ loc: ["body", field], msg }] },
  });

describe("GroupsPage create form", () => {
  beforeEach(() => {
    iam.groups.mockResolvedValue({ items: [{ id: 7, name: "Ops", code: "ops", member_count: 2 }], total: 1 });
    iam.orgs.mockResolvedValue({ items: [{ id: 3, name: "Acme" }] });
  });

  it("requires name and code and sends nothing until valid", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><GroupsPage /></MemoryRouter>);
    await screen.findByRole("link", { name: "Ops" });
    await user.click(screen.getAllByRole("button", { name: "New group" })[0]);
    await user.click(screen.getByRole("button", { name: "Create" }));
    expect(iam.createGroup).not.toHaveBeenCalled();
    expect(screen.getByText("Name is required.")).toBeInTheDocument();
    expect(screen.getByText("Code is required.")).toBeInTheDocument();
  });

  it("posts the same payload as before and resets the form", async () => {
    const user = userEvent.setup();
    iam.createGroup.mockResolvedValue({});
    render(<MemoryRouter><GroupsPage /></MemoryRouter>);
    await screen.findByRole("link", { name: "Ops" });
    await user.click(screen.getAllByRole("button", { name: "New group" })[0]);
    await user.type(screen.getByLabelText(/^Name/), "Quality");
    await user.type(screen.getByLabelText(/^Code/), "qa");
    await user.selectOptions(screen.getByLabelText(/^Parent group/), "7");
    await user.selectOptions(screen.getByLabelText(/^Organization/), "3");
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(iam.createGroup).toHaveBeenCalledTimes(1));
    expect(iam.createGroup).toHaveBeenCalledWith({
      name: "Quality",
      code: "qa",
      description: "",
      parent_id: 7,
      organization_id: 3,
    });
    await waitFor(() => expect(screen.queryByLabelText(/^Name/)).toBeNull());
    await user.click(screen.getAllByRole("button", { name: "New group" })[0]);
    expect(screen.getByLabelText(/^Name/)).toHaveValue("");
  });

  it("shows server validation against the field", async () => {
    const user = userEvent.setup();
    iam.createGroup.mockRejectedValue(validation("code", "Value error, Code already in use"));
    render(<MemoryRouter><GroupsPage /></MemoryRouter>);
    await screen.findByRole("link", { name: "Ops" });
    await user.click(screen.getAllByRole("button", { name: "New group" })[0]);
    await user.type(screen.getByLabelText(/^Name/), "Dup");
    await user.type(screen.getByLabelText(/^Code/), "ops");
    await user.click(screen.getByRole("button", { name: "Create" }));
    expect((await screen.findAllByText("Code already in use.")).length).toBeGreaterThan(0);
    expect(screen.getByLabelText(/^Code/)).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByLabelText(/^Name/)).toHaveValue("Dup");
  });
});

describe("OrganizationsPage create form", () => {
  beforeEach(() => {
    iam.orgTree.mockResolvedValue({ items: [{ id: 1, name: "Root", code: "r", kind: "company", status: "active", children: [] }], total: 1 });
    iam.orgs.mockResolvedValue({ items: [{ id: 1, name: "Root", kind: "company" }] });
    iam.hierarchy.mockResolvedValue({ levels: [{ code: "company", name: "Company" }, { code: "plant", name: "Plant" }] });
  });

  it("defaults the level from the hierarchy and posts the unchanged payload", async () => {
    const user = userEvent.setup();
    iam.createOrganization.mockResolvedValue({});
    render(<MemoryRouter><OrganizationsPage /></MemoryRouter>);
    await user.click(screen.getByRole("button", { name: "New node" }));
    await waitFor(() => expect(screen.getByLabelText(/^Level/, { selector: "select[name=kind]" })).toHaveValue("company"));
    await user.type(screen.getByLabelText(/^Name/, { selector: "input" }), "Plant 1");
    await user.type(screen.getByLabelText(/^Code/, { selector: "input" }), "p1");
    await user.selectOptions(screen.getByLabelText(/^Level/, { selector: "select[name=kind]" }), "plant");
    await user.selectOptions(screen.getByLabelText(/^Parent/, { selector: "select[name=parent_id]" }), "1");
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(iam.createOrganization).toHaveBeenCalledTimes(1));
    expect(iam.createOrganization).toHaveBeenCalledWith({
      name: "Plant 1",
      code: "p1",
      kind: "plant",
      parent_id: 1,
      description: "",
    });
  });

  it("requires name and code and surfaces server errors", async () => {
    const user = userEvent.setup();
    iam.createOrganization.mockRejectedValue(validation("code", "Value error, Code already in use"));
    render(<MemoryRouter><OrganizationsPage /></MemoryRouter>);
    await user.click(screen.getByRole("button", { name: "New node" }));
    await waitFor(() => expect(screen.getByLabelText(/^Level/, { selector: "select[name=kind]" })).toHaveValue("company"));
    await user.click(screen.getByRole("button", { name: "Create" }));
    expect(iam.createOrganization).not.toHaveBeenCalled();
    expect(screen.getByText("Name is required.")).toBeInTheDocument();

    await user.type(screen.getByLabelText(/^Name/, { selector: "input" }), "X");
    await user.type(screen.getByLabelText(/^Code/, { selector: "input" }), "r");
    await user.click(screen.getByRole("button", { name: "Create" }));
    expect((await screen.findAllByText("Code already in use.")).length).toBeGreaterThan(0);
  });
});

describe("ReferenceDataPage create value form", () => {
  beforeEach(() => {
    referenceData.meta.mockResolvedValue({ item_statuses: ["draft", "active"] });
    referenceData.metrics.mockResolvedValue({ totals: {} });
    referenceData.dashboard.mockResolvedValue({});
    referenceData.domains.mockResolvedValue({ items: [{ id: 1, code: "COLOR", name: "Colour" }] });
    referenceData.approvals.mockResolvedValue({ items: [] });
    referenceData.exports.mockResolvedValue({ items: [] });
    referenceData.imports.mockResolvedValue({ items: [] });
    referenceData.search.mockResolvedValue({ items: [] });
  });

  async function openForm(user) {
    render(<FeedbackProvider><ReferenceDataPage /></FeedbackProvider>);
    await user.click(await screen.findByRole("tab", { name: "Values" }));
    await user.click(await screen.findByRole("button", { name: "New value" }));
    await screen.findByRole("heading", { name: "New value" });
    await waitFor(() => expect(field("domainCode").querySelectorAll("option").length).toBe(2));
  }
  const field = (name) => document.querySelector(`form [name="${name}"]`);

  it("rejects an end date before the start date without calling the API", async () => {
    const user = userEvent.setup();
    await openForm(user);
    await user.selectOptions(field("domainCode"), "COLOR");
    await user.type(field("code"), "RED");
    await user.type(field("effectiveFrom"), "2025-05-02");
    await user.type(field("effectiveTo"), "2025-05-01");
    await user.click(screen.getByRole("button", { name: "Create value" }));
    expect(referenceData.createItem).not.toHaveBeenCalled();
    expect(screen.getAllByText("Effective to must not be before Effective from.").length).toBeGreaterThan(0);
  });

  it("sends the unchanged snake_case payload and reports success", async () => {
    const user = userEvent.setup();
    referenceData.createItem.mockResolvedValue({});
    await openForm(user);
    await user.selectOptions(field("domainCode"), "COLOR");
    await user.type(field("code"), " RED ");
    await user.type(field("effectiveFrom"), "2025-01-01");
    await user.type(field("effectiveTo"), "2025-12-31");
    await user.click(screen.getByRole("button", { name: "Create value" }));
    await waitFor(() => expect(referenceData.createItem).toHaveBeenCalledTimes(1));
    expect(referenceData.createItem).toHaveBeenCalledWith({
      domain_code: "COLOR",
      code: "RED",
      name: "RED",
      description: undefined,
      status: "draft",
      scope_type: "GLOBAL",
      effective_from: "2025-01-01",
      effective_to: "2025-12-31",
    });
    expect(await screen.findByText("Value RED created.")).toBeInTheDocument();
  });

  it("maps server field names (snake_case) to the form fields", async () => {
    const user = userEvent.setup();
    referenceData.createItem.mockRejectedValue(validation("effective_to", "Value error, must be after effective_from"));
    await openForm(user);
    await user.selectOptions(field("domainCode"), "COLOR");
    await user.type(field("code"), "RED");
    await user.click(screen.getByRole("button", { name: "Create value" }));
    await waitFor(() => expect(field("effectiveTo")).toHaveAttribute("aria-invalid", "true"));
  });
});
