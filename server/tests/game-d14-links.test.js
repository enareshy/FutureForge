// D14: every card, count and badge opens the screen it promises.
//   - every card in cards.ts, every shell.json menu entry and every homes.json path opens a route the web app has (read from App.jsx);
//   - receiving has one screen: the receiving persona's home, its receiving cards and menu open /procurement/dock;
//   - "My missions" opens My work with the same count; "Alerts" opens /planning/alerts with the open plan alerts plus the unread notifications;
//   - each procurement card counts the list it opens (late, open, open requests, due this week, lots to inspect);
//   - the sample company panel is offered only in the sample company.
// REQUIRES the dedicated PostgreSQL test instance (openTestDatabase refuses anything else).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { migrate, openTestDatabase, queryOne, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import * as personas from "../services/personas/index.ts";
import * as shell from "../services/personas/shell.ts";
import { CARDS, OPEN_REQUISITIONS, alertCounts, dueThisWeek } from "../services/personas/cards.ts";
import { getMyWork } from "../services/mywork.js";
import { listOrders } from "../services/procurement/orders.js";
import { listRequisitions } from "../services/procurement/requisitions.js";

const APP = readFileSync(new URL("../../web/src/App.jsx", import.meta.url), "utf8");
const ROUTES = new Set([...APP.matchAll(/path="([^"]+)"/g)].map((m) => m[1]));
const pathOf = (to) => to.split("?")[0];
const routed = (to) => to === "/" || ROUTES.has(pathOf(to));
const card = (key) => CARDS.find((c) => c.key === key);

describe("D14: links, names and the receiving route", () => {
  let db, helix, actor;
  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    helix = Number(queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id);
    actor = queryOne(db, "SELECT id FROM users WHERE username = 'admin'");
  });
  after(async () => { await db.close(); });

  test("every card, menu entry and home opens a route that exists in App.jsx", () => {
    for (const c of CARDS) assert.ok(routed(c.action.to), `card ${c.key}: ${c.action.to}`);
    for (const [key, p] of Object.entries(shell.shellProfiles())) for (const m of p.menu) assert.ok(routed(m.to), `${key} menu: ${m.to}`);
    for (const h of personas.homes()) assert.ok(routed(h.path), `home ${h.key}: ${h.path}`);
  });

  test("the cards open the screen they name, not a neighbour", () => {
    assert.equal(card("late_deliveries").action.to, "/procurement/orders?filter=late");
    assert.equal(card("purchase_orders_open").action.to, "/procurement/orders?filter=open");
    assert.equal(card("requisitions_open").action.to, "/procurement/requisitions?filter=open");
    assert.equal(pathOf(card("deliveries_expected").action.to), "/procurement/dock");
    assert.equal(pathOf(card("inspections_waiting").action.to), "/procurement/dock");
    assert.equal(card("alerts_unread").action.to, "/planning/alerts");
  });

  test("receiving has one screen: the receiving persona's home, cards and menu all open the dock", () => {
    assert.equal(personas.homes().find((h) => h.key === "receiving").path, "/procurement/dock");
    const profiles = shell.shellProfiles();
    for (const [key, p] of Object.entries(profiles)) {
      assert.ok(!p.menu.some((m) => pathOf(m.to) === "/procurement/receiving"), `${key} menu does not offer the second receiving page`);
    }
    assert.ok(profiles.receiving.menu.some((m) => m.to === "/procurement/dock"));
    for (const key of profiles.receiving.cards) assert.equal(pathOf(card(key).action.to), "/procurement/dock", `receiving card ${key}`);
    for (const c of CARDS) assert.notEqual(pathOf(c.action.to), "/procurement/receiving", `card ${c.key}`);
  });

  test("My missions opens My work with its count; Alerts opens the alert screen with plan alerts plus unread notifications", async () => {
    const out = await shell.shellOf(db, helix, actor);
    assert.equal(out.missions.to, "/my-work");
    const work = await getMyWork(db, { tenantId: helix, actor });
    assert.equal(out.missions.count, work.counts.open);
    assert.equal(out.alerts.to, "/planning/alerts");
    const counts = await alertCounts({ db, tenantId: helix, actor, today: new Date().toISOString().slice(0, 10) });
    assert.equal(out.alerts.count, counts.plan + counts.unread);
    assert.equal(out.alerts.count, out.alerts.plan + out.alerts.unread);
    // one more unread notification moves the number by one, on the home and on the screen
    run(db, "INSERT INTO notifications (tenant_id, recipient_id, channel, priority, subject, body) VALUES (?, ?, 'in_app', 'normal', 'D14 check', 'body')", [helix, actor.id]);
    const again = await shell.shellOf(db, helix, actor);
    assert.equal(again.alerts.unread, out.alerts.unread + 1);
    assert.equal(again.alerts.count, out.alerts.count + 1);
  });

  test("each procurement card counts the list it opens", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const ctx = { db, tenantId: helix, actor, today };
    assert.equal((await card("late_deliveries").value(ctx)).value, (await listOrders(db, helix, { view: "late" }, actor)).total);
    assert.equal((await card("purchase_orders_open").value(ctx)).value, (await listOrders(db, helix, { view: "open" }, actor)).total);
    assert.equal((await card("requisitions_open").value(ctx)).value, (await listRequisitions(db, helix, { status: OPEN_REQUISITIONS }, actor)).total);
    const due = dueThisWeek([{ next_date: today }, { next_date: "2000-01-01" }, { next_date: "2999-01-01" }, { next_date: null }], today);
    assert.equal(due.length, 2, "due this week includes today and what is overdue, not later dates");
  });

  test("the sample company panel is offered only in the sample company", async () => {
    assert.equal((await shell.shellOf(db, helix, actor)).sample, false);
    assert.ok(!/to: "\/sample-panel", label: "Sample company panel", feature: "advanced_planning"/.test(APP), "not in the Advanced planning menu");
    assert.match(APP, /to: "\/sample-panel"[^}]*sampleOnly: true/);
    assert.ok(ROUTES.has("/sample-panel"), "the route stays");
    assert.ok(!APP.includes(">Helix IAM<"), "the old product name is gone from the shell");
  });
});
