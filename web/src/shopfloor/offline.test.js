import { describe, expect, it } from "vitest";
import { applyQueue, batchBody, describeAction, enqueue, isNetworkError, loadCachedList, loadQueue, queueSummary, queuedEnd, saveCachedList, saveQueue, settle } from "./offline.js";

const memory = () => {
  const data = new Map();
  return { getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => data.set(k, String(v)), removeItem: (k) => data.delete(k) };
};
const at = (h, m = 0) => new Date(2031, 2, 15, h, m);

describe("the queue on the device", () => {
  it("keeps what was queued, in order, for one operator", () => {
    const storage = memory();
    let q = enqueue([], { type: "START", payload: { work_order: "WO-1", operation: "OP10" }, now: at(8), clientId: "a" });
    q = enqueue(q, { type: "PAUSE", payload: { execution: "client:a", kind: "BREAK" }, now: at(9), clientId: "b" });
    saveQueue(storage, 5, q);
    expect(loadQueue(storage, 5).map((x) => x.client_id)).toEqual(["a", "b"]);
    expect(loadQueue(storage, 5)[0].device_time).toBe(at(8).toISOString());
    expect(loadQueue(storage, 6)).toEqual([]); // another operator's queue is separate
  });
  it("survives a damaged store", () => {
    const storage = memory();
    storage.setItem("ff.shopfloor.queue.v1.5", "{not json");
    expect(loadQueue(storage, 5)).toEqual([]);
    storage.setItem("ff.shopfloor.mywork.v1.5", "nope");
    expect(loadCachedList(storage, 5)).toBeNull();
  });
  it("keeps the last list of operations", () => {
    const storage = memory();
    saveCachedList(storage, 5, { items: [{ work_order: "WO-1" }] });
    expect(loadCachedList(storage, 5).data.items[0].work_order).toBe("WO-1");
  });
  it("gives every action an id of its own", () => {
    const a = enqueue([], { type: "START", payload: {} });
    const b = enqueue(a, { type: "END", payload: {} });
    expect(new Set(b.map((x) => x.client_id)).size).toBe(2);
  });
});

describe("what is sent", () => {
  const q = [
    { client_id: "a", type: "START", device_time: "t1", payload: { work_order: "WO-1", operation: "OP10" } },
    { client_id: "b", type: "END", device_time: "t2", payload: { execution: "client:a", accepted: 3 }, failed: "refused before" },
  ];
  it("is for the operator, with the device clock as it is sent, and leaves out what was refused", () => {
    const body = batchBody(5, q, at(10));
    expect(body.operator_user_id).toBe(5);
    expect(body.sent_at).toBe(at(10).toISOString());
    expect(body.actions).toEqual([{ client_id: "a", type: "START", device_time: "t1", payload: { work_order: "WO-1", operation: "OP10" } }]);
  });
  it("recognises a network failure and nothing else", () => {
    expect(isNetworkError({ status: 0 })).toBe(true);
    expect(isNetworkError({ code: "network_error" })).toBe(true);
    expect(isNetworkError({ status: 409 })).toBe(false);
    expect(isNetworkError(null)).toBe(false);
  });
});

describe("settle", () => {
  const q = [{ client_id: "a", type: "START", payload: {} }, { client_id: "b", type: "PAUSE", payload: {} }, { client_id: "c", type: "END", payload: {} }, { client_id: "d", type: "END", payload: {} }];
  it("drops what the server applied or already had, keeps and marks what it refused, and keeps what it did not answer", () => {
    const { remaining, failed } = settle(q, { results: [{ client_id: "a", status: "applied" }, { client_id: "b", status: "duplicate" }, { client_id: "c", status: "rejected", reason: "Mandatory characteristics are not measured yet" }] });
    expect(remaining.map((x) => x.client_id)).toEqual(["c", "d"]);
    expect(failed.map((x) => x.failed)).toEqual(["Mandatory characteristics are not measured yet"]);
    expect(remaining[0].failed).toMatch(/Mandatory/);
    expect(remaining[1].failed).toBeUndefined();
  });
  it("counts what waits and what failed", () => {
    expect(queueSummary([{ client_id: "a" }, { client_id: "b", failed: "x" }])).toEqual({ waiting: 1, failed: 1, total: 2 });
  });
});

describe("applyQueue: the list as the operator should see it", () => {
  const item = (op, over = {}) => ({ work_order: "WO-1", operation: op, open_execution: null, ready: false, blockers: ["not ready"], ...over });
  it("shows an operation started offline as running, paused after a pause", () => {
    const q = [{ client_id: "a", type: "START", device_time: at(8).toISOString(), payload: { work_order: "WO-1", operation: "OP10" } }];
    const [shown] = applyQueue([item("OP10")], q);
    expect(shown.open_execution).toMatchObject({ id: "client:a", paused: false, offline: true });
    expect(shown.ready).toBe(true);
    const paused = applyQueue([item("OP10")], [...q, { client_id: "b", type: "PAUSE", payload: { execution: "client:a" } }])[0];
    expect(paused.open_execution.paused).toBe(true);
    const resumed = applyQueue([item("OP10")], [...q, { client_id: "b", type: "PAUSE", payload: { execution: "client:a" } }, { client_id: "c", type: "RESUME", payload: { execution: "client:a" } }])[0];
    expect(resumed.open_execution.paused).toBe(false);
  });
  it("takes an operation ended offline off the list", () => {
    const q = [{ client_id: "a", type: "START", payload: { work_order: "WO-1", operation: "OP10" } }, { client_id: "b", type: "END", payload: { execution: "client:a", accepted: 3 } }];
    expect(applyQueue([item("OP10"), item("OP20")], q).map((i) => i.operation)).toEqual(["OP20"]);
  });
  it("applies actions on an execution that is already running on the server", () => {
    const running = item("OP10", { open_execution: { id: 77, paused: false } });
    expect(applyQueue([running], [{ client_id: "p", type: "PAUSE", payload: { execution: 77 } }])[0].open_execution).toMatchObject({ id: 77, paused: true, offline: true });
    expect(applyQueue([running], [{ client_id: "e", type: "END", payload: { execution: 77 } }])).toEqual([]);
  });
  it("counts a reading saved on the device as taken, so a mandatory dimension is not asked for again", () => {
    const withDims = item("OP10", { characteristics: [{ ref: "DIM-1", measured: 0 }, { ref: "DIM-2", measured: 1 }] });
    const q = [{ client_id: "a", type: "START", payload: { work_order: "WO-1", operation: "OP10" } }, { client_id: "m", type: "MEASURE", payload: { execution: "client:a", characteristic: "DIM-1", actual: 10 } }];
    expect(applyQueue([withDims], q)[0].characteristics.map((c) => [c.ref, c.measured])).toEqual([["DIM-1", 1], ["DIM-2", 1]]);
  });
  it("ignores refused actions and leaves other operations alone", () => {
    const q = [{ client_id: "a", type: "START", failed: "no", payload: { work_order: "WO-1", operation: "OP10" } }];
    expect(applyQueue([item("OP10")], q)[0].open_execution).toBeNull();
    expect(applyQueue([item("OP10"), item("OP20")], [{ client_id: "a", type: "START", payload: { work_order: "WO-1", operation: "OP20" } }])[0].open_execution).toBeNull();
  });
});

describe("work instruction steps kept on the device", () => {
  it("counts a step ticked offline as done and says so", () => {
    const steps = [{ id: 1, seq: 1, done: false }, { id: 2, seq: 2, done: false }];
    const item = { work_order: "WO-1", operation: "OP10", open_execution: { id: 77, paused: false }, instructions: { steps } };
    const q = [{ client_id: "s", type: "STEP", payload: { execution: 77, step: 2, seq: 2 } }];
    const [shown] = applyQueue([item], q);
    expect(shown.instructions.steps.map((s) => [s.id, s.done, Boolean(s.offline)])).toEqual([[1, false, false], [2, true, true]]);
  });
  it("leaves an item without steps alone, and describes the action", () => {
    const item = { work_order: "WO-1", operation: "OP10", open_execution: { id: 77, paused: false }, instructions: {} };
    expect(applyQueue([item], [{ client_id: "s", type: "STEP", payload: { execution: 77, step: 2 } }])[0].instructions.steps).toBeUndefined();
    expect(describeAction({ type: "STEP", payload: { seq: 3 } })).toBe("Step 3 done");
  });
});

describe("words", () => {
  it("describes each action in a line", () => {
    expect(describeAction({ type: "START", payload: { work_order: "WO-1", operation: "OP10" } })).toBe("Start WO-1 OP10");
    expect(describeAction({ type: "CONSUME", payload: { item: "NUT", lot_number: "RCV-1" } })).toBe("Material NUT RCV-1");
    expect(describeAction({ type: "MEASURE", payload: { characteristic: "DIM-1", actual: 10.01 } })).toBe("Measurement DIM-1 10.01");
    expect(describeAction({ type: "END", payload: { accepted: 3 } })).toBe("End accepted 3");
  });
  it("shows an End that is waiting with what was entered", () => {
    const r = queuedEnd({ work_order: "WO-1", operation: "OP10" }, { accepted: 3, rejected: 1 });
    expect(r.queued).toBe(true);
    expect([r.execution.qty_accepted, r.execution.qty_rejected]).toEqual([3, 1]);
  });
});
