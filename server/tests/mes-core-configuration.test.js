process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { run } from "../db.js";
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
  "iam.manufacturing-quality.issues": ALL,
  "iam.pdm.items": ["read"],
  "iam.bom.boms": ["read"],
  "iam.bom.revisions": ["read"],
};

describe("MES core: configuration verification (as-built against the MBOM)", () => {
  let h, cell, asha, rev, lineBolt, day = 0;
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/mes-core${path}`, body);
  const item = (n) => run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, n, n]);

  const order = async (quantity, planCode = "PP-CFG") => {
    const wo = (await api("designer", "POST", "/work-orders", { plan: planCode, quantity })).body;
    assert.ok(wo.id, JSON.stringify(wo));
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/release`)).status, 200);
    day += 1;
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/schedule`, { start: `2027-08-${String(day).padStart(2, "0")}T05:00:00Z`, resource_ids: [asha.id], allow_overlap: true })).status, 200);
    return wo;
  };
  const build = async (wo, uses, end = true) => {
    const ex = (await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/executions`, {})).body.execution;
    for (const u of uses) assert.equal((await api("designer", "POST", `/executions/${ex.id}/consume`, u)).status, 201, JSON.stringify(u));
    if (end) assert.equal((await api("designer", "POST", `/executions/${ex.id}/end`, { accepted: Number(wo.quantity), generate_serials: true })).status, 200);
  };
  const check = (wo) => api("designer", "GET", `/work-orders/${wo.number}/configuration-check`);

  before(async () => {
    h = await startAccessHarness({ prefix: "mescfg", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "CF-SITE", name: "Site" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "CF-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "CF-C1", name: "Cell", parent_id: area.id })).body;
    asha = (await api("designer", "POST", "/resources", { code: "CF-ASHA", name: "Asha", resource_type: "OPERATOR", node_id: cell.id, user_id: h.people.designer.id })).body;
    for (const n of ["CF-UNIT", "CF-BOLT", "CF-BOLT2", "CF-WASHER", "CF-RIVET"]) item(n);
    for (const n of ["CF-BOLT", "CF-BOLT2", "CF-WASHER", "CF-RIVET"]) assert.equal((await api("designer", "PUT", `/items/${n}/tracking`, { mode: "LOT" })).status, 200);
    assert.equal((await api("designer", "PUT", "/items/CF-UNIT/tracking", { mode: "SERIAL", serial_pattern: "{item}-{seq:3}" })).status, 200);
    const header = Number(run(h.db, "INSERT INTO bom_headers (tenant_id, organization_id, bom_number, name, bom_type, status) VALUES (?, ?, 'CF-MBOM', 'MBOM', 'MBOM', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    rev = Number(run(h.db, "INSERT INTO bom_revisions (tenant_id, organization_id, bom_id, revision_number, status) VALUES (?, ?, ?, 'A', 'RELEASED')", [h.tenant, h.DESIGN, header]).lastInsertId);
    const line = (child, qty, find) => Number(run(h.db, "INSERT INTO bom_lines (tenant_id, organization_id, bom_revision_id, child_object_id, quantity, uom, find_number, sequence, line_status) VALUES (?, ?, ?, ?, ?, 'EA', ?, ?, 'ACTIVE')", [h.tenant, h.DESIGN, rev, child, qty, find, Number(find)]).lastInsertId);
    lineBolt = line("CF-BOLT", 4, "10");
    line("CF-WASHER", 2, "20");
    // CF-BOLT2 is an approved substitute for CF-BOLT, one for one.
    run(h.db, "INSERT INTO bom_substitutes (tenant_id, organization_id, bom_revision_id, line_id, primary_object_id, substitute_object_id, ratio, status) VALUES (?, ?, ?, ?, 'CF-BOLT', 'CF-BOLT2', 1, 'ACTIVE')", [h.tenant, h.DESIGN, rev, lineBolt]);
    const plan = (await api("designer", "POST", "/process-plans", { code: "PP-CFG", name: "Unit", item: "CF-UNIT", mbom_revision_id: rev })).body;
    await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Assemble", node_id: cell.id, run_minutes_per_unit: 1 });
    await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_type: "OPERATOR" });
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/release`)).status, 200);
    const plain = (await api("designer", "POST", "/process-plans", { code: "PP-NOBOM", name: "No BOM", item: "CF-UNIT" })).body;
    await api("designer", "POST", `/process-plans/${plain.id}/operations`, { name: "Assemble", node_id: cell.id, run_minutes_per_unit: 1 });
    await api("designer", "POST", `/process-plans/${plain.id}/operations/OP10/resources`, { resource_type: "OPERATOR" });
    assert.equal((await api("designer", "POST", `/process-plans/${plain.id}/release`)).status, 200);
    for (const [n, q] of [["CF-BOLT", 100], ["CF-BOLT2", 100], ["CF-WASHER", 100], ["CF-RIVET", 100]]) assert.equal((await api("designer", "POST", "/lots", { item: n, lot_number: `${n}-L1`, quantity: q })).status, 201);
  });
  after(() => h?.close());

  test("before anything is consumed the answer is insufficient data, not a pass; without an MBOM there is no baseline", async () => {
    const wo = await order(2);
    const res = await check(wo);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.verdict, "INSUFFICIENT_DATA");
    assert.deepEqual(res.body.discrepancies, []);
    const none = await order(1, "PP-NOBOM");
    assert.equal((await check(none)).body.verdict, "NO_BASELINE");
    assert.equal((await api("designer", "GET", "/work-orders/WO-NOPE/configuration-check")).status, 404);
  });

  test("exactly what the MBOM asks for is verified", async () => {
    const wo = await order(2);
    await build(wo, [{ item: "CF-BOLT", lot_number: "CF-BOLT-L1", quantity: 8 }, { item: "CF-WASHER", lot_number: "CF-WASHER-L1", quantity: 4 }]);
    const res = (await check(wo)).body;
    assert.equal(res.verdict, "VERIFIED", JSON.stringify(res));
    assert.deepEqual(res.lines.map((l) => [l.find_number, l.required, l.consumed, l.status]), [["10", 8, 8, "MATCH"], ["20", 4, 4, "MATCH"]]);
    assert.equal((await api("designer", "POST", `/work-orders/${wo.number}/configuration-check/non-conformance`, {})).status, 409); // nothing to raise
  });

  test("an approved substitute counts, in part or whole, and is shown as such", async () => {
    const wo = await order(1);
    await build(wo, [{ item: "CF-BOLT", lot_number: "CF-BOLT-L1", quantity: 1 }, { item: "CF-BOLT2", lot_number: "CF-BOLT2-L1", quantity: 3 }, { item: "CF-WASHER", lot_number: "CF-WASHER-L1", quantity: 2 }]);
    const res = (await check(wo)).body;
    assert.equal(res.verdict, "VERIFIED", JSON.stringify(res.discrepancies));
    assert.deepEqual(res.lines[0].substituted, [{ item: "CF-BOLT2", consumed: 3, approved: true }]);
  });

  test("short, over, missing and an unapproved part are each flagged", async () => {
    const wo = await order(1);
    await build(wo, [{ item: "CF-BOLT", lot_number: "CF-BOLT-L1", quantity: 3 }, { item: "CF-RIVET", lot_number: "CF-RIVET-L1", quantity: 5 }]);
    const res = (await check(wo)).body;
    assert.equal(res.verdict, "DISCREPANCIES");
    const kinds = Object.fromEntries(res.discrepancies.map((d) => [d.item, d.kind]));
    assert.deepEqual(kinds, { "CF-BOLT": "SHORT", "CF-WASHER": "MISSING", "CF-RIVET": "UNAPPROVED_PART" });
    const over = await order(1);
    await build(over, [{ item: "CF-BOLT", lot_number: "CF-BOLT-L1", quantity: 6 }, { item: "CF-WASHER", lot_number: "CF-WASHER-L1", quantity: 2 }]);
    assert.equal((await check(over)).body.discrepancies[0].kind, "OVER");
  });

  test("a discrepancy can be raised as one non-conformance at a time, found again on the work order", async () => {
    const wo = await order(1);
    await build(wo, [{ item: "CF-BOLT", lot_number: "CF-BOLT-L1", quantity: 2 }, { item: "CF-WASHER", lot_number: "CF-WASHER-L1", quantity: 2 }]);
    const raised = await api("designer", "POST", `/work-orders/${wo.number}/configuration-check/non-conformance`, { severity: "high" });
    assert.equal(raised.status, 201, JSON.stringify(raised.body));
    assert.ok(raised.body.issue.code);
    assert.equal(raised.body.discrepancies[0].kind, "SHORT");
    assert.equal((await api("designer", "POST", `/work-orders/${wo.number}/configuration-check/non-conformance`, {})).status, 409); // still open
    const again = (await check(wo)).body;
    assert.deepEqual(again.non_conformances.map((n) => n.code), [raised.body.issue.code]);
    assert.equal((await api("nobody", "GET", `/work-orders/${wo.number}/configuration-check`)).status, 403);
    assert.equal((await api("mfg", "GET", `/work-orders/${wo.number}/configuration-check`)).status, 404);
  });
});
