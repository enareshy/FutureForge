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

describe("MES core: genealogy", () => {
  let h;
  const base = "/api/v1/mes-core";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  let cell, asha, mbomRev;
  let day = 0;

  const item = (number) => Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, number, number]).lastInsertId);
  const plan = async (code, itemNumber, extra = {}) => {
    const created = await api("designer", "POST", "/process-plans", { code, name: code, item: itemNumber, ...extra });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal((await api("designer", "POST", `/process-plans/${created.body.id}/operations`, { name: "Make", node_id: cell.id, run_minutes_per_unit: 1 })).status, 201);
    assert.equal((await api("designer", "POST", `/process-plans/${created.body.id}/operations/OP10/resources`, { resource_type: "OPERATOR" })).status, 201);
    assert.equal((await api("designer", "POST", `/process-plans/${created.body.id}/release`)).status, 200);
  };
  const order = async (planCode, quantity) => {
    const created = await api("designer", "POST", "/work-orders", { plan: planCode, quantity });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const wo = created.body;
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/release`)).status, 200);
    day += 1;
    const booked = await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/schedule`, { start: `2027-05-${String(day).padStart(2, "0")}T05:00:00Z`, resource_ids: [asha.id], allow_overlap: true });
    assert.equal(booked.status, 200, JSON.stringify(booked.body));
    return wo;
  };
  const startAs = async (who, wo, body = {}) => {
    const started = await api(who, "POST", `/work-orders/${wo.id}/operations/OP10/executions`, body);
    assert.equal(started.status, 201, JSON.stringify(started.body));
    return started.body.execution;
  };
  const lot = (body) => api("designer", "POST", "/lots", body);

  before(async () => {
    h = await startAccessHarness({ prefix: "mesgene", grants: GRANTS, supervisorGrants: { "iam.mes-core.supervision": ["execute"], "iam.mes-core.expiry-override": ["execute"] } });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "GE-SITE", name: "Site" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "GE-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "GE-C1", name: "Cell", parent_id: area.id })).body;
    asha = (await api("designer", "POST", "/resources", { code: "GE-ASHA", name: "Asha", resource_type: "OPERATOR", node_id: cell.id, user_id: h.people.designer.id })).body;
    item("NUT");
    item("SUB");
    item("TOP");
    assert.equal((await api("designer", "PUT", "/items/NUT/tracking", { mode: "LOT", shelf_life_days: 30 })).status, 200);
    assert.equal((await api("designer", "PUT", "/items/SUB/tracking", { mode: "SERIAL", serial_pattern: "{item}-{seq:3}" })).status, 200);
    assert.equal((await api("designer", "PUT", "/items/TOP/tracking", { mode: "LOT" })).status, 200);
    // An MBOM: each SUB takes two NUT.
    const header = Number(run(h.db, "INSERT INTO bom_headers (tenant_id, organization_id, bom_number, name, bom_type, status) VALUES (?, ?, 'GE-MBOM', 'MBOM', 'MBOM', 'RELEASED')", [h.tenant, h.DESIGN]).lastInsertId);
    mbomRev = Number(run(h.db, "INSERT INTO bom_revisions (tenant_id, organization_id, bom_id, revision_number, status) VALUES (?, ?, ?, 'A', 'RELEASED')", [h.tenant, h.DESIGN, header]).lastInsertId);
    run(h.db, "INSERT INTO bom_lines (tenant_id, organization_id, bom_revision_id, child_object_id, quantity, uom, find_number, sequence, line_status) VALUES (?, ?, ?, 'NUT', 2, 'EA', '10', 10, 'ACTIVE')", [h.tenant, h.DESIGN, mbomRev]);
    await plan("PP-SUB", "SUB", { mbom_revision_id: mbomRev });
    await plan("PP-TOP", "TOP");
  });
  after(() => h?.close());

  let woA, woB, sub;

  test("an operator records the lot used; a lot is drawn down and refused when it cannot be used", async () => {
    assert.equal((await lot({ item: "NUT", lot_number: "RCV-1", quantity: 100 })).status, 201);
    assert.equal((await lot({ item: "NUT", lot_number: "OLD-1", quantity: 10, expires_on: "2020-01-01" })).status, 201);
    assert.equal((await lot({ item: "NUT", lot_number: "QUAR-1", quantity: 10 })).status, 201);
    const hold = (await api("designer", "GET", "/lots?q=QUAR-1")).body.items[0];
    assert.equal((await api("designer", "PATCH", `/lots/${hold.id}`, { status: "QUARANTINED" })).status, 200);

    woA = await order("PP-SUB", 3);
    const ex = await startAs("designer", woA);
    const use = (body, who = "designer") => api(who, "POST", `/executions/${ex.id}/consume`, body);
    assert.equal((await use({ item: "NUT" })).status, 422); // neither a lot nor a serial
    assert.equal((await use({ item: "NUT", lot_number: "RCV-1", quantity: 0 })).status, 422);
    assert.equal((await use({ lot_number: "RCV-1", quantity: 1 })).status, 422); // a lot number needs its item
    assert.equal((await use({ item: "NUT", lot_number: "NOPE", quantity: 1 })).status, 404);
    assert.equal((await use({ item: "NUT", lot_number: "RCV-1", quantity: 500 })).status, 409); // more than is left
    assert.equal((await use({ item: "NUT", lot_number: "QUAR-1", quantity: 1 })).status, 409); // quarantined
    assert.equal((await use({ item: "SUB", serial_number: "X", quantity: 1 })).status, 404);
    assert.equal((await use({ item: "NUT", lot_number: "RCV-1", quantity: 1 }, "englead")).status, 409); // only the operator of this execution
    // Expired: refused for the operator, even with a reason, because they lack the permission.
    const expired = await use({ item: "NUT", lot_number: "OLD-1", quantity: 1, expiry_override_reason: "we are short" });
    assert.equal(expired.status, 409, JSON.stringify(expired.body));
    assert.match(expired.body.error, /expired on 2020-01-01/);
    const used = await use({ item: "NUT", lot_number: "rcv-1", quantity: 4 });
    assert.equal(used.status, 201, JSON.stringify(used.body));
    assert.equal(used.body.lot_number, "RCV-1");
    assert.equal(used.body.work_order, woA.number);
    assert.equal((await api("designer", "GET", "/lots?q=RCV-1")).body.items[0].quantity_remaining, 96);
    assert.equal((await use({ item: "NUT", lot_number: "RCV-1", quantity: 2 })).status, 201);
    assert.equal((await api("designer", "GET", `/executions/${ex.id}/consumption`)).body.total, 2);
    assert.equal((await api("nobody", "POST", `/executions/${ex.id}/consume`, { item: "NUT", lot_number: "RCV-1", quantity: 1 })).status, 403);
    const ended = await api("designer", "POST", `/executions/${ex.id}/end`, { accepted: 3, generate_serials: true });
    assert.equal(ended.status, 200, JSON.stringify(ended.body));
    assert.deepEqual(ended.body.serials.map((s) => s.serial_number), ["SUB-001", "SUB-002", "SUB-003"]);
    assert.equal((await use({ item: "NUT", lot_number: "RCV-1", quantity: 1 })).status, 409); // an ended execution takes no more material
    sub = ended.body.serials;
  });

  test("a lot used up becomes consumed; an expired lot is used only with the permission and a reason, which is audited", async () => {
    const wo = await order("PP-SUB", 1);
    woB = wo;
    // The engineering lead holds the expiry permission; starting through the supervisor override makes them the operator of record.
    const ex = await startAs("englead", wo, { override_reason: "covering the shift" });
    const use = (body) => api("englead", "POST", `/executions/${ex.id}/consume`, body);
    assert.equal((await use({ item: "NUT", lot_number: "OLD-1", quantity: 2 })).status, 422); // a reason is needed
    const done = await use({ item: "NUT", lot_number: "OLD-1", quantity: 10, expiry_override_reason: "Retested and released by quality, ticket 77" });
    assert.equal(done.status, 201, JSON.stringify(done.body));
    assert.equal(done.body.expiry_override_reason, "Retested and released by quality, ticket 77");
    const old = (await api("designer", "GET", "/lots?q=OLD-1")).body.items[0];
    assert.equal(old.quantity_remaining, 0);
    assert.equal(old.status, "CONSUMED");
    assert.equal((await use({ item: "NUT", lot_number: "OLD-1", quantity: 1 })).status, 409); // nothing left, and no longer available
    const audited = await queryOne(h.db, "SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'mes.consume.expired_override'");
    assert.equal(Number(audited.c), 1);
    await api("englead", "POST", `/executions/${ex.id}/end`, { accepted: 1, generate_serials: true, override_reason: "same" });
  });

  test("the as-built record compares what was consumed with the MBOM", async () => {
    const built = (await api("designer", "GET", `/work-orders/${woA.id}/as-built`)).body;
    assert.deepEqual(built.lines.map((l) => [l.item, l.required, l.consumed, l.status]), [["NUT", 6, 6, "MATCH"]]); // 3 units x 2 nuts
    assert.deepEqual(built.lines[0].sources, [{ lot: "RCV-1", quantity: 4 }, { lot: "RCV-1", quantity: 2 }]);
    assert.equal(built.matches, true);
    const second = (await api("designer", "GET", `/work-orders/${woB.id}/as-built`)).body;
    assert.equal(second.lines[0].status, "OVER"); // 10 consumed against 2 required
    assert.equal(second.matches, false);
    assert.equal((await api("designer", "GET", "/work-orders/WO-NOPE/as-built")).status, 404);
    assert.equal((await api("designer", "GET", `/work-orders/${woA.id}/consumption`)).body.total, 2);
  });

  test("a finished unit is consumed whole into a higher assembly, and the trace runs both ways", async () => {
    const wo = await order("PP-TOP", 2);
    const ex = await startAs("designer", wo);
    const use = (body) => api("designer", "POST", `/executions/${ex.id}/consume`, body);
    const first = await use({ item: "SUB", serial_number: "sub-001" });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.serial_number, "SUB-001");
    assert.equal((await use({ item: "SUB", serial_number: "SUB-001" })).status, 409); // consumed once
    assert.equal((await use({ item: "SUB", serial_number: "SUB-099" })).status, 404);
    assert.equal((await use({ serial_id: sub[1].id })).status, 201);
    assert.equal((await api("designer", "GET", `/serials/${sub[0].id}`)).body.status, "CONSUMED");
    const ended = await api("designer", "POST", `/executions/${ex.id}/end`, { accepted: 2 });
    assert.equal(ended.status, 200, JSON.stringify(ended.body));
    const top = ended.body.lots[0];

    // Backward from the top lot: the units that went in, and what went into them.
    const back = (await api("designer", "GET", `/trace/lots/${top.id}`)).body;
    assert.equal(back.backward.work_order, wo.number);
    assert.deepEqual(back.backward.consumed.map((c) => c.serial_number), ["SUB-001", "SUB-002"]);
    assert.equal(back.backward.consumed[0].made_by.work_order, woA.number);
    assert.deepEqual(back.backward.consumed[0].made_by.consumed.map((c) => [c.lot_number, c.quantity_used]), [["RCV-1", 4], ["RCV-1", 2]]);
    assert.deepEqual(back.forward, []); // nothing has used the top lot yet

    // Forward from the nut lot: the recall question. It went into order A, whose units went into the top assembly.
    const fwd = (await api("designer", "GET", "/trace/lots/RCV-1?item=NUT")).body;
    assert.equal(fwd.lot_number, "RCV-1");
    assert.equal(fwd.backward, null); // a received lot has no origin inside the factory
    assert.deepEqual(fwd.forward.map((u) => [u.work_order, u.quantity]), [[woA.number, 4], [woA.number, 2]]);
    const units = fwd.forward[0].produced;
    assert.deepEqual(units.map((u) => u.serial_number), ["SUB-001", "SUB-002", "SUB-003"]);
    assert.equal(units[0].used_in[0].work_order, wo.number);
    assert.equal(units[0].used_in[0].produced[0].lot_number, top.lot_number);
    assert.deepEqual(units[2].used_in, []); // SUB-003 is still in stock

    // From a serial: what is in it, and where it went.
    const s = (await api("designer", "GET", `/trace/serials/SUB-001?item=SUB`)).body;
    assert.equal(s.serial_number, "SUB-001");
    assert.equal(s.backward.work_order, woA.number);
    assert.equal(s.forward[0].work_order, wo.number);
  });

  test("a trace needs the right to read, and a number needs its item", async () => {
    assert.equal((await api("nobody", "GET", "/trace/lots/1")).status, 403);
    assert.equal((await api("nobody", "GET", "/work-orders/x/as-built")).status, 403);
    assert.equal((await api("designer", "GET", "/trace/lots/RCV-1")).status, 422); // a number alone is ambiguous
    assert.equal((await api("designer", "GET", "/trace/lots/999999")).status, 404);
    assert.equal((await api("designer", "GET", "/trace/serials/NOPE?item=SUB")).status, 404);
  });
});
