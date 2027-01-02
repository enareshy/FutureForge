import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  mes: { serviceRequests: vi.fn(), serviceRequest: vi.fn(), createServiceRequest: vi.fn(), serviceStep: vi.fn(), serviceReport: vi.fn(), asMaintained: vi.fn(), resources: vi.fn() },
}));

import { mes } from "../api.js";
import { MemoryRouter } from "react-router-dom";
import ServicePage from "./ServicePage.jsx";

const request = (over = {}) => ({
  id: 1, number: "SVC-000001", title: "Leaking seal", description: "Drips", customer_ref: "CUST-1", priority: 2, status: "OPEN", planned_start: null, assigned_to: null, actions: [], summary: null, cancel_reason: null,
  serial: { id: 5, serial_number: "PUMP-001", item_number: "PUMP" }, ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  mes.serviceRequests.mockResolvedValue({ items: [request()], total: 1 });
  mes.serviceRequest.mockResolvedValue(request());
  mes.serviceStep.mockResolvedValue({});
  mes.serviceReport.mockResolvedValue({ requests: 3, by_status: { COMPLETED: 2, IN_SERVICE: 1 }, average_wait_minutes: 30, average_service_minutes: null, work_minutes: 55, actions: 4, parts_fitted: [{ item_number: "SEAL", quantity: 3 }] });
});

describe("ServicePage: requests", () => {
  it("lists requests and filters through the server", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><ServicePage /></MemoryRouter>);
    const table = await screen.findByRole("table", { name: "Service requests" });
    expect(within(table).getByText("Leaking seal")).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText("Status"), "COMPLETED");
    await waitFor(() => expect(mes.serviceRequests).toHaveBeenLastCalledWith("?status=COMPLETED"));
  });

  it("checks a new request, then logs it and opens it", async () => {
    mes.createServiceRequest.mockResolvedValue(request({ number: "SVC-000002" }));
    const user = userEvent.setup();
    render(<MemoryRouter><ServicePage /></MemoryRouter>);
    await user.click(await screen.findByRole("button", { name: "Log a request" }));
    const form = await screen.findByRole("region", { name: "New service request" });
    await user.click(within(form).getByRole("button", { name: "Log request" }));
    expect(await screen.findByText("Give the unit: its item and serial number.")).toBeInTheDocument();
    expect(mes.createServiceRequest).not.toHaveBeenCalled();
    await user.type(within(form).getByLabelText("Item"), "PUMP");
    await user.type(within(form).getByLabelText("Serial number"), "PUMP-002");
    await user.type(within(form).getByLabelText("Title"), "Noise");
    await user.click(within(form).getByRole("button", { name: "Log request" }));
    await waitFor(() => expect(mes.createServiceRequest).toHaveBeenCalledWith({ item: "PUMP", serial_number: "PUMP-002", title: "Noise", description: "", customer_ref: "", priority: 3 }));
    await waitFor(() => expect(mes.serviceRequest).toHaveBeenCalledWith("SVC-000002"));
  });

  it("logs a maintenance request for a machine, chosen from the factory's machines (not its operators)", async () => {
    mes.resources.mockResolvedValue({ items: [
      { id: 1, code: "PAINT-1", name: "Paint booth", resource_type: "MACHINE", status: "OUT_OF_SERVICE" },
      { id: 2, code: "OP-ANNA", name: "Anna", resource_type: "OPERATOR", status: "ACTIVE" },
      { id: 3, code: "OLD-1", name: "Old lathe", resource_type: "MACHINE", status: "RETIRED" },
    ] });
    mes.createServiceRequest.mockResolvedValue(request({ number: "SVC-000003", serial: null, machine: { id: 1, code: "PAINT-1", name: "Paint booth" } }));
    const user = userEvent.setup();
    render(<MemoryRouter><ServicePage /></MemoryRouter>);
    await user.click(await screen.findByRole("button", { name: "Log a request" }));
    const form = await screen.findByRole("region", { name: "New service request" });
    await user.selectOptions(within(form).getByLabelText("For"), "machine");
    expect(within(form).queryByLabelText("Serial number")).not.toBeInTheDocument();
    const machine = within(form).getByLabelText("Machine");
    await waitFor(() => expect(within(machine).getByRole("option", { name: "PAINT-1 Paint booth (out of service)" })).toBeInTheDocument());
    expect(within(machine).queryByRole("option", { name: /Anna/ })).not.toBeInTheDocument();
    expect(within(machine).queryByRole("option", { name: /Old lathe/ })).not.toBeInTheDocument();
    await user.type(within(form).getByLabelText("Title"), "Booth fan");
    await user.click(within(form).getByRole("button", { name: "Log request" }));
    expect(await screen.findByText("Choose the machine.")).toBeInTheDocument();
    await user.selectOptions(machine, "PAINT-1");
    await user.click(within(form).getByRole("button", { name: "Log request" }));
    await waitFor(() => expect(mes.createServiceRequest).toHaveBeenCalledWith({ machine: "PAINT-1", title: "Booth fan", description: "", customer_ref: "", priority: 3 }));
  });

  it("plans an open request, then starts it", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><ServicePage /></MemoryRouter>);
    await user.click(await screen.findByRole("button", { name: "SVC-000001" }));
    const detail = await screen.findByRole("region", { name: "Request SVC-000001" });
    await user.click(within(detail).getByRole("button", { name: "Plan" }));
    expect(await within(detail).findByText("Choose when the work is planned.")).toBeInTheDocument();
    await user.type(within(detail).getByLabelText("Planned for"), "2031-03-15T09:00");
    await user.click(within(detail).getByRole("button", { name: "Plan" }));
    await waitFor(() => expect(mes.serviceStep).toHaveBeenCalledWith("SVC-000001", "plan", expect.objectContaining({ planned_start: expect.any(String) })));
    await user.click(within(detail).getByRole("button", { name: "Start service" }));
    await waitFor(() => expect(mes.serviceStep).toHaveBeenLastCalledWith("SVC-000001", "start", {}));
  });

  it("in service: records a replacement, shows the work done, and completes", async () => {
    const inService = request({ status: "IN_SERVICE", actions: [{ id: 1, kind: "INSPECT", removed: null, installed: null, quantity: 1, minutes: 10, note: "Pressure ok" }] });
    mes.serviceRequest.mockResolvedValue(inService);
    const user = userEvent.setup();
    render(<MemoryRouter><ServicePage /></MemoryRouter>);
    await user.click(await screen.findByRole("button", { name: "SVC-000001" }));
    const detail = await screen.findByRole("region", { name: "Request SVC-000001" });
    expect(within(within(detail).getByRole("table", { name: "Work done" })).getByText("Pressure ok")).toBeInTheDocument();
    const form = within(detail).getByRole("region", { name: "Record work" });
    await user.click(within(form).getByRole("button", { name: "Record" }));
    expect(await within(form).findByText("Say which part was taken off (its item and lot or serial number).")).toBeInTheDocument();
    await user.type(within(form).getByLabelText("Taken off: item"), "SEAL");
    await user.type(within(form).getByLabelText("Taken off: number"), "S-1");
    await user.type(within(form).getByLabelText("Put in: item"), "SPARE");
    await user.type(within(form).getByLabelText("Put in: number"), "SP-1");
    await user.click(within(form).getByRole("button", { name: "Record" }));
    await waitFor(() => expect(mes.serviceStep).toHaveBeenCalledWith("SVC-000001", "actions", expect.objectContaining({ kind: "REPLACE", removed_lot: "S-1", installed_lot: "SP-1", removed_item: "SEAL", installed_item: "SPARE" })));
    await user.type(within(detail).getByLabelText("Summary"), "Done");
    await user.click(within(detail).getByRole("button", { name: "Complete" }));
    await waitFor(() => expect(mes.serviceStep).toHaveBeenLastCalledWith("SVC-000001", "complete", { summary: "Done" }));
  });

  it("will not cancel without a reason, and cancels with one", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><ServicePage /></MemoryRouter>);
    await user.click(await screen.findByRole("button", { name: "SVC-000001" }));
    const detail = await screen.findByRole("region", { name: "Request SVC-000001" });
    await user.click(within(detail).getByRole("button", { name: "Cancel request" }));
    expect(await screen.findByText("Say why it is cancelled.")).toBeInTheDocument();
    expect(mes.serviceStep).not.toHaveBeenCalled();
    await user.type(within(detail).getByLabelText("Reason for cancelling"), "Withdrawn");
    await user.click(within(detail).getByRole("button", { name: "Cancel request" }));
    await waitFor(() => expect(mes.serviceStep).toHaveBeenCalledWith("SVC-000001", "cancel", { reason: "Withdrawn" }));
  });

  it("a completed request offers no actions", async () => {
    mes.serviceRequest.mockResolvedValue(request({ status: "COMPLETED", summary: "All fixed" }));
    const user = userEvent.setup();
    render(<MemoryRouter><ServicePage /></MemoryRouter>);
    await user.click(await screen.findByRole("button", { name: "SVC-000001" }));
    const detail = await screen.findByRole("region", { name: "Request SVC-000001" });
    expect(within(detail).queryByRole("button", { name: "Start service" })).toBeNull();
    expect(within(detail).queryByRole("button", { name: "Cancel request" })).toBeNull();
    expect(within(detail).getByText("All fixed")).toBeInTheDocument();
  });
});

describe("ServicePage: a unit's record and the report", () => {
  it("shows what is in the unit now and what was taken off", async () => {
    mes.asMaintained.mockResolvedValue({
      serial: { serial_number: "PUMP-001", item_number: "PUMP" }, changed: true,
      current: [{ item_number: "SPARE", lot_number: "SP-1", quantity: 2, source: "service", request: "SVC-000001", pending: false }, { item_number: "BOLT", lot_number: "B-1", quantity: 4, source: "as-built" }],
      removed: [{ item_number: "SEAL", lot_number: "S-1", quantity: 2, request: "SVC-000001" }],
    });
    const user = userEvent.setup();
    render(<MemoryRouter><ServicePage /></MemoryRouter>);
    await user.click(screen.getByRole("tab", { name: "A unit's record" }));
    await user.type(screen.getByLabelText("Item"), "PUMP");
    await user.type(screen.getByLabelText("Serial number"), "PUMP-001");
    await user.click(screen.getByRole("button", { name: "Show" }));
    const now = await screen.findByRole("list", { name: "In the unit now" });
    expect(within(now).getByText(/SPARE lot SP-1 \(x2\)/)).toBeInTheDocument();
    expect(within(now).getByText(/fitted in SVC-000001/)).toBeInTheDocument();
    expect(within(now).getByText(/as built/)).toBeInTheDocument();
    expect(within(screen.getByRole("list", { name: "Taken off" })).getByText(/SEAL lot S-1/)).toBeInTheDocument();
    expect(mes.asMaintained).toHaveBeenCalledWith("PUMP-001", "PUMP");
  });

  it("shows the report in words", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><ServicePage /></MemoryRouter>);
    await user.click(screen.getByRole("tab", { name: "Report" }));
    const report = await screen.findByLabelText("Service report, last 90 days");
    expect(within(report).getByText("30 min")).toBeInTheDocument();
    expect(within(report).getByText("55 min in 4 actions")).toBeInTheDocument();
    expect(screen.getByText("SEAL: 3")).toBeInTheDocument();
  });
});
