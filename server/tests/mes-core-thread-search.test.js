process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, queryOne, run } from "../db.js";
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
  "iam.bom.boms": "all",
  "iam.bom.revisions": "all",
  "iam.thread.explorer": READ_EXEC,
  "iam.thread.impact": READ_EXEC,
  "iam.thread.paths": READ_EXEC,
  "iam.search.global": ["read"],
};

describe("MES core in the digital thread and in search", () => {
  let h;
  const base = "/api/v1/mes-core";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  let site, area, line, cell, cnc, plan, wo, mbom, mbomRev, bop;

  const traverse = (who, root, direction = "DOWNSTREAM", depth = 4) =>
    h.api(who, "POST", "/api/v1/digital-thread/traverse", { root, direction, include_inactive: true, max_depth: depth });
  const refs = (res) => (res.body.nodes || []).map((n) => n.node_ref).sort();

  before(async () => {
    h = await startAccessHarness({ prefix: "mesthr", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    // The factory: the site belongs to ENG (above DESIGN); the rest to DESIGN.
    site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "THR-SITE", name: "Thread site meswidget" })).body;
    area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "THR-HALL", name: "Hall meswidget", parent_id: site.id, organization_id: h.DESIGN })).body;
    line = (await api("designer", "POST", "/factory/nodes", { node_type: "LINE", code: "THR-L1", name: "Line meswidget", parent_id: area.id })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "THR-C1", name: "Cell meswidget", parent_id: line.id })).body;
    cnc = (await api("designer", "POST", "/resources", { code: "THR-CNC", name: "CNC meswidget", resource_type: "MACHINE", node_id: cell.id, manufacturer: "Okuma" })).body;
    // An MBOM and a BOP through the BOM engine (owned by DESIGN), the MBOM revision released.
    mbom = (await h.api("designer", "POST", "/api/v1/bom/boms", { bom_number: "THR-MBOM", name: "Thread MBOM", bom_type: "MBOM" })).body;
    mbomRev = (await h.api("designer", "POST", `/api/v1/bom/boms/${mbom.id}/revisions`, { revision_number: "A1" })).body;
    run(h.db, "UPDATE bom_revisions SET status = 'RELEASED' WHERE id = ?", [mbomRev.id]);
    bop = (await h.api("designer", "POST", "/api/v1/bom/boms", { bom_number: "THR-BOP", name: "Thread BOP", bom_type: "BOP" })).body;
    plan = (await api("designer", "POST", "/process-plans", { code: "THR-PP", name: "Plan meswidget", mbom_revision_id: mbomRev.id, bop_bom_id: bop.id })).body;
    assert.ok(plan.id, JSON.stringify(plan));
    await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Turn", node_id: cell.id, run_minutes_per_unit: 2 });
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_id: cnc.id })).status, 201);
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/release`)).status, 200);
    wo = (await api("designer", "POST", "/work-orders", { plan: "THR-PP", quantity: 5, reference: "SO-meswidget" })).body;
    assert.ok(wo.id, JSON.stringify(wo));
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/release`)).status, 200);
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/schedule`, { start: "2027-03-15T05:00:00Z" })).status, 200);
  });
  after(() => h?.close());

  // ── Digital thread ──────────────────────────────────────────────────────────
  test("from a work order the thread leads to its plan, the MBOM and BOP it builds on, the work centres and resources", async () => {
    const res = await traverse("designer", `mes_work_order:${wo.id}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const got = refs(res);
    for (const want of [`mes_work_order:${wo.id}`, `mes_process_plan:${plan.id}`, `bom_revision:${mbomRev.id}`, `bom_header:${bop.id}`, `mes_factory_node:${cell.id}`, `mes_resource:${cnc.id}`]) {
      assert.ok(got.includes(want), `${want} missing from ${got.join(", ")}`);
    }
    const byRef = Object.fromEntries(res.body.nodes.map((n) => [n.node_ref, n]));
    assert.equal(byRef[`mes_work_order:${wo.id}`].domain, "MANUFACTURING");
    assert.equal(byRef[`mes_process_plan:${plan.id}`].domain, "BOP");
    assert.equal(byRef[`mes_process_plan:${plan.id}`].revision, "1");
    assert.equal(byRef[`mes_process_plan:${plan.id}`].number, "THR-PP");
    assert.ok(res.body.edges.some((e) => e.relationship_type === "mes.work-order.executes"));
    assert.ok(res.body.edges.some((e) => e.relationship_type === "mes.plan.builds"));
    assert.ok(res.body.edges.some((e) => e.relationship_type === "mes.plan.requires-resource"));
    assert.ok(res.body.edges.some((e) => e.relationship_type === "mes.work-order.books"));
  });

  test("seen from the BOM side, the plan built on an MBOM revision and the work orders that execute it are found", async () => {
    const res = await traverse("designer", `bom_revision:${mbomRev.id}`, "UPSTREAM", 3);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const got = refs(res);
    assert.ok(got.includes(`mes_process_plan:${plan.id}`), got.join(", "));
    assert.ok(got.includes(`mes_work_order:${wo.id}`), got.join(", "));
    const bopSide = await traverse("designer", `bom_header:${bop.id}`, "UPSTREAM", 2);
    assert.ok(refs(bopSide).includes(`mes_process_plan:${plan.id}`));
  });

  test("a resource leads to the plans that need it, the work orders that booked it and the node it stands at", async () => {
    const res = await traverse("designer", `mes_resource:${cnc.id}`, "BOTH", 2);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const got = refs(res);
    assert.ok(got.includes(`mes_factory_node:${cell.id}`));
    assert.ok(got.includes(`mes_process_plan:${plan.id}`));
    assert.ok(got.includes(`mes_work_order:${wo.id}`));
  });

  test("the factory tree is walked up and down; a node the caller cannot open is not shown, nor the edges to it", async () => {
    const own = await traverse("designer", `mes_factory_node:${cell.id}`, "UPSTREAM", 4);
    const mine = refs(own);
    assert.ok(mine.includes(`mes_factory_node:${line.id}`) && mine.includes(`mes_factory_node:${area.id}`));
    assert.ok(!mine.includes(`mes_factory_node:${site.id}`), "the site belongs to a department above the designer");
    assert.ok(own.body.edges.every((e) => !String(e.source_node_ref).includes(`mes_factory_node:${site.id}`) && !String(e.target_node_ref).includes(`mes_factory_node:${site.id}`)));
    const lead = await traverse("englead", `mes_factory_node:${cell.id}`, "UPSTREAM", 4);
    assert.ok(refs(lead).includes(`mes_factory_node:${site.id}`), "the parent department sees the whole chain");
    const down = await traverse("englead", `mes_factory_node:${site.id}`, "DOWNSTREAM", 4);
    assert.ok(refs(down).includes(`mes_resource:${cnc.id}`) || refs(down).includes(`mes_factory_node:${cell.id}`));
  });

  test("another department cannot start from, or see, MES records of this one", async () => {
    for (const root of [`mes_work_order:${wo.id}`, `mes_process_plan:${plan.id}`, `mes_resource:${cnc.id}`, `mes_factory_node:${cell.id}`]) {
      const res = await traverse("mfg", root);
      assert.equal(res.status, 404, `${root}: ${JSON.stringify(res.body)}`);
    }
    const viaBom = await traverse("mfg", `bom_revision:${mbomRev.id}`, "UPSTREAM", 3);
    assert.equal(viaBom.status, 404);
  });

  test("a share opens one record to another department, revoking closes it again", async () => {
    const share = await h.api("custadmin", "POST", "/api/v1/access/shares", { objectType: "mes_work_order", objectId: wo.id, subjectType: "user", subjectId: h.people.mfg.id, canView: true });
    assert.equal(share.status, 201, JSON.stringify(share.body));
    const via = await traverse("mfg", `mes_work_order:${wo.id}`, "DOWNSTREAM", 2);
    assert.equal(via.status, 200, JSON.stringify(via.body));
    assert.ok(refs(via).includes(`mes_work_order:${wo.id}`));
    assert.ok(!refs(via).includes(`mes_process_plan:${plan.id}`), "only the shared record, not the plan behind it");
    assert.equal((await h.api("custadmin", "DELETE", `/api/v1/access/shares/${share.body.id}`)).status, 200);
    assert.equal((await traverse("mfg", `mes_work_order:${wo.id}`)).status, 404);
  });

  // ── Search ──────────────────────────────────────────────────────────────────
  const find = (who, q = "meswidget") => h.api(who, "GET", `/api/search?q=${encodeURIComponent(q)}&page_size=100`);
  const hits = (res) => (res.body.items || []).map((r) => `${r.object_type}:${r.code}`).sort();

  test("after indexing, MES records are found by name, code, reference and manufacturer, by the departments that own them", async () => {
    await search.reindexTenantAsync(h.db, { tenantId: h.tenant, limit: 5000 }, null, "test");
    const mine = hits(await find("designer"));
    for (const want of ["mes_work_order", "mes_process_plan", "mes_resource", "mes_factory_node"]) {
      assert.ok(mine.some((x) => x.startsWith(want)), `${want} not found: ${mine.join(", ")}`);
    }
    assert.ok(mine.includes("mes_process_plan:THR-PP"));
    assert.ok(mine.includes("mes_resource:THR-CNC"));
    assert.ok(mine.some((x) => x.startsWith("mes_work_order:WO-")));
    // The work order carries the reference only in its text; the machine's maker is searchable too.
    assert.ok(mine.some((x) => x.startsWith("mes_work_order:")), "found by reference");
    assert.ok(hits(await find("designer", "okuma")).includes("mes_resource:THR-CNC"));
  });

  test("a hit is shown only to a caller who could open the record", async () => {
    const lead = hits(await find("englead"));
    assert.ok(lead.includes("mes_factory_node:THR-SITE"), "the site is the lead's own");
    assert.ok(lead.includes("mes_resource:THR-CNC"), "and what is below it");
    const designer = hits(await find("designer"));
    assert.ok(!designer.includes("mes_factory_node:THR-SITE"), "the designer does not see the site above their department");
    assert.deepEqual(hits(await find("mfg")).filter((x) => x.startsWith("mes_")), []);
  });

  test("a change queues an index update for the record, and a delete queues its removal", async () => {
    const pending = (type, id) => queryOne(h.db, "SELECT operation, status FROM search_index_status WHERE tenant_id = ? AND object_type = ? AND object_id = ?", [h.tenant, type, String(id)]);
    await drainIndexQueueAsync(h.db, { limit: 500, tenantId: h.tenant });
    const fresh = (await api("designer", "POST", "/resources", { code: "THR-TOOL", name: "Fresh meswidget tool", resource_type: "TOOL", node_id: cell.id })).body;
    assert.equal(pending("mes_resource", fresh.id)?.operation, "upsert");
    await drainIndexQueueAsync(h.db, { limit: 500, tenantId: h.tenant });
    assert.ok(hits(await find("designer", "fresh")).includes("mes_resource:THR-TOOL"), "found right after the queue is drained");
    assert.equal((await api("designer", "DELETE", `/resources/${fresh.id}`)).status, 200);
    assert.equal(pending("mes_resource", fresh.id)?.operation, "delete");
    await drainIndexQueueAsync(h.db, { limit: 500, tenantId: h.tenant });
    assert.ok(!hits(await find("designer", "fresh")).includes("mes_resource:THR-TOOL"), "gone after the delete is drained");
    // Scheduling touches the work order's index entry too.
    await drainIndexQueueAsync(h.db, { limit: 500, tenantId: h.tenant });
    await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/schedule`, { start: "2027-03-15T06:00:00Z" });
    assert.equal(pending("mes_work_order", wo.id)?.operation, "upsert");
  });

  test("a share makes a hit appear for another department", async () => {
    const share = await h.api("custadmin", "POST", "/api/v1/access/shares", { objectType: "mes_process_plan", objectId: plan.id, subjectType: "user", subjectId: h.people.mfg.id, canView: true });
    assert.equal(share.status, 201, JSON.stringify(share.body));
    assert.ok(hits(await find("mfg")).includes("mes_process_plan:THR-PP"));
    await h.api("custadmin", "DELETE", `/api/v1/access/shares/${share.body.id}`);
    assert.ok(!hits(await find("mfg")).includes("mes_process_plan:THR-PP"));
    assert.ok(queryAll(h.db, "SELECT 1 FROM search_object_types WHERE code LIKE 'mes_%' AND tenant_id = ?", [h.tenant]).length >= 4);
  });
});
