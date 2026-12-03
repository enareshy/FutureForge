process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { parseIntakeQueues, runIntakeRound, startMesIntakeWorker } from "../services/mes-core/intake-worker.js";

describe("MES intake worker", () => {
  test("queues are read from the setting; a bare id means the default queue; a bad entry is an error", () => {
    assert.deepEqual(parseIntakeQueues("7:mes-intake-7, 9 ,"), [{ tenantId: 7, queue: "mes-intake-7" }, { tenantId: 9, queue: "mes-intake" }]);
    assert.deepEqual(parseIntakeQueues(""), []);
    assert.deepEqual(parseIntakeQueues(undefined), []);
    for (const bad of ["x", "0:q", "7:bad queue", "-1"]) assert.throws(() => parseIntakeQueues(bad), /MES_INTAKE_QUEUES/, bad);
  });

  test("a round reads every queue for its own customer, and one failing queue does not stop the others", async () => {
    const seen = [];
    const drain = async (bus, db, tenantId, { queue, limit }) => {
      seen.push([tenantId, queue, limit]);
      if (queue === "broken") throw new Error("broker down");
      return { accepted: 2, duplicate: 1, rejected: 0 };
    };
    const results = await runIntakeRound({}, {}, [{ tenantId: 7, queue: "broken" }, { tenantId: 9, queue: "mes-intake-9" }], { limit: 50, drain });
    assert.deepEqual(seen, [[7, "broken", 50], [9, "mes-intake-9", 50]]);
    assert.equal(results[0].error, "broker down");
    assert.deepEqual(results[1], { tenantId: 9, queue: "mes-intake-9", accepted: 2, duplicate: 1, rejected: 0 });
  });

  test("it does nothing unless queues are configured, and refuses a queue list with no broker", () => {
    assert.equal(startMesIntakeWorker({}, { env: {} }).enabled, false);
    assert.throws(() => startMesIntakeWorker({}, { env: { MES_INTAKE_QUEUES: "7" } }), /no broker/);
  });

  test("rounds never overlap, results are logged, and stop() ends the timer", async () => {
    const logs = [];
    let release;
    let calls = 0;
    const drain = () => {
      calls += 1;
      return new Promise((resolve) => (release = () => resolve({ accepted: 3, duplicate: 0, rejected: 1 })));
    };
    let cleared = null;
    const worker = startMesIntakeWorker({}, { env: { MES_INTAKE_QUEUES: "7", MES_INTAKE_POLL_MS: "1000" }, bus: { drain: () => [] }, drain, log: (...a) => logs.push(a), setTimer: () => "timer", clearTimer: (t) => (cleared = t) });
    assert.equal(worker.enabled, true);
    const first = worker.round();
    assert.equal(await worker.round(), null, "a second round while one runs does nothing");
    assert.equal(calls, 1);
    release();
    await first;
    assert.equal(logs.length, 1);
    assert.deepEqual(logs[0][2], { tenantId: 7, queue: "mes-intake", accepted: 3, duplicate: 0, rejected: 1 });
    worker.stop();
    assert.equal(cleared, "timer");
    // A round can run again afterwards.
    const again = worker.round();
    release();
    await again;
    assert.equal(calls, 2);
  });
});
