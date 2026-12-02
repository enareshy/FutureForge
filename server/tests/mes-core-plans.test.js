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
  "iam.bom.boms": ["read"],
  "iam.bom.revisions": ["read"],
};

describe("MES core: process plans and operations", () => {
  let h;
  const base = "/api/v1/mes-core";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  const plan = (who, body) => api(who, "POST", "/process-plans", body);

  // BOM rows are created directly: the BOM engine has its own tests, here only the links matter.
  const bomHeader = (number, type) =>
    Number(run(h.db, "INSERT INTO bom_headers (tenant_id, organization_id, bom_number, name, bom_type, status) VALUES (?, ?, ?, ?, ?, 'RELEASED')", [h.tenant, h.DESIGN, number, number, type]).lastInsertId);
  const bomRevision = (bomId, status) =>
    Number(run(h.db, "INSERT INTO bom_revisions (tenant_id, organization_id, bom_id, revision_number, status) VALUES (?, ?, ?, ?, ?)", [h.tenant, h.DESIGN, bomId, `R${Math.random().toString(36).slice(2, 6)}`, status]).lastInsertId);
  const bomLine = (revisionId, find, status = "ACTIVE") =>
    Number(run(h.db, "INSERT INTO bom_lines (tenant_id, organization_id, bom_revision_id, child_object_id, quantity, find_number, sequence, line_status) VALUES (?, ?, ?, ?, 2, ?, ?, ?)", [h.tenant, h.DESIGN, revisionId, `PART-${find}`, String(find), find, status]).lastInsertId);

  let site, area, line, cell, machine, operatorRes, ebomRev, mbomRev, draftMbomRev, bop, lines, inactiveLine;

  before(async () => {
    h = await startAccessHarness({ prefix: "mesplan", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    // The factory and its resources, in the DESIGN department.
    site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "PLANT", name: "Plant" })).body;
    area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    line = (await api("designer", "POST", "/factory/nodes", { node_type: "LINE", code: "L1", name: "Line 1", parent_id: area.id })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "C1", name: "Cell 1", parent_id: line.id })).body;
    machine = (await api("designer", "POST", "/resources", { code: "CNC-1", name: "CNC 1", resource_type: "MACHINE", node_id: cell.id })).body;
    operatorRes = (await api("designer", "POST", "/resources", { code: "OP-ASHA", name: "Asha", resource_type: "OPERATOR", skills: ["CNC"] })).body;
    // BOM data: an EBOM, a released MBOM with three lines, a draft MBOM, a BOP.
    ebomRev = bomRevision(bomHeader("EB-1", "EBOM"), "RELEASED");
    mbomRev = bomRevision(bomHeader("MB-1", "MBOM"), "RELEASED");
    lines = [bomLine(mbomRev, 10), bomLine(mbomRev, 20), bomLine(mbomRev, 30)];
    inactiveLine = bomLine(mbomRev, 40, "INACTIVE");
    draftMbomRev = bomRevision(bomHeader("MB-2", "MBOM"), "DRAFT");
    bop = bomHeader("BOP-1", "BOP");
    assert.ok(site.id && area.id && line.id && cell.id && machine.id && operatorRes.id, "set-up failed");
  });
  after(() => h?.close());

  let p;
  test("a plan is created as draft revision 1, linked to an MBOM revision and a BOP, owned by the creator's department", async () => {
    const res = await plan("designer", { code: "pp-100", name: "Gearbox housing", mbom_revision_id: mbomRev, bop_bom_id: bop });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    p = res.body;
    assert.equal(p.code, "PP-100");
    assert.equal(p.revision, 1);
    assert.equal(p.status, "DRAFT");
    assert.equal(p.organization_id, h.DESIGN);
    assert.equal(p.mbom_revision_id, mbomRev);
    assert.equal(p.bop_bom_id, bop);
  });

  test("links and input are checked", async () => {
    const make = (body) => plan("designer", { code: `X${Math.random().toString(36).slice(2, 7)}`, name: "x", ...body });
    assert.equal((await make({ name: "" })).status, 422);
    const notMbom = await make({ mbom_revision_id: ebomRev });
    assert.equal(notMbom.status, 422, JSON.stringify(notMbom.body));
    assert.equal(notMbom.body.code, "MES_INVALID_PLAN");
    assert.equal((await make({ mbom_revision_id: 999999999 })).status, 404);
    assert.equal((await make({ bop_bom_id: bomHeader("MB-3", "MBOM") })).status, 422);
    const dup = await plan("designer", { code: "PP-100", name: "again" });
    assert.equal(dup.status, 409, JSON.stringify(dup.body));
    assert.equal(dup.body.code, "MES_PLAN_CONFLICT");
  });

  test("operations are added with defaults, validated, and kept in sequence", async () => {
    const op10 = await api("designer", "POST", `/process-plans/${p.id}/operations`, { name: "Rough turning", node_id: cell.id, setup_minutes: 30, run_minutes_per_unit: 4.5, instructions: "Clamp, turn to 62 mm.", inspection_required: true });
    assert.equal(op10.status, 201, JSON.stringify(op10.body));
    assert.equal(op10.body.sequence, 10);
    assert.equal(op10.body.code, "OP10");
    assert.equal(op10.body.node_id, cell.id);
    assert.equal(op10.body.inspection_required, true);
    const op20 = await api("designer", "POST", `/process-plans/PP-100/operations`, { name: "Finish turning", node_id: line.id, run_minutes_per_unit: 2, code: "FINISH" });
    assert.equal(op20.status, 201, JSON.stringify(op20.body));
    assert.equal(op20.body.sequence, 20);
    const add = (body) => api("designer", "POST", `/process-plans/${p.id}/operations`, { name: "x", ...body });
    assert.equal((await add({ sequence: 10 })).status, 409);
    assert.equal((await add({ code: "FINISH", sequence: 99 })).status, 409);
    assert.equal((await add({ node_id: area.id, sequence: 98 })).status, 422); // an area is not a work centre
    assert.equal((await add({ node_id: site.id, sequence: 97 })).status, 404); // the site belongs to another department: not visible to this user
    assert.equal((await add({ setup_minutes: -1, sequence: 96 })).status, 422);
    assert.equal((await add({ sequence: 0 })).status, 422);
    assert.equal((await add({ name: "", sequence: 95 })).status, 422);
    const list = await api("designer", "GET", `/process-plans/${p.id}/operations`);
    assert.deepEqual(list.body.items.map((o) => o.code), ["OP10", "FINISH"]);
  });

  test("an operation is changed; its code is fixed and its sequence stays unique", async () => {
    const changed = await api("designer", "PATCH", `/process-plans/${p.id}/operations/OP10`, { name: "Rough turn", run_minutes_per_unit: 5 });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal(changed.body.name, "Rough turn");
    assert.equal(changed.body.run_minutes_per_unit, 5);
    assert.equal(changed.body.setup_minutes, 30);
    assert.equal((await api("designer", "PATCH", `/process-plans/${p.id}/operations/OP10`, { code: "OP11" })).status, 422);
    assert.equal((await api("designer", "PATCH", `/process-plans/${p.id}/operations/OP10`, { sequence: 20 })).status, 409);
    assert.equal((await api("designer", "PATCH", `/process-plans/${p.id}/operations/OP10`, { sequence: 5 })).body.sequence, 5);
    assert.equal((await api("designer", "PATCH", `/process-plans/${p.id}/operations/OP10`, { sequence: 10 })).body.sequence, 10);
    assert.equal((await api("designer", "GET", `/process-plans/${p.id}/operations/NOPE`)).status, 404);
  });

  test("what an operation needs: a named resource, or a type with a skill", async () => {
    const op = `/process-plans/${p.id}/operations/OP10`;
    const named = await api("designer", "POST", `${op}/resources`, { resource_id: machine.id });
    assert.equal(named.status, 201, JSON.stringify(named.body));
    assert.equal(named.body.resource_code, "CNC-1");
    assert.equal(named.body.resource_type, "MACHINE");
    assert.equal((await api("designer", "POST", `${op}/resources`, { resource_id: machine.id })).status, 409);
    const typed = await api("designer", "POST", `${op}/resources`, { resource_type: "OPERATOR", skill: "CNC", quantity: 2 });
    assert.equal(typed.status, 201, JSON.stringify(typed.body));
    assert.equal(typed.body.quantity, 2);
    assert.equal((await api("designer", "POST", `${op}/resources`, { resource_type: "MACHINE", skill: "CNC" })).status, 422);
    assert.equal((await api("designer", "POST", `${op}/resources`, { resource_type: "ROBOT" })).status, 422);
    assert.equal((await api("designer", "POST", `${op}/resources`, {})).status, 422);
    assert.equal((await api("designer", "POST", `${op}/resources`, { resource_type: "TOOL", quantity: 0 })).status, 422);
    assert.equal((await api("designer", "POST", `${op}/resources`, { resource_id: operatorRes.id, quantity: 2 })).status, 422);
    const gone = await api("designer", "DELETE", `${op}/resources/${typed.body.id}`);
    assert.equal(gone.status, 200, JSON.stringify(gone.body));
    assert.equal((await api("designer", "DELETE", `${op}/resources/${typed.body.id}`)).status, 404);
  });

  test("what an operation consumes: lines of the plan's MBOM revision, each at most once", async () => {
    const op10 = `/process-plans/${p.id}/operations/OP10/materials`;
    const first = await api("designer", "POST", op10, { bom_line_id: lines[0] });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.find_number, "10");
    assert.equal(first.body.child_object_id, "PART-10");
    const twice = await api("designer", "POST", `/process-plans/${p.id}/operations/FINISH/materials`, { bom_line_id: lines[0] });
    assert.equal(twice.status, 409, JSON.stringify(twice.body));
    assert.equal(twice.body.details.operation, "OP10");
    const otherRevisionLine = bomLine(draftMbomRev, 10);
    assert.equal((await api("designer", "POST", op10, { bom_line_id: otherRevisionLine })).status, 422);
    assert.equal((await api("designer", "POST", op10, {})).status, 422);
    assert.equal((await api("designer", "POST", op10, { bom_line_id: inactiveLine })).status, 422);
    const noMbom = await plan("designer", { code: "PP-NOMBOM", name: "No MBOM" });
    await api("designer", "POST", `/process-plans/${noMbom.body.id}/operations`, { name: "x" });
    assert.equal((await api("designer", "POST", `/process-plans/${noMbom.body.id}/operations/OP10/materials`, { bom_line_id: lines[1] })).status, 422);
  });

  test("coverage lists the MBOM lines no operation consumes yet", async () => {
    const cov = await api("designer", "GET", `/process-plans/${p.id}/coverage`);
    assert.equal(cov.status, 200, JSON.stringify(cov.body));
    assert.equal(cov.body.total, 3); // the inactive line is ignored
    assert.equal(cov.body.assigned, 1);
    assert.equal(cov.body.complete, false);
    assert.deepEqual(cov.body.unassigned.map((l) => l.find_number).sort(), ["20", "30"]);
    const detail = await api("designer", "GET", `/process-plans/${p.id}`);
    assert.equal(detail.body.totals.operations, 2);
    assert.equal(detail.body.totals.setup_minutes, 30);
    assert.equal(detail.body.totals.run_minutes_per_unit, 7);
  });

  test("a plan is released only when it is complete", async () => {
    const empty = await plan("designer", { code: "PP-EMPTY", name: "Empty" });
    const none = await api("designer", "POST", `/process-plans/${empty.body.id}/release`);
    assert.equal(none.status, 422, JSON.stringify(none.body));
    assert.equal(none.body.code, "MES_PLAN_NOT_RELEASABLE");

    const noCentre = await api("designer", "POST", `/process-plans/${p.id}/operations`, { name: "Deburr", sequence: 30 });
    assert.equal((await api("designer", "POST", `/process-plans/${p.id}/release`)).status, 422);
    assert.equal((await api("designer", "DELETE", `/process-plans/${p.id}/operations/${noCentre.body.id}`)).status, 200);

    const unreleasedMbom = await plan("designer", { code: "PP-DRAFTMBOM", name: "Draft MBOM", mbom_revision_id: draftMbomRev });
    await api("designer", "POST", `/process-plans/${unreleasedMbom.body.id}/operations`, { name: "x", node_id: cell.id });
    const early = await api("designer", "POST", `/process-plans/${unreleasedMbom.body.id}/release`);
    assert.equal(early.status, 422, JSON.stringify(early.body));
    assert.match(early.body.error || early.body.message || "", /MBOM revision must be released/);

    const strict = await api("designer", "POST", `/process-plans/${p.id}/release?require_coverage=true`);
    assert.equal(strict.status, 422, JSON.stringify(strict.body));
    assert.equal(strict.body.details.unassigned.length, 2);

    const released = await api("designer", "POST", `/process-plans/${p.id}/release`);
    assert.equal(released.status, 200, JSON.stringify(released.body));
    assert.equal(released.body.status, "RELEASED");
    assert.equal(released.body.released_by, h.people.designer.id);
    assert.ok(released.body.released_at);
    assert.equal(released.body.coverage.unassigned.length, 2); // a warning, not a block
    assert.deepEqual(released.body.superseded_revisions, []);
  });

  test("a released plan is immutable", async () => {
    const edit = await api("designer", "POST", `/process-plans/${p.id}/operations`, { name: "late" });
    assert.equal(edit.status, 409, JSON.stringify(edit.body));
    assert.equal(edit.body.code, "MES_PLAN_NOT_EDITABLE");
    assert.equal((await api("designer", "PATCH", `/process-plans/${p.id}`, { name: "renamed" })).status, 409);
    assert.equal((await api("designer", "PATCH", `/process-plans/${p.id}/operations/OP10`, { name: "late" })).status, 409);
    assert.equal((await api("designer", "DELETE", `/process-plans/${p.id}/operations/OP10`)).status, 409);
    assert.equal((await api("designer", "POST", `/process-plans/${p.id}/operations/OP10/resources`, { resource_type: "TOOL" })).status, 409);
    assert.equal((await api("designer", "DELETE", `/process-plans/${p.id}`)).status, 409);
    assert.equal((await api("designer", "POST", `/process-plans/${p.id}/release`)).status, 409);
  });

  let rev2;
  test("a revision is a copy of the latest; releasing it supersedes the previous one", async () => {
    const revised = await api("designer", "POST", "/process-plans/PP-100/revise");
    assert.equal(revised.status, 201, JSON.stringify(revised.body));
    rev2 = revised.body;
    assert.equal(rev2.revision, 2);
    assert.equal(rev2.status, "DRAFT");
    assert.equal((await api("designer", "POST", "/process-plans/PP-100/revise")).status, 409); // a draft is already open

    const ops = await api("designer", "GET", `/process-plans/${rev2.id}/operations`);
    assert.deepEqual(ops.body.items.map((o) => o.code), ["OP10", "FINISH"]);
    const op10 = ops.body.items[0];
    assert.equal(op10.resources.length, 1);
    assert.equal(op10.resources[0].resource_code, "CNC-1");
    assert.equal(op10.materials.length, 1);
    assert.equal(op10.materials[0].find_number, "10");
    assert.equal(op10.instructions, "Clamp, turn to 62 mm.");

    // The copy is independent: change revision 2, revision 1 is untouched.
    assert.equal((await api("designer", "PATCH", `/process-plans/${rev2.id}/operations/OP10`, { name: "Rough turn v2" })).status, 200);
    assert.equal((await api("designer", "POST", `/process-plans/${rev2.id}/operations/FINISH/materials`, { bom_line_id: lines[0] })).status, 409); // still taken by OP10 in this plan
    assert.equal((await api("designer", "POST", `/process-plans/${rev2.id}/operations/FINISH/materials`, { bom_line_id: lines[1] })).status, 201);
    const rev1 = await api("designer", "GET", "/process-plans/PP-100@1/operations/OP10");
    assert.equal(rev1.body.name, "Rough turn");

    const released = await api("designer", "POST", `/process-plans/${rev2.id}/release`);
    assert.equal(released.status, 200, JSON.stringify(released.body));
    assert.deepEqual(released.body.superseded_revisions, [1]);
    assert.equal((await api("designer", "GET", "/process-plans/PP-100@1")).body.status, "SUPERSEDED");
    const latest = await api("designer", "GET", "/process-plans/PP-100");
    assert.equal(latest.body.revision, 2);
    assert.deepEqual(latest.body.revisions.map((r) => [r.revision, r.status]), [[1, "SUPERSEDED"], [2, "RELEASED"]]);
    assert.equal((await api("designer", "GET", "/process-plans/PP-100@9")).status, 404);
    assert.equal((await api("designer", "POST", `/process-plans/${p.id}/revise`)).status, 409); // revision 1 is not the latest
  });

  test("list filters: latest only, status, search", async () => {
    const all = await api("designer", "GET", "/process-plans?code=PP-100");
    assert.deepEqual(all.body.items.map((x) => [x.revision, x.status]), [[2, "RELEASED"], [1, "SUPERSEDED"]]);
    const latest = await api("designer", "GET", "/process-plans?latest_only=true&q=pp-100");
    assert.deepEqual(latest.body.items.map((x) => x.revision), [2]);
    assert.deepEqual((await api("designer", "GET", "/process-plans?status=SUPERSEDED")).body.items.map((x) => x.code), ["PP-100"]);
    assert.equal((await api("designer", "GET", "/process-plans?status=BOGUS")).status, 422);
  });

  test("a released or superseded revision can be made obsolete; a draft cannot", async () => {
    assert.equal((await api("designer", "POST", "/process-plans/PP-100@1/obsolete")).body.status, "OBSOLETE");
    assert.equal((await api("designer", "POST", "/process-plans/PP-100@1/obsolete")).status, 409);
    const draft = await plan("designer", { code: "PP-DRAFT", name: "Draft" });
    assert.equal((await api("designer", "POST", `/process-plans/${draft.body.id}/obsolete`)).status, 409);
  });

  test("a resource or node used by a plan cannot be deleted", async () => {
    const res = await api("designer", "DELETE", `/resources/${machine.id}`);
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.body.code, "MES_RESOURCE_IN_USE");
    const node = await api("designer", "DELETE", `/factory/nodes/${cell.id}`);
    assert.equal(node.status, 409, JSON.stringify(node.body));
    assert.equal(node.body.details.operations > 0, true);
    assert.equal((await api("designer", "PATCH", `/resources/${machine.id}`, { status: "MAINTENANCE" })).status, 200); // changing status is fine
  });

  test("plans follow the department rules", async () => {
    assert.equal((await api("mfg", "GET", "/process-plans")).body.total, 0);
    assert.equal((await api("mfg", "GET", `/process-plans/${p.id}`)).status, 404);
    assert.equal((await api("mfg", "GET", `/process-plans/${p.id}/operations`)).status, 404);
    assert.equal((await api("mfg", "PATCH", `/process-plans/${rev2.id}`, { name: "hijack" })).status, 404);
    assert.equal((await api("mfg", "POST", `/process-plans/${rev2.id}/revise`)).status, 404);
    assert.equal((await plan("mfg", { code: "PP-MFG", name: "x", mbom_revision_id: mbomRev })).status, 404); // cannot see the MBOM of another department
    assert.equal((await plan("nobody", { code: "PP-NOBODY", name: "x" })).status, 403);
    assert.ok((await api("englead", "GET", "/process-plans")).body.total >= 4); // a parent department sees what is below it
  });

  test("a draft plan is deleted with its operations", async () => {
    const draft = (await api("designer", "GET", "/process-plans/PP-DRAFT")).body;
    await api("designer", "POST", `/process-plans/${draft.id}/operations`, { name: "x" });
    assert.equal((await api("designer", "DELETE", `/process-plans/${draft.id}`)).status, 200);
    assert.equal((await api("designer", "GET", `/process-plans/${draft.id}`)).status, 404);
  });

  test("a draft plan can change its MBOM revision until operations consume lines", async () => {
    const q = (await plan("designer", { code: "PP-SWITCH", name: "Switch", mbom_revision_id: mbomRev })).body;
    assert.equal((await api("designer", "PATCH", `/process-plans/${q.id}`, { mbom_revision_id: draftMbomRev, name: "Switched" })).body.mbom_revision_id, draftMbomRev);
    await api("designer", "POST", `/process-plans/${q.id}/operations`, { name: "x" });
    const line = bomLine(draftMbomRev, 77);
    assert.equal((await api("designer", "POST", `/process-plans/${q.id}/operations/OP10/materials`, { bom_line_id: line })).status, 201);
    const blocked = await api("designer", "PATCH", `/process-plans/${q.id}`, { mbom_revision_id: mbomRev });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
    assert.equal((await api("designer", "PATCH", `/process-plans/${q.id}`, { code: "OTHER" })).status, 422);
  });
});
