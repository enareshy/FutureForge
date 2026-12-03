process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryOne, run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";
import * as search from "../services/search.js";
import { drainIndexQueueAsync } from "../services/search/indexing.js";

const ALL = ["read", "create", "update", "delete"];
const READ_EXEC = ["read", "execute"];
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
  "iam.thread.explorer": READ_EXEC,
  "iam.thread.impact": READ_EXEC,
  "iam.thread.paths": READ_EXEC,
  "iam.search.global": ["read"],
};

describe("MES lots, serials and executions in the digital thread and in search", () => {
  let h;
  const base = "/api/v1/mes-core";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  let cell, asha, wo, execution, serials, nutLot, subItem, nutItem;

  const traverse = (who, root, direction = "BOTH", depth = 3) =>
    h.api(who, "POST", "/api/v1/digital-thread/traverse", { root, direction, include_inactive: true, max_depth: depth });
  const refs = (res) => (res.body.nodes || []).map((n) => n.node_ref).sort();
  const find = (who, q) => h.api(who, "GET", `/api/search?q=${encodeURIComponent(q)}&page_size=100`);
  const hits = (res) => (res.body.items || []).map((r) => `${r.object_type}:${r.code}`).sort();
  const queued = (type, id) => queryOne(h.db, "SELECT operation, status FROM search_index_status WHERE tenant_id = ? AND object_type = ? AND object_id = ?", [h.tenant, type, String(id)]);

  before(async () => {
    h = await startAccessHarness({ prefix: "mesrec", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "RC-SITE", name: "Site" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "RC-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "RC-C1", name: "Cell", parent_id: area.id })).body;
    asha = (await api("designer", "POST", "/resources", { code: "RC-ASHA", name: "Asha", resource_type: "OPERATOR", node_id: cell.id, user_id: h.people.designer.id })).body;
    const item = (n) => Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, n, n]).lastInsertId);
    nutItem = item("RC-NUT");
    subItem = item("RC-SUB");
    assert.equal((await api("designer", "PUT", "/items/RC-NUT/tracking", { mode: "LOT" })).status, 200);
    assert.equal((await api("designer", "PUT", "/items/RC-SUB/tracking", { mode: "SERIAL", serial_pattern: "{item}-{seq:3}" })).status, 200);
    const plan = (await api("designer", "POST", "/process-plans", { code: "RC-PP", name: "Plan", item: "RC-SUB" })).body;
    assert.ok(plan.id, JSON.stringify(plan));
    await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Make", node_id: cell.id, run_minutes_per_unit: 1 });
    await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_type: "OPERATOR" });
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/release`)).status, 200);
    nutLot = (await api("designer", "POST", "/lots", { item: "RC-NUT", lot_number: "RCV-THREAD-1", quantity: 100, supplier_ref: "PO-widgetco" })).body;
    assert.ok(nutLot.id, JSON.stringify(nutLot));
    wo = (await api("designer", "POST", "/work-orders", { plan: "RC-PP", quantity: 2 })).body;
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/release`)).status, 200);
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/schedule`, { start: "2027-06-01T05:00:00Z", resource_ids: [asha.id], allow_overlap: true })).status, 200);
    const started = await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/executions`, {});
    assert.equal(started.status, 201, JSON.stringify(started.body));
    execution = started.body.execution;
    await drainIndexQueueAsync(h.db, { limit: 2000, tenantId: h.tenant });
    assert.equal((await api("designer", "POST", `/executions/${execution.id}/consume`, { item: "RC-NUT", lot_number: "RCV-THREAD-1", quantity: 4 })).status, 201);
    assert.equal(queued("mes_lot", nutLot.id)?.operation, "upsert", "drawing down a lot queues its index entry");
    const ended = await api("designer", "POST", `/executions/${execution.id}/end`, { accepted: 2, generate_serials: true });
    assert.equal(ended.status, 200, JSON.stringify(ended.body));
    serials = ended.body.serials;
    assert.equal(serials.length, 2);
  });
  after(() => h?.close());

  test("a serial leads back to its work order, the execution that made it, and the lot that execution used", async () => {
    const res = await traverse("designer", `mes_serial:${serials[0].id}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const got = refs(res);
    for (const want of [`mes_serial:${serials[0].id}`, `mes_work_order:${wo.id}`, `mes_operation_execution:${execution.id}`, `mes_lot:${nutLot.id}`, `pdm_item:${subItem}`]) {
      assert.ok(got.includes(want), `${want} missing from ${got.join(", ")}`);
    }
    const types = new Set(res.body.edges.map((e) => e.relationship_type));
    for (const want of ["mes.work-order.produces", "mes.execution.produces", "mes.execution.consumes", "mes.execution.performs", "mes.serial.of-item"]) assert.ok(types.has(want), `${want} missing`);
    const node = res.body.nodes.find((n) => n.node_ref === `mes_serial:${serials[0].id}`);
    assert.equal(node.number, serials[0].serial_number);
    assert.equal(node.domain, "MANUFACTURING");
    assert.equal(res.body.nodes.find((n) => n.node_ref === `mes_operation_execution:${execution.id}`).metadata.operator, undefined, "no operator in the node");
  });

  test("a lot leads to where it was used, and an item to its lots and serials", async () => {
    const res = await traverse("designer", `mes_lot:${nutLot.id}`, "BOTH", 2);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(refs(res).includes(`mes_operation_execution:${execution.id}`));
    assert.ok(refs(res).includes(`pdm_item:${nutItem}`));
    const item = await traverse("designer", `pdm_item:${subItem}`, "BOTH", 1);
    assert.equal(item.status, 200, JSON.stringify(item.body));
    assert.ok(serials.every((s) => refs(item).includes(`mes_serial:${s.id}`)), refs(item).join(", "));
  });

  test("from the work order, what it made and the executions that did it are found", async () => {
    const res = await traverse("designer", `mes_work_order:${wo.id}`, "BOTH", 1);
    const got = refs(res);
    assert.ok(serials.every((s) => got.includes(`mes_serial:${s.id}`)));
    assert.ok(got.includes(`mes_operation_execution:${execution.id}`));
  });

  test("a split lot leads back to the lot it came from", async () => {
    const split = await api("designer", "POST", `/lots/${nutLot.id}/split`, { quantity: 10, lot_number: "RCV-THREAD-1-B" });
    assert.equal(split.status, 201, JSON.stringify(split.body));
    const res = await traverse("designer", `mes_lot:${split.body.created.id}`, "BOTH", 1);
    assert.ok(refs(res).includes(`mes_lot:${nutLot.id}`));
    assert.ok(res.body.edges.some((e) => e.relationship_type === "mes.lot.split-from"));
    assert.equal(queued("mes_lot", split.body.created.id)?.operation, "upsert");
  });

  test("another department cannot start from, or see, these records", async () => {
    for (const root of [`mes_serial:${serials[0].id}`, `mes_lot:${nutLot.id}`, `mes_operation_execution:${execution.id}`]) {
      const res = await traverse("mfg", root);
      assert.equal(res.status, 404, `${root}: ${JSON.stringify(res.body)}`);
    }
  });

  test("after indexing, lots, serials and executions are found by number, item, supplier reference and work order", async () => {
    await search.reindexTenantAsync(h.db, { tenantId: h.tenant, limit: 5000 }, null, "test");
    assert.ok(hits(await find("designer", "RCV-THREAD-1")).includes("mes_lot:RCV-THREAD-1"));
    assert.ok(hits(await find("designer", "widgetco")).includes("mes_lot:RCV-THREAD-1"), "found by supplier reference");
    assert.ok(hits(await find("designer", serials[0].serial_number)).includes(`mes_serial:${serials[0].serial_number}`));
    const byOrder = hits(await find("designer", wo.number));
    assert.ok(byOrder.includes(`mes_operation_execution:${wo.number}/OP10`), byOrder.join(", "));
    assert.ok(serials.every((s) => byOrder.includes(`mes_serial:${s.serial_number}`)), "serials are found by their work order");
  });

  test("a hit is shown only to a caller who could open the record", async () => {
    for (const q of ["RCV-THREAD-1", serials[0].serial_number, wo.number]) {
      assert.deepEqual(hits(await find("mfg", q)).filter((x) => /^mes_(lot|serial|operation_execution):/.test(x)), [], q);
    }
  });

  test("a serial's index entry follows it when the work order completes and when it is used", async () => {
    // The work order completed at End (one operation); the serials are finished goods.
    assert.equal(queryOne(h.db, "SELECT status FROM mes_serials WHERE id = ?", [serials[0].id]).status, "FINISHED");
    await drainIndexQueueAsync(h.db, { limit: 2000, tenantId: h.tenant });
    const hit = (await find("designer", serials[0].serial_number)).body.items.find((r) => r.object_type === "mes_serial");
    assert.equal(String(hit.status).toUpperCase(), "FINISHED");
  });
});
