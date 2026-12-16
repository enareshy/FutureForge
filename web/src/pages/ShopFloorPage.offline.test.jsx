import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  mes: { myWork: vi.fn(), start: vi.fn(), pause: vi.fn(), resume: vi.fn(), consume: vi.fn(), measure: vi.fn(), end: vi.fn(), record: vi.fn(), sign: vi.fn(), raiseNonConformance: vi.fn(), terminalBatch: vi.fn() },
}));

vi.mock("../live/useLive.ts", () => ({ useLive: vi.fn(), useFloorLive: vi.fn() }));
import { mes } from "../api.js";
import { saveCachedList } from "../shopfloor/offline.js";
import ShopFloorPage from "./ShopFloorPage.jsx";

const network = () => Object.assign(new Error("Failed to fetch"), { status: 0, code: "network_error", method: "POST" });
const op = (over = {}) => ({ work_order: "WO-000001", work_order_id: 1, operation_id: 11, operation: "OP10", operation_name: "Turn", quantity: 10, uom: "EA", planned_duration: "1h 10m", planned_start: null, work_centre: null, machines_and_tools: [], raw_material: [], instructions: { text: "Turn it." }, balance: { received: 10, available: 10 }, ready: true, blockers: [], open_execution: null, activity_kind: null, produces: null, characteristics: [], ...over });
const list = (...items) => ({ operator: { user_id: 5, username: "asha" }, items, total: items.length });

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  mes.myWork.mockResolvedValue(list(op()));
  mes.terminalBatch.mockRejectedValue(network()); // no network unless a test says otherwise
});

describe("ShopFloorPage: without a network", () => {
  it("starts an operation offline: it shows as running on this device and the action waits to be sent", async () => {
    mes.start.mockRejectedValue(network());
    const user = userEvent.setup();
    render(<ShopFloorPage />);
    await user.click(await screen.findByRole("button", { name: /OP10/ }));
    await user.click(screen.getByRole("button", { name: "Start" }));
    const panel = await screen.findByRole("article", { name: "WO-000001 OP10" });
    expect(within(panel).getByText(/run time/)).toBeInTheDocument(); // the clock of a running operation
    expect(within(panel).getByRole("button", { name: "End operation" })).toBeInTheDocument();
    const banner = screen.getByRole("region", { name: "Network and saved work" });
    expect(within(banner).getByText(/action waiting to be sent/)).toBeInTheDocument();
    expect(within(within(banner).getByRole("list", { name: "Waiting to be sent" })).getByText("Start WO-000001 OP10")).toBeInTheDocument();
    expect(JSON.parse(window.localStorage.getItem("ff.shopfloor.queue.v1.5"))).toHaveLength(1);
  });

  it("keeps the operator's actions in order, and shows a measurement as saved on the device", async () => {
    mes.start.mockRejectedValue(network());
    const user = userEvent.setup();
    mes.myWork.mockResolvedValue(list(op({ characteristics: [{ id: 1, ref: "DIM-1", description: "Bore", min: 9.9, max: 10.1, uom: "mm", mandatory: true, measured: 0 }] })));
    render(<ShopFloorPage />);
    await user.click(await screen.findByRole("button", { name: /OP10/ }));
    await user.click(screen.getByRole("button", { name: "Start" }));
    await screen.findByRole("region", { name: "Measurements" });
    await user.type(screen.getByLabelText("Reading for DIM-1"), "10.02");
    await user.click(screen.getByRole("button", { name: "Record DIM-1" }));
    expect(await screen.findByText(/in tolerance \(saved on this device\)/)).toBeInTheDocument();
    const queue = JSON.parse(window.localStorage.getItem("ff.shopfloor.queue.v1.5"));
    expect(queue.map((a) => a.type)).toEqual(["START", "MEASURE"]);
    expect(queue[1].payload).toMatchObject({ execution: `client:${queue[0].client_id}`, characteristic: "DIM-1", actual: 10.02 });
    expect(mes.measure).not.toHaveBeenCalled(); // it refers to a start the server has not seen
  });

  it("ends offline: what was entered is kept, and the follow-ups wait for the server", async () => {
    mes.start.mockRejectedValue(network());
    const user = userEvent.setup();
    render(<ShopFloorPage />);
    await user.click(await screen.findByRole("button", { name: /OP10/ }));
    await user.click(screen.getByRole("button", { name: "Start" }));
    const end = await screen.findByRole("region", { name: "End the operation" });
    await user.type(within(end).getByLabelText("Accepted"), "10");
    await user.click(within(end).getByRole("button", { name: "End operation" }));
    const ended = await screen.findByRole("region", { name: "Operation ended" });
    expect(within(ended).getByRole("status")).toHaveTextContent(/Saved on this device: accepted 10, rejected 0/);
    expect(within(ended).queryByRole("button", { name: "Sign off" })).not.toBeInTheDocument();
    expect(JSON.parse(window.localStorage.getItem("ff.shopfloor.queue.v1.5")).map((a) => a.type)).toEqual(["START", "END"]);
    // The operation has left the list: it is done on this device.
    expect(screen.queryByRole("list", { name: "Your operations" })).not.toBeInTheDocument();
  });

  it("sends what is waiting when asked, clears it and reloads the list", async () => {
    mes.start.mockRejectedValue(network());
    const user = userEvent.setup();
    render(<ShopFloorPage />);
    await user.click(await screen.findByRole("button", { name: /OP10/ }));
    await user.click(screen.getByRole("button", { name: "Start" }));
    const banner = await screen.findByRole("region", { name: "Network and saved work" });
    const [queued] = JSON.parse(window.localStorage.getItem("ff.shopfloor.queue.v1.5"));
    mes.terminalBatch.mockResolvedValue({ applied: 1, duplicate: 0, rejected: 0, results: [{ client_id: queued.client_id, status: "applied" }] });
    mes.myWork.mockResolvedValue(list(op({ open_execution: { id: 41, started_at: "2031-03-15T08:00:00Z", paused: false, paused_minutes: 0, run_minutes: 5 } })));
    const before = mes.myWork.mock.calls.length;
    await user.click(within(banner).getByRole("button", { name: "Send now" }));
    const body = mes.terminalBatch.mock.calls.at(-1)[0];
    expect(body.operator_user_id).toBe(5);
    expect(body.actions[0]).toMatchObject({ client_id: queued.client_id, type: "START", payload: { work_order: "WO-000001", operation: "OP10" } });
    await waitFor(() => expect(screen.queryByRole("region", { name: "Network and saved work" })).not.toBeInTheDocument());
    await waitFor(() => expect(mes.myWork.mock.calls.length).toBeGreaterThan(before));
    expect(JSON.parse(window.localStorage.getItem("ff.shopfloor.queue.v1.5"))).toEqual([]);
  });

  it("shows what the server refused, with the reason, and lets the operator dismiss it", async () => {
    mes.start.mockRejectedValue(network());
    const user = userEvent.setup();
    render(<ShopFloorPage />);
    await user.click(await screen.findByRole("button", { name: /OP10/ }));
    await user.click(screen.getByRole("button", { name: "Start" }));
    const banner = await screen.findByRole("region", { name: "Network and saved work" });
    const [queued] = JSON.parse(window.localStorage.getItem("ff.shopfloor.queue.v1.5"));
    mes.terminalBatch.mockResolvedValue({ applied: 0, duplicate: 0, rejected: 1, results: [{ client_id: queued.client_id, status: "rejected", reason: "it would start before another execution of yours ended" }] });
    await user.click(within(banner).getByRole("button", { name: "Send now" }));
    const refused = await screen.findByRole("list", { name: "Not accepted" });
    expect(within(refused).getByText(/it would start before another execution of yours ended/)).toBeInTheDocument();
    await user.click(within(refused).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Network and saved work" })).not.toBeInTheDocument());
  });
});

describe("ShopFloorPage: starting without a network", () => {
  it("shows the last list saved on the device, and says so", async () => {
    saveCachedList(window.localStorage, 5, list(op({ operation_name: "Turn (cached)" })));
    window.localStorage.setItem("ff.shopfloor.lastUser", "5");
    mes.myWork.mockRejectedValue(network());
    render(<ShopFloorPage />);
    expect(await screen.findByRole("button", { name: /OP10/ })).toBeInTheDocument();
    expect(screen.getByText(/Showing the list saved on this device/)).toBeInTheDocument();
  });

  it("shows the error when there is nothing saved", async () => {
    mes.myWork.mockRejectedValue(network());
    render(<ShopFloorPage />);
    expect(await screen.findByText("Can't connect")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /OP10/ })).not.toBeInTheDocument();
  });

  it("does not fall back to the saved list when the server answers with an error", async () => {
    saveCachedList(window.localStorage, 5, list(op()));
    window.localStorage.setItem("ff.shopfloor.lastUser", "5");
    mes.myWork.mockRejectedValue(Object.assign(new Error("Forbidden"), { status: 403, method: "GET" }));
    render(<ShopFloorPage />);
    expect(await screen.findByText(/You don't have access to this/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /OP10/ })).not.toBeInTheDocument();
  });
});
