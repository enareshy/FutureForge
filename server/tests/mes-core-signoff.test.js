process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const PASSWORD = "AclHarness!4242";
const GRANTS = {
  "iam.mes-core.overview": ["read"],
  "iam.mes-core.factory": ALL,
  "iam.mes-core.resources": ALL,
  "iam.mes-core.plans": ALL,
  "iam.mes-core.work-orders": ALL,
  "iam.mes-core.execution": ["read", "create", "update"],
  "iam.manufacturing-quality.issues": ["read", "create"],
};

describe("MES core: buyoff, amendments and non-conformances", () => {
  let h;
  const base = "/api/v1/mes-core";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  let cell, asha;
  let day = 0;

  const plan = async (code, kind) => {
    const created = (await api("designer", "POST", "/process-plans", { code, name: code })).body;
    assert.equal((await api("designer", "POST", `/process-plans/${created.id}/operations`, { name: "Make", node_id: cell.id, run_minutes_per_unit: 1, ...(kind ? { activity_kind: kind } : {}) })).status, 201);
    assert.equal((await api("designer", "POST", `/process-plans/${created.id}/operations/OP10/resources`, { resource_type: "OPERATOR" })).status, 201);
    assert.equal((await api("designer", "POST", `/process-plans/${created.id}/release`)).status, 200);
  };
  const run = async (planCode, quantity) => {
    const created = await api("designer", "POST", "/work-orders", { plan: planCode, quantity });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const wo = created.body;
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/release`)).status, 200);
    day += 1;
    assert.equal((await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/schedule`, { start: `2027-08-${String(day).padStart(2, "0")}T05:00:00Z`, resource_ids: [asha.id], allow_overlap: true })).status, 200);
    const started = await api("designer", "POST", `/work-orders/${wo.id}/operations/OP10/executions`, {});
    assert.equal(started.status, 201, JSON.stringify(started.body));
    return { wo, ex: started.body.execution };
  };
  const end = (ex, body, who = "designer") => api(who, "POST", `/executions/${ex.id}/end`, body);

  before(async () => {
    h = await startAccessHarness({ prefix: "messign", grants: GRANTS, supervisorGrants: { "iam.mes-core.supervision": ["execute"], "iam.mes-core.quality-signoff": ["execute"] } });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    const site = (await api("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "SG-SITE", name: "Site" })).body;
    const area = (await api("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "SG-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    cell = (await api("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "SG-C1", name: "Cell", parent_id: area.id })).body;
    asha = (await api("designer", "POST", "/resources", { code: "SG-ASHA", name: "Asha", resource_type: "OPERATOR", node_id: cell.id, user_id: h.people.designer.id })).body;
    assert.equal((await api("designer", "POST", "/activity-kinds", { code: "SIGNED", name: "Signed work", requires_buyoff: true })).status, 201);
    await plan("PP-SIGNED", "SIGNED");
    await plan("PP-PLAIN");
  });
  after(() => h?.close());

  test("work that requires buyoff is signed by its operator at End, with their own password", async () => {
    const { ex } = await run("PP-SIGNED", 2);
    const missing = await end(ex, { accepted: 2 });
    assert.equal(missing.status, 422, JSON.stringify(missing.body));
    const wrong = await end(ex, { accepted: 2, password: "not my password" });
    assert.equal(wrong.status, 403, JSON.stringify(wrong.body));
    assert.equal((await api("designer", "GET", `/executions/${ex.id}`)).body.status, "OPEN"); // nothing was written
    const covering = await end(ex, { accepted: 2, password: PASSWORD }, "englead");
    assert.equal(covering.status, 409, JSON.stringify(covering.body)); // a supervisor cannot sign for the operator
    const done = await end(ex, { accepted: 2, password: PASSWORD });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    const sigs = (await api("designer", "GET", `/executions/${ex.id}/signatures`)).body;
    assert.deepEqual([sigs.total, sigs.items[0].kind, sigs.items[0].valid, sigs.signed_off], [1, "OPERATOR", true, true]);
    assert.equal(sigs.items[0].signed_by, h.people.designer.id);
  });

  let signedEx;

  test("a job can be signed by the operator and signed off by quality, never by proxy", async () => {
    const { ex } = await run("PP-PLAIN", 4);
    const sign = (who, body) => api(who, "POST", `/executions/${ex.id}/sign`, body);
    assert.equal((await sign("designer", { password: PASSWORD })).status, 409); // still open
    assert.equal((await end(ex, { accepted: 4 })).status, 200);
    assert.equal((await sign("designer", {})).status, 422); // a password
    assert.equal((await sign("designer", { password: "wrong" })).status, 403);
    assert.equal((await sign("englead", { password: PASSWORD })).status, 409); // not their execution as operator
    assert.equal((await sign("designer", { kind: "QUALITY", password: PASSWORD })).status, 409); // not by the operator
    assert.equal((await sign("custadmin", { kind: "QUALITY", password: PASSWORD })).status, 409); // no quality sign-off permission
    assert.equal((await sign("nobody", { password: PASSWORD })).status, 403);
    const operator = await sign("designer", { password: PASSWORD, note: "Checked against the drawing" });
    assert.equal(operator.status, 201, JSON.stringify(operator.body));
    assert.equal((await sign("designer", { password: PASSWORD })).status, 409); // once
    const quality = await sign("englead", { kind: "quality", password: PASSWORD });
    assert.equal(quality.status, 201, JSON.stringify(quality.body));
    assert.deepEqual(quality.body.items.map((s) => [s.kind, s.valid]), [["OPERATOR", true], ["QUALITY", true]]);
    assert.equal(quality.body.items[0].note, "Checked against the drawing");
    signedEx = ex;
  });

  test("an ended execution is amended, not edited: by a supervisor, with a reason and a password, keeping the original", async () => {
    const { wo, ex } = await run("PP-PLAIN", 10);
    assert.equal((await end(ex, { accepted: 6, rejected: 2, reject_reason: "scratched" })).status, 200);
    assert.equal((await api("designer", "POST", `/executions/${ex.id}/sign`, { password: PASSWORD })).status, 201);
    const amend = (body, who = "englead") => api(who, "POST", `/executions/${ex.id}/amendments`, body);
    assert.equal((await amend({ accepted: 7, rejected: 3, reject_reason: "scratched", reason: "Miscounted", password: PASSWORD }, "designer")).status, 409); // not a supervisor
    assert.equal((await amend({ accepted: 7, rejected: 3, reject_reason: "scratched", password: PASSWORD })).status, 422); // a reason
    assert.equal((await amend({ accepted: 7, rejected: 3, reject_reason: "scratched", reason: "Miscounted" })).status, 422); // a password
    assert.equal((await amend({ accepted: 7, rejected: 3, reject_reason: "scratched", reason: "Miscounted", password: "wrong" })).status, 403);
    assert.equal((await amend({ reason: "Nothing", password: PASSWORD })).status, 422); // nothing changes
    assert.equal((await amend({ accepted: 9, rejected: 2, reject_reason: "scratched", reason: "Too many", password: PASSWORD })).status, 422); // 11 of 10
    const done = await amend({ accepted: 7, rejected: 3, reject_reason: "scratched or dented", reason: "Miscounted at the bench", password: PASSWORD });
    assert.equal(done.status, 201, JSON.stringify(done.body));
    assert.deepEqual(done.body.now, { accepted: 7, rejected: 3, reject_reason: "scratched or dented", notes: "" });
    assert.equal(done.body.signatures_invalidated, true);
    assert.deepEqual(done.body.amendments[0].before, { accepted: 6, rejected: 2, reject_reason: "scratched", notes: "" }); // the original stays
    assert.equal(done.body.amendments[0].reason, "Miscounted at the bench");
    const shown = (await api("designer", "GET", `/executions/${ex.id}`)).body;
    assert.deepEqual([shown.qty_accepted, shown.qty_rejected], [7, 3]);
    assert.equal((await api("designer", "GET", `/executions/${ex.id}/signatures`)).body.items[0].valid, false); // what was signed no longer stands
    assert.equal((await api("designer", "POST", `/executions/${ex.id}/sign`, { password: PASSWORD })).status, 201); // signed again
    assert.equal((await api("designer", "GET", `/executions/${ex.id}/signatures`)).body.items[0].valid, true);
    assert.equal((await api("designer", "GET", `/executions/${ex.id}/amendments`)).body.total, 1);
    // The balance follows the amendment.
    assert.equal((await api("designer", "GET", `/work-orders/${wo.id}/operations/OP10/executions`)).body.balance.rejected, 3);
    // A completed operation's quantities flow on and are not amended; its notes still can be.
    const closed = await end((await (async () => { const r = await run("PP-PLAIN", 3); return r.ex; })()), { accepted: 3 });
    assert.equal(closed.status, 200);
    assert.equal(closed.body.operation_status, "COMPLETED");
    const target = closed.body.execution;
    const quantities = await api("englead", "POST", `/executions/${target.id}/amendments`, { accepted: 2, rejected: 1, reject_reason: "bent", reason: "Recount", password: PASSWORD });
    assert.equal(quantities.status, 409, JSON.stringify(quantities.body));
    const notes = await api("englead", "POST", `/executions/${target.id}/amendments`, { notes: "Operator ran short of coolant", reason: "Adding context", password: PASSWORD });
    assert.equal(notes.status, 201, JSON.stringify(notes.body));
    assert.equal(signedEx.id > 0, true);
  });

  test("a non-conformance is raised from an execution that rejected quantity, in the quality module", async () => {
    const { wo, ex } = await run("PP-PLAIN", 5);
    const ended = await end(ex, { accepted: 3, rejected: 2, reject_reason: "porosity" });
    assert.equal(ended.body.non_conformance_suggested, true);
    const raise = (body = {}, who = "designer") => api(who, "POST", `/executions/${ex.id}/non-conformance`, body);
    assert.equal((await raise({}, "nobody")).status, 403);
    const made = await raise({ severity: "high" });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.issue.severity, "HIGH");
    assert.equal(made.body.issue.issue_type, "NONCONFORMANCE");
    assert.match(made.body.issue.description, /2 rejected \(porosity\)/);
    assert.equal(made.body.issue.source_ref, `mes:${wo.number}:OP10:execution-${ex.id}`);
    const linked = (await api("designer", "GET", `/work-orders/${wo.id}/non-conformances`)).body;
    assert.deepEqual([linked.total, linked.items[0].issue_code, linked.items[0].execution_id], [1, made.body.issue.code, ex.id]);
    assert.equal(linked.items[0].status, "OPEN");
    // An execution that rejected nothing has nothing to report.
    const clean = await run("PP-PLAIN", 2);
    assert.equal((await end(clean.ex, { accepted: 2 })).status, 200);
    assert.equal((await api("designer", "POST", `/executions/${clean.ex.id}/non-conformance`, {})).status, 409);
    // And an open one is raised after it ends.
    const open = await run("PP-PLAIN", 2);
    assert.equal((await api("designer", "POST", `/executions/${open.ex.id}/non-conformance`, {})).status, 409);
  });
});
