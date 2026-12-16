import { batchBody, enqueue, isNetworkError, loadQueue, saveQueue, settle } from "./offline.js";

// The terminal's way of doing things: live when the network is there, kept on the device when it is not. The rule that keeps the order right: while
// anything is waiting in the queue, a new action joins the queue (and the queue is sent) instead of going straight out, so the server always sees
// the operator's actions in the order they happened. An action that refers to an execution the server does not know yet (`client:<id>`) can only
// be queued.

// One send at a time per operator, however many terminals the page has made (a re-render can make a second): two sends of the same batch overlapping
// is what the server's claim protects against, and what this avoids.
const sending = new Set();

export function createTerminal({ api, storage, userId, onChange = () => {}, online = () => typeof navigator === "undefined" || navigator.onLine !== false, now = () => new Date() }) {
  const queue = () => loadQueue(storage, userId);
  const store = (q) => {
    saveQueue(storage, userId, q);
    onChange(q);
  };

  async function flush() {
    if (sending.has(userId)) return { sent: 0 };
    const sendable = queue().filter((a) => !a.failed);
    if (!sendable.length) return { sent: 0 };
    sending.add(userId);
    try {
      const response = await api.terminalBatch(batchBody(userId, sendable, now()));
      const { remaining, failed } = settle(queue(), response);
      store(remaining);
      return { sent: sendable.length, applied: response.applied, duplicate: response.duplicate, rejected: failed.length, response };
    } catch (error) {
      return { sent: 0, error };
    } finally {
      sending.delete(userId);
    }
  }

  // `live` is the call that goes straight to the server; `payload` is what the queue keeps for the same action.
  async function act(type, payload, live) {
    const refersToQueued = typeof payload.execution === "string" && payload.execution.startsWith("client:");
    if (!refersToQueued && queue().length === 0 && online()) {
      try {
        return await live();
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    const item = enqueue(queue(), { type, payload, now: now() });
    store(item);
    const clientId = item[item.length - 1].client_id;
    if (online()) await flush();
    return { queued: true, client_id: clientId, execution: { id: `client:${clientId}` } };
  }

  return {
    queue,
    flush,
    start: (workOrder, operation, body = {}) => act("START", { work_order: workOrder, operation, ...body }, () => api.start(workOrder, operation, body)),
    pause: (execution, body) => act("PAUSE", { execution, ...body }, () => api.pause(execution, body)),
    resume: (execution) => act("RESUME", { execution }, () => api.resume(execution)),
    consume: (execution, body) => act("CONSUME", { execution, ...body }, () => api.consume(execution, body)),
    measure: (execution, body) => act("MEASURE", { execution, ...body }, () => api.measure(execution, body)),
    step: (execution, body) => act("STEP", { execution, ...body }, () => api.completeStep(execution, body.step, { acknowledged: body.acknowledged })),
    stepNotDone: (execution, body) => act("STEP_NOT_DONE", { execution, ...body }, () => api.stepNotDone(execution, body.step, { reason: body.reason })),
    end: (execution, body) => act("END", { execution, ...body }, () => api.end(execution, body)),
    dismiss(clientId) {
      store(queue().filter((a) => a.client_id !== clientId));
    },
  };
}
