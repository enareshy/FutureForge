process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, queryOne, run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";
import * as roles from "../services/roles.js";
import { chooseStages } from "../services/procurement/approval.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.procurement.overview": ["read"],
  "iam.procurement.admin": ALL,
  "iam.procurement.vendors": ALL,
  "iam.procurement.sourcing": ALL,
  "iam.procurement.requisitions": ALL.concat("execute"),
  "iam.procurement.requisition-approval": ["execute"],
  "iam.pdm.items": ["read"],
};

describe("Procurement phase 2: requisitions, the approval matrix, exchange rates and the customer's workflow", () => {
  let h;
  let SUP; // the role englead holds (and designer does not)
  let ADM; // the role custadmin holds
  let EDT; // the role everyone but "nobody" holds
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/procurement${path}`, body);
  const item = (number) => Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, number, number]).lastInsertId);
  const rule = async (name, priority, stages, extra = {}) => {
    const r = await api("designer", "POST", "/approval-rules", { name, priority, stages: stages.map((role) => ({ role, label: role.split(".").pop() })), ...extra });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body;
  };
  const clearRules = () => run(h.db, "DELETE FROM proc_approval_rules WHERE tenant_id = ?", [h.tenant]);
  const setMode = async (mode) => assert.equal((await api("designer", "PATCH", "/settings", { approval_rule_match: mode })).status, 200);
  const make = async (who, body = {}) => {
    const r = await api(who, "POST", "/requisitions", { title: "Parts", lines: [{ kind: "ITEM", item: "RQ-A", quantity: 10, price_minor: 10000 }], ...body });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body;
  };
  const step = (who, ref, code, reason) => api(who, "POST", `/requisitions/${ref}/steps/${code}`, { reason });
  const decide = (who, ref, decision, reason) => api(who, "POST", `/requisitions/${ref}/decide`, { decision, reason });

  before(async () => {
    h = await startAccessHarness({ prefix: "procr", grants: GRANTS });
    EDT = "procr.editor";
    ADM = "procr.admin";
    // A role only englead holds (with the approval permission), for the first stage of most rules.
    const lead = roles.createRole(h.db, { code: "procr.buyer-lead", name: "Buyer lead", description: "" }, null, null);
    SUP = "procr.buyer-lead";
    for (const row of queryAll(h.db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code = 'iam.procurement.requisition-approval' AND p.action = 'execute'")) {
      run(h.db, "INSERT INTO role_permissions (role_id, permission_id, effect, organization_id) VALUES (?, ?, 'allow', 0)", [lead.id, row.id]);
    }
    roles.assignUserRole(h.db, h.people.englead.id, lead.id, h.ENG, null, null);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    item("RQ-A");
    item("RQ-B");
  });
  after(() => h?.close());

  test("the matrix combines rules the way the customer chose: first by priority, most specific, or all of them", () => {
    const rules = [
      { id: 1, name: "Everything", priority: 100, amount_from_minor: null, amount_to_minor: null, category_id: null, organization_id: null, vendor_status: "", stages: [{ role: "buyer", label: "Buyer" }], active: true, conditions: 0 },
      { id: 2, name: "Over 50 000", priority: 50, amount_from_minor: 5_000_000, amount_to_minor: null, category_id: null, organization_id: null, vendor_status: "", stages: [{ role: "buyer", label: "Buyer" }, { role: "finance", label: "Finance" }], active: true, conditions: 1 },
      { id: 3, name: "Tooling over 50 000", priority: 200, amount_from_minor: 5_000_000, amount_to_minor: null, category_id: 9, organization_id: null, vendor_status: "", stages: [{ role: "quality", label: "Quality" }], active: true, conditions: 2 },
      { id: 4, name: "Switched off", priority: 1, amount_from_minor: null, amount_to_minor: null, category_id: null, organization_id: null, vendor_status: "", stages: [{ role: "nobody", label: "Nobody" }], active: false, conditions: 0 },
    ];
    const facts = { amountMinor: 6_000_000, categoryIds: [9], organizationId: 1, vendorStatuses: [] };
    assert.deepEqual(chooseStages(rules, facts, "PRIORITY").stages.map((s) => s.role), ["buyer", "finance"]);
    assert.deepEqual(chooseStages(rules, facts, "SPECIFIC").stages.map((s) => s.role), ["quality"]);
    assert.deepEqual(chooseStages(rules, facts, "ALL").stages.map((s) => s.role), ["buyer", "finance", "quality"]); // buyer asked once
    assert.deepEqual(chooseStages(rules, { ...facts, amountMinor: 4_999_999 }, "PRIORITY").stages.map((s) => s.role), ["buyer"]);
    assert.equal(chooseStages(rules, { ...facts, amountMinor: 5_000_000 }, "PRIORITY").used[0].id, 2, "the lower limit is included");
    assert.equal(chooseStages([], facts, "PRIORITY").stages.length, 0);
  });

  test("the rule screen shows what the matrix would do, and the choice is the customer's setting", async () => {
    clearRules();
    await rule("Small", 100, [SUP], { amount_to_minor: 5_000_000 });
    await rule("Large", 90, [SUP, ADM], { amount_from_minor: 5_000_000 });
    await setMode("PRIORITY");
    let t = await api("designer", "POST", "/approval-rules/test", { amount_minor: 100 });
    assert.equal(t.status, 200, JSON.stringify(t.body));
    assert.deepEqual(t.body.stages.map((s) => s.role), [SUP]);
    t = await api("designer", "POST", "/approval-rules/test", { amount_minor: 9_000_000 });
    assert.deepEqual(t.body.stages.map((s) => s.role), [SUP, ADM]);
    assert.equal(t.body.mode, "PRIORITY");
    await setMode("ALL");
    t = await api("designer", "POST", "/approval-rules/test", { amount_minor: 9_000_000 });
    assert.equal(t.body.mode, "ALL");
    assert.equal((await api("designer", "PATCH", "/settings", { approval_rule_match: "BOTH" })).status, 422);
    assert.equal((await api("designer", "POST", "/approval-rules", { name: "Bad role", stages: [{ role: "no-such-role" }] })).status, 422);
    assert.equal((await api("designer", "POST", "/approval-rules", { name: "Backwards", amount_from_minor: 500, amount_to_minor: 100, stages: [{ role: SUP }] })).status, 422);
    await setMode("PRIORITY");
  });

  test("a requisition is priced in the customer's currency; a foreign price needs a rate to submit, and a rate that exists is remembered on the record", async () => {
    clearRules();
    await rule("All", 100, [SUP]);
    const usd = await make("designer", { title: "Imported", lines: [{ kind: "ITEM", item: "RQ-A", quantity: 2, price_minor: 1000, currency: "USD" }, { kind: "SERVICE", description: "Heat treatment", quantity: 1, price_minor: 50000 }] });
    assert.equal(usd.currency, "INR");
    assert.ok(usd.warnings.some((w) => /No exchange rate for USD\/INR/.test(w)), JSON.stringify(usd.warnings));
    assert.equal(usd.total_minor, 50000); // only the rupee line counts until a rate exists
    const refused = await step("designer", usd.number, "submit");
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(refused.body.error, /USD\/INR/);
    assert.equal((await api("designer", "POST", "/exchange-rates", { from_currency: "USD", to_currency: "USD", rate: 1 })).status, 422);
    assert.equal((await api("designer", "POST", "/exchange-rates", { from_currency: "USD", to_currency: "INR", rate: -2 })).status, 422);
    assert.equal((await api("designer", "POST", "/exchange-rates", { from_currency: "USD", to_currency: "INR", rate: 83.5, effective_on: "2020-01-01" })).status, 201);
    assert.equal((await api("designer", "POST", "/exchange-rates", { from_currency: "USD", to_currency: "INR", rate: 84, effective_on: "2999-01-01" })).status, 201); // future: not used today
    const batch = await api("designer", "POST", "/exchange-rates/import", { rates: [{ from_currency: "EUR", to_currency: "INR", rate: 90 }, { from_currency: "EUR", to_currency: "INR", rate: "x" }] });
    assert.equal(batch.status, 422);
    assert.equal((await api("designer", "GET", "/exchange-rates?from=EUR")).body.items.length, 0, "a bad row imports nothing");
    const submitted = await step("designer", usd.number, "submit");
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    assert.equal(submitted.body.total_minor, 50000 + 2 * 1000 * 83.5 * 1);
    assert.equal(submitted.body.rates["USD/INR"].rate, 83.5);
    assert.equal(submitted.body.status_kind, "decision");
    // an inverse pair is used when only the opposite direction was entered
    assert.equal((await api("designer", "POST", "/exchange-rates", { from_currency: "INR", to_currency: "GBP", rate: 0.01 })).status, 201);
    const gbp = await make("designer", { lines: [{ kind: "ITEM", item: "RQ-A", quantity: 1, price_minor: 100, currency: "GBP" }] });
    assert.equal(gbp.total_minor, 10000);
  });

  test("approvals go through the stages in order, never by the requester, never twice by one person, and the last one approves the requisition", async () => {
    clearRules();
    await rule("Two stages", 100, [SUP, ADM]);
    const r = await make("designer");
    assert.equal(r.status_kind, "start");
    assert.equal((await decide("englead", r.number, "approve")).status, 409, "not submitted yet");
    assert.equal((await step("designer", r.number, "submit")).status, 200);
    const detail = (await api("designer", "GET", `/requisitions/${r.number}`)).body;
    assert.equal(detail.status_kind, "decision");
    assert.deepEqual(detail.stages.map((s) => [s.role, s.state]), [[SUP, "pending"], [ADM, "pending"]]);
    // the requester, and anyone without the stage's role, cannot decide
    const own = await decide("designer", r.number, "approve");
    assert.equal(own.status, 409, JSON.stringify(own.body));
    assert.match(own.body.error, /requested/);
    assert.equal((await decide("custadmin", r.number, "approve")).status, 409, "stage 1 belongs to the buyer lead");
    // the step cannot be taken around the stages
    for (const code of ["approve", "reject", "return"]) assert.equal((await step("englead", r.number, code, "because I say so")).status, 409, code);
    assert.equal((await decide("englead", r.number, "reject")).status, 422, "a rejection needs a reason");
    const first = await decide("englead", r.number, "approve");
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.status_kind, "decision", "one stage is still waiting");
    assert.equal((await decide("englead", r.number, "approve")).status, 409, "stage 2 needs another role");
    const last = await decide("custadmin", r.number, "approve");
    assert.equal(last.status, 200, JSON.stringify(last.body));
    assert.equal(last.body.status_kind, "approved");
    assert.ok(last.body.approved_at);
    assert.deepEqual(last.body.stages.map((s) => s.state), ["approved", "approved"]);
    const actions = last.body.history.map((e) => e.action);
    for (const wanted of ["CREATED", "STATUS_CHANGED", "STAGE_APPROVED"]) assert.ok(actions.includes(wanted), `${wanted} in ${actions}`);
    assert.equal((await decide("custadmin", r.number, "approve")).status, 409, "nothing is waiting any more");
  });

  test("one person cannot decide two stages of the same round, even holding both roles", async () => {
    clearRules();
    await rule("Same person twice", 100, [SUP, EDT]);
    const r = await make("designer");
    assert.equal((await step("designer", r.number, "submit")).status, 200);
    assert.equal((await decide("englead", r.number, "approve")).status, 200);
    const again = await decide("englead", r.number, "approve"); // englead also holds the editor role
    assert.equal(again.status, 409, JSON.stringify(again.body));
    assert.match(again.body.error, /already decided an earlier stage/);
  });

  test("a return or a rejection needs a reason and closes the stages; a returned requisition can be corrected and submitted again", async () => {
    clearRules();
    await rule("One stage", 100, [SUP]);
    const r = await make("designer");
    await step("designer", r.number, "submit");
    const back = await decide("englead", r.number, "return", "Add the drawing numbers");
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.equal(back.body.status, "RETURNED");
    assert.equal(back.body.editable, true);
    const fixed = await api("designer", "PATCH", `/requisitions/${r.number}`, { title: "Parts with drawings", lines: [{ kind: "ITEM", item: "RQ-A", quantity: 12, price_minor: 10000 }] });
    assert.equal(fixed.status, 200, JSON.stringify(fixed.body));
    assert.equal(fixed.body.total_minor, 120000);
    const again = await step("designer", r.number, "resubmit");
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.submit_round, 2);
    assert.deepEqual(again.body.stages.filter((s) => s.round === 2).map((s) => s.state), ["pending"]);
    assert.deepEqual(again.body.stages.filter((s) => s.round === 1).map((s) => s.state), ["returned"]);
    const no = await decide("englead", r.number, "reject", "Not needed this quarter");
    assert.equal(no.status, 200);
    assert.equal(no.body.status, "REJECTED");
    assert.equal((await api("designer", "PATCH", `/requisitions/${r.number}`, { title: "Too late" })).status, 409, "a rejected requisition is closed");
  });

  test("the requester can withdraw their own requisition from approval (the one thing a requester may do there)", async () => {
    clearRules();
    await rule("One stage", 100, [SUP]);
    const r = await make("designer");
    await step("designer", r.number, "submit");
    assert.equal((await step("designer", r.number, "withdraw")).status, 400, "a reason is needed");
    const out = await step("designer", r.number, "withdraw", "Raised by mistake");
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(out.body.status, "RETURNED");
    assert.deepEqual(out.body.stages.map((s) => s.state), ["returned"]);
  });

  test("no matching rule stops the submit with a message that says what to do", async () => {
    clearRules();
    const r = await make("designer");
    const refused = await step("designer", r.number, "submit");
    assert.equal(refused.status, 422);
    assert.match(refused.body.error, /No approval rule matches/);
    assert.equal((await api("designer", "GET", `/requisitions/${r.number}`)).body.status, "DRAFT");
    assert.equal((await step("designer", (await make("designer", { lines: [] })).number, "submit")).status, 422, "at least one line");
  });

  test("a deputy can decide a stage on behalf of an approver for the period they were named, and the record says so", async () => {
    clearRules();
    await rule("Finance", 100, [ADM]);
    const r = await make("designer");
    await step("designer", r.number, "submit");
    assert.equal((await decide("englead", r.number, "approve")).status, 409, "englead does not hold the finance role");
    assert.equal((await api("custadmin", "POST", "/delegations", { to_user_id: h.people.custadmin.id, valid_to: "2999-01-01" })).status, 422, "not to oneself");
    assert.equal((await api("custadmin", "POST", "/delegations", { to_user_id: h.people.englead.id, valid_from: "2999-01-01", valid_to: "2999-02-01" })).status, 201);
    assert.equal((await decide("englead", r.number, "approve")).status, 409, "a future delegation is not in force");
    const made = await api("custadmin", "POST", "/delegations", { to_user_id: h.people.englead.id, valid_to: "2999-01-01" });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.active, true);
    const inbox = await api("englead", "GET", "/requisitions/approvals");
    assert.ok(inbox.body.items.some((i) => i.number === r.number && i.on_behalf_of === h.people.custadmin.id), JSON.stringify(inbox.body));
    const done = await decide("englead", r.number, "approve");
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.status_kind, "approved");
    assert.equal(done.body.stages[0].on_behalf_of, h.people.custadmin.id);
    assert.equal((await api("custadmin", "DELETE", `/delegations/${made.body.id}`)).status, 200);
  });

  test("the approval inbox lists what this person can decide now, and nothing they requested", async () => {
    clearRules();
    await rule("Buyer lead", 100, [SUP]);
    const mine = await make("englead", { title: "Raised by the lead" });
    await step("englead", mine.number, "submit");
    const theirs = await make("designer", { title: "Raised by the designer" });
    await step("designer", theirs.number, "submit");
    const inbox = (await api("englead", "GET", "/requisitions/approvals")).body.items.map((i) => i.number);
    assert.ok(inbox.includes(theirs.number));
    assert.ok(!inbox.includes(mine.number), "never one's own");
    assert.deepEqual((await api("designer", "GET", "/requisitions/approvals")).body.items, []);
  });

  test("a budget, an over-due date and a blocked vendor are warnings, never blocks", async () => {
    clearRules();
    await rule("All", 100, [SUP]);
    const cc = await api("designer", "POST", "/cost-centres", { code: "CC-100", name: "Machine shop", budget_minor: 50000 });
    assert.equal(cc.status, 201, JSON.stringify(cc.body));
    assert.equal((await api("designer", "POST", "/cost-centres", { code: "CC-100" })).status, 409);
    assert.equal((await api("designer", "POST", "/requisitions", { title: "x", cost_centre: "NO-SUCH" })).status, 422);
    assert.equal((await api("designer", "POST", "/vendors", { code: "RQ-V1", name: "Blocked supplier" })).status, 201);
    const blocked = await api("designer", "POST", "/vendors/RQ-V1/approved", { item: "RQ-A", status: "BLOCKED", reason: "Failed audit" });
    assert.equal(blocked.status, 201, JSON.stringify(blocked.body));
    const r = await make("designer", { cost_centre: "CC-100", need_by: "2020-01-01", lines: [{ kind: "ITEM", item: "RQ-A", quantity: 10, price_minor: 10000, suggested_vendor: "RQ-V1" }] });
    const text = r.warnings.join(" | ");
    assert.match(text, /over its budget/);
    assert.match(text, /need-by date 2020-01-01 has already passed/);
    assert.match(text, /RQ-V1 is candidate/);
    assert.match(text, /blocked on the approved vendor list for RQ-A/);
    const sent = await step("designer", r.number, "submit");
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    await decide("englead", r.number, "approve");
    const centres = (await api("designer", "GET", "/cost-centres")).body.items;
    assert.equal(centres.find((c) => c.code === "CC-100").committed_minor, 100000, "an approved requisition counts against the budget");
    const loaded = await api("designer", "POST", "/cost-centres/import", { cost_centres: [{ code: "CC-200", name: "Assembly", budget_minor: 1000 }, { code: "CC-100", name: "Machine shop (renamed)" }] });
    assert.equal(loaded.status, 201, JSON.stringify(loaded.body));
    assert.equal((await api("designer", "GET", "/cost-centres")).body.items.find((c) => c.code === "CC-100").name, "Machine shop (renamed)");
    assert.equal((await api("designer", "POST", "/cost-centres/import", { cost_centres: [{ code: "OK-1" }, { code: "not valid!" }] })).status, 422);
    assert.equal((await api("designer", "GET", "/cost-centres")).body.items.some((c) => c.code === "OK-1"), false, "a bad row imports nothing");
  });

  test("copying, templates, attachments and the department rules", async () => {
    clearRules();
    await rule("All", 100, [SUP]);
    const r = await make("designer", { title: "Standing order" });
    const tpl = await api("designer", "POST", `/requisitions/${r.number}/template`, { name: "Monthly consumables" });
    assert.equal(tpl.status, 201, JSON.stringify(tpl.body));
    assert.equal(tpl.body.is_template, true);
    assert.match(tpl.body.number, /^RQT-/);
    assert.equal((await step("designer", tpl.body.number, "submit")).status, 422, "a template is never submitted");
    const listed = (await api("designer", "GET", "/requisitions")).body.items.map((i) => i.number);
    assert.ok(!listed.includes(tpl.body.number), "templates stay out of the list");
    assert.ok((await api("designer", "GET", "/requisitions?templates=1")).body.items.some((i) => i.number === tpl.body.number));
    const copy = await api("designer", "POST", `/requisitions/${tpl.body.number}/copy`, {});
    assert.equal(copy.status, 201, JSON.stringify(copy.body));
    assert.equal(copy.body.title, "Monthly consumables");
    assert.equal(copy.body.lines.length, 1);
    assert.equal(copy.body.is_template, false);
    const att = await api("designer", "POST", `/requisitions/${copy.body.number}/attachments`, { title: "Drawing", file_reference: "files/dwg-1.pdf", line_id: copy.body.lines[0].id });
    assert.equal(att.status, 201, JSON.stringify(att.body));
    assert.equal(att.body.items.length, 1);
    assert.equal((await api("designer", "POST", `/requisitions/${copy.body.number}/attachments`, { file_reference: "x", line_id: 999999 })).status, 422);
    assert.equal((await api("designer", "DELETE", `/requisitions/${copy.body.number}/attachments/${att.body.items[0].id}`)).status, 200);
    // department rules: the manufacturing department does not see engineering's requisitions, and a user with no role sees nothing
    assert.equal((await api("mfg", "GET", `/requisitions/${copy.body.number}`)).status, 404);
    assert.equal((await api("nobody", "GET", "/requisitions")).status, 403);
    assert.equal((await api("englead", "GET", `/requisitions/${copy.body.number}`)).status, 200, "the engineering lead reaches the design department");
    assert.equal((await api("designer", "POST", "/requisitions", { title: "Wrong kind", source_kind: "NOPE" })).status, 422, "only the known sources can be used");
  });

  test("approved requisitions are consolidated into one sourcing event, adding up the same item", async () => {
    clearRules();
    await rule("All", 100, [SUP]);
    const a = await make("designer", { title: "A", lines: [{ kind: "ITEM", item: "RQ-A", quantity: 10, price_minor: 100 }, { kind: "SERVICE", description: "Inspection", quantity: 1 }] });
    const b = await make("designer", { title: "B", lines: [{ kind: "ITEM", item: "RQ-A", quantity: 5, price_minor: 100 }, { kind: "ITEM", item: "RQ-B", quantity: 2, price_minor: 100 }] });
    const svc = await make("designer", { title: "Service only", lines: [{ kind: "SERVICE", description: "Calibration", quantity: 1 }] });
    for (const r of [a, b, svc]) {
      await step("designer", r.number, "submit");
      assert.equal((await decide("englead", r.number, "approve")).status, 200);
    }
    const draft = await make("designer", { title: "Not approved" });
    assert.equal((await api("designer", "POST", "/requisitions/consolidate", { requisitions: [a.number, draft.number] })).status, 409, "only approved requisitions");
    assert.equal((await api("designer", "POST", "/requisitions/consolidate", { requisitions: [svc.number] })).status, 409, "a requisition with no item lines cannot be sourced");
    const done = await api("designer", "POST", "/requisitions/consolidate", { requisitions: [a.number, b.number], title: "Q3 parts" });
    assert.equal(done.status, 201, JSON.stringify(done.body));
    const event = (await api("designer", "GET", `/sourcing/${done.body.event.number}`)).body;
    const qty = Object.fromEntries(event.lines.map((l) => [l.item_number ?? l.item, Number(l.quantity)]));
    assert.deepEqual(qty, { "RQ-A": 15, "RQ-B": 2 });
    const after = (await api("designer", "GET", `/requisitions/${a.number}`)).body;
    assert.equal(after.status_kind, "done");
    assert.equal(after.consolidated_into, done.body.event.number);
    assert.equal((await api("designer", "POST", "/requisitions/consolidate", { requisitions: [a.number] })).status, 409, "already converted");
  });

  test("the customer's own workflow: new statuses and wording are honoured, and one that loses the approve step is refused", async () => {
    clearRules();
    await rule("All", 100, [SUP]);
    const design = (await api("designer", "GET", "/workflows/requisition")).body;
    assert.equal(design.published.statuses.length, 7);
    const own = {
      name: "Our requisition",
      statuses: [{ code: "NEW", label: "Raised", kind: "start" }, { code: "WITH_APPROVERS", label: "With approvers", kind: "decision" }, { code: "GRANTED", label: "Granted", kind: "approved" }, { code: "TURNED_DOWN", label: "Turned down", kind: "closed-negative" }, { code: "BOUGHT", label: "Bought", kind: "done" }],
      steps: [
        { code: "send", label: "Send", verb: "submit", from: "NEW", to: "WITH_APPROVERS" },
        { code: "grant", label: "Grant", verb: "approve", from: "WITH_APPROVERS", to: "GRANTED", guard: "board" },
        { code: "turn_down", label: "Turn down", verb: "reject", from: "WITH_APPROVERS", to: "TURNED_DOWN", guard: "board", requires_reason: true },
        { code: "bought", label: "Bought", verb: "convert", from: "GRANTED", to: "BOUGHT", guard: "execute" },
      ],
    };
    const noApprove = { ...own, steps: own.steps.filter((s) => s.verb !== "approve") };
    await api("designer", "PUT", "/workflows/requisition", noApprove);
    const refused = await api("designer", "POST", "/workflows/requisition/publish", {});
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.match(refused.body.error, /approve/);
    assert.equal((await api("designer", "PUT", "/workflows/requisition", own)).status, 200);
    assert.equal((await api("designer", "POST", "/workflows/requisition/publish", {})).status, 200);
    const r = await make("designer");
    assert.equal(r.status, "NEW");
    assert.equal(r.status_label, "Raised");
    assert.equal((await step("designer", r.number, "send")).status, 200);
    const approved = await decide("englead", r.number, "approve");
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.status, "GRANTED");
    assert.equal(approved.body.status_label, "Granted");
    // an older requisition keeps the version it started on; restore the shipped one for the tests after this
    const back = await api("designer", "PUT", "/workflows/requisition", design.template);
    assert.equal(back.status, 200);
    assert.equal((await api("designer", "POST", "/workflows/requisition/publish", {})).status, 200);
  });

  test("the change management process is untouched: it still offers only its own kinds, and its inbox never shows procurement approvals", async () => {
    const change = await h.api("designer", "GET", "/api/v1/change/workflows/vocabulary");
    if (change.status === 200) assert.deepEqual(change.body.record_kinds, ["request", "order", "notice"]);
    const kinds = (await api("designer", "GET", "/workflows/vocabulary")).body.record_kinds;
    assert.deepEqual([...kinds].sort(), ["purchase_order", "requisition"]);
    assert.ok([400, 403].includes((await h.api("designer", "GET", "/api/v1/change/workflows/requisition")).status), "the change API does not serve procurement kinds");
  });

  test("requisitions are metered as module usage and raise the module's events", async () => {
    const types = queryAll(h.db, "SELECT code FROM event_registry WHERE code LIKE 'ProcRequisition%' ORDER BY code").map((r) => r.code);
    assert.deepEqual(types, ["ProcRequisitionApproved", "ProcRequisitionDecided", "ProcRequisitionStepTaken", "ProcRequisitionSubmitted"]);
  });
});
