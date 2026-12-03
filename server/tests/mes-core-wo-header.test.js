process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";
import * as search from "../services/search.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.mes-core.overview": ["read"],
  "iam.mes-core.factory": ALL,
  "iam.mes-core.resources": ALL,
  "iam.mes-core.plans": ALL,
  "iam.mes-core.work-orders": ALL,
  "iam.mes-core.execution": ["read", "create", "update"],
  "iam.manufacturing-quality.issues": ALL,
  "iam.pdm.items": ["read"],
  "iam.search.global": ["read"],
};

describe("MES core: work order header, phase and documents", () => {
  let h, cell, asha, wo;
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/mes-core${path}`, body);
  const item = (n, type = "PART") => Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, ?, 'RELEASED')", [h.tenant, h.DESIGN, n, n, type]).lastInsertId);

  before(async () => {
    h = await startAccessHarness({ prefix: "meshdr", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "HD-SITE", name: "Site" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "HD-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "HD-C1", name: "Cell", parent_id: area.id })).body;
    asha = (await api("designer", "POST", "/resources", { code: "HD-ASHA", name: "Asha", resource_type: "OPERATOR", node_id: cell.id, user_id: h.people.designer.id })).body;
    item("HD-PART");
    item("DWG-HD-1", "DOCUMENT");
    item("SPEC-HD-1", "DOCUMENT");
    const plan = (await api("designer", "POST", "/process-plans", { code: "PP-HD", name: "Part", item: "HD-PART" })).body;
    await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Make", node_id: cell.id, run_minutes_per_unit: 1 });
    await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_type: "OPERATOR" });
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/release`)).status, 200);
  });
  after(() => h?.close());

  test("a work order carries customer, project manager and planned start and end; the end may not precede the start", async () => {
    const make = (body) => api("designer", "POST", "/work-orders", { plan: "PP-HD", quantity: 2, ...body });
    assert.equal((await make({ start_date: "2027-05-10", end_date: "2027-05-01" })).status, 422);
    assert.equal((await make({ start_date: "2027-13-10" })).status, 422);
    assert.equal((await make({ project_manager_id: 999999999 })).status, 422);
    const created = await make({ name: "Pump batch", customer: "Acme Industries", reference: "SO-1001", project_manager_id: h.people.englead.id, start_date: "2027-05-01", end_date: "2027-05-20" });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    wo = created.body;
    assert.deepEqual([wo.customer, wo.start_date, wo.end_date, wo.project_manager_id], ["Acme Industries", "2027-05-01", "2027-05-20", h.people.englead.id]);
    const got = (await api("designer", "GET", `/work-orders/${wo.number}`)).body;
    assert.equal(got.project_manager.user_id, h.people.englead.id);
    assert.ok(got.project_manager.name);
  });

  test("the header is edited with the same checks; the manager can be cleared", async () => {
    assert.equal((await api("designer", "PATCH", `/work-orders/${wo.number}`, { end_date: "2027-04-01" })).status, 422); // before the start
    const changed = await api("designer", "PATCH", `/work-orders/${wo.number}`, { customer: "Acme Corp", start_date: "2027-05-05", project_manager_id: null });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.deepEqual([changed.body.customer, changed.body.start_date, changed.body.end_date, changed.body.project_manager_id], ["Acme Corp", "2027-05-05", "2027-05-20", null]);
  });

  test("the phase follows the order: planning, production, quality while a non-conformance is open, complete", async () => {
    const phase = async () => (await api("designer", "GET", `/work-orders/${wo.number}`)).body.phase;
    assert.equal(await phase(), "PLANNING");
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/release`)).status, 200);
    assert.equal(await phase(), "PLANNING", "released but not started");
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/schedule`, { start: "2027-05-06T05:00:00Z", resource_ids: [asha.id], allow_overlap: true })).status, 200);
    const ex = (await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/executions`, {})).body.execution;
    assert.equal(await phase(), "PRODUCTION");
    // The only operation ends with a rejection; a non-conformance is raised on it. The work is done, but the order is in the quality phase until it is closed.
    const ended = await api("designer", "POST", `/executions/${ex.id}/end`, { accepted: 1, rejected: 1, reject_reason: "burr" });
    assert.equal(ended.status, 200, JSON.stringify(ended.body));
    assert.equal(ended.body.work_order_status, "COMPLETED");
    assert.equal(await phase(), "COMPLETE", "nothing open yet");
    const nc = await api("designer", "POST", `/executions/${ex.id}/non-conformance`, {});
    assert.equal(nc.status, 201, JSON.stringify(nc.body));
    assert.equal(await phase(), "QUALITY");
    run(h.db, "UPDATE mes_work_orders SET status = 'IN_PROGRESS' WHERE id = ?", [wo.id]);
    const wip = (await api("designer", "GET", "/wip")).body.items.find((i) => i.number === wo.number);
    assert.equal(wip.phase, "QUALITY");
    assert.equal(wip.customer, "Acme Corp");
    run(h.db, "UPDATE mes_work_orders SET status = 'COMPLETED' WHERE id = ?", [wo.id]);
    run(h.db, "UPDATE quality_issues SET status = 'CLOSED' WHERE code = ?", [nc.body.issue.code]);
    assert.equal(await phase(), "COMPLETE", "closed: done with nothing open");
    run(h.db, "UPDATE mes_work_orders SET status = 'IN_PROGRESS' WHERE id = ?", [wo.id]);
    assert.equal(await phase(), "PRODUCTION");
    run(h.db, "UPDATE mes_work_orders SET status = 'COMPLETED' WHERE id = ?", [wo.id]);
  });

  test("documents are linked from PDM, once each, with a kind; only documents; removable", async () => {
    const add = (body) => api("designer", "POST", `/work-orders/${wo.number}/documents`, body);
    assert.equal((await add({})).status, 422);
    assert.equal((await add({ document: "HD-PART" })).status, 422); // a part is not a document
    assert.equal((await add({ document: "NOPE" })).status, 422);
    assert.equal((await add({ document: "DWG-HD-1", kind: "PHOTO" })).status, 422);
    const drawing = await add({ document: "DWG-HD-1", kind: "DRAWING", note: "Rev C" });
    assert.equal(drawing.status, 201, JSON.stringify(drawing.body));
    assert.equal((await add({ document: "dwg-hd-1" })).status, 409); // already attached (any case)
    assert.equal((await add({ document: "SPEC-HD-1", kind: "SPECIFICATION" })).status, 201);
    const list = await api("designer", "GET", `/work-orders/${wo.number}/documents`);
    assert.deepEqual(list.body.items.map((d) => [d.item_number, d.kind, d.missing]), [["DWG-HD-1", "DRAWING", false], ["SPEC-HD-1", "SPECIFICATION", false]]);
    run(h.db, "UPDATE pdm_items SET item_type = 'PART' WHERE item_number = 'SPEC-HD-1'", []);
    assert.equal((await api("designer", "GET", `/work-orders/${wo.number}/documents`)).body.items[1].missing, true, "a document that stopped being one is shown as missing");
    assert.equal((await api("designer", "DELETE", `/work-orders/${wo.number}/documents/${drawing.body.id}`)).status, 200);
    assert.equal((await api("designer", "DELETE", `/work-orders/${wo.number}/documents/${drawing.body.id}`)).status, 422);
    assert.equal((await api("designer", "GET", `/work-orders/${wo.number}/documents`)).body.total, 1);
  });

  test("the customer is searchable, and another department sees none of it", async () => {
    await search.reindexTenantAsync(h.db, { tenantId: h.tenant, limit: 5000 }, null, "test");
    const hits = (res) => (res.body.items || []).map((r) => `${r.object_type}:${r.code}`);
    assert.ok(hits(await h.api("designer", "GET", "/api/search?q=Acme&page_size=50")).includes(`mes_work_order:${wo.number}`));
    assert.equal((await api("mfg", "GET", `/work-orders/${wo.number}/documents`)).status, 404);
    assert.equal((await api("mfg", "POST", `/work-orders/${wo.number}/documents`, { document: "DWG-HD-1" })).status, 404);
    assert.equal((await api("nobody", "GET", `/work-orders/${wo.number}/documents`)).status, 403);
  });
});
