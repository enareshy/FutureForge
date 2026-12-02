// The telemetry store and bus adapters. The built-in PostgreSQL adapter is always tested. The TimescaleDB and Kafka adapters need a real server, so they
// run when one is given and are skipped otherwise:
//   MES_TIMESCALE_TEST_URL=postgres://postgres:postgres@127.0.0.1:55433/postgres
//   MES_KAFKA_TEST_BROKERS=127.0.0.1:19093
// (`docker run` commands for both are in docs/MES_CORE.md.)
process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { startAccessHarness } from "./access-harness.js";
import { resolveTelemetryStore } from "../services/mes-core/telemetry-store.js";
import { closeTimescalePools } from "../services/mes-core/telemetry-timescale.js";
import { resolveBus } from "../services/events/bus.js";
import { registerKafkaBus, closeKafkaBuses } from "../services/events/bus-kafka.js";
import { drainIntakeQueue } from "../services/mes-core/intake.js";

const TIMESCALE = process.env.MES_TIMESCALE_TEST_URL;
const KAFKA = process.env.MES_KAFKA_TEST_BROKERS;
const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.mes-core.overview": ["read"], "iam.mes-core.factory": ALL, "iam.mes-core.resources": ALL, "iam.mes-core.intake": ["create"] };
const at = (minute, second = 0) => new Date(Date.UTC(2031, 4, 6, 10, minute, second));

// What every telemetry adapter must do.
function contract(name, makeStore) {
  describe(`telemetry adapter: ${name}`, () => {
    let store;
    const tenant = 910000 + Math.floor(Math.random() * 90000); // a tenant of its own, so runs never meet
    before(async () => {
      store = await makeStore();
    });

    test("stores readings once, and a redelivered event is a duplicate", async () => {
      const points = [
        { resource_id: 7, metric: "spindle_temp", ts: at(0), value: 60, source: "gw", event_id: "e1" },
        { resource_id: 7, metric: "spindle_temp", ts: at(0, 30), value: 64, source: "gw", event_id: "e2" },
        { resource_id: 7, metric: "spindle_temp", ts: at(1), value: 70, source: "gw", event_id: "e3" },
        { resource_id: 7, metric: "rpm", ts: at(0), value: 1200, source: "gw", event_id: "e1" }, // same event, another reading
      ];
      assert.deepEqual(await store.append(tenant, points), { inserted: 4, duplicates: 0 });
      assert.deepEqual(await store.append(tenant, points.slice(0, 2)), { inserted: 0, duplicates: 2 });
      assert.deepEqual(await store.append(tenant, []), { inserted: 0, duplicates: 0 });
      assert.equal(await store.count(tenant), 4);
    });

    test("aggregates per bucket, for one series of one tenant", async () => {
      const range = { resourceId: 7, metric: "spindle_temp", from: at(0), to: at(10) };
      const minutes = await store.query(tenant, { ...range, bucket: "minute" });
      assert.deepEqual(minutes.map((b) => [b.bucket, b.count, b.min, b.max, b.avg]), [[at(0).toISOString(), 2, 60, 64, 62], [at(1).toISOString(), 1, 70, 70, 70]]);
      const hour = await store.query(tenant, { ...range, bucket: "hour" });
      assert.deepEqual([hour.length, hour[0].count, hour[0].min, hour[0].max], [1, 3, 60, 70]);
      assert.deepEqual(await store.query(tenant, { ...range, to: at(0, 30), bucket: "minute" }).then((r) => r.map((b) => b.count)), [1]); // the end of the range is exclusive
      assert.deepEqual(await store.query(tenant, { ...range, resourceId: 8 }), []);
      assert.deepEqual(await store.query(tenant + 1, range), []); // another tenant sees nothing
      await assert.rejects(() => store.query(tenant, { ...range, bucket: "week" }));
    });

    test("purges what is older than a date", async () => {
      assert.deepEqual(await store.purge(tenant + 1, at(30)), { deleted: 0 });
      assert.deepEqual(await store.purge(tenant, at(0, 45)), { deleted: 3 });
      assert.equal(await store.count(tenant), 1);
      assert.deepEqual(await store.purge(tenant, at(30)), { deleted: 1 });
    });
  });
}

describe("MES core: telemetry and bus adapters", () => {
  let h;
  before(async () => {
    h = await startAccessHarness({ prefix: "mesadapt", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
  });
  after(async () => {
    await closeTimescalePools();
    await closeKafkaBuses();
    await h?.close();
  });

  contract("postgres (built in)", () => resolveTelemetryStore(h.db, { provider: "postgres" }));

  test("an adapter that is not installed is refused by name", () => {
    assert.throws(() => resolveTelemetryStore(h.db, { provider: "influx" }), /not installed/);
    assert.throws(() => resolveTelemetryStore(h.db, { provider: "timescale", config: { url: "" } }), /MES_TELEMETRY_URL/);
  });

  test("the kafka adapter needs brokers and registers by name", () => {
    registerKafkaBus();
    assert.throws(() => resolveBus(h.db, { provider: "kafka", config: { brokers: "" } }), /KAFKA_BROKERS/);
  });

  describe("timescale", { skip: TIMESCALE ? false : "set MES_TIMESCALE_TEST_URL to run against TimescaleDB" }, () => {
    contract("timescale", () => resolveTelemetryStore(h.db, { provider: "timescale", config: { url: TIMESCALE } }));

    test("readings sit in a hypertable with compression, and set-up can run again", async () => {
      const store = resolveTelemetryStore(h.db, { provider: "timescale", config: { url: TIMESCALE, retentionDays: 400 } });
      const info = await store.describe();
      assert.match(info.timescaledb_version, /^2\./);
      const pool = new pg.Pool({ connectionString: TIMESCALE });
      try {
        const table = await pool.query("SELECT hypertable_name, compression_enabled FROM timescaledb_information.hypertables WHERE hypertable_name = 'mes_telemetry'");
        assert.deepEqual([table.rows.length, table.rows[0].compression_enabled], [1, true]);
        const policies = await pool.query("SELECT proc_name FROM timescaledb_information.jobs WHERE hypertable_name = 'mes_telemetry' ORDER BY proc_name");
        assert.ok(policies.rows.some((r) => r.proc_name === "policy_compression"));
      } finally {
        await pool.end();
      }
    });
  });

  describe("kafka", { skip: KAFKA ? false : "set MES_KAFKA_TEST_BROKERS to run against Kafka or Redpanda" }, () => {
    const queue = `mes-intake-test-${Date.now()}`;
    let bus;
    before(() => {
      registerKafkaBus();
      bus = resolveBus(h.db, { provider: "kafka", config: { brokers: KAFKA, clientId: "futureforge-test" } });
    });

    test("health reports the cluster, and a message sent to a queue is drained once", async () => {
      const health = await bus.health();
      assert.deepEqual([health.provider, health.connected], ["kafka", true]);
      assert.equal((await bus.enqueue(queue, { n: 1 })).enqueued, true);
      assert.equal((await bus.enqueue(queue, { n: 2 })).enqueued, true);
      const first = await bus.drain(queue, 10);
      assert.deepEqual(first.map((m) => m.n), [1, 2]);
      assert.deepEqual(await bus.drain(queue, 10, { waitMs: 3000, idleMs: 800 }), []); // committed: not delivered again
      assert.equal((await bus.publish({ topic_code: `${queue}-events`, event_id: "x", payload: {} })).published, true);
    });

    test("machine events from Kafka reach the intake, once", async () => {
      const site = (await h.api("englead", "POST", "/api/v1/mes-core/factory/nodes", { node_type: "SITE", code: "AD-SITE", name: "Site" })).body;
      const area = (await h.api("englead", "POST", "/api/v1/mes-core/factory/nodes", { node_type: "AREA", code: "AD-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
      const cell = (await h.api("designer", "POST", "/api/v1/mes-core/factory/nodes", { node_type: "CELL", code: "AD-C1", name: "Cell", parent_id: area.id })).body;
      assert.equal((await h.api("designer", "POST", "/api/v1/mes-core/resources", { code: "AD-CNC", name: "CNC", resource_type: "MACHINE", node_id: cell.id })).status, 201);
      const intake = `${queue}-intake`;
      const now = Date.now();
      const events = [
        { source: "plc1", event_id: "k-1", machine: "AD-CNC", type: "STATE", ts: new Date(now - 5000).toISOString(), state: "RUN" },
        { source: "plc1", event_id: "k-2", machine: "AD-CNC", type: "COUNT", ts: new Date(now - 4000).toISOString(), good: 5 },
        { source: "plc1", event_id: "k-3", machine: "NOPE", type: "COUNT", ts: new Date(now - 3000).toISOString(), good: 1 },
      ];
      await bus.enqueue(intake, { events });
      await bus.enqueue(intake, events[0]); // the same message delivered twice
      const result = await drainIntakeQueue(bus, h.db, h.tenant, { queue: intake });
      assert.deepEqual([result.accepted, result.duplicate, result.rejected], [2, 1, 1]);
      const list = (await h.api("designer", "GET", "/api/v1/mes-core/resources/AD-CNC/machine-events")).body;
      assert.equal(list.total, 2);
    });
  });
});
