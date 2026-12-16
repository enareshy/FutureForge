// Offline capture for the terminal (AR-10). What the operator does while there is no network is kept on the device, in order, each action with the
// terminal's own id and the device clock's time, and sent as one batch when the network is back. The server corrects the times for how far the device
// clock is from its own and applies the actions with the same rules as live ones. Nothing here decides what is allowed: it keeps, orders, shows and
// settles. The queue belongs to one operator: a shared terminal never sends one person's work under another's name.

const QUEUE_KEY = (userId) => `ff.shopfloor.queue.v1.${userId}`;
const LIST_KEY = (userId) => `ff.shopfloor.mywork.v1.${userId}`;

export function loadQueue(storage, userId) {
  try {
    const list = JSON.parse(storage.getItem(QUEUE_KEY(userId)) || "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function saveQueue(storage, userId, queue) {
  storage.setItem(QUEUE_KEY(userId), JSON.stringify(queue));
}

/** The last list of operations loaded, kept so the terminal still shows work when it starts without a network. */
export function loadCachedList(storage, userId) {
  try {
    return JSON.parse(storage.getItem(LIST_KEY(userId)) || "null");
  } catch {
    return null;
  }
}
export function saveCachedList(storage, userId, data) {
  storage.setItem(LIST_KEY(userId), JSON.stringify({ saved_at: new Date().toISOString(), data }));
}

export function newClientId() {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

/** Add an action to the end of the queue. `device_time` is the device clock now. */
export function enqueue(queue, { type, payload, now = new Date(), clientId = newClientId() }) {
  return [...queue, { client_id: clientId, type, device_time: now.toISOString(), payload }];
}

/** A network failure (as opposed to the server saying no). */
export const isNetworkError = (e) => Boolean(e) && (e.status === 0 || e.code === "network_error");

/** The request body for the batch: for this operator only, with the device clock as it is when it is sent. */
export function batchBody(userId, queue, now = new Date()) {
  return { operator_user_id: userId, sent_at: now.toISOString(), actions: queue.filter((a) => !a.failed).map(({ client_id, type, device_time, payload }) => ({ client_id, type, device_time, payload })) };
}

/**
 * What is left after the server's answer: applied and duplicate actions are done and leave the queue; a rejected one stays, marked with the reason
 * (the operator sees it and decides), and is not sent again.
 */
export function settle(queue, response) {
  const by = new Map((response?.results || []).map((r) => [r.client_id, r]));
  const remaining = [];
  const failed = [];
  for (const a of queue) {
    const r = by.get(a.client_id);
    if (!r) remaining.push(a);
    else if (r.status === "rejected") {
      const marked = { ...a, failed: r.reason || "Refused by the server" };
      remaining.push(marked);
      failed.push(marked);
    }
  }
  return { remaining, failed };
}

const key = (workOrder, operation) => `${workOrder}/${operation}`;

/**
 * The operations as the operator should see them, with what is waiting in the queue applied on top: an operation started offline shows as running
 * (paused if the last pause has no resume), one ended offline leaves the list. `items` come from the server (or its cached copy).
 */
export function applyQueue(items, queue) {
  const live = queue.filter((a) => !a.failed);
  const starts = new Map(); // client:<id> -> { item key, started }
  const state = new Map(); // item key -> { open, paused, ended }
  const byExecutionId = new Map(); // real execution id -> item key
  for (const item of items) if (item.open_execution) byExecutionId.set(String(item.open_execution.id), key(item.work_order, item.operation));
  for (const a of live) {
    if (a.type === "START") {
      const k = key(a.payload.work_order, a.payload.operation);
      starts.set(`client:${a.client_id}`, k);
      state.set(k, { open: { id: `client:${a.client_id}`, started_at: a.device_time }, paused: false, ended: false });
      continue;
    }
    const ref = String(a.payload?.execution ?? "");
    const k = starts.get(ref) || byExecutionId.get(ref);
    if (!k) continue;
    const s = state.get(k) || { open: null, paused: false, ended: false };
    if (a.type === "MEASURE") {
      s.measured = s.measured || {};
      s.measured[a.payload.characteristic] = (s.measured[a.payload.characteristic] || 0) + 1; // readings saved on the device count as taken
    }
    if (a.type === "STEP") {
      s.stepsDone = s.stepsDone || new Set();
      s.stepsDone.add(Number(a.payload.step)); // a step ticked on the device counts as done
      s.stepsNotDone?.delete(Number(a.payload.step));
    }
    if (a.type === "STEP_NOT_DONE") {
      s.stepsNotDone = s.stepsNotDone || new Map();
      s.stepsNotDone.set(Number(a.payload.step), a.payload.reason || ""); // a step marked not done on the device holds the steps after it
    }
    if (a.type === "PAUSE") s.paused = true;
    else if (a.type === "RESUME") s.paused = false;
    else if (a.type === "END") s.ended = true;
    state.set(k, s);
  }
  const out = [];
  for (const item of items) {
    const s = state.get(key(item.work_order, item.operation));
    if (!s) {
      out.push(item);
      continue;
    }
    if (s.ended) continue; // done on the device; it leaves the list
    const open = s.open ? { ...s.open, paused: s.paused, paused_minutes: 0, run_minutes: 0, machine_counts: null, offline: true } : { ...item.open_execution, paused: s.paused, offline: true };
    const characteristics = (item.characteristics || []).map((c) => (s.measured?.[c.ref] ? { ...c, measured: Number(c.measured) + s.measured[c.ref] } : c));
    const steps = item.instructions?.steps?.length && (s.stepsDone || s.stepsNotDone) ? item.instructions.steps.map((st) => (s.stepsDone?.has(Number(st.id)) ? { ...st, done: true, not_done: false, offline: true } : s.stepsNotDone?.has(Number(st.id)) ? { ...st, done: false, not_done: true, reason: s.stepsNotDone.get(Number(st.id)), offline: true } : st)) : item.instructions?.steps;
    out.push({ ...item, characteristics, ...(steps ? { instructions: { ...item.instructions, steps } } : {}), open_execution: open, ready: true, blockers: [] });
  }
  return out;
}

/** Counts for the banner. */
export function queueSummary(queue) {
  const failed = queue.filter((a) => a.failed);
  return { waiting: queue.length - failed.length, failed: failed.length, total: queue.length };
}

const LABEL = { START: "Start", PAUSE: "Pause", RESUME: "Resume", CONSUME: "Material", MEASURE: "Measurement", STEP: "Step", STEP_NOT_DONE: "Step not done", END: "End" };
/** One line for the list of what is waiting. */
export function describeAction(a) {
  const p = a.payload || {};
  const where = p.work_order ? ` ${p.work_order} ${p.operation}` : "";
  const detail = a.type === "CONSUME" ? ` ${p.item || ""} ${p.lot_number || p.serial_number || ""}` : a.type === "MEASURE" ? ` ${p.characteristic} ${p.actual}` : a.type === "STEP" ? ` ${p.seq ?? p.step} done` : a.type === "END" ? ` accepted ${p.accepted ?? 0}` : "";
  return `${LABEL[a.type] || a.type}${where}${detail}`.replace(/\s+/g, " ").trim();
}

/** What the page shows for an End that is waiting to be sent: what the operator entered, and that the server has not seen it yet. */
export function queuedEnd(item, body) {
  return {
    queued: true,
    item,
    execution: { work_order: item.work_order, operation: item.operation, qty_accepted: body.accepted ?? 0, qty_rejected: body.rejected ?? 0, run_minutes: 0, time_source: "DEVICE", machine_counts: null },
    operation_status: "waiting to be sent",
    work_order_status: "waiting to be sent",
    serials: [],
    lots: [],
    nonconforming_measurements: 0,
    non_conformance_suggested: false,
  };
}
