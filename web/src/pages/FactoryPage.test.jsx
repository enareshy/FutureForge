import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  mes: { factoryTree: vi.fn(), resources: vi.fn(), analytics: vi.fn(), availability: vi.fn(), createNode: vi.fn(), createResource: vi.fn(), updateNode: vi.fn(), updateResource: vi.fn() },
}));

vi.mock("../live/useLive.ts", () => ({ useLive: vi.fn(), useFloorLive: vi.fn() }));
import { mes } from "../api.js";
import FactoryPage from "./FactoryPage.jsx";

const node = (id, code, type, children = [], over = {}) => ({ id, code, name: `${code} name`, node_type: type, status: "ACTIVE", metadata: {}, children, ...over });
const tree = () => [node(1, "SITE-1", "SITE", [node(2, "HALL", "AREA", [node(3, "CELL-1", "CELL")]), node(4, "PAINT", "AREA")])];
const machine = (id, code, node_id, over = {}) => ({ id, code, name: `${code} name`, resource_type: "MACHINE", status: "ACTIVE", node_id, metadata: {}, manufacturer: "Okuma", model: "LB3000", capacity_per_hour: 12, ...over });

beforeEach(() => {
  vi.clearAllMocks();
  mes.factoryTree.mockResolvedValue({ items: tree() });
  mes.resources.mockResolvedValue({ items: [machine(1, "CNC-1", 3), machine(2, "CNC-2", 3, { status: "MAINTENANCE" })] });
  mes.analytics.mockResolvedValue({ groups: [{ key: "CNC-1", executions: 2, yield: 0.9, run_minutes: 100, downtime_minutes: 10, oee: 0.5 }, { key: "ELSEWHERE", executions: 1, oee: 0.2 }] });
  mes.availability.mockImplementation(async (ref) => ({ machine: ref, last_state: "RUN", run_percent: 71.5, observed_minutes: 600 }));
});

describe("FactoryPage", () => {
  it("shows the tree, selects the first site, and draws its floor plan with every node and machine", async () => {
    render(<FactoryPage />);
    const tr = await screen.findByRole("navigation", { name: "Factory tree" });
    expect(within(tr).getByText("CELL-1")).toBeInTheDocument();
    const plan = await screen.findByRole("group", { name: /Floor plan/ });
    const parts = within(plan).getAllByRole("button").map((b) => b.getAttribute("aria-label"));
    expect(parts).toEqual(expect.arrayContaining(["site SITE-1", "area HALL", "cell CELL-1", "machine CNC-1", "machine CNC-2, not active", "area PAINT"]));
    expect(screen.getByText(/2 machines, 1 active, 1 not active/)).toBeInTheDocument();
  });

  it("highlights the zone of the node you pick, in the plan and the tree, and narrows to what is below it", async () => {
    const user = userEvent.setup();
    render(<FactoryPage />);
    const tr = await screen.findByRole("navigation", { name: "Factory tree" });
    await user.click(within(tr).getByRole("button", { name: /HALL/ }));
    expect(within(tr).getByRole("button", { name: /HALL/ })).toHaveAttribute("aria-current", "true");
    const plan = await screen.findByRole("group", { name: /Floor plan/ });
    expect(within(plan).queryByLabelText("area PAINT")).toBeNull();
    expect(within(plan).getByLabelText("cell CELL-1")).toBeInTheDocument();
  });

  it("selects a node by clicking its box in the plan, and a machine means its cell", async () => {
    const user = userEvent.setup();
    render(<FactoryPage />);
    const plan = await screen.findByRole("group", { name: /Floor plan/ });
    await user.click(within(plan).getByLabelText("machine CNC-1"));
    expect(screen.getByRole("region", { name: "Node CELL-1" })).toBeInTheDocument();
  });

  it("lists the resources, the KPIs of its machines only, and their availability", async () => {
    const user = userEvent.setup();
    render(<FactoryPage />);
    await screen.findByRole("group", { name: /Floor plan/ });
    await user.click(screen.getByRole("tab", { name: "Resources" }));
    const table = await screen.findByRole("table", { name: "Resources" });
    expect(within(table).getByText("CNC-2")).toBeInTheDocument();
    expect(within(table).getAllByText("Okuma LB3000")).toHaveLength(2);
    await user.click(screen.getByRole("tab", { name: "KPIs" }));
    const kpis = await screen.findByRole("table", { name: "KPIs by machine" });
    expect(within(kpis).getByText("CNC-1")).toBeInTheDocument();
    expect(within(kpis).queryByText("ELSEWHERE")).toBeNull();
    await user.click(screen.getByRole("tab", { name: "Availability" }));
    const av = await screen.findByRole("table", { name: /Availability/ });
    expect(within(av).getAllByText("RUN")).toHaveLength(2);
    expect(within(av).getAllByText("71.5%")).toHaveLength(2);
  });

  it("adds a node under the selected one after checking the form, and reloads", async () => {
    mes.createNode.mockResolvedValue({});
    const user = userEvent.setup();
    render(<FactoryPage />);
    await screen.findByRole("group", { name: /Floor plan/ });
    await user.click(screen.getByRole("tab", { name: "Edit" }));
    const form = screen.getByRole("region", { name: "Add under this node" });
    await user.click(within(form).getByRole("button", { name: "Add" }));
    expect(await screen.findByText("Give a code.")).toBeInTheDocument();
    expect(mes.createNode).not.toHaveBeenCalled();
    await user.type(within(form).getByLabelText("Code"), "BAY-1");
    await user.type(within(form).getByLabelText("Name"), "Bay one");
    await user.click(within(form).getByRole("button", { name: "Add" }));
    await waitFor(() => expect(mes.createNode).toHaveBeenCalledWith({ node_type: "AREA", code: "BAY-1", name: "Bay one", parent_id: 1 }));
    await waitFor(() => expect(mes.factoryTree).toHaveBeenCalledTimes(2));
  });

  it("adds a machine with the skills it takes to run it", async () => {
    mes.createResource.mockResolvedValue({});
    const user = userEvent.setup();
    render(<FactoryPage />);
    await screen.findByRole("group", { name: /Floor plan/ });
    await user.click(screen.getByRole("tab", { name: "Edit" }));
    const form = screen.getByRole("region", { name: "Add under this node" });
    await user.selectOptions(within(form).getByLabelText("What"), "resource");
    await user.type(within(form).getByLabelText("Code"), "CNC-9");
    await user.type(within(form).getByLabelText("Name"), "New CNC");
    await user.type(within(form).getByLabelText(/Skills needed to run it/), "cnc, safety");
    await user.click(within(form).getByRole("button", { name: "Add" }));
    await waitFor(() => expect(mes.createResource).toHaveBeenCalledWith({ resource_type: "MACHINE", code: "CNC-9", name: "New CNC", node_id: 1, skills: ["cnc", "safety"] }));
  });

  it("saves a place for a resource, keeping the rest of its metadata", async () => {
    mes.resources.mockResolvedValue({ items: [machine(1, "CNC-1", 1, { metadata: { note: "keep" } })] });
    mes.updateResource.mockResolvedValue({});
    const user = userEvent.setup();
    render(<FactoryPage />);
    await screen.findByRole("group", { name: /Floor plan/ });
    await user.click(screen.getByRole("tab", { name: "Edit" }));
    const form = screen.getByRole("region", { name: "Place on the floor plan" });
    await user.click(within(form).getByRole("button", { name: "Save place" }));
    expect(await screen.findByText("Give x.")).toBeInTheDocument();
    await user.selectOptions(within(form).getByLabelText("Place"), "1");
    for (const [label, value] of [["X", "4"], ["Y", "6"], ["Width", "3"], ["Depth", "2"]]) await user.type(within(form).getByLabelText(label), value);
    await user.click(within(form).getByRole("button", { name: "Save place" }));
    await waitFor(() => expect(mes.updateResource).toHaveBeenCalledWith(1, { metadata: { note: "keep", layout: { x: 4, y: 6, w: 3, d: 2 } } }));
  });

  it("says so when there is no factory", async () => {
    mes.factoryTree.mockResolvedValue({ items: [] });
    render(<FactoryPage />);
    expect(await screen.findByText("No factory yet")).toBeInTheDocument();
  });
});
