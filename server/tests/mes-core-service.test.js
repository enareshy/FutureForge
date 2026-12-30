process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryOne, run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";
import * as search from "../services/search.js";
import { mesSnapshotFor } from "../services/ai-sync/snapshots-mes.js";
import { backfillTenant } from "../services/ai-sync/backfill.js";
import { DRIFT_KINDS, enterpriseCounts } from "../services/ai-sync/drift.js";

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
  "iam.mes-core.service": ALL,
  "iam.pdm.items": ["read"],
  "iam.bom.boms": ["read"],
  "iam.bom.revisions": ["read"],
  "iam.search.global": ["read"],
  "iam.thread.explorer": ["read", "execute"],
  "iam.thread.impact": ["read", "execute"],
  "iam.thread.paths": ["read", "execute"],
};

describe("MES core: service and maintenance", () => {
  let h, cell, asha, unit, otherUnit;
  const base = "/api/v1/mes-core";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  const svc = (who, method, path, body) => api(who, method, `/service${path}`, body);
  const item = (n) => Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, n, n]).lastInsertId);
  let day = 0;

  const build = async (planCode, quantity, seal) => {
    const wo = (await api("designer", "POST", "/work-orders", { plan: planCode, quantity })).body;
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/release`)).status, 200);
    day += 1;
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/schedule`, { start: `2027-07-${String(day).padStart(2, "0")}T05:00:00Z`, resource_ids: [asha.id], allow_overlap: true })).status, 200);
    const ex = (await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/executions`, {})).body.execution;
    assert.equal((await api("designer", "POST", `/executions/${ex.id}/consume`, { item: "SV-SEAL", lot_number: seal, quantity: 2 })).status, 201);
    const ended = await api("designer", "POST", `/executions/${ex.id}/end`, { accepted: quantity, generate_serials: true });
    assert.equal(ended.status, 200, JSON.stringify(ended.body));
    return ended.body.serials;
  };

  before(async () => {
    h = await startAccessHarness({ prefix: "messvc", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "SV-SITE", name: "Site" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "SV-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "SV-C1", name: "Cell", parent_id: area.id })).body;
    asha = (await api("designer", "POST", "/resources", { code: "SV-ASHA", name: "Asha", resource_type: "OPERATOR", node_id: cell.id, user_id: h.people.designer.id })).body;
    for (const n of ["SV-PUMP", "SV-SEAL", "SV-SPARE"]) item(n);
    assert.equal((await api("designer", "PUT", "/items/SV-PUMP/tracking", { mode: "SERIAL", serial_pattern: "{item}-{seq:3}" })).status, 200);
    assert.equal((await api("designer", "PUT", "/items/SV-SEAL/tracking", { mode: "LOT" })).status, 200);
    assert.equal((await api("designer", "PUT", "/items/SV-SPARE/tracking", { mode: "LOT" })).status, 200);
    const plan = (await api("designer", "POST", "/process-plans", { code: "PP-SV", name: "Pump", item: "SV-PUMP" })).body;
    await api("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Assemble", node_id: cell.id, run_minutes_per_unit: 1 });
    await api("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_type: "OPERATOR" });
    assert.equal((await api("designer", "POST", `/process-plans/${plan.id}/release`)).status, 200);
    assert.equal((await api("designer", "POST", "/lots", { item: "SV-SEAL", lot_number: "SEAL-1", quantity: 100 })).status, 201);
    assert.equal((await api("designer", "POST", "/lots", { item: "SV-SPARE", lot_number: "SP-1", quantity: 10 })).status, 201);
    assert.equal((await api("designer", "POST", "/lots", { item: "SV-SPARE", lot_number: "SP-OLD", quantity: 10, expires_on: "2020-01-01" })).status, 201);
    [unit, otherUnit] = await build("PP-SV", 2, "SEAL-1");
  });
  after(() => h?.close());

  let request;

  test("a request is logged for a finished unit; an unfinished or unknown unit is refused", async () => {
    assert.equal((await svc("designer", "POST", "/requests", { item: "SV-PUMP", serial_number: unit.serial_number })).status, 422); // no title
    const created = await svc("designer", "POST", "/requests", { item: "SV-PUMP", serial_number: unit.serial_number, title: "Leaking seal", description: "Drips at the shaft", customer_ref: "CUST-77", priority: 2 });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    request = created.body;
    assert.equal(request.number, "SVC-000001");
    assert.equal(request.status, "OPEN");
    assert.equal(request.serial.serial_number, unit.serial_number);
    assert.equal((await svc("designer", "POST", "/requests", { item: "SV-PUMP", serial_number: "NOPE", title: "x" })).status, 404);
    run(h.db, "UPDATE mes_serials SET status = 'SCRAPPED' WHERE id = ?", [otherUnit.id]);
    const refused = await svc("designer", "POST", "/requests", { serial_id: otherUnit.id, title: "x" });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    run(h.db, "UPDATE mes_serials SET status = 'FINISHED' WHERE id = ?", [otherUnit.id]);
  });

  test("planning needs a time; work cannot be recorded before the service starts", async () => {
    assert.equal((await svc("designer", "POST", `/requests/${request.id}/plan`, {})).status, 422);
    const planned = await svc("designer", "POST", `/requests/${request.id}/plan`, { planned_start: "2027-07-20T09:00:00Z", plan_note: "Bring seal kit", assigned_user_id: h.people.designer.id });
    assert.equal(planned.status, 200, JSON.stringify(planned.body));
    assert.equal(planned.body.status, "PLANNED");
    assert.equal(planned.body.assigned_to.user_id, h.people.designer.id);
    const early = await svc("designer", "POST", `/requests/${request.id}/actions`, { kind: "INSPECT", note: "looked" });
    assert.equal(early.status, 409);
    assert.equal((await svc("designer", "POST", `/requests/${request.id}/complete`, {})).status, 409);
  });

  test("in service: parts are replaced from stock (a lot is drawn down), refused when unusable, and each kind needs what it needs", async () => {
    assert.equal((await svc("designer", "POST", `/requests/${request.id}/start`)).body.status, "IN_SERVICE");
    const act = (body) => svc("designer", "POST", `/requests/${request.id}/actions`, body);
    assert.equal((await svc("designer", "POST", `/requests/${request.id}/complete`, {})).status, 422); // nothing recorded yet
    assert.equal((await act({ kind: "REPLACE", item: "SV-SEAL", removed_lot: "SEAL-1", quantity: 2 })).status, 422); // no part put in
    assert.equal((await act({ kind: "REPAIR" })).status, 422); // a note is needed
    assert.equal((await act({ kind: "FLY" })).status, 422);
    assert.equal((await act({ kind: "ADD", item: "SV-SPARE", installed_lot: "SP-OLD", quantity: 1 })).status, 409); // expired
    assert.equal((await act({ kind: "ADD", item: "SV-SPARE", installed_lot: "SP-1", quantity: 99 })).status, 409); // not enough
    assert.equal((await act({ kind: "ADD", item: "SV-PUMP", installed_serial: unit.serial_number, quantity: 1 })).status, 422); // not a part of itself
    const replaced = await act({ kind: "REPLACE", item: "SV-SEAL", removed_lot: "SEAL-1", installed_item: "SV-SPARE", installed_lot: "SP-1", quantity: 2, minutes: 25, find_ref: "10", note: "Seal kit" });
    assert.equal(replaced.status, 201, JSON.stringify(replaced.body));
    assert.deepEqual([replaced.body.removed, replaced.body.installed, replaced.body.minutes], [{ item_number: "SV-SEAL", lot_number: "SEAL-1" }, { item_number: "SV-SPARE", lot_number: "SP-1" }, 25]);
    assert.equal(Number(queryOne(h.db, "SELECT quantity_remaining AS q FROM mes_lots WHERE lot_number = 'SP-1'").q), 8, "the spare lot is drawn down");
    assert.equal((await act({ kind: "INSPECT", note: "Pressure test passed", minutes: 10 })).status, 201);
    assert.equal((await svc("designer", "POST", `/requests/${request.id}/cancel`, { reason: "x" })).status, 409, "work has been recorded");
  });

  test("a finished unit can be fitted as a part: it becomes consumed, and cannot be fitted twice", async () => {
    const act = (body) => svc("designer", "POST", `/requests/${request.id}/actions`, body);
    const fitted = await act({ kind: "ADD", item: "SV-PUMP", installed_serial: otherUnit.serial_number, note: "Spare pump head", minutes: 5 });
    assert.equal(fitted.status, 201, JSON.stringify(fitted.body));
    assert.equal(queryOne(h.db, "SELECT status FROM mes_serials WHERE id = ?", [otherUnit.id]).status, "CONSUMED");
    assert.equal((await act({ kind: "ADD", item: "SV-PUMP", installed_serial: otherUnit.serial_number })).status, 409);
  });

  test("the as-maintained record: what was built in, changed by what service did since", async () => {
    const res = await api("designer", "GET", `/serials/${unit.id}/as-maintained`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const key = (e) => `${e.item_number}:${e.lot_number || e.serial_number}`;
    assert.ok(res.body.as_built.map(key).includes("SV-SEAL:SEAL-1"), JSON.stringify(res.body.as_built));
    const current = res.body.current.map(key);
    assert.ok(!current.includes("SV-SEAL:SEAL-1"), "the replaced seal is no longer in the unit");
    assert.ok(current.includes("SV-SPARE:SP-1") && current.includes(`SV-PUMP:${otherUnit.serial_number}`), current.join(", "));
    assert.deepEqual(res.body.removed.map((r) => [r.lot_number, r.request, r.pending, r.was_in_unit]), [["SEAL-1", "SVC-000001", true, true]]);
    assert.equal(res.body.history.length, 3);
    assert.ok(res.body.changed);
    const byNumber = await api("designer", "GET", `/serials/${unit.serial_number}/as-maintained?item=SV-PUMP`);
    assert.equal(byNumber.status, 200);
  });

  test("completing closes the request; a completed request cannot change", async () => {
    const done = await svc("designer", "POST", `/requests/${request.id}/complete`, { summary: "Seal kit fitted, pressure test passed" });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.status, "COMPLETED");
    assert.equal(done.body.actions.length, 3);
    for (const path of ["start", "complete"]) assert.equal((await svc("designer", "POST", `/requests/${request.id}/${path}`, {})).status, 409);
    assert.equal((await svc("designer", "POST", `/requests/${request.id}/cancel`, { reason: "x" })).status, 409);
    const pending = (await api("designer", "GET", `/serials/${unit.id}/as-maintained`)).body;
    assert.ok(pending.removed.every((r) => r.pending === false));
  });

  test("an unstarted request can be cancelled with a reason", async () => {
    const second = (await svc("designer", "POST", "/requests", { serial_id: unit.id, title: "Noise" })).body;
    assert.equal((await svc("designer", "POST", `/requests/${second.id}/cancel`, {})).status, 422);
    const cancelled = await svc("designer", "POST", `/requests/${second.id}/cancel`, { reason: "Customer withdrew it" });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.cancel_reason, "Customer withdrew it");
  });

  test("the list filters, and the report adds up the period", async () => {
    const all = await svc("designer", "GET", "/requests");
    assert.equal(all.body.total, 2, JSON.stringify(all.body.items.map((i) => [i.number, i.status])));
    assert.equal((await svc("designer", "GET", "/requests?status=COMPLETED")).body.total, 1);
    assert.equal((await svc("designer", "GET", `/requests?serial=${unit.serial_number}`)).body.total, 2);
    assert.equal((await svc("designer", "GET", "/requests?status=NOPE")).status, 422);
    const report = (await svc("designer", "GET", "/report")).body;
    assert.equal(report.requests, 2);
    assert.deepEqual([report.by_status.COMPLETED, report.by_status.CANCELLED, report.actions, report.work_minutes], [1, 1, 3, 40]);
    assert.deepEqual(report.parts_fitted.map((p) => [p.item_number, p.quantity]).sort(), [["SV-PUMP", 1], ["SV-SPARE", 2]]);
    assert.equal(report.serviced_items[0].item_number, "SV-PUMP");
    assert.ok(report.average_service_minutes >= 0);
    assert.equal((await svc("designer", "GET", `/report?from=${encodeURIComponent("2031-01-02")}&to=2031-01-01`)).status, 422);
  });

  test("another department sees none of it, and a user without the permission is refused", async () => {
    assert.equal((await svc("mfg", "GET", `/requests/${request.id}`)).status, 404);
    const list = await svc("mfg", "GET", "/requests");
    assert.ok([200, 403].includes(list.status));
    if (list.status === 200) assert.equal(list.body.total, 0);
    assert.equal((await svc("nobody", "GET", "/requests")).status, 403);
    assert.equal((await svc("nobody", "POST", "/requests", { serial_id: unit.id, title: "x" })).status, 403);
  });

  test("requests are found in search by number, title, customer reference and unit, by those who may open them", async () => {
    await search.reindexTenantAsync(h.db, { tenantId: h.tenant, limit: 5000 }, null, "test");
    const find = (who, q) => h.api(who, "GET", `/api/search?q=${encodeURIComponent(q)}&page_size=50`);
    const hits = (res) => (res.body.items || []).map((r) => `${r.object_type}:${r.code}`);
    assert.ok(hits(await find("designer", "leaking")).includes("mes_service_request:SVC-000001"));
    assert.ok(hits(await find("designer", "CUST-77")).includes("mes_service_request:SVC-000001"));
    assert.ok(hits(await find("designer", unit.serial_number)).includes("mes_service_request:SVC-000001"));
    assert.ok(!hits(await find("mfg", "leaking")).some((x) => x.startsWith("mes_service_request")));
  });

  test("in the digital thread a unit leads to its service requests and the parts they put in and took out, and back", async () => {
    const traverse = (who, root, depth = 2) => h.api(who, "POST", "/api/v1/digital-thread/traverse", { root, direction: "BOTH", include_inactive: true, max_depth: depth });
    const res = await traverse("designer", `mes_serial:${unit.id}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const refs = (res.body.nodes || []).map((n) => n.node_ref);
    assert.ok(refs.includes(`mes_service_request:${request.id}`), refs.join(", "));
    const types = new Set(res.body.edges.map((e) => e.relationship_type));
    for (const t of ["mes.service.services", "mes.service.installs", "mes.service.removes"]) assert.ok(types.has(t), `${t} missing`);
    const node = res.body.nodes.find((n) => n.node_ref === `mes_service_request:${request.id}`);
    assert.equal(node.number, request.number);
    assert.equal(node.domain, "MANUFACTURING");
    // From the spare lot that was fitted, the request that used it is found.
    const spare = (await api("designer", "GET", "/lots?q=SP-1")).body.items[0];
    assert.ok(((await traverse("designer", `mes_lot:${spare.id}`, 1)).body.nodes || []).some((n) => n.node_ref === `mes_service_request:${request.id}`));
    assert.equal((await traverse("mfg", `mes_service_request:${request.id}`)).status, 404);
  });

  test("for the AI sync a service request is an allowlist: the unit, state and the parts, not the description, customer or people", async () => {
    const event = { event_type_code: "MesServiceRequestChanged", tenant_id: h.tenant, source_object_id: String(request.id), source_module: "mes_core" };
    const snap = mesSnapshotFor(h.db, event);
    // machine (code and name) is there for a maintenance request on one of the factory's machines (migration 0038); null for a unit
    assert.deepEqual(Object.keys(snap).sort(), ["actions", "actions_truncated", "completed_at", "id", "machine", "number", "organization_id", "priority", "serial", "started_at", "status", "title", "updated_at"]);
    assert.deepEqual([snap.number, snap.status, snap.serial.serial_number, snap.serial.item_number], [request.number, "COMPLETED", unit.serial_number, "SV-PUMP"]);
    const replace = snap.actions.find((a) => a.kind === "REPLACE");
    assert.deepEqual([replace.removed, replace.installed], [{ item_number: "SV-SEAL", lot_number: "SEAL-1" }, { item_number: "SV-SPARE", lot_number: "SP-1" }]);
    assert.ok(!JSON.stringify(snap).match(/CUST-77|Drips|Seal kit|Pressure test/), "no free text or customer reference");
    assert.equal(mesSnapshotFor(h.db, { ...event, tenant_id: h.tenant + 999 }), null);
    const sent = [];
    const summary = await backfillTenant(h.db, h.tenant, { send: async (ev, snapshot) => (sent.push(ev.event_type_code), { status: "sent" }) });
    assert.ok(summary.mes_service_requests >= 2, JSON.stringify(summary));
    assert.ok(sent.includes("MesServiceRequestChanged"));
    assert.ok(DRIFT_KINDS.includes("mes_service_requests"));
    assert.equal(enterpriseCounts(h.db, h.tenant).mes_service_requests, 1, "the cancelled request is archived on the AI side and not counted");
  });
});
