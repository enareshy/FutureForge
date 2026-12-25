import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";

vi.mock("../api.js", () => ({
  getToken: () => "token",
  planPreviews: { alerts: vi.fn(), dismissAlert: vi.fn(), testEvents: vi.fn(), runTestEvent: vi.fn() },
}));
import { planPreviews } from "../api.js";
import { LiveAlerts } from "./LiveAlerts.tsx";
import { AlertCentre } from "./AlertCentre.tsx";

/** A server-sent-events response the test can push messages into. */
function fakeStream() {
  const enc = new TextEncoder();
  let push;
  const body = new ReadableStream({ start(c) { push = (text) => c.enqueue(enc.encode(text)); } });
  return { body, send: (topic, data) => push(`event: ${topic}\ndata: ${JSON.stringify(data)}\n\n`), ready: () => push("event: ready\ndata: {}\n\n") };
}
const Where = () => <div data-testid="where">{useLocation().pathname + useLocation().search}</div>;
const raised = { alert_id: 7, title: "Work order WO-000012 will finish 6 days late — customer order SO-1004", severity: "critical", cause: "A supplier changed a delivery date.", fix_preview_id: 31 };

let stream;
beforeEach(() => {
  vi.clearAllMocks();
  stream = fakeStream();
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, body: stream.body })));
  planPreviews.alerts.mockResolvedValue({ items: [], total: 0 });
  planPreviews.testEvents.mockResolvedValue({ allowed: false, events: [] });
});
afterEach(() => vi.unstubAllGlobals());

describe("the pop-up", () => {
  it("shows a toast when an alert is raised, and one tap opens it as an event", async () => {
    render(<MemoryRouter><LiveAlerts /><Routes><Route path="*" element={<Where />} /></Routes></MemoryRouter>);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(fetch.mock.calls[0][0]).toBe("/api/live");
    expect(fetch.mock.calls[0][1].headers.Authorization).toBe("Bearer token");
    planPreviews.alerts.mockResolvedValue({ items: [{}], total: 1 });
    await act(async () => { stream.ready(); stream.send("alert.raised", raised); });
    const toast = await screen.findByRole("alert");
    expect(toast).toHaveTextContent("Work order WO-000012 will finish 6 days late");
    expect(toast).toHaveTextContent("A supplier changed a delivery date.");
    await userEvent.click(screen.getByRole("button", { name: "Play this event" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/events/7"); // D18: the toast opens the event quest, whose moves include the ready fix
    await waitFor(() => expect(screen.getByLabelText(/Alerts, 1 open/)).toBeInTheDocument());
  });

  it("is hidden for a person who may not see alerts", async () => {
    planPreviews.alerts.mockRejectedValue(Object.assign(new Error("Forbidden"), { status: 403 }));
    render(<MemoryRouter><LiveAlerts /></MemoryRouter>);
    await waitFor(() => expect(planPreviews.alerts).toHaveBeenCalled());
    expect(screen.queryByLabelText(/Alerts/)).toBeNull();
  });
});

describe("the alert centre", () => {
  const alert = { id: 7, severity: "critical", title: raised.title, cause: raised.cause, created_at: "2027-01-04T08:00:00Z", fix_preview_id: 31, impacted: { work_orders: [{ number: "WO-000012", days_late: 6, customer_orders: ["SO-1004"] }], shortages: [] } };
  it("lists what broke with the orders it touches and a link to the fix", async () => {
    planPreviews.alerts.mockResolvedValue({ items: [alert], total: 1 });
    render(<MemoryRouter><AlertCentre /></MemoryRouter>);
    expect(await screen.findByText(/WO-000012 — 6 days late · customer order SO-1004/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "See the fix" })).toHaveAttribute("href", "/planning/previews?focus=31");
  });

  it("offers the test button only where test events are allowed, and presses it", async () => {
    planPreviews.alerts.mockResolvedValue({ items: [], total: 0 });
    planPreviews.testEvents.mockResolvedValue({ allowed: true, events: [{ key: "supplier-late", label: "Supplier confirms late", path: "/test-events/supplier-late" }] });
    planPreviews.runTestEvent.mockResolvedValue({});
    render(<MemoryRouter><AlertCentre /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: "Supplier confirms late" }));
    expect(planPreviews.runTestEvent).toHaveBeenCalledWith("/test-events/supplier-late");
  });

  it("has no test button in a real company", async () => {
    render(<MemoryRouter><AlertCentre /></MemoryRouter>);
    await screen.findByText(/Nothing is broken/);
    expect(screen.queryByRole("button", { name: /Supplier confirms late/ })).toBeNull();
  });

  it("dismisses an alert", async () => {
    planPreviews.alerts.mockResolvedValue({ items: [alert], total: 1 });
    planPreviews.dismissAlert.mockResolvedValue({});
    render(<MemoryRouter><AlertCentre /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
    expect(planPreviews.dismissAlert).toHaveBeenCalledWith(7);
  });
});
