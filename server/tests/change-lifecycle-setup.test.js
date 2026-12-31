// The change order lifecycle the platform sets up at start: its states and moves, published and assigned to change orders. The set-up runs as
// the system (no signed-in person); it used to be refused after the definition was made ("Only platform administrators can modify global
// metadata"), which left an empty draft that every later start skipped. A database left like that is finished on the next start.
// REQUIRES the dedicated PostgreSQL test instance.
import { test } from "node:test";
import assert from "node:assert/strict";
import { migrate, openTestDatabase } from "../db.js";
import { seedDatabase } from "../seed.js";
import { queryOneAsync, runAsync } from "../db-async.js";
import { ensureChangeFoundationAsync } from "../services/change/foundation.js";

async function lifecycle(db) {
  return queryOneAsync(db, `SELECT d.id, d.status, v.id AS version_id, v.status AS version_status,
      (SELECT count(*) FROM lifecycle_states s WHERE s.lifecycle_version_id = v.id) AS states,
      (SELECT count(*) FROM lifecycle_transitions t WHERE t.lifecycle_version_id = v.id) AS moves,
      (SELECT count(*) FROM lifecycle_type_assignments a WHERE a.lifecycle_definition_id = d.id) AS assigned
    FROM lifecycle_definitions d JOIN lifecycle_versions v ON v.definition_id = d.id
    WHERE d.code = 'change-order-lifecycle' AND d.tenant_id IS NULL ORDER BY v.version DESC LIMIT 1`);
}

test("the change order lifecycle is set up with its states and moves, published and assigned", async () => {
  const db = openTestDatabase();
  try {
    migrate(db);
    seedDatabase(db);
    const result = await ensureChangeFoundationAsync(db);
    assert.notEqual(result.generic_lifecycle?.error, "Only platform administrators can modify global metadata", JSON.stringify(result.generic_lifecycle));
    const lc = await lifecycle(db);
    assert.ok(lc, "the definition exists");
    assert.equal(Number(lc.states), 4, "draft, in review, approved, released");
    assert.equal(Number(lc.moves), 3, "submit, approve, release");
    assert.equal(lc.version_status, "published");
    assert.equal(Number(lc.assigned), 1, "change orders follow it");
    assert.equal(result.generic_lifecycle?.error, undefined, JSON.stringify(result.generic_lifecycle));
    const rule = await queryOneAsync(db, "SELECT r.id, s.approver_type, ro.code AS role FROM approval_rules r JOIN approval_rule_steps s ON s.rule_id = r.id LEFT JOIN roles ro ON ro.id = s.approver_id WHERE r.code = 'change-order-ccb-approval'");
    assert.ok(rule, "the CCB approval rule is set up");
    assert.equal(rule.approver_type, "role");
    assert.ok(["persona.change-board", "iam.admin"].includes(rule.role), `approved by a role: ${rule.role}`);
    // a second start changes nothing
    await ensureChangeFoundationAsync(db);
    const again = await lifecycle(db);
    assert.deepEqual([Number(again.states), Number(again.moves), Number(again.assigned)], [4, 3, 1]);
  } finally {
    await db.close();
  }
});

test("an empty draft left by the old set-up is finished on the next start", async () => {
  const db = openTestDatabase();
  try {
    migrate(db);
    seedDatabase(db);
    await ensureChangeFoundationAsync(db);
    // what the refused set-up left: the definition and its draft version, nothing in it
    const lc = await lifecycle(db);
    await runAsync(db, "DELETE FROM approval_rule_steps WHERE rule_id IN (SELECT id FROM approval_rules WHERE code = 'change-order-ccb-approval')");
    await runAsync(db, "DELETE FROM approval_rules WHERE code = 'change-order-ccb-approval'");
    await runAsync(db, "DELETE FROM lifecycle_type_assignments WHERE lifecycle_definition_id = ?", [lc.id]);
    await runAsync(db, "DELETE FROM lifecycle_transitions WHERE lifecycle_version_id = ?", [lc.version_id]);
    await runAsync(db, "DELETE FROM lifecycle_states WHERE lifecycle_version_id = ?", [lc.version_id]);
    await runAsync(db, "UPDATE lifecycle_versions SET status = 'draft', published_at = NULL WHERE id = ?", [lc.version_id]);
    await runAsync(db, "UPDATE lifecycle_definitions SET status = 'draft' WHERE id = ?", [lc.id]);
    assert.equal(Number((await lifecycle(db)).states), 0);

    await ensureChangeFoundationAsync(db);
    const fixed = await lifecycle(db);
    assert.equal(Number(fixed.id), Number(lc.id), "the same definition, finished");
    assert.equal(Number(fixed.states), 4);
    assert.equal(Number(fixed.moves), 3);
    assert.equal(fixed.version_status, "published");
    assert.equal(Number(fixed.assigned), 1);
  } finally {
    await db.close();
  }
});

test("starting the application finishes the change order lifecycle", async () => {
  const { createApp } = await import("../app.js");
  const db = openTestDatabase();
  try {
    migrate(db);
    seedDatabase(db);
    createApp(db);
    let lc = null;
    for (let i = 0; i < 60; i += 1) {
      lc = await lifecycle(db);
      if (lc && Number(lc.states) === 4 && lc.version_status === "published") break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.ok(lc, "the definition exists");
    assert.equal(Number(lc.states), 4, "the start-up set-up gives it its states");
    assert.equal(lc.version_status, "published");
    assert.equal(Number(lc.assigned), 1);
  } finally {
    await db.close();
  }
});
