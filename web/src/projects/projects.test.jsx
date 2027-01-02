import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router-dom";

vi.mock("../api.js", () => ({
  projects: {
    list: vi.fn(), get: vi.fn(), create: vi.fn(), update: vi.fn(), setMembers: vi.fn(), move: vi.fn(), cost: vi.fn(), costCsvPath: (r) => `/api/projects/${r}/cost.csv`, costCsv: vi.fn(),
    graph: vi.fn(), progress: vi.fn(), alerts: vi.fn(), expenses: vi.fn(), addExpense: vi.fn(), removeExpense: vi.fn(), products: vi.fn(), people: vi.fn(), teamMembers: vi.fn(), customers: vi.fn(),
  },
  auth: { me: vi.fn() },
}));
const success = vi.fn();
vi.mock("../feedback/FeedbackProvider.jsx", () => ({ useFeedback: () => ({ success }) }));

import { projects } from "../api.js";
import { ProjectList } from "./ProjectList.tsx";
import { ProjectPage } from "./ProjectPage.tsx";

const project = (over = {}) => ({ id: 3, number: "PRJ-000003", name: "Riverside pumps", customer: "Riverside Water", contract_ref: "RW-1", status: "IN_PRODUCTION", due_date: "2027-03-14", manager: { user_id: 5, name: "Pat Planner" }, members: [{ user_id: 6, name: "Bo Buyer" }], ...over });
const cost = {
  currency: "USD", contract: { won: 33200, open: 0 },
  material: { actual: 600, planned: 900, lines: [{ source_type: "proc_invoice", source_ref: "INV-1", label: "BOLT-M12 x 60", quantity: 60, unit_cost: 10, amount: 600, basis: "invoice" }] },
  labour: { actual: 60, planned: 120, lines: [] }, other: { actual: 350, planned: 0, lines: [] },
  total: { actual: 1010, planned: 1020 }, margin: { actual: 32190, planned: 32180, actual_percent: 97, planned_percent: 96.9 },
};
const graph = { stages: [{ key: "project", label: "Project", count: 1 }, { key: "production", label: "Production", count: 1 }], nodes: [
  { id: "project:3", type: "project", number: "PRJ-000003", label: "Riverside pumps", stage: "project", href: "/projects/PRJ-000003" },
  { id: "mes_work_order:9", type: "mes_work_order", number: "WO-000009", label: "Shaft", stage: "production", href: "/production?wo=WO-000009" },
], edges: [{ from: "project:3", to: "mes_work_order:9", kind: "makes" }] };

beforeEach(() => {
  vi.clearAllMocks();
  projects.list.mockResolvedValue({ items: [project(), project({ id: 4, number: "PRJ-000004", name: "Valley", customer: "Valley Irrigation", status: "ENQUIRY" })], total: 2 });
  projects.get.mockResolvedValue(project());
  projects.cost.mockResolvedValue(cost);
  projects.graph.mockResolvedValue(graph);
  projects.progress.mockResolvedValue({ orders: { by_status: { OPEN: 2 } }, work_orders: { done: 1, in_progress: 1, late: 1, total: 3 }, shortages: [], dispatches: [] });
  projects.alerts.mockResolvedValue({ items: [{ kind: "plan_alert", title: "Order late: SHF-100", cause: "Steelco is late.", href: "/events/7" }] });
  projects.expenses.mockResolvedValue({ items: [] });
  projects.products.mockResolvedValue({ owned: [], used: [] });
  projects.customers.mockResolvedValue({ items: [{ customer: "Riverside Water", projects: 1 }, { customer: "Valley Irrigation", projects: 2 }] });
  projects.teamMembers.mockResolvedValue({ items: [{ user_id: 5, name: "Pat Planner", username: "pat" }, { user_id: 6, name: "Bo Buyer", username: "bo" }] });
  projects.people.mockResolvedValue({ items: [{ user_id: 5, name: "Pat Planner", username: "pat" }, { user_id: 6, name: "Bo Buyer", username: "bo" }, { user_id: 7, name: "Sam Sales", username: "sam" }] });
});

const page = (path = "/projects/PRJ-000003") =>
  render(<MemoryRouter initialEntries={[path]}><Routes><Route path="/projects/:ref" element={<ProjectPage />} /><Route path="*" element={<p>elsewhere</p>} /></Routes></MemoryRouter>);

describe("projects", () => {
  it("lists projects and opens a new one", async () => {
    projects.create.mockResolvedValue(project({ id: 5, number: "PRJ-000005", name: "Coast", status: "ENQUIRY" }));
    const user = userEvent.setup();
    render(<MemoryRouter><ProjectList /></MemoryRouter>);
    expect(await screen.findByText("PRJ-000003 · Riverside pumps")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "New project" }));
    const form = await screen.findByRole("form", { name: "New project" });
    await user.click(within(form).getByRole("button", { name: "Open project" }));
    expect(await within(form).findByText("Give the project a name and a customer.")).toBeInTheDocument();
    await user.type(within(form).getByLabelText("Name"), "Coast");
    await user.type(within(form).getByLabelText("Customer"), "Coast Water");
    await user.click(within(form).getByRole("button", { name: "Open project" }));
    await waitFor(() => expect(projects.create).toHaveBeenCalledWith(expect.objectContaining({ name: "Coast", customer: "Coast Water" })));
  });

  it("the page shows value, cost and margin, and the graph's stages", async () => {
    page();
    expect(await screen.findByRole("heading", { name: /Riverside pumps/ })).toBeInTheDocument();
    expect(await screen.findByText("USD 33,200.00")).toBeInTheDocument();
    expect(screen.getByText("USD 1,010.00")).toBeInTheDocument();
    expect(screen.getByText("97%")).toBeInTheDocument();
    expect(await screen.findByRole("group", { name: "Production" })).toBeInTheDocument();
  });

  it("a graph node opens its record", async () => {
    const user = userEvent.setup();
    page();
    await user.click(await screen.findByRole("button", { name: /WO-000009/ }));
    expect(await screen.findByText("elsewhere")).toBeInTheDocument();
  });

  it("shows the cost by kind and what the project is waiting on", async () => {
    const user = userEvent.setup();
    page();
    await user.click(await screen.findByRole("tab", { name: "Cost and margin" }));
    const table = await screen.findByRole("table", { name: "Cost and margin" });
    expect(within(table).getByText("Material")).toBeInTheDocument();
    expect(within(table).getByText("USD 900.00")).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Alerts" }));
    expect(await screen.findByRole("link", { name: "Order late: SHF-100" })).toHaveAttribute("href", "/events/7");
  });

  it("records an expense and shows it", async () => {
    projects.addExpense.mockResolvedValue({ id: 1, kind: "FREIGHT", description: "Truck", amount: 80, spent_on: "2027-01-05" });
    const user = userEvent.setup();
    page();
    await user.click(await screen.findByRole("tab", { name: "Expenses" }));
    const form = await screen.findByRole("form", { name: "New expense" });
    await user.type(within(form).getByLabelText("Description"), "Truck");
    await user.clear(within(form).getByLabelText("Amount"));
    await user.type(within(form).getByLabelText("Amount"), "80");
    await user.selectOptions(within(form).getByLabelText("Kind"), "FREIGHT");
    await user.click(within(form).getByRole("button", { name: "Add expense" }));
    await waitFor(() => expect(projects.addExpense).toHaveBeenCalledWith("PRJ-000003", expect.objectContaining({ kind: "FREIGHT", description: "Truck", amount: 80 })));
  });

  it("the sales head closes a project, with a reason", async () => {
    projects.move.mockResolvedValue(project({ status: "CLOSED" }));
    const user = userEvent.setup();
    page();
    await user.click(await screen.findByRole("button", { name: "Close project" }));
    await user.type(await screen.findByLabelText("Reason"), "All delivered");
    await user.click(screen.getByRole("button", { name: "Close it" }));
    await waitFor(() => expect(projects.move).toHaveBeenCalledWith("PRJ-000003", "close", "All delivered"));
  });
});

describe("the project list's team", () => {
  it("filters by customer, together with a team member, and back to all customers", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><ProjectList /></MemoryRouter>);
    const customer = await screen.findByLabelText("Customer");
    await waitFor(() => expect(within(customer).getByRole("option", { name: "Valley Irrigation (2)" })).toBeInTheDocument());
    await user.selectOptions(customer, "Valley Irrigation");
    await waitFor(() => expect(projects.list).toHaveBeenLastCalledWith("?status=ENQUIRY%2CQUOTED%2CWON%2CIN_PRODUCTION%2CDELIVERED&customer=Valley+Irrigation"));
    const who = await screen.findByLabelText("Team member");
    await waitFor(() => expect(within(who).getByRole("option", { name: "Bo Buyer" })).toBeInTheDocument());
    await user.selectOptions(who, "6");
    await waitFor(() => expect(projects.list).toHaveBeenLastCalledWith("?status=ENQUIRY%2CQUOTED%2CWON%2CIN_PRODUCTION%2CDELIVERED&customer=Valley+Irrigation&person=6"));
    await user.selectOptions(customer, "");
    await waitFor(() => expect(projects.list).toHaveBeenLastCalledWith("?status=ENQUIRY%2CQUOTED%2CWON%2CIN_PRODUCTION%2CDELIVERED&person=6"));
  });

  it("says when a customer has no project in this view", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><ProjectList /></MemoryRouter>);
    const customer = await screen.findByLabelText("Customer");
    await waitFor(() => expect(within(customer).getByRole("option", { name: "Valley Irrigation (2)" })).toBeInTheDocument());
    projects.list.mockResolvedValue({ items: [], total: 0 });
    await user.selectOptions(customer, "Valley Irrigation");
    expect(await screen.findByText("Valley Irrigation has no project in this view.")).toBeInTheDocument();
  });

  it("leaves the customer filter out when the customers cannot be listed", async () => {
    projects.customers.mockRejectedValue(new Error("Forbidden"));
    render(<MemoryRouter><ProjectList /></MemoryRouter>);
    expect(await screen.findByText("PRJ-000003 · Riverside pumps")).toBeInTheDocument();
    await waitFor(() => expect(projects.customers).toHaveBeenCalled());
    expect(screen.queryByLabelText("Customer")).toBeNull();
    expect(await screen.findByLabelText("Team member")).toBeInTheDocument();
  });

  it("filters by a team member, with the open projects view, and back to anyone", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><ProjectList /></MemoryRouter>);
    const who = await screen.findByLabelText("Team member");
    await waitFor(() => expect(within(who).getByRole("option", { name: "Bo Buyer" })).toBeInTheDocument());
    await user.selectOptions(who, "6");
    await waitFor(() => expect(projects.list).toHaveBeenLastCalledWith("?status=ENQUIRY%2CQUOTED%2CWON%2CIN_PRODUCTION%2CDELIVERED&person=6"));
    await user.selectOptions(who, "");
    await waitFor(() => expect(projects.list).toHaveBeenLastCalledWith("?status=ENQUIRY%2CQUOTED%2CWON%2CIN_PRODUCTION%2CDELIVERED"));
  });

  it("says when the chosen person is on no project in this view", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><ProjectList /></MemoryRouter>);
    const who = await screen.findByLabelText("Team member");
    await waitFor(() => expect(within(who).getByRole("option", { name: "Bo Buyer" })).toBeInTheDocument());
    projects.list.mockResolvedValue({ items: [], total: 0 });
    await user.selectOptions(who, "6");
    expect(await screen.findByText("Bo Buyer is not on any project in this view.")).toBeInTheDocument();
  });

  it("leaves the filter out when the team members cannot be listed", async () => {
    projects.teamMembers.mockRejectedValue(new Error("Forbidden"));
    render(<MemoryRouter><ProjectList /></MemoryRouter>);
    expect(await screen.findByText("PRJ-000003 · Riverside pumps")).toBeInTheDocument();
    await waitFor(() => expect(projects.teamMembers).toHaveBeenCalled());
    expect(screen.queryByLabelText("Team member")).toBeNull();
  });

  it("shows each project's manager and team, the first three names and how many more", async () => {
    const many = [["Bo Buyer", 6], ["Sam Sales", 7], ["Ida Inspector", 8], ["Mo Maker", 9], ["Fay Finance", 10]].map(([name, user_id]) => ({ user_id, name }));
    projects.list.mockResolvedValue({ items: [
      project(),
      project({ id: 4, number: "PRJ-000004", name: "Valley", members: many }),
      project({ id: 5, number: "PRJ-000005", name: "Coast", manager: null, members: [] }),
    ], total: 3 });
    render(<MemoryRouter><ProjectList /></MemoryRouter>);
    const row = async (number) => (await screen.findByText(new RegExp(`^${number} · `))).closest("[data-project]");
    expect(within(await row("PRJ-000003")).getByText("Manager: Pat Planner · Team: Bo Buyer")).toBeInTheDocument();
    expect(within(await row("PRJ-000004")).getByText("Manager: Pat Planner · Team: Bo Buyer, Sam Sales, Ida Inspector and 2 more")).toBeInTheDocument();
    const coast = await row("PRJ-000005");
    expect(within(coast).queryByText(/Manager:|Team:/)).toBeNull();
    expect(within(await row("PRJ-000003")).getByText("Riverside Water · RW-1 · due 2027-03-14")).toBeInTheDocument();
  });
});

describe("the new project form's team", () => {
  const openForm = async (user) => {
    render(<MemoryRouter><ProjectList /></MemoryRouter>);
    await user.click(await screen.findByRole("button", { name: "New project" }));
    return screen.findByRole("form", { name: "New project" });
  };

  it("opens the project with the chosen manager and team", async () => {
    projects.create.mockResolvedValue(project({ id: 5, number: "PRJ-000005", name: "Coast", status: "ENQUIRY" }));
    const user = userEvent.setup();
    const form = await openForm(user);
    await user.type(within(form).getByLabelText("Name"), "Coast");
    await user.type(within(form).getByLabelText("Customer"), "Coast Water");
    await user.selectOptions(await within(form).findByLabelText("Project manager"), "5");
    await user.type(within(form).getByLabelText("Find a person"), "sa");
    await user.click(within(form).getByRole("checkbox", { name: "Sam Sales" }));
    await user.click(within(form).getByRole("button", { name: "Open project" }));
    await waitFor(() => expect(projects.create).toHaveBeenCalledWith({ name: "Coast", customer: "Coast Water", manager_user_id: 5, members: [7] }));
  });

  it("sends no manager or team when none is chosen", async () => {
    projects.create.mockResolvedValue(project({ id: 5, number: "PRJ-000005" }));
    const user = userEvent.setup();
    const form = await openForm(user);
    expect(await within(form).findByLabelText("Project manager")).toHaveValue("");
    await user.type(within(form).getByLabelText("Name"), "Coast");
    await user.type(within(form).getByLabelText("Customer"), "Coast Water");
    await user.click(within(form).getByRole("button", { name: "Open project" }));
    await waitFor(() => expect(projects.create).toHaveBeenCalledWith({ name: "Coast", customer: "Coast Water" }));
  });

  it("still opens a project when the people cannot be listed, without the team fields", async () => {
    projects.people.mockRejectedValue(Object.assign(new Error("Forbidden"), { status: 403 }));
    projects.create.mockResolvedValue(project({ id: 5, number: "PRJ-000005" }));
    const user = userEvent.setup();
    const form = await openForm(user);
    await user.type(within(form).getByLabelText("Name"), "Coast");
    await user.type(within(form).getByLabelText("Customer"), "Coast Water");
    await waitFor(() => expect(projects.people).toHaveBeenCalled());
    expect(within(form).queryByLabelText("Project manager")).toBeNull();
    await user.click(within(form).getByRole("button", { name: "Open project" }));
    await waitFor(() => expect(projects.create).toHaveBeenCalledWith({ name: "Coast", customer: "Coast Water" }));
  });
});

describe("the project team", () => {
  it("changes the manager and the team, saves both and shows the new team", async () => {
    projects.update.mockResolvedValue(project({ manager: { user_id: 7, name: "Sam Sales" } }));
    projects.setMembers.mockResolvedValue(project({ manager: { user_id: 7, name: "Sam Sales" }, members: [{ user_id: 5, name: "Pat Planner" }] }));
    const user = userEvent.setup();
    page();
    await user.click(await screen.findByRole("tab", { name: "Team" }));
    const manager = await screen.findByLabelText("Project manager");
    expect(manager).toHaveValue("5");
    expect(screen.getByRole("checkbox", { name: "Bo Buyer" })).toBeChecked();
    await user.selectOptions(manager, "7");
    await user.click(screen.getByRole("checkbox", { name: "Bo Buyer" }));
    await user.click(screen.getByRole("checkbox", { name: "Pat Planner" }));
    await user.click(screen.getByRole("button", { name: "Save team" }));
    await waitFor(() => expect(projects.setMembers).toHaveBeenCalledWith("PRJ-000003", [5]));
    expect(projects.update).toHaveBeenCalledWith("PRJ-000003", { manager_user_id: 7 });
    expect(success).toHaveBeenCalled();
    await waitFor(() => expect(projects.get).toHaveBeenCalledTimes(2));
  });

  it("finds people by name in a long list", async () => {
    const user = userEvent.setup();
    page();
    await user.click(await screen.findByRole("tab", { name: "Team" }));
    await user.type(await screen.findByLabelText("Find a person"), "sam");
    expect(screen.getByRole("checkbox", { name: "Sam Sales" })).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: "Pat Planner" })).toBeNull();
    expect(screen.getByRole("checkbox", { name: "Bo Buyer" })).toBeChecked();
  });

  it("does not save when nothing changed, and a manager left unchanged is not sent", async () => {
    projects.setMembers.mockResolvedValue(project({ members: [{ user_id: 6, name: "Bo Buyer" }, { user_id: 7, name: "Sam Sales" }] }));
    const user = userEvent.setup();
    page();
    await user.click(await screen.findByRole("tab", { name: "Team" }));
    const save = await screen.findByRole("button", { name: "Save team" });
    expect(save).toBeDisabled();
    await user.click(screen.getByRole("checkbox", { name: "Sam Sales" }));
    await user.click(save);
    await waitFor(() => expect(projects.setMembers).toHaveBeenCalledWith("PRJ-000003", [6, 7]));
    expect(projects.update).not.toHaveBeenCalled();
  });

  it("is read-only for someone who may not change the team, and on a closed project", async () => {
    projects.people.mockRejectedValue(Object.assign(new Error("Forbidden"), { status: 403 }));
    const user = userEvent.setup();
    page();
    await user.click(await screen.findByRole("tab", { name: "Team" }));
    expect(await screen.findByText("Manager: Pat Planner")).toBeInTheDocument();
    expect(screen.getByText("Team: Bo Buyer")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save team" })).toBeNull();
  });

  it("keeps a manager or team member who is no longer active visible, so they can be taken off", async () => {
    projects.people.mockResolvedValue({ items: [{ user_id: 5, name: "Pat Planner", username: "pat" }, { user_id: 7, name: "Sam Sales", username: "sam" }] });
    projects.setMembers.mockResolvedValue(project({ members: [] }));
    const user = userEvent.setup();
    page();
    await user.click(await screen.findByRole("tab", { name: "Team" }));
    const gone = await screen.findByRole("checkbox", { name: "Bo Buyer (inactive)" });
    expect(gone).toBeChecked();
    await user.click(gone);
    await user.click(screen.getByRole("button", { name: "Save team" }));
    await waitFor(() => expect(projects.setMembers).toHaveBeenCalledWith("PRJ-000003", []));
  });

  it("shows a closed project's team without the editor", async () => {
    projects.get.mockResolvedValue(project({ status: "CLOSED" }));
    const user = userEvent.setup();
    page();
    await user.click(await screen.findByRole("tab", { name: "Team" }));
    expect(await screen.findByText("Manager: Pat Planner")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save team" })).toBeNull();
    expect(projects.people).not.toHaveBeenCalled();
  });

  it("says what went wrong when the team cannot be saved, and keeps the choices", async () => {
    projects.setMembers.mockRejectedValue(new Error("Team member 7 is not an active user of this customer"));
    const user = userEvent.setup();
    page();
    await user.click(await screen.findByRole("tab", { name: "Team" }));
    await user.click(await screen.findByRole("checkbox", { name: "Sam Sales" }));
    await user.click(screen.getByRole("button", { name: "Save team" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("not an active user");
    expect(screen.getByRole("checkbox", { name: "Sam Sales" })).toBeChecked();
  });
});
