import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";

vi.mock("../api.js", () => ({
  personas: { me: vi.fn() },
  planPreviews: { list: vi.fn(), get: vi.fn(), create: vi.fn(), discard: vi.fn(), commit: vi.fn(), compare: vi.fn(), inputs: vi.fn(), saveItem: vi.fn(), saveShifts: vi.fn() },
}));
import { personas, planPreviews } from "../api.js";
import { PlanPreviews } from "./PlanPreviews.tsx";
import { PlanInputs } from "./PlanInputs.tsx";
import { WORDS, hasJargon } from "../ui/index.ts";

const card = (over = {}) => ({ as_of: "2027-01-04", currency: "USD", orders_total: 10, orders_on_time: 8, orders_late: 2, late_days_total: 6, stock_value: 12000, order_value: 5000, new_purchase_orders: 4, new_work_orders: 6, missing_costs: 0, utilisation: [{ code: "ASM", name: "Assembly", utilisation_percent: 82.5, load_minutes: 100, available_minutes: 121, overloaded: false }], ...over });
const preview = (id, name, over = {}) => ({ id, name, status: "Preview", build_state: "ready", build_error: "", source: "manual", change_note: "", run_id: id, scorecard: card(), created_by: 1, created_by_name: "Pat Planner", created_at: "2027-01-04T08:00:00Z", commit: null, ...over });
const inPage = (ui) => render(<MemoryRouter>{ui}</MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  window.innerWidth = 1366;
  planPreviews.list.mockResolvedValue({ items: [preview(2, "After change: lead time of CAS-SS 14 → 104", { scorecard: card({ orders_late: 5, late_days_total: 40 }) }), preview(1, "Baseline")], total: 2 });
});

describe("plan previews", () => {
  it("shows previews as cards with their scorecards", async () => {
    personas.me.mockResolvedValue({ plan_owner: false });
    inPage(<PlanPreviews />);
    const base = await screen.findByText("Baseline");
    const cardOf = base.closest("[data-preview]");
    expect(within(cardOf).getByText("Orders on time")).toBeInTheDocument();
    expect(cardOf.querySelector("[data-metric=late]").textContent).toBe("2");
    expect(cardOf.querySelector("[data-centre=ASM]")).toHaveTextContent("82.5%");
    expect(screen.getByText(/lead time of CAS-SS/)).toBeInTheDocument();
  });

  it("tells everyone but the planning head that only the planning head can commit", async () => {
    personas.me.mockResolvedValue({ plan_owner: false });
    inPage(<PlanPreviews />);
    await screen.findByText("Baseline");
    expect(screen.getAllByText(WORDS.onlyPlanningHead).length).toBe(2);
    expect(screen.queryByRole("button", { name: WORDS.commitPlan })).toBeNull();
  });

  it("compares two previews side by side", async () => {
    personas.me.mockResolvedValue({ plan_owner: false });
    planPreviews.compare.mockResolvedValue({
      previews: [{ name: "Baseline" }, { name: "After change" }],
      metrics: [{ key: "orders_late", label: "Orders late", better: "lower", values: [2, 5] }, { key: "late_days_total", label: "Late days in total", better: "lower", values: [6, 40] }],
      centres: [{ code: "ASM", values: [82.5, 90] }], runs: [],
    });
    inPage(<PlanPreviews />);
    await screen.findByText("Baseline");
    expect(screen.getByRole("button", { name: /Tick two previews/ })).toBeDisabled();
    await userEvent.click(screen.getByLabelText("Compare Baseline"));
    await userEvent.click(screen.getByLabelText(/Compare After change/));
    await userEvent.click(screen.getByRole("button", { name: /Compare the two side by side/ }));
    const compared = await waitFor(() => { const t = document.querySelector("[data-compare]"); expect(t).toBeTruthy(); return t; });
    expect(within(compared).getByText("Late days in total")).toBeInTheDocument();
    expect(within(compared).getByText("40")).toBeInTheDocument();
    expect(planPreviews.compare).toHaveBeenCalledWith([1, 2]);
  });

  it("lets the planning head commit once, however often the button is pressed", async () => {
    personas.me.mockResolvedValue({ plan_owner: true });
    let finish;
    planPreviews.commit.mockReturnValue(new Promise((r) => { finish = r; }));
    inPage(<PlanPreviews />);
    await screen.findByText("Baseline");
    await userEvent.click(screen.getAllByRole("button", { name: WORDS.commitPlan })[1]);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/4 purchase requisitions/)).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText(/Why this one/), "Agreed in the Monday meeting");
    const press = within(dialog).getByRole("button", { name: WORDS.commitPlan });
    await userEvent.click(press);
    await userEvent.click(press);
    expect(planPreviews.commit).toHaveBeenCalledTimes(1);
    expect(planPreviews.commit).toHaveBeenCalledWith(1, { reason: "Agreed in the Monday meeting" });
    finish({ requisitions: ["PR-1", "PR-2"], work_orders: ["WO-1"], skipped: [], already_committed: false });
    expect(await screen.findByText("The plan is committed.")).toBeInTheDocument();
    expect(screen.getByText(/2 purchase requisitions and 1 work order were created/)).toBeInTheDocument();
  });

  it("uses plain words", async () => {
    personas.me.mockResolvedValue({ plan_owner: true });
    inPage(<PlanPreviews />);
    await screen.findByText("Baseline");
    expect(hasJargon(document.body.textContent ?? "")).toBe(false);
  });
});

describe("planning inputs", () => {
  const inputs = () => ({
    items: [{ item: "CAS-SS", name: "Stainless casing", supply: "BUY", lead_time_days: 14, min_lot: 5, lot_multiple: 0, safety_stock: 2, suggested: { safety_stock: 7, reorder_point: 20, min_lot: 12, abc_class: "A", annual_demand: 120, weekly_demand: 2.3, weekly_deviation: 1.1, notes: [] } }],
    total: 1, page: 1, page_size: 50,
    work_centres: [{ node_id: 5, code: "ASM", name: "Assembly", machines: 2, shifts_defined: 2, shifts_running: 1, own_calendar: true, shifts: [{ code: "EARLY", name: "Early shift", start_time: "06:00", end_time: "14:00", status: "ACTIVE" }, { code: "LATE", name: "Late shift", start_time: "14:00", end_time: "22:00", status: "INACTIVE" }] }],
  });

  it("shows the suggested value next to the typed one and changes nothing until it is tapped and saved", async () => {
    planPreviews.inputs.mockResolvedValue(inputs());
    inPage(<PlanInputs />);
    const box = await screen.findByLabelText("Safety stock");
    expect(box).toHaveValue("2");
    const suggestion = screen.getByRole("button", { name: /Use 7 for Safety stock of CAS-SS/ });
    expect(suggestion).toHaveTextContent("Suggested: 7");
    expect(box).toHaveValue("2"); // seen, not applied
    expect(screen.getByRole("button", { name: "Save CAS-SS" })).toBeDisabled();
    await userEvent.click(suggestion);
    expect(box).toHaveValue("7");
    expect(planPreviews.saveItem).not.toHaveBeenCalled();
  });

  it("marks an item found by the search that has no values yet", async () => {
    const found = inputs();
    found.items.push({ item: "TST-NEW", name: "New bracket", configured: false, supply: "STOCK", lead_time_days: 0, min_lot: 0, lot_multiple: 0, safety_stock: 0, suggested: {} });
    found.items[0].configured = true;
    planPreviews.inputs.mockResolvedValue(found);
    inPage(<PlanInputs />);
    const fresh = await waitFor(() => { const c = document.querySelector('[data-input-item="TST-NEW"]'); expect(c).toBeTruthy(); return c; });
    expect(within(fresh).getByText("No values yet")).toBeInTheDocument();
    expect(within(document.querySelector('[data-input-item="CAS-SS"]')).queryByText("No values yet")).toBeNull();
  });

  it("saves only what changed, then shows the new scorecard when the background plan is ready", async () => {
    planPreviews.inputs.mockResolvedValue(inputs());
    planPreviews.saveItem.mockResolvedValue({ params: {}, preview: preview(9, "After change: lead time of CAS-SS 14 → 30", { build_state: "running", scorecard: {} }) });
    planPreviews.get.mockResolvedValue(preview(9, "After change: lead time of CAS-SS 14 → 30", { scorecard: card({ orders_late: 4, late_days_total: 21 }) }));
    inPage(<PlanInputs />);
    const lead = await screen.findByLabelText("Lead time (days)");
    await userEvent.clear(lead);
    await userEvent.type(lead, "30");
    await userEvent.click(screen.getByRole("button", { name: "Save CAS-SS" }));
    expect(planPreviews.saveItem).toHaveBeenCalledWith("CAS-SS", { lead_time_days: 30 });
    expect(await screen.findByText(/Planning again/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/4 late · 21 late days/)).toBeInTheDocument(), { timeout: 4000 });
  });

  it("changes the shifts running at a work centre", async () => {
    planPreviews.inputs.mockResolvedValue(inputs());
    planPreviews.saveShifts.mockResolvedValue({ work_centre: {}, preview: preview(10, "After change: shifts at ASM 1 → 2") });
    inPage(<PlanInputs />);
    const field = await screen.findByLabelText(/Shifts running/);
    await userEvent.clear(field);
    await userEvent.type(field, "2");
    await userEvent.click(screen.getByRole("button", { name: "Save shifts of ASM" }));
    expect(planPreviews.saveShifts).toHaveBeenCalledWith("ASM", { shifts_running: 2 });
  });
});
