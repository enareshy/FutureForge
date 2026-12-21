import React from "react";
import { MemoryRouter } from "react-router-dom";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({ simulation: { status: vi.fn(), options: vi.fn(), list: vi.fn(), run: vi.fn(), get: vi.fn(), log: vi.fn(), cancel: vi.fn(), toPreview: vi.fn() } }));
import { simulation } from "../api.js";
import SimulationPage from "./SimulationPage.jsx";

const kpis = (over = {}) => ({ throughput_per_day: 10, on_time_percent: 50, late_orders: 6, lead_time_hours: 40, wip_average: 5, travel_metres_per_shift: 120, throughput_by_day: [8, 12], bottleneck: { station: "WELD-1", work_centre: "WELD", utilisation_percent: 91, queue_average: 3.2 }, machines: { "WELD-1": { utilisation_percent: 91, queue_average: 3.2, queue_max: 8, wait_hours: 12, starved_hours: 1, blocked_hours: 0, unmanned_hours: 2, down_hours: 4 } }, operators: { "OP-A": { utilisation_percent: 60, working_hours: 80, walked_metres: 500, shifts: 20 } }, explain: { bottleneck: "The busiest station.", throughput_per_day: "Good units per day." }, ...over });
const run = (id, name, over = {}) => ({ id, name, status: "Done", progress: 1, days: 30, seed: 1, changes: [], warnings: [], messages: [], error: "", kpis: kpis(), plan_preview_id: null, ...over });
const options = { work_centres: [{ code: "WELD", name: "Welding" }], machines: [{ code: "WELD-1", name: "Weld 1", x: 3, y: 4 }], fixtures: [], orders: [{ number: "WO-1", item: "P" }], items: ["P"], layout: {} };

beforeEach(() => {
  simulation.status.mockResolvedValue({ configured: true, ready: true, message: "" });
  simulation.options.mockResolvedValue(options);
  simulation.list.mockResolvedValue({ items: [] });
  sessionStorage.clear();
});
const page = () => render(<MemoryRouter><SimulationPage /></MemoryRouter>);

describe("the factory simulation screen", () => {
  it("is simple: a name, days and one Run simulation button, with the what-ifs behind More", async () => {
    page();
    expect(await screen.findByRole("button", { name: "Run simulation" })).toBeInTheDocument();
    expect(screen.getByLabelText("Days to simulate")).toHaveValue(30);
    expect(screen.queryByText("Add a what-if")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    expect(await screen.findByText("Add a what-if")).toBeInTheDocument();
    expect(screen.getByText(/nothing in your factory changes/i)).toBeInTheDocument();
  });

  it("runs the baseline and shows the new run with its progress", async () => {
    simulation.run.mockResolvedValue(run(1, "Baseline", { status: "Running", progress: 0.25, kpis: null }));
    page();
    await userEvent.click(await screen.findByRole("button", { name: "Run simulation" }));
    expect(simulation.run).toHaveBeenCalledWith({ name: "Baseline", days: 30, seed: 1, changes: [], layout: "published" });
    const row = await screen.findByText("Baseline");
    expect(row.closest("li")).toHaveTextContent("Running 25%");
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "25");
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
  });

  it("runs the draft layout when chosen, and will not offer a draft whose machines are not linked", async () => {
    simulation.options.mockResolvedValue({ ...options, layouts: { published: { version: 2 }, draft: { version: 5, unlinked: [] } } });
    simulation.run.mockResolvedValue(run(2, "Moved saw", { status: "Running", progress: 0, kpis: null }));
    page();
    await userEvent.click(await screen.findByRole("button", { name: "More" }));
    expect(await screen.findByLabelText(/Published \(version 2\)/)).toBeChecked();
    await userEvent.click(screen.getByLabelText(/Your draft \(version 5\)/));
    expect(screen.getByText("On your draft layout (version 5).")).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Scenario name"), "Moved saw");
    await userEvent.click(screen.getByRole("button", { name: "Run simulation" }));
    expect(simulation.run).toHaveBeenCalledWith(expect.objectContaining({ name: "Moved saw", layout: "draft" }));
  });

  it("says why a draft cannot be simulated yet", async () => {
    simulation.options.mockResolvedValue({ ...options, layouts: { published: { version: 2 }, draft: { version: 5, unlinked: ["New saw"] } } });
    page();
    await userEvent.click(await screen.findByRole("button", { name: "More" }));
    expect(await screen.findByLabelText(/Your draft \(version 5\)/)).toBeDisabled();
    expect(screen.getByText(/New saw is not linked to a work centre/)).toBeInTheDocument();
  });

  it("a what-if is added in words and sent with the run", async () => {
    simulation.run.mockResolvedValue(run(2, "Add a shift 14:00–22:00 at WELD", { kpis: kpis() }));
    page();
    await userEvent.click(await screen.findByRole("button", { name: "More" }));
    await screen.findByText("Add a what-if");
    await userEvent.selectOptions(screen.getByLabelText("Work centre"), "WELD");
    await userEvent.click(screen.getByRole("button", { name: "Add to this scenario" }));
    expect(screen.getByLabelText("What-ifs in this scenario")).toHaveTextContent("Add a shift 14:00–22:00 at WELD");
    await userEvent.click(screen.getByRole("button", { name: "Run simulation" }));
    const sent = simulation.run.mock.calls[0][0];
    expect(sent.changes).toEqual([{ kind: "add_shift", work_centre: "WELD", start: "14:00", end: "22:00", crew: 1 }]);
    expect(sent.name).toMatch(/Add a shift/);
  });

  it("a refused run says why in plain words", async () => {
    simulation.list.mockResolvedValue({ items: [run(3, "Moved", { status: "Refused", kpis: null, messages: ["There is no walking path between WELD-1 and DOCK."] })] });
    page();
    expect(await screen.findByRole("alert")).toHaveTextContent("There is no walking path between WELD-1 and DOCK.");
  });

  it("two finished runs are compared side by side with the better value marked", async () => {
    simulation.list.mockResolvedValue({ items: [run(5, "Baseline"), run(4, "More shifts", { changes: [{ kind: "add_shift", work_centre: "WELD", text: "Add a shift 14:00–22:00 at WELD" }], kpis: kpis({ throughput_per_day: 16, late_orders: 1, on_time_percent: 90, lead_time_hours: 18 }) })] });
    page();
    const boxes = await screen.findAllByRole("checkbox", { name: /Compare/ });
    await userEvent.click(boxes[0]);
    await userEvent.click(boxes[1]);
    const table = await screen.findByRole("table", { name: "Comparison of simulations" });
    const better = within(table).getAllByText("✓ best");
    expect(better.length).toBeGreaterThanOrEqual(4);
    const throughput = within(table).getByText("Units delivered per day").closest("tr");
    expect(throughput.querySelector("[data-best='true']")).toHaveTextContent("16");
    const late = within(table).getByText("Late orders").closest("tr");
    expect(late.querySelector("[data-best='true']")).toHaveTextContent("1");
  });

  it("shows the bottleneck and each KPI with its one-line explanation", async () => {
    simulation.list.mockResolvedValue({ items: [run(6, "Baseline")] });
    page();
    expect(await screen.findByTestId("bottleneck")).toHaveTextContent("Bottleneck: WELD-1");
    expect(screen.getAllByText("Good units per day.").length).toBeGreaterThan(0);
  });

  it("says plainly when no station holds a lightly loaded plant back", async () => {
    const r = run(6, "Baseline");
    r.kpis = { ...r.kpis, bottleneck: { station: "SAW-1", work_centre: "SAW", utilisation_percent: 0.9, queue_average: 0.4, holds_back: false } };
    simulation.list.mockResolvedValue({ items: [r] });
    page();
    expect(await screen.findByTestId("bottleneck")).toHaveTextContent("Nothing holds the plant back");
    expect(screen.getByTestId("bottleneck")).toHaveTextContent("the orders set the pace");
    expect(screen.getByText(/no bottleneck/)).toBeInTheDocument();
  });

  it("turns a finished what-if into a plan preview and says what the plan took and what it did not", async () => {
    simulation.list.mockResolvedValue({ items: [run(7, "More shifts")] });
    simulation.toPreview.mockResolvedValue({ preview: { id: 9 }, applied: ["Add a shift: shifts running at WELD 1 → 2"], not_applied: ["Move RACK-1: a changed layout is published in the plant world, not in the plan"], note: "" });
    page();
    await userEvent.click(await screen.findByRole("button", { name: "Make this a plan preview" }));
    expect(simulation.toPreview).toHaveBeenCalledWith(7);
    expect(await screen.findByText(/Only the planning head turns a preview into the plan/)).toBeInTheDocument();
    expect(screen.getByText(/shifts running at WELD 1 → 2/)).toBeInTheDocument();
    expect(screen.getByText(/published in the plant world/)).toBeInTheDocument();
  });

  it("says so when the simulator is not running, and does not let anyone press Run", async () => {
    simulation.status.mockResolvedValue({ configured: false, ready: false, message: "The simulator is not switched on for this installation." });
    page();
    expect(await screen.findByText(/simulator is not switched on/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Run simulation" })).toBeDisabled());
  });

  it("a draft from the builder arrives as what-ifs", async () => {
    sessionStorage.setItem("ff.sim.draft", JSON.stringify([{ kind: "move_item", code: "WELD-1", x: 9, y: 9 }]));
    page();
    expect(await screen.findByLabelText("What-ifs in this scenario")).toHaveTextContent("Move WELD-1 to 9, 9");
  });
});
