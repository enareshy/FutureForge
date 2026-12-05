import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  procurement: {
    analyticsSpend: vi.fn(), analyticsCommitments: vi.fn(), analyticsSavings: vi.fn(), analyticsCycleTimes: vi.fn(), analyticsVendors: vi.fn(),
    analyticsVendorTrend: vi.fn(), analyticsExport: vi.fn(), analyticsOnOrder: vi.fn(), analyticsCheapest: vi.fn(), analyticsTrace: vi.fn(), updateSettings: vi.fn(),
  },
}));

import { procurement } from "../api.js";
import ProcurementAnalyticsPage from "./ProcurementAnalyticsPage.jsx";

const metric = (score) => ({ score });
const card = { vendor: "V1", name: "Vendor One", orders: 3, score: 91.5, rank: 1, metrics: { delivery: metric(100), quality: metric(90), price: metric(null), invoices: metric(80), acknowledgement: metric(100) } };

beforeEach(() => {
  vi.clearAllMocks();
  procurement.analyticsSpend.mockResolvedValue({ currency: "INR", note: "Amounts in USD/INR have no exchange rate and are not counted", rates_used: {}, items: [{ key: "V1", orders: 3, ordered_minor: 29000, received_minor: 19000, invoiced_minor: 10000, share_percent: 85.3 }], total: { orders: 4, ordered_minor: 34000, received_minor: 19000, invoiced_minor: 16000 } });
  procurement.analyticsVendors.mockResolvedValue({ weights: { delivery: 40, quality: 30, price: 15, invoices: 10, acknowledgement: 5 }, items: [card] });
  procurement.analyticsVendorTrend.mockResolvedValue({ vendor: "V1", months: [{ month: "2026-11", orders: 3, score: 90, delivery: 100, quality: 90, price: null, invoices: 80 }] });
  procurement.analyticsCycleTimes.mockResolvedValue({ steps: { order_approval: { n: 4, average_days: 2, median_days: 2, p90_days: 3 } }, waiting_now: [{ status: "Sent", orders: 2, average_days: 5 }] });
  procurement.analyticsCheapest.mockResolvedValue({ item: "AN-A", currency: "INR", cheapest: "V2", vendors: [{ vendor: "V2", unit_price_default_minor: 800, price_source: "contract", usable: true, holds: [] }, { vendor: "V3", unit_price_default_minor: 700, price_source: "last order", usable: false, holds: ["blocked on the approved vendor list"] }] });
  procurement.updateSettings.mockResolvedValue({});
});

describe("ProcurementAnalyticsPage", () => {
  it("shows spend with its totals and says what was left out for want of a rate", async () => {
    render(<ProcurementAnalyticsPage />);
    expect(await screen.findByText(/have no exchange rate/)).toBeInTheDocument();
    const table = await screen.findByRole("table", { name: "Spend" });
    expect(table).toHaveTextContent("85.3%");
    expect(table).toHaveTextContent("340.00 INR");
    await userEvent.selectOptions(screen.getByLabelText("Group by"), "month");
    await waitFor(() => expect(procurement.analyticsSpend).toHaveBeenLastCalledWith("?group=month"));
  });

  it("ranks vendors, shows missing measures as no data, opens a trend and saves the weights", async () => {
    render(<ProcurementAnalyticsPage />);
    await userEvent.click(screen.getByRole("tab", { name: "Vendor scorecards" }));
    const table = await screen.findByRole("table", { name: "Vendor scorecards" });
    expect(table).toHaveTextContent("91.5");
    expect(table).toHaveTextContent("no data");
    await userEvent.click(screen.getByRole("button", { name: "Trend V1" }));
    expect(await screen.findByRole("table", { name: "Vendor trend" })).toHaveTextContent("2026-11");
    const delivery = screen.getByLabelText("Delivery weight");
    await userEvent.clear(delivery);
    await userEvent.type(delivery, "60");
    await userEvent.click(screen.getByRole("button", { name: "Save weights" }));
    await waitFor(() => expect(procurement.updateSettings).toHaveBeenCalledWith({ scorecard_weights: { delivery: 60, quality: 30, price: 15, invoices: 10, acknowledgement: 5 } }));
    expect(await screen.findByText("Weights saved.")).toBeInTheDocument();
  });

  it("looks up the cheapest vendors and marks the unusable one", async () => {
    render(<ProcurementAnalyticsPage />);
    await userEvent.click(screen.getByRole("tab", { name: "Lookups" }));
    await userEvent.type(screen.getByLabelText("Item"), "AN-A");
    await userEvent.click(screen.getByRole("button", { name: "Cheapest vendors" }));
    const table = await screen.findByRole("table", { name: "Cheapest vendors" });
    expect(table).toHaveTextContent("Cheapest usable: V2");
    expect(table).toHaveTextContent("blocked on the approved vendor list");
  });

  it("shows the steps and where open orders wait", async () => {
    render(<ProcurementAnalyticsPage />);
    await userEvent.click(screen.getByRole("tab", { name: "Cycle times" }));
    expect(await screen.findByRole("table", { name: "Cycle times" })).toHaveTextContent("order approval");
    expect(screen.getByRole("table", { name: "Waiting now" })).toHaveTextContent("Sent");
  });

  it("downloads what is on the screen as a CSV file", async () => {
    procurement.analyticsExport.mockResolvedValue({ blob: new Blob(["a,b"]), filename: "procurement-spend.csv" });
    const create = vi.fn(() => "blob:x");
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    render(<ProcurementAnalyticsPage />);
    await screen.findByRole("table", { name: "Spend" });
    await userEvent.click(screen.getByRole("button", { name: "Download CSV" }));
    await waitFor(() => expect(procurement.analyticsExport).toHaveBeenCalledWith("spend", "?group=vendor"));
    expect(create).toHaveBeenCalled();
    expect(revoke).toHaveBeenCalled();
  });
});
