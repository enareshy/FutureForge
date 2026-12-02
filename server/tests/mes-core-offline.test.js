process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryOne, run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.mes-core.overview": ["read"],
  "iam.mes-core.factory": ALL,
  "iam.mes-core.resources": ALL,
  "iam.mes-core.plans": ALL,
  "iam.mes-core.work-orders": ALL,
  "iam.mes-core.execution": ["read", "create", "update"],
  "iam.mes-core.tracking": ["read", "update"],
  "iam.mes-core.identities": ALL,
  "iam.pdm.items": ["read"],
  "iam.bom.boms": ["read"],
  "iam.bom.revisions": ["read"],
};
const MIN = 60_000;
const DAY = 86_400_000;

describe("MES core: offline capture", () => {
  let h;
  const base = "/api/v1/mes-core";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  let cell, asha;
  let day = 0;

  const order = async (quantity) => {
    const created = await api("designer", "POST", "/work-orders", { plan: "PP-OFF", quantity });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const wo = created.body;
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/release`)).status, 200);
    day += 1;
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/schedule`, { start: `2027-12-${String(day).padStart(2, "0")}T05:00:00Z`, resource_ids: [asha.id], allow_overlap: true })).status, 200);
    return wo;
  };
  // A terminal whose clock is `behind` ms slow: it reports device times, and the clock reading when it sends.
  const terminal = (behindMs) => {
    const device = (agoMs) => new Date(Date.now() - agoMs - behindMs).toISOString();
    const batch = (actions, who = "designer", userId = h.people.designer.id) => api(who, "POST", "/terminal/batch", { operator_user_id: userId, sent_at: new Date(Date.now() - behindMs).toISOString(), actions });
    return { device, batch };
  };
  const near = (iso, agoMs, toleranceMs = 3000) => Math.abs(Date.parse(iso) - (Date.now() - agoMs)) <= toleranceMs;

  before(async () => {
    h = await startAccessHarness({ prefix: "mesoff", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "OF-SITE", name: "Site" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "OF-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "OF-C1", name: "Cell", parent_id: area.id })).body;
    asha = (await api("designer", "POST", "/resources", { code: "OF-ASHA", name: "Asha", resource_type: "OPERATOR", node_id: cell.id, user_id: h.people.designer.id })).body;
    const item = (n) => run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, n, n]);
    item("PUMP");
    item("NUT");
    assert.equal((await api("designer", "PUT", "/items/PUMP/tracking", { mode: "SERIAL", serial_pattern: "{item}-{seq:4}" })).status, 200);
    assert.equal((await api("designer", "PUT", "/items/NUT/tracking", { mode: "LOT" })).status, 200);
    assert.equal((await api("designer", "POST", "/lots", { item: "NUT", lot_number: "RCV-1", quantity: 100 })).status, 201);
    const plan = (await api("designer", "POST", "/process-plans", { code: "PP-OFF", name: "Pump", item: "PUMP" })).body;
    await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Assemble", node_id: cell.id, run_minutes_per_unit: 1 });
    await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_type: "OPERATOR" });
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/characteristics`, { ref: "DIM-1", min: 9.9, max: 10.1, nominal: 10, uom: "mm", mandatory: true })).status, 201);
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/release`)).status, 200);
  });
  after(() => h?.close());

  test("two sends of the same batch at once apply each action exactly once", async () => {
    // A terminal can send twice (a retry overlapping the first, or two tabs): the second must wait for the first, not race it.
    const wo = await order(2);
    const t = terminal(0);
    const B = 6 * DAY; // before every other test's day, so the operator's earlier work cannot overlap it
    const actions = [
      { client_id: "k-s", type: "START", device_time: t.device(B + 40 * MIN), payload: { work_order: wo.number, operation: "OP10" } },
      { client_id: "k-p", type: "PAUSE", device_time: t.device(B + 35 * MIN), payload: { execution: "client:k-s", kind: "BREAK" } },
      { client_id: "k-r", type: "RESUME", device_time: t.device(B + 30 * MIN), payload: { execution: "client:k-s" } },
      { client_id: "k-m", type: "MEASURE", device_time: t.device(B + 20 * MIN), payload: { execution: "client:k-s", characteristic: "DIM-1", actual: 10 } },
      { client_id: "k-e", type: "END", device_time: t.device(B + 10 * MIN), payload: { execution: "client:k-s", accepted: 2, generate_serials: true } },
    ];
    const [one, two] = await Promise.all([t.batch(actions), t.batch(actions)]);
    assert.equal(one.status, 200, JSON.stringify(one.body));
    assert.equal(two.status, 200, JSON.stringify(two.body));
    assert.equal(one.body.rejected + two.body.rejected, 0, JSON.stringify([one.body.results, two.body.results]));
    assert.equal(one.body.applied + two.body.applied, 5);
    assert.equal(one.body.duplicate + two.body.duplicate, 5);
    assert.equal((await api("designer", "GET", `/executions?work_order=${wo.number}`)).body.total, 1);
    assert.equal(Number((await queryOne(h.db, "SELECT COUNT(*) AS c FROM mes_serials WHERE work_order_id = ?", [wo.id])).c), 2);
    assert.equal(Number((await queryOne(h.db, "SELECT COUNT(*) AS c FROM mes_execution_pauses WHERE execution_id IN (SELECT id FROM mes_operation_executions WHERE work_order_id = ?)", [wo.id])).c), 1);
    assert.equal(Number((await queryOne(h.db, "SELECT COUNT(*) AS c FROM mes_terminal_actions WHERE status = 'APPLYING'", [])).c), 0); // nothing left half-claimed
  });

  test("a whole shift done offline is applied in order with the device clock corrected", async () => {
    const wo = await order(2);
    const t = terminal(10 * MIN); // the terminal's clock is ten minutes slow
    const B = 5 * DAY; // each test works on a day of its own: the operator cannot be in two places at once
    const ex = "client:s1";
    const sent = await t.batch([
      { client_id: "s1", type: "START", device_time: t.device(B + 60 * MIN), payload: { work_order: wo.number, operation: "OP10" } },
      { client_id: "p1", type: "PAUSE", device_time: t.device(B + 40 * MIN), payload: { execution: ex, kind: "WAITING_MATERIAL", reason: "Bar stock not at the machine" } },
      { client_id: "r1", type: "RESUME", device_time: t.device(B + 35 * MIN), payload: { execution: ex } },
      { client_id: "c1", type: "CONSUME", device_time: t.device(B + 30 * MIN), payload: { execution: ex, item: "NUT", lot_number: "RCV-1", quantity: 4 } },
      { client_id: "m1", type: "MEASURE", device_time: t.device(B + 20 * MIN), payload: { execution: ex, characteristic: "DIM-1", actual: 10.01 } },
      { client_id: "e1", type: "END", device_time: t.device(B + 10 * MIN), payload: { execution: ex, accepted: 2, generate_serials: true, complete: true } },
    ]);
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.deepEqual([sent.body.applied, sent.body.duplicate, sent.body.rejected], [6, 0, 0], JSON.stringify(sent.body.results));
    assert.ok(Math.abs(sent.body.offset_seconds - 600) <= 3);
    const end = sent.body.results[5];
    // (PUMP-0001 and 0002 went to the first test, which ran before this one)
    assert.deepEqual([end.serials, end.operation_status, end.work_order_status], [["PUMP-0003", "PUMP-0004"], "COMPLETED", "COMPLETED"]);
    assert.ok(near(sent.body.results[0].corrected_at, B + 60 * MIN));
    // The records carry the corrected times, not the slow device's.
    const execution = (await api("designer", "GET", `/executions/${sent.body.results[0].execution_id}`)).body;
    assert.equal(execution.time_source, "DEVICE");
    assert.ok(near(execution.started_at, B + 60 * MIN));
    assert.ok(near(execution.ended_at, B + 10 * MIN));
    assert.equal(execution.paused_minutes, 5); // 40 to 35 minutes ago
    assert.equal(execution.run_minutes, 45); // 50 minutes, less the pause
    const pause = (await api("designer", "GET", `/executions/${execution.id}/pauses`)).body.items[0];
    assert.ok(near(pause.started_at, B + 40 * MIN));
    const measurement = (await api("designer", "GET", `/executions/${execution.id}/measurements`)).body.items[0];
    assert.ok(near(measurement.measured_at.replace(" ", "T") + "Z", B + 20 * MIN, 4000));
    const consumption = (await api("designer", "GET", `/executions/${execution.id}/consumption`)).body.items[0];
    assert.equal(consumption.quantity, 4);
    assert.ok(near(consumption.consumed_at.replace(" ", "T") + "Z", B + 30 * MIN, 4000));
  });

  test("sending a batch again changes nothing", async () => {
    const wo = await order(1);
    const t = terminal(0);
    const B = 4 * DAY;
    const actions = [
      { client_id: "d-s", type: "START", device_time: t.device(B + 30 * MIN), payload: { work_order: wo.number, operation: "OP10" } },
      { client_id: "d-m", type: "MEASURE", device_time: t.device(B + 20 * MIN), payload: { execution: "client:d-s", characteristic: "DIM-1", actual: 10 } },
      { client_id: "d-e", type: "END", device_time: t.device(B + 5 * MIN), payload: { execution: "client:d-s", accepted: 1, generate_serials: true } },
    ];
    const first = await t.batch(actions);
    assert.deepEqual([first.body.applied, first.body.rejected], [3, 0], JSON.stringify(first.body.results));
    const again = await t.batch(actions);
    assert.deepEqual([again.body.applied, again.body.duplicate, again.body.rejected], [0, 3, 0]);
    assert.equal(again.body.results[0].execution_id, first.body.results[0].execution_id);
    const executions = (await api("designer", "GET", `/executions?work_order=${wo.number}`)).body;
    assert.equal(executions.total, 1);
    assert.equal(Number((await queryOne(h.db, "SELECT COUNT(*) AS c FROM mes_serials WHERE work_order_id = ?", [wo.id])).c), 1);
  });

  test("a refused action is reported and what depends on it is refused", async () => {
    const wo = await order(1);
    const t = terminal(0);
    const B = 3 * DAY;
    const sent = await t.batch([
      { client_id: "x-s", type: "START", device_time: t.device(B + 20 * MIN), payload: { work_order: wo.number, operation: "OP99" } },
      { client_id: "x-p", type: "PAUSE", device_time: t.device(B + 15 * MIN), payload: { execution: "client:x-s", kind: "BREAK" } },
      { client_id: "x-bad", type: "WHAT", device_time: t.device(B + 10 * MIN), payload: {} },
      { client_id: "x-future", type: "START", device_time: new Date(Date.now() + 30 * MIN).toISOString(), payload: { work_order: wo.number, operation: "OP10" } },
      { client_id: "x-old", type: "START", device_time: t.device(9 * 86400_000), payload: { work_order: wo.number, operation: "OP10" } },
      { client_id: "bad id!", type: "START", device_time: t.device(5 * MIN), payload: {} },
    ]);
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.deepEqual([sent.body.applied, sent.body.rejected], [0, 6]);
    assert.match(sent.body.results[0].reason, /not found|Operation/i);
    assert.match(sent.body.results[1].reason, /depends on the start client:x-s, which was not applied/);
    assert.match(sent.body.results[2].reason, /type must be/);
    assert.match(sent.body.results[3].reason, /in the future/);
    assert.match(sent.body.results[4].reason, /more than a week old/);
    assert.match(sent.body.results[5].reason, /client_id is required/);
    // The operation is untouched, and a corrected resend with a new id works.
    assert.equal((await api("designer", "GET", `/work-orders/${wo.id}`)).body.operations[0].status, "PENDING");
    const retry = await t.batch([{ client_id: "x-s2", type: "START", device_time: t.device(B + 20 * MIN), payload: { work_order: wo.number, operation: "OP10" } }, { client_id: "x-e2", type: "END", device_time: t.device(B + 5 * MIN), payload: { execution: "client:x-s2", accepted: 1, generate_serials: true, complete: true } }]);
    assert.deepEqual([retry.body.applied, retry.body.rejected], [1, 1]); // the End needs its mandatory measurement
    assert.match(retry.body.results[1].reason, /Mandatory characteristics are not measured/);
    // The start stands; the measurement and a new End (with new ids) finish it.
    const fix = await t.batch([{ client_id: "x-m3", type: "MEASURE", device_time: t.device(B + 10 * MIN), payload: { execution: "client:x-s2", characteristic: "DIM-1", actual: 10 } }, { client_id: "x-e3", type: "END", device_time: t.device(B + 5 * MIN), payload: { execution: "client:x-s2", accepted: 1, generate_serials: true, complete: true } }]);
    assert.deepEqual([fix.body.applied, fix.body.rejected], [2, 0], JSON.stringify(fix.body.results));
  });

  test("it belongs to one operator, the clock must be sane, and times never go backwards within an execution", async () => {
    const wo = await order(1);
    const t = terminal(0);
    const B = 2 * DAY;
    const start = { client_id: "o-s", type: "START", device_time: t.device(B + 30 * MIN), payload: { work_order: wo.number, operation: "OP10" } };
    // Sent by someone else, or for someone else: refused outright.
    assert.equal((await t.batch([start], "englead")).status, 403);
    assert.equal((await t.batch([start], "designer", h.people.englead.id)).status, 403);
    assert.equal((await api("nobody", "POST", "/terminal/batch", { operator_user_id: h.people.nobody.id, sent_at: new Date().toISOString(), actions: [start] })).status, 403);
    // A clock far from the server's.
    const mad = await api("designer", "POST", "/terminal/batch", { operator_user_id: h.people.designer.id, sent_at: new Date(Date.now() - 10 * 86400_000).toISOString(), actions: [start] });
    assert.equal(mad.status, 422, JSON.stringify(mad.body));
    assert.equal((await t.batch([])).status, 422);
    assert.equal((await api("designer", "POST", "/terminal/batch", { operator_user_id: h.people.designer.id, actions: [start] })).status, 422); // when was it sent?
    // A pause the device stamped before the start (clock jitter) is kept in order.
    const sent = await t.batch([start, { client_id: "o-p", type: "PAUSE", device_time: t.device(B + 35 * MIN), payload: { execution: "client:o-s", kind: "BREAK" } }, { client_id: "o-r", type: "RESUME", device_time: t.device(B + 25 * MIN), payload: { execution: "client:o-s" } }]);
    assert.deepEqual([sent.body.applied, sent.body.rejected], [3, 0], JSON.stringify(sent.body.results));
    assert.equal(sent.body.results[1].adjusted, true);
    const pause = (await api("designer", "GET", `/executions/${sent.body.results[0].execution_id}/pauses`)).body.items[0];
    assert.ok(Date.parse(pause.started_at) >= Date.parse(sent.body.results[0].corrected_at));
    assert.equal((await api("designer", "POST", `/executions/${sent.body.results[0].execution_id}/end`, { accepted: 0 })).status, 200); // it is a live execution like any other
  });

  test("an offline start may not begin before the operator's earlier work ended", async () => {
    const wo = await order(1);
    const t = terminal(0);
    // The operator's last execution ended a moment ago; this one claims to have started a day ago.
    const sent = await t.batch([{ client_id: "v-s", type: "START", device_time: t.device(DAY), payload: { work_order: wo.number, operation: "OP10" } }]);
    assert.equal(sent.body.rejected, 1, JSON.stringify(sent.body));
    assert.match(sent.body.results[0].reason, /before another execution of yours ended/);
  });
});
