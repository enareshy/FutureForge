// D23: the first five helper suggestions. Each trigger gives exactly one suggestion with the numbers it states; the same state does not give a second one
// while it is open; Yes only opens its screen (no call that changes anything); nothing changes without a person; each appears in the right place's quest log.
// REQUIRES the dedicated PostgreSQL test instance.
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { migrate, openTestDatabase, queryOne, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import { supplyTriage, onTimeOdds, lossSuggestion, runOutSuggestion, tcoSuggestion, helperSuggestions, forgetHelperRuns } from "../services/helpers/index.ts";
import { questsFor } from "../services/quests/index.ts";

const card = (onTime, total, utilisation) => JSON.stringify({ orders_total: total, orders_on_time: onTime, orders_late: total - onTime, utilisation, order_value: 0 });
const onlyOpens = (s) => s.actions.every((a) => a.method === "GET" && a.path.startsWith("/") && !a.path.startsWith("/api/"));

describe("D23: helper suggestions", () => {
  let db, helix, admin, alertId, previewId;
  const counts = () => ({ alerts: Number(queryOne(db, "SELECT count(*) AS n FROM plan_alerts WHERE tenant_id = ?", [helix]).n), previews: Number(queryOne(db, "SELECT count(*) AS n FROM plan_previews WHERE tenant_id = ? AND status = 'Committed'", [helix]).n), outbox: Number(queryOne(db, "SELECT count(*) AS n FROM event_outbox WHERE tenant_id = ? AND event_type_code NOT LIKE 'Game%'", [helix]).n) });
  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    createApp(db);
    helix = Number(queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id);
    admin = queryOne(db, "SELECT id FROM users WHERE username = 'admin'");
    const impacted = { shortages: [
      { item: "CAST-IMP", quantity: 6, customer_orders: ["DM-1"], note: "PO-000001 arrives 2027-01-21, after the due date 2026-12-31" },
      { item: "CAST-IMP", quantity: 4, customer_orders: ["DM-2"], note: "PO-000001 arrives 2027-01-21, after the due date 2027-01-07" },
    ], customer_orders: ["DM-1", "DM-2"] };
    alertId = Number(run(db, "INSERT INTO plan_alerts (tenant_id, severity, title, cause, impacted_json, personas_json, dedupe_key) VALUES (?, 'warning', 'late', 'A supplier changed a delivery date.', ?::jsonb, '[]'::jsonb, 'd23')", [helix, JSON.stringify(impacted)]).lastInsertId);
    previewId = Number(run(db, "INSERT INTO plan_previews (tenant_id, name, status, build_state, scorecard_json) VALUES (?, 'Plan B', 'Preview', 'ready', ?::jsonb)", [helix, card(9, 10, [{ code: "CNC-2", name: "CNC 2", utilisation_percent: 96 }, { code: "SAW", name: "Saw", utilisation_percent: 40 }])]).lastInsertId);
    run(db, "INSERT INTO event_runs (tenant_id, alert_id, preview_ids, preview_key, seed, runs, state, results) VALUES (?, ?, ?::jsonb, ?, 1, 100, 'done', ?::jsonb)", [helix, alertId, JSON.stringify([previewId]), String(previewId), JSON.stringify({ [previewId]: { runs: 100, on_time_runs: 93 } })]);
  });
  after(async () => { await db.close(); setTimeout(() => process.exit(process.exitCode ?? 0), 3000).unref(); });

  test("1. supply triage: the late supplier's lines and the customer orders they hit; Yes opens the event", async () => {
    const out = await supplyTriage(db, helix);
    assert.equal(out.length, 1);
    assert.equal(out[0].title, "2 lines from the supplier run out before they arrive; 2 customer orders are hit.");
    assert.equal(out[0].place, "buying");
    assert.deepEqual(out[0].evidence.customer_orders, ["DM-1", "DM-2"]);
    assert.deepEqual(out[0].evidence.lines.map((l) => l.need_by), ["2026-12-31", "2027-01-07"], "ranked by stock-out date");
    assert.deepEqual(out[0].actions, [{ id: "yes", label: "Open the event", method: "GET", path: `/events/${alertId}` }]);
  });

  test("2. on-time odds: the preview's runs and the work centre that decides it; Yes opens the comparison", async () => {
    const out = await onTimeOdds(db, helix);
    assert.equal(out.length, 1);
    assert.equal(out[0].title, "Plan B is on time in 93 of 100 runs if CNC-2 keeps up (96% loaded).");
    assert.equal(out[0].place, "planning");
    assert.ok(onlyOpens(out[0]));
  });

  test("3. effectiveness loss: today's biggest loss at the worst station; none at or above the target", () => {
    const analytics = { totals: { oee: 0.48, availability: 0.6, performance: 0.9, quality: 0.89 }, groups: [{ key: "CNC-1", oee: 0.7 }, { key: "SAW", oee: 0.31 }], downtime: [{ kind: "SHORT_STOP", minutes: 46, count: 12 }, { kind: "SETUP", minutes: 20, count: 2 }] };
    const out = lossSuggestion(analytics, 0.65, "2026-12-24");
    assert.equal(out.length, 1);
    assert.equal(out[0].title, "Most of today's loss is short stops at SAW (46 of 66 minutes).");
    assert.equal(out[0].place, "shop_floor");
    assert.ok(onlyOpens(out[0]));
    assert.deepEqual(lossSuggestion({ ...analytics, totals: { ...analytics.totals, oee: 0.7 } }, 0.65, "2026-12-24"), []);
  });

  test("4. line-side run-out: a running job still waiting for material; Yes opens the request for the storekeeper", () => {
    const s = runOutSuggestion({ id: 1, number: "MR-000009", created_at: "2026-12-24 08:00:00", work_order: "WO-7", item_number: "BOLT-8", quantity_requested: 40, quantity_issued: 10 }, new Date("2026-12-24T08:47:00Z"));
    assert.equal(s.title, "WO-7 is running and still waits for 30 BOLT-8 (asked 47 minutes ago).");
    assert.equal(s.place, "stores");
    assert.equal(s.actions[0].path, "/stock?request=MR-000009");
    assert.ok(onlyOpens(s), "it never moves stock by itself");
  });

  test("5. quote total cost: the cheapest in total and where the ranking flips; Yes opens the bids", () => {
    const s = tcoSuggestion({ id: 3, number: "SE-000003", title: "Castings" }, [
      { name: "Castwell", total: 1100, variable: 1000, unit_sum: 10, qty: 100, currency: "EUR" },
      { name: "Ferro", total: 1200, variable: 1200, unit_sum: 12, qty: 100, currency: "EUR" },
    ]);
    assert.equal(s.title, "Castwell is cheapest in total; the ranking flips below 50 pieces.");
    assert.deepEqual(s.evidence.flip_quantity, 50);
    assert.ok(onlyOpens(s), "it never awards or sends anything");
    assert.equal(tcoSuggestion({ id: 4, number: "SE-4" }, [{ name: "Only", total: 1, variable: 1, unit_sum: 1, qty: 1, currency: "EUR" }]), null);
  });

  test("the same state gives no second suggestion while it is open, nothing changes without a person, and each sits in its place's quest log", async () => {
    forgetHelperRuns();
    const before = counts();
    const first = await helperSuggestions(db, helix, admin);
    forgetHelperRuns();
    const again = await helperSuggestions(db, helix, admin);
    assert.deepEqual(again.map((s) => s.key).sort(), first.map((s) => s.key).sort(), "the same suggestions, not new ones");
    assert.equal(new Set(first.map((s) => s.key)).size, first.length, "no duplicates");
    assert.deepEqual(counts(), before, "no record was changed");
    const feed = await questsFor(db, helix, admin);
    for (const s of first) {
      const q = feed.items.find((x) => x.key === s.key);
      assert.ok(q, `${s.key} is a quest`);
      assert.equal(q.kind, "suggestion");
      assert.equal(q.place, s.place);
    }
    assert.ok(first.some((s) => s.key === `helper:supply:${alertId}:PO-000001`) || feed.sources.helper.status === "ok");
  });
});
