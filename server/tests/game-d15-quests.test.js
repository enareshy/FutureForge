// D15: the quest log. One feed of everything waiting for a person, whatever module raised it.
//   - the feed merges items from plan alerts, purchase request approvals, notifications and missions (the person's own permissions apply);
//   - it never shows an item the person may not read (another person's request to approve, a plan alert of another persona);
//   - a source that fails gives a "could not load" marker, never zero;
//   - a critical plan alert (an event) comes first;
//   - "Not now" hides an item until the next day, writes an outbox event, and never touches the business record;
//   - GET /api/quests answers for the signed-in person only.
// REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, queryOne, run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";
import * as roles from "../services/roles.js";
import * as personas from "../services/personas/index.ts";
import { questsFor, snoozeQuest, questOrder } from "../services/quests/index.ts";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.procurement.overview": ["read"],
  "iam.procurement.admin": ALL,
  "iam.procurement.vendors": ALL,
  "iam.procurement.sourcing": ALL,
  "iam.procurement.requisitions": ALL.concat("execute"),
  "iam.pdm.items": ["read"],
  "iam.advanced-planning.previews": ["read"],
  "iam.notifications.inbox": ["read"],
};

describe("D15: the quest log", () => {
  let h, LEAD, plannerPersona, lead, designer, nobody;
  const proc = (who, method, path, body) => h.api(who, method, `/api/v1/procurement${path}`, body);
  const keys = (out) => out.items.map((q) => q.key);
  const tomorrow = () => { const d = new Date(); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); };

  before(async () => {
    h = await startAccessHarness({ prefix: "quest", grants: GRANTS });
    // englead alone may approve purchase requests (as in the requisition tests)
    const role = roles.createRole(h.db, { code: "quest.buyer-lead", name: "Buyer lead", description: "" }, null, null);
    LEAD = "quest.buyer-lead";
    for (const row of queryAll(h.db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code = 'iam.procurement.requisition-approval' AND p.action = 'execute'")) {
      run(h.db, "INSERT INTO role_permissions (role_id, permission_id, effect, organization_id) VALUES (?, ?, 'allow', 0)", [role.id, row.id]);
    }
    roles.assignUserRole(h.db, h.people.englead.id, role.id, h.ENG, null, null);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
    run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, 'QL-A', 'QL-A', 'PART', 'RELEASED')", [h.tenant, h.DESIGN]);
    assert.equal((await proc("designer", "POST", "/approval-rules", { name: "Everything", priority: 100, stages: [{ role: LEAD, label: "Buyer lead" }] })).status, 201);
    // the designer asks to buy something; it waits for englead
    const made = await proc("designer", "POST", "/requisitions", { title: "Bolts", lines: [{ kind: "ITEM", item: "QL-A", quantity: 10, price_minor: 10000 }] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal((await proc("designer", "POST", `/requisitions/${made.body.number}/steps/submit`, {})).status, 200);
    h.requisition = made.body.number;
    // englead is a planner: plan alerts for the planner persona reach them
    await personas.ensureStandardPersonas(h.db, h.tenant, null);
    plannerPersona = (await personas.listPersonas(h.db, h.tenant)).find((p) => p.code === "planner");
    await personas.addPerson(h.db, h.tenant, plannerPersona.id, { user_id: h.people.englead.id });
    lead = { id: h.people.englead.id };
    designer = { id: h.people.designer.id };
    nobody = { id: h.people.nobody.id };
    const alert = (severity, title, cause, key) => Number(run(h.db, "INSERT INTO plan_alerts (tenant_id, severity, title, cause, impacted_json, personas_json, dedupe_key) VALUES (?, ?, ?, ?, ?::jsonb, ?::jsonb, ?)", [h.tenant, severity, title, cause, JSON.stringify({ work_orders: [{ number: "WO-1", days_late: 2, customer_orders: ["SO-9"] }] }), JSON.stringify([plannerPersona.id]), key]).lastInsertId);
    h.warning = alert("warning", "Work order WO-2 will finish 1 day late", "A machine is slower than planned.", "q-warn");
    h.critical = alert("critical", "Work order WO-1 will finish 2 days late — customer order SO-9", "A supplier changed a delivery date.", "q-crit");
    run(h.db, "INSERT INTO notifications (tenant_id, recipient_id, channel, priority, subject, body) VALUES (?, ?, 'in_app', 'high', 'Your report is ready', '')", [h.tenant, lead.id]);
  });
  after(() => h?.close());

  test("the feed merges plan alerts, purchase requests to approve, notifications and missions for the person", async () => {
    const out = await questsFor(h.db, h.tenant, lead);
    const bySource = (s) => out.items.filter((q) => q.key.startsWith(`${s}:`));
    assert.equal(bySource("plan_alert").length, 2);
    assert.deepEqual(bySource("requisition_approval").map((q) => q.source.id), [h.requisition]);
    assert.equal(bySource("notification").length, 1);
    for (const s of ["plan_alert", "my_work", "requisition_approval", "mission", "notification"]) assert.equal(out.sources[s].status, "ok", `${s}: ${JSON.stringify(out.sources[s])}`);
    const approve = bySource("requisition_approval")[0];
    assert.equal(approve.kind, "decision");
    assert.equal(approve.place, "buying");
    assert.deepEqual(approve.actions.map((a) => a.id), ["approve", "return", "reject"]);
    assert.equal(approve.actions[0].path, `/api/v1/procurement/requisitions/${h.requisition}/decide`, "the module's own decision endpoint");
    const event = out.items.find((q) => q.key === `plan_alert:${h.critical}`);
    assert.equal(event.place, "buying", "a late supplier is the Buying gate's");
    assert.deepEqual(event.thread_ref.orders, ["SO-9"]);
    for (const q of out.items) for (const f of ["key", "kind", "place", "title", "impact", "severity", "reward", "actions", "source"]) assert.ok(f in q, `${q.key} has ${f}`);
  });

  test("a critical plan alert (an event) comes first, then by due time, then by reward", async () => {
    const out = await questsFor(h.db, h.tenant, lead);
    assert.equal(out.items[0].key, `plan_alert:${h.critical}`);
    assert.equal(out.items[0].kind, "event");
    const sorted = [...out.items].sort(questOrder).map((q) => q.key);
    assert.deepEqual(keys(out), sorted);
    const a = { kind: "task", due_at: "2026-01-02T00:00:00Z", reward: 1, title: "a" };
    const b = { kind: "task", due_at: "2026-01-01T00:00:00Z", reward: 1, title: "b" };
    const c = { kind: "task", due_at: null, reward: 9, title: "c" };
    assert.deepEqual([a, c, b].sort(questOrder).map((x) => x.title), ["b", "a", "c"]);
  });

  test("it never shows what the person may not read", async () => {
    const own = await questsFor(h.db, h.tenant, designer);
    assert.ok(!keys(own).some((k) => k.startsWith("requisition_approval:")), "nobody approves their own request");
    assert.ok(!keys(own).some((k) => k.startsWith("plan_alert:")), "the designer is not a planner");
    const none = await questsFor(h.db, h.tenant, nobody);
    assert.equal(none.sources.requisition_approval.status, "forbidden");
    assert.equal(none.sources.plan_alert.status, "forbidden");
    assert.ok(!keys(none).some((k) => k.startsWith("notification:")), "another person's notification");
  });

  test("a source that fails says so; it is never a silent zero", async () => {
    const out = await questsFor(h.db, h.tenant, lead, { overrides: { notification: async () => { throw new Error("inbox down"); } } });
    assert.equal(out.sources.notification.status, "error");
    assert.equal(out.sources.notification.total, undefined, "no count is given for a source that failed");
    assert.ok(out.items.some((q) => q.key.startsWith("requisition_approval:")), "the other sources still show");
  });

  test("Not now hides a quest until the next day, with an outbox event, and leaves the record alone", async () => {
    const before = queryOne(h.db, "SELECT status, updated_at FROM plan_alerts WHERE id = ?", [h.warning]);
    const key = `plan_alert:${h.warning}`;
    const saved = await snoozeQuest(h.db, h.tenant, lead, key);
    assert.equal(saved.until_date, tomorrow());
    assert.ok(!keys(await questsFor(h.db, h.tenant, lead)).includes(key), "hidden today");
    assert.ok(keys(await questsFor(h.db, h.tenant, lead, { day: tomorrow() })).includes(key), "back the next day");
    assert.ok(keys(await questsFor(h.db, h.tenant, designer)).every((k) => k !== key), "only for that person");
    const after = queryOne(h.db, "SELECT status, updated_at FROM plan_alerts WHERE id = ?", [h.warning]);
    assert.deepEqual(after, before, "the alert itself is not changed");
    const event = queryOne(h.db, "SELECT count(*) AS n FROM event_outbox WHERE tenant_id = ? AND event_type_code = 'GameQuestSnoozed'", [h.tenant]);
    assert.ok(Number(event.n) >= 1, "Not now is in the outbox");
    await assert.rejects(snoozeQuest(h.db, h.tenant, lead, "not a quest"), /not a quest/);
  });

  test("GET /api/quests is the signed-in person's own; a wrong place is refused", async () => {
    const mine = await h.api("englead", "GET", "/api/quests");
    assert.equal(mine.status, 200, JSON.stringify(mine.body));
    assert.ok(mine.body.items.some((q) => q.key.startsWith("requisition_approval:")));
    const buying = await h.api("englead", "GET", "/api/quests?place=buying");
    assert.ok(buying.body.items.every((q) => q.place === "buying"));
    assert.equal((await h.api("englead", "GET", "/api/quests?place=moon")).status, 400);
    const snooze = await h.api("englead", "POST", "/api/quests/snooze", { key: `notification:999999` });
    assert.equal(snooze.status, 201);
  });
});
