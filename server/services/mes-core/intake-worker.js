// A worker that takes machine events off the event bus on a schedule (docs/MES_CORE.md, "Kafka intake"). Nothing polled the queue before: the
// drain existed, but only a person or a test called it. The worker is off unless it is told which customers' queues to read:
//
//   MES_INTAKE_QUEUES=7:mes-intake-7,9:mes-intake-9     tenant id : queue (topic) name; a bare id means the queue "mes-intake"
//   MES_INTAKE_BROKER=kafka                             the bus provider (default: kafka when KAFKA_BROKERS is set, else memory is refused)
//   MES_INTAKE_POLL_MS=5000   MES_INTAKE_LIMIT=500      how often, and how many messages at most per queue per round
//
// A queue belongs to one customer, so the tenant comes from this setting, never from a message. Each round reads every queue in turn; a failed
// queue is logged and the others go on. Rounds never overlap. Delivery is at least once and intake stores an event once per (source, event id),
// so a message read twice does no harm.
import { resolveBus } from "../events/bus.js";
import { drainIntakeQueue } from "./intake.js";

const positive = (value, fallback) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback);

/** `7:mes-intake-7,9` -> [{ tenantId: 7, queue: "mes-intake-7" }, { tenantId: 9, queue: "mes-intake" }]. A bad entry is an error, not skipped silently. */
export function parseIntakeQueues(text) {
  const out = [];
  for (const raw of String(text || "").split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    const [id, queue = "mes-intake"] = entry.split(":").map((p) => p.trim());
    if (!/^[1-9][0-9]*$/.test(id) || !/^[A-Za-z0-9._-]{1,200}$/.test(queue || "x")) throw new Error(`MES_INTAKE_QUEUES: cannot read "${entry}" (use tenantId or tenantId:queue)`);
    out.push({ tenantId: Number(id), queue: queue || "mes-intake" });
  }
  return out;
}

/** One round over every queue. Returns what each did; a queue that failed has `error` and does not stop the others. */
export async function runIntakeRound(db, bus, queues, { limit = 500, drain = drainIntakeQueue } = {}) {
  const results = [];
  for (const { tenantId, queue } of queues) {
    try {
      const done = await drain(bus, db, tenantId, { queue, limit });
      results.push({ tenantId, queue, accepted: done.accepted, duplicate: done.duplicate, rejected: done.rejected });
    } catch (error) {
      results.push({ tenantId, queue, error: error.message });
    }
  }
  return results;
}

/**
 * Start the worker. Returns `{ enabled, stop() }`; `enabled` is false (and nothing runs) when no queues are configured.
 * `bus` and `drain` can be given for tests; otherwise the provider named by MES_INTAKE_BROKER is resolved.
 */
export function startMesIntakeWorker(db, { env = process.env, log = () => {}, bus = null, drain = drainIntakeQueue, setTimer = setInterval, clearTimer = clearInterval } = {}) {
  const queues = parseIntakeQueues(env.MES_INTAKE_QUEUES);
  if (!queues.length) return { enabled: false, stop() {}, round: async () => [] };
  const provider = env.MES_INTAKE_BROKER || (env.KAFKA_BROKERS ? "kafka" : "");
  if (!bus && !provider) throw new Error("MES_INTAKE_QUEUES is set but there is no broker: set MES_INTAKE_BROKER (or KAFKA_BROKERS)");
  const limit = positive(env.MES_INTAKE_LIMIT, 500);
  let busInstance = bus;
  let running = false;
  const round = async () => {
    if (running) return null; // never two rounds at once
    running = true;
    try {
      busInstance ||= resolveBus(db, { provider });
      const results = await runIntakeRound(db, busInstance, queues, { limit, drain });
      for (const r of results) {
        if (r.error) log("warn", "MES intake queue failed", { tenant: r.tenantId, queue: r.queue, error: r.error });
        else if (r.accepted || r.duplicate || r.rejected) log("info", "MES intake", r);
      }
      return results;
    } catch (error) {
      log("warn", "MES intake round failed", { error: error.message });
      return null;
    } finally {
      running = false;
    }
  };
  const timer = setTimer(round, positive(env.MES_INTAKE_POLL_MS, 5000));
  timer?.unref?.();
  return { enabled: true, queues, round, stop: () => clearTimer(timer) };
}
