import React from "react";
import { MemoryRouter } from "react-router-dom";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const handlers = {};
vi.mock("../live/useLive.ts", () => ({
  useLive: (topic, fn) => { (handlers[topic] ||= []).push(fn); }, // several screens may listen to one topic
  useFloorLive: (fn) => { (handlers["operation.*"] ||= []).push(fn); },
}));
vi.mock("../api.js", () => ({
  mes: { worldScene: vi.fn(), worldState: vi.fn(), livingState: vi.fn(), worldOrders: vi.fn(), worldFlow: vi.fn(), floorPlanInfo: vi.fn(), floorPlanImage: vi.fn(), updateResource: vi.fn(), start: vi.fn() },
  personas: { me: vi.fn() },
  planPreviews: { testEvents: vi.fn(), runTestEvent: vi.fn() },
}));
import { mes, personas, planPreviews } from "../api.js";
import WorldPage from "./WorldPage.jsx";
import { webglAvailable, badgeOf } from "./worldModel.js";

const tree = { items: [{ id: 1, code: "HALL", name: "Hall", node_type: "FLOOR", status: "ACTIVE", children: [{ id: 2, code: "C1", name: "Cell 1", node_type: "CELL", status: "ACTIVE", children: [] }] }] };
const resources = { items: [{ id: 10, code: "LATHE-1", name: "Lathe 1", resource_type: "MACHINE", status: "ACTIVE", node_id: 2, metadata: { layout: { x: 1, y: 1, w: 3, d: 2, h: 2, model: "lathe" } } }] };
const machine = (over = {}) => ({ resource_id: 10, code: "LATHE-1", name: "Lathe 1", node_id: 2, status: "ACTIVE", state: "running", why: "", job: { work_order: "WO-1", operation: "OP10", operation_name: "Turn" }, queue: 2, next: null, jobs: [], load_percent: 70, bottleneck: false, late: false, ...over });
const state = (m) => ({ machines: [m], centres: [], late: [] });

beforeEach(() => {
  for (const k of Object.keys(handlers)) delete handlers[k];
  mes.livingState.mockResolvedValue({ people: [], pallets: [], traffic: [] });
  HTMLCanvasElement.prototype.getContext = () => null; // no WebGL here, as on a browser without it
  mes.worldScene.mockImplementation(async () => ({ tree: tree.items, resources: resources.items, state: await mes.worldState() }));
  mes.worldState.mockResolvedValue(state(machine()));
  mes.worldOrders.mockResolvedValue({ items: [] });
  mes.floorPlanInfo.mockResolvedValue({ has_picture: false });
  personas.me.mockResolvedValue({ persona: { code: "planner" } });
  planPreviews.testEvents.mockResolvedValue({ allowed: true, events: [{ key: "machine-down", label: "Machine down", path: "/test-events/machine-down" }] });
});

describe("the plant world without WebGL", () => {
  it("detects that this browser cannot draw 3D, and shows the flat plan instead", async () => {
    expect(webglAvailable()).toBe(false); // jsdom has no WebGL
    render(<MemoryRouter><WorldPage /></MemoryRouter>);
    expect(await screen.findByRole("group", { name: /plant plan, flat view/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /3D view/i })).toBeInTheDocument();
  });
});

describe("live badges", () => {
  it("turns a machine red when a machine-state event arrives", async () => {
    render(<MemoryRouter><WorldPage /></MemoryRouter>);
    const pick = await screen.findByRole("button", { name: /Lathe 1: Running/ });
    expect(pick).toHaveAttribute("data-state", "running");
    mes.worldState.mockResolvedValue(state(machine({ state: "down", status: "OUT_OF_SERVICE", job: null, why: "Machine is out of service" })));
    await act(async () => { for (const fn of handlers["machine.state"]) await fn({ event: "machine.state" }); });
    await waitFor(() => expect(screen.getByRole("button", { name: /Lathe 1: Down/ })).toHaveAttribute("data-state", "down"));
  });
  it("describes a badge in plain words", () => {
    expect(badgeOf(machine({ queue: 3, load_percent: 91.4 }))).toMatchObject({ label: "Running", job: "WO-1 · OP10", queue: 3, load: 91 });
    expect(badgeOf(machine({ job: null, next: { work_order: "WO-9" } })).job).toBe("Next: WO-9");
  });
});

describe("the side panel", () => {
  it("lets an operator start the next job", async () => {
    personas.me.mockResolvedValue({ persona: { code: "operator" } });
    mes.worldState.mockResolvedValue(state(machine({ state: "idle", job: null, next: { work_order: "WO-7", operation: "OP20" } })));
    mes.start.mockResolvedValue({});
    render(<MemoryRouter><WorldPage /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: /Lathe 1: Idle/ }));
    await userEvent.click(await screen.findByRole("button", { name: /Start WO-7 OP20/ }));
    expect(mes.start).toHaveBeenCalledWith("WO-7", "OP20", {});
  });
  it("lets maintenance report a fault", async () => {
    personas.me.mockResolvedValue({ persona: { code: "maintenance" } });
    mes.updateResource.mockResolvedValue({});
    render(<MemoryRouter><WorldPage /></MemoryRouter>);
    await userEvent.click(await screen.findByRole("button", { name: /Lathe 1: Running/ }));
    await userEvent.click(await screen.findByRole("button", { name: /Report a fault/ }));
    expect(mes.updateResource).toHaveBeenCalledWith(10, { status: "OUT_OF_SERVICE" });
  });
});

describe("the builder", () => {
  it("opens the tool strip with the kit", async () => {
    render(<MemoryRouter><WorldPage /></MemoryRouter>);
    await screen.findByRole("group", { name: /plant plan/i });
    await userEvent.click(screen.getByRole("button", { name: /^Build$/ }));
    expect(screen.getByRole("region", { name: /quick builder/i })).toBeInTheDocument();
    expect(within(screen.getByRole("listbox", { name: /machine kit/i })).getAllByRole("option")).toHaveLength(9);
  });
});
