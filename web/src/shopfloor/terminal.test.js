import { describe, expect, it, vi } from "vitest";
import { createTerminal } from "./terminal.js";

const memory = () => {
  const data = new Map();
  return { getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => data.set(k, String(v)) };
};
const network = () => Object.assign(new Error("offline"), { status: 0, code: "network_error" });
const refusal = () => Object.assign(new Error("No"), { status: 409 });
const fakeApi = (over = {}) => ({
  start: vi.fn().mockResolvedValue({ execution: { id: 9 } }),
  pause: vi.fn().mockResolvedValue({}),
  resume: vi.fn().mockResolvedValue({}),
  consume: vi.fn().mockResolvedValue({}),
  measure: vi.fn().mockResolvedValue({}),
  end: vi.fn().mockResolvedValue({}),
  terminalBatch: vi.fn().mockResolvedValue({ applied: 1, duplicate: 0, rejected: 0, results: [] }),
  ...over,
});
const make = (api, over = {}) => {
  const storage = memory();
  const changes = [];
  const t = createTerminal({ api, storage, userId: 5, onChange: (q) => changes.push(q.length), online: () => true, now: () => new Date(2031, 2, 15, 8), ...over });
  return { t, storage, changes };
};

describe("createTerminal: with a network", () => {
  it("goes straight to the server and keeps nothing", async () => {
    const api = fakeApi();
    const { t } = make(api);
    const res = await t.start("WO-1", "OP10", { override_reason: "x" });
    expect(res).toEqual({ execution: { id: 9 } });
    expect(api.start).toHaveBeenCalledWith("WO-1", "OP10", { override_reason: "x" });
    expect(t.queue()).toEqual([]);
    expect(api.terminalBatch).not.toHaveBeenCalled();
  });
  it("shows the server's refusal and keeps nothing", async () => {
    const api = fakeApi({ pause: vi.fn().mockRejectedValue(refusal()) });
    const { t } = make(api);
    await expect(t.pause(77, { kind: "BREAK" })).rejects.toMatchObject({ status: 409 });
    expect(t.queue()).toEqual([]);
  });
});

describe("createTerminal: steps", () => {
  it("completes a step live, and keeps it with the device time when there is no network", async () => {
    const api = fakeApi({ completeStep: vi.fn().mockResolvedValue({}) });
    const live = make(api);
    await live.t.step(9, { step: 4, seq: 2, acknowledged: true });
    expect(api.completeStep).toHaveBeenCalledWith(9, 4, { acknowledged: true });
    const offline = make(fakeApi(), { online: () => false });
    const res = await offline.t.step(9, { step: 4, seq: 2 });
    expect(res.queued).toBe(true);
    expect(offline.t.queue()[0]).toMatchObject({ type: "STEP", payload: { execution: 9, step: 4, seq: 2 } });
  });
});

describe("createTerminal: without one", () => {
  it("keeps the action when the call fails on the network, with the device time", async () => {
    const api = fakeApi({ start: vi.fn().mockRejectedValue(network()), terminalBatch: vi.fn().mockRejectedValue(network()) });
    const { t, changes } = make(api);
    const res = await t.start("WO-1", "OP10");
    expect(res.queued).toBe(true);
    expect(res.execution.id).toBe(`client:${res.client_id}`);
    const [a] = t.queue();
    expect([a.type, a.payload, a.device_time]).toEqual(["START", { work_order: "WO-1", operation: "OP10" }, new Date(2031, 2, 15, 8).toISOString()]);
    expect(changes.at(-1)).toBe(1);
  });
  it("queues without trying when it knows it is offline", async () => {
    const api = fakeApi();
    const { t } = make(api, { online: () => false });
    await t.measure(77, { characteristic: "DIM-1", actual: 10 });
    expect(api.measure).not.toHaveBeenCalled();
    expect(api.terminalBatch).not.toHaveBeenCalled();
    expect(t.queue()).toHaveLength(1);
  });
  it("keeps the order: once something is waiting, the next action joins the queue", async () => {
    let offline = true;
    const api = fakeApi();
    const { t } = make(api, { online: () => !offline });
    const started = await t.start("WO-1", "OP10");
    offline = false;
    api.terminalBatch.mockRejectedValue(network()); // the network is back but the server still cannot be reached
    await t.pause(started.execution.id, { kind: "BREAK" });
    expect(api.pause).not.toHaveBeenCalled(); // it did not jump the queue
    expect(t.queue().map((a) => a.type)).toEqual(["START", "PAUSE"]);
    expect(t.queue()[1].payload.execution).toBe(started.execution.id);
  });
  it("sends an action that refers to a queued start through the queue only", async () => {
    const api = fakeApi();
    const { t } = make(api);
    await t.end("client:abc", { accepted: 2 });
    expect(api.end).not.toHaveBeenCalled();
    expect(api.terminalBatch).toHaveBeenCalledTimes(1);
  });
});

describe("createTerminal: sending what is waiting", () => {
  it("sends it in order for the operator and clears what was applied", async () => {
    const api = fakeApi();
    const { t } = make(api, { online: () => false });
    await t.start("WO-1", "OP10");
    await t.pause(`client:${t.queue()[0].client_id}`, { kind: "BREAK" });
    const [s, p] = t.queue();
    api.terminalBatch.mockResolvedValue({ applied: 2, duplicate: 0, rejected: 0, results: [{ client_id: s.client_id, status: "applied" }, { client_id: p.client_id, status: "applied" }] });
    const outcome = await t.flush();
    expect(outcome.sent).toBe(2);
    const body = api.terminalBatch.mock.calls[0][0];
    expect(body.operator_user_id).toBe(5);
    expect(body.actions.map((a) => a.type)).toEqual(["START", "PAUSE"]);
    expect(t.queue()).toEqual([]);
  });
  it("keeps a refused action, marked, and does not send it again", async () => {
    const api = fakeApi();
    const { t } = make(api, { online: () => false });
    await t.end("client:x", { accepted: 1 });
    const [e] = t.queue();
    api.terminalBatch.mockResolvedValue({ results: [{ client_id: e.client_id, status: "rejected", reason: "It depends on a start that was not applied" }] });
    const outcome = await t.flush();
    expect(outcome.rejected).toBe(1);
    expect(t.queue()[0].failed).toMatch(/depends on a start/);
    api.terminalBatch.mockClear();
    expect((await t.flush()).sent).toBe(0);
    expect(api.terminalBatch).not.toHaveBeenCalled();
    t.dismiss(e.client_id);
    expect(t.queue()).toEqual([]);
  });
  it("keeps everything when the network or the server fails, and says why", async () => {
    const api = fakeApi();
    const { t } = make(api, { online: () => false });
    await t.start("WO-1", "OP10");
    api.terminalBatch.mockRejectedValue(Object.assign(new Error("Unauthorized"), { status: 401 }));
    const outcome = await t.flush();
    expect(outcome.error.status).toBe(401);
    expect(t.queue()).toHaveLength(1);
  });
  it("does not send twice at once, even from two terminals of the same operator", async () => {
    const api = fakeApi();
    const first = make(api, { online: () => false });
    await first.t.start("WO-1", "OP10");
    const second = createTerminal({ api, storage: first.storage, userId: 5, online: () => false });
    let release;
    api.terminalBatch.mockReturnValue(new Promise((r) => (release = r)));
    const a = first.t.flush();
    expect((await second.flush()).sent).toBe(0);
    release({ results: [] });
    await a;
    expect(api.terminalBatch).toHaveBeenCalledTimes(1);
  });
  it("does not send twice at once", async () => {
    const api = fakeApi();
    const { t } = make(api, { online: () => false });
    await t.start("WO-1", "OP10");
    let release;
    api.terminalBatch.mockReturnValue(new Promise((r) => (release = r)));
    const first = t.flush();
    expect((await t.flush()).sent).toBe(0);
    release({ results: [] });
    await first;
    expect(api.terminalBatch).toHaveBeenCalledTimes(1);
  });
});
