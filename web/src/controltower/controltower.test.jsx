import React from "react";
import { MemoryRouter } from "react-router-dom";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({ controlTower: { get: vi.fn(), late: vi.fn(), engineering: vi.fn(), impact: vi.fn(), importExport: vi.fn() }, getToken: () => null }));
import { controlTower } from "../api.js";
import { ControlTower } from "./ControlTower.tsx";
import { EngineeringView } from "./EngineeringView.tsx";

const dept = (key, label, value, light, over = {}) => ({ key, label, value, unit: "things", light, why: `${label} line`, route: `/${key}`, feature: null, restricted: false, ...over });
const tower = (over = {}) => ({
  as_of: "2027-01-05T09:30:00.000Z", today: "2027-01-05", limits: { amber_days: 1, red_days: 3, window_days: 30, look_ahead_days: 14 },
  headline: {
    on_time_delivery: { value: 50, total: 2, on_time: 1, unit: "%", why: "1 of 2 shipments sent on time, last 30 days.", route: "/dispatch" },
    late_orders: { value: 2, already_late: 1, will_be_late: 1, why: "1 already late, 1 the plan says will be late.", route: "/control-tower#late" },
    bottleneck: { code: "WELD", name: "Welding", utilisation_percent: 96, overloaded: true, why: "Welding is 96% loaded over the next 14 days, more than it can do: the busiest work centre." },
    stock_value: { value: 125, currency: "USD", items: 2, uncosted: 1, why: "2 items on the shelf at standard cost; 1 item without a cost is not valued.", route: "/stock" },
    open_alerts: { value: 3, critical: 1, why: "3 plan alerts open.", route: "/planning/alerts" },
  },
  departments: [
    dept("sales", "Sales", 2, "red"), dept("planning", "Planning", 3, "amber"), dept("buying", "Buying", 1, "green"), dept("receiving", "Receiving", 1, "green"),
    dept("shop_floor", "Shop floor", 2, "red", { feature: "mes_core" }), dept("quality", "Quality", 1, "red"), dept("dispatch", "Dispatch", 0, "green", { restricted: true, value: null }),
  ],
  late_orders: { total: 2, items: [
    { key: "order|CO-1", number: "CO-1", customer: "Acme", item: "PUMP", due: "2027-01-02", state: "late", state_label: "Late", days_late: 3, alert_id: 7, fix_preview_id: 11,
      causes: [{ text: "A supplier changed a delivery date.", route: "/planning/alerts" }, { text: "CASTING is delivered by Acme Foundry on order PO-1, now due 2027-01-17 (first promised 2027-01-07).", route: "/procurement/orders" }], work_orders: [{ number: "WO-1", status: "RELEASED", due: "2027-01-02" }] },
    { key: "order|CO-2", number: "CO-2", customer: "Beta", item: null, due: null, state: "will_be_late", state_label: "Will be late", days_late: null, alert_id: null, fix_preview_id: null, causes: [{ text: "Something changed." }], work_orders: [] },
  ] },
  ...over,
});
const page = (ui) => render(<MemoryRouter>{ui}</MemoryRouter>);

beforeEach(() => { vi.clearAllMocks(); controlTower.get.mockResolvedValue(tower()); });

describe("the control tower", () => {
  it("shows the five headline numbers, each opening the screen it comes from", async () => {
    page(<ControlTower />);
    const on = await screen.findByText("On-time delivery");
    expect(on.closest("a")).toHaveAttribute("href", "/dispatch");
    expect(document.querySelector("[data-headline=on_time] [data-value]")).toHaveTextContent("50%");
    expect(document.querySelector("[data-headline=late_orders] [data-value]")).toHaveTextContent("2");
    expect(document.querySelector("[data-headline=bottleneck] [data-value]")).toHaveTextContent("Welding");
    expect(document.querySelector("[data-headline=stock_value] [data-value]")).toHaveTextContent("USD 125");
    expect(document.querySelector("[data-headline=stock_value]").closest("a")).toHaveAttribute("href", "/stock");
    expect(document.querySelector("[data-headline=open_alerts] [data-value]")).toHaveTextContent("3");
    expect(screen.getByText(/more than it can do/)).toBeInTheDocument();
  });

  it("has a tile per department with its number and a light written as a word, each opening its screen; what is not shared says so", async () => {
    page(<ControlTower />);
    await screen.findByText("Departments");
    const sales = document.querySelector("[data-department=sales]");
    expect(sales).toHaveAttribute("data-light", "red");
    expect(within(sales).getByText("Red")).toBeInTheDocument();
    expect(sales.closest("a")).toHaveAttribute("href", "/sales");
    expect(document.querySelector("[data-department=planning]")).toHaveTextContent("Amber");
    expect(document.querySelector("[data-department=buying]")).toHaveTextContent("Green");
    const locked = document.querySelector("[data-department=dispatch]");
    expect(locked).toHaveTextContent("Not shared with you.");
    expect(locked.closest("a")).toBeNull();
    expect(document.querySelectorAll("[data-departments] > *")).toHaveLength(7);
  });

  it("leaves out a department of a module the customer does not use", async () => {
    page(<ControlTower features={{ mes_core: false }} />);
    await screen.findByText("Departments");
    expect(document.querySelector("[data-department=shop_floor]")).toBeNull();
    expect(document.querySelectorAll("[data-departments] > *")).toHaveLength(6);
  });

  it("lists the late orders and opens one with its cause: the supplier, the order and the new date", async () => {
    page(<ControlTower />);
    const row = await screen.findByText("CO-1");
    expect(row.closest("button")).toHaveTextContent("3 days late");
    expect(screen.getByText("CO-2").closest("button")).toHaveTextContent("Will be late");
    await userEvent.click(row.closest("button"));
    const sheet = await screen.findByRole("dialog");
    expect(within(sheet).getByText(/Acme Foundry on order PO-1, now due 2027-01-17/)).toBeInTheDocument();
    expect(within(sheet).getByText(/supplier changed a delivery date/)).toBeInTheDocument();
    expect(within(sheet).getByText(/WO-1/)).toBeInTheDocument();
    expect(within(sheet).getByText("See the fix the plan worked out").closest("a")).toHaveAttribute("href", "/planning/previews?open=11");
  });

  it("says so when nothing is late, and when the page cannot load", async () => {
    controlTower.get.mockResolvedValueOnce(tower({ late_orders: { total: 0, items: [] } }));
    const { unmount } = page(<ControlTower />);
    expect(await screen.findByText("No order is late or forecast to be late.")).toBeInTheDocument();
    unmount();
    controlTower.get.mockRejectedValueOnce(new Error("Forbidden"));
    page(<ControlTower />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Forbidden");
  });

  it("has a TV view with larger numbers that reloads by itself", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<MemoryRouter initialEntries={["/control-tower?tv=1"]}><ControlTower /></MemoryRouter>);
    await screen.findByText("Departments");
    expect(screen.getByText("Normal view")).toBeInTheDocument();
    expect(controlTower.get).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(61000);
    await waitFor(() => expect(controlTower.get.mock.calls.length).toBeGreaterThan(1));
    vi.useRealTimers();
  });
});

const engineering = (over = {}) => ({
  source: { source: "Teamcenter", badge: "Source: Teamcenter", own_pdm: false, read_only: true, why: "The PDM module is switched off for this customer: engineering data comes from Teamcenter and is read-only here." },
  items: [
    { id: 1, item_number: "ASM-1", name: "Pump assembly", item_type: "ASSEMBLY", status: "RELEASED", revision: { number: "C", status: "RELEASED" }, bom: { number: "MBOM-ASM-1", revision: "A", status: "RELEASED" }, changes: [{ number: "ECO-1", title: "Wall", status: "RELEASED" }], source: "Teamcenter", sample: true },
    { id: 2, item_number: "CAST-1", name: "Casting", item_type: "PART", status: "DRAFT", revision: null, bom: null, changes: [], source: "FutureForge PDM", sample: false },
  ],
  total: 2,
  changes: [{ id: 5, number: "ECO-1", title: "Thicker casting wall", status: "RELEASED", released: true, released_at: null, parts: ["CAST-1"] }],
  ...over,
});

describe("the engineering view", () => {
  beforeEach(() => {
    controlTower.engineering.mockResolvedValue(engineering());
    controlTower.impact.mockResolvedValue({
      change: { id: 5, number: "ECO-1", title: "Thicker casting wall", status: "RELEASED", released: true }, parts: [{ item_number: "CAST-1", name: "Casting" }], used_in: [{ item_number: "ASM-1", name: "Pump assembly", via: "CAST-1" }],
      work_orders: [{ number: "WO-9", item: "ASM-1", customer: "Acme", status: "RELEASED", due: "2027-01-02", quantity: 10 }], planned_orders: [{ number: "PL-1", item: "ASM-1", quantity: 10, due: "2027-01-09", status: "PROPOSED" }],
      customer_orders: [{ number: "CO-1", customer: "Acme", item: "ASM-1", due: "2027-01-12", quantity: 10 }], summary: "ECO-1 touches 1 part, 1 assembly that uses it, 1 open work order, 1 planned order and 1 customer order.",
    });
  });

  it("shows the source badge from the PDM switch and, for each part, revision, bill, change and where it came from, sample data labelled", async () => {
    page(<EngineeringView />);
    expect(await screen.findByText("Source: Teamcenter")).toBeInTheDocument();
    expect(screen.getByText(/read-only here/)).toBeInTheDocument();
    const row = document.querySelector("[data-part=ASM-1]");
    expect(row).toHaveTextContent("C");
    expect(row).toHaveTextContent("MBOM-ASM-1 A");
    expect(row).toHaveTextContent("ECO-1");
    expect(within(row).getByText("Sample data")).toBeInTheDocument();
    expect(row).toHaveTextContent("Teamcenter");
    expect(document.querySelector("[data-part=CAST-1]")).toHaveTextContent("FutureForge PDM");
  });

  it("says the data is FutureForge's own when the PDM module is on", async () => {
    controlTower.engineering.mockResolvedValue(engineering({ source: { source: "FutureForge PDM", badge: "Source: FutureForge PDM", own_pdm: true, read_only: false, why: "Engineering data is kept in FutureForge's own PDM." } }));
    page(<EngineeringView />);
    expect(await screen.findByText("Source: FutureForge PDM")).toBeInTheDocument();
  });

  it("opens a change to what it touches: the assemblies, work orders, planned orders and customer orders", async () => {
    page(<EngineeringView />);
    await userEvent.click(await screen.findByRole("button", { name: /ECO-1/ }));
    expect(controlTower.impact).toHaveBeenCalledWith("ECO-1");
    const sheet = await screen.findByRole("dialog");
    expect(await within(sheet).findByText(/1 open work order/)).toBeInTheDocument();
    expect(within(sheet).getByText(/ASM-1 Pump assembly \(uses CAST-1\)/)).toBeInTheDocument();
    expect(within(sheet).getByText(/WO-9/)).toBeInTheDocument();
    expect(within(sheet).getByText(/PL-1/)).toBeInTheDocument();
    expect(within(sheet).getByText(/CO-1 · Acme/)).toBeInTheDocument();
  });

  it("imports an export file from the engineering system and says what came in, sample data labelled", async () => {
    controlTower.importExport.mockResolvedValue({ message: "1 created, 4 updated from Teamcenter.", sample: true });
    page(<EngineeringView />);
    await screen.findByText("Source: Teamcenter");
    const file = new File([JSON.stringify({ source_system: "Teamcenter", sample: true, records: [{ item_number: "A" }] })], "export.json", { type: "application/json" });
    await userEvent.upload(screen.getByLabelText("Import an export file"), file);
    expect(await screen.findByRole("status")).toHaveTextContent("1 created, 4 updated from Teamcenter. This is sample data.");
    expect(controlTower.importExport).toHaveBeenCalledWith({ source_system: "Teamcenter", sample: true, records: [{ item_number: "A" }] });
    expect(controlTower.engineering.mock.calls.length).toBeGreaterThan(1);
  });

  it("filters parts by what is typed", async () => {
    page(<EngineeringView />);
    await screen.findByText("Source: Teamcenter");
    await userEvent.type(screen.getByLabelText("Find a part"), "cast");
    await waitFor(() => expect(controlTower.engineering).toHaveBeenLastCalledWith("cast"));
  });
});
