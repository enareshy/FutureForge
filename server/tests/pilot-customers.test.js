// Data model phase 1, step 8: the Customer A and B pilot (docs/PILOT_CUSTOMERS.md).
//   A (machinery) calls Item "Part", B (consumer goods) calls it "Product"; each has added fields, a hidden core field and its
//   own lifecycle whose states map to the five core categories. The worked example is registry DATA (examples/customer-*.json).
//   A simulated core release adds a field and a status to Item: names, hidden fields, lifecycles and data survive, and the
//   new field shows for both until an admin hides it. With PDM off for B, B's PDM data is read-only and A is unchanged.
// REQUIRES the dedicated PostgreSQL test instance (openTestDatabase refuses anything else).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { migrate, openTestDatabase, queryOne, run } from "../db.js";
import { queryOneAsync, runAsync, transactionAsync } from "../db-async.js";
import * as registry from "../services/registry/index.ts";
import * as records from "../services/records/index.ts";

const example = (n) => JSON.parse(readFileSync(new URL(`../services/registry/examples/${n}.json`, import.meta.url), "utf8"));
const newTenant = (db, code) => {
  run(db, "INSERT INTO organizations (code, name, kind, status) VALUES (?, ?, 'tenant', 'active')", [code, code]);
  return queryOne(db, "SELECT id FROM organizations WHERE code = ?", [code]).id;
};

describe("Customer A and B pilot", () => {
  let db;
  let a;
  let b;
  let plain; // a customer with no registry data of its own
  const rec = {};

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    a = newTenant(db, "pilot-a");
    b = newTenant(db, "pilot-b");
    plain = newTenant(db, "pilot-plain");
    await registry.loadBundle(db, a, example("customer-a"));
    await registry.loadBundle(db, b, example("customer-b"));
    rec.a = await records.createRecord(db, a, { type_key: "a_part", name: "Shaft", ext: { unit: "each", a_material_grade: "s355", a_tolerance_class: "IT7", description: "ground" } });
    rec.b = await records.createRecord(db, b, { type_key: "b_part", name: "Bottle", ext: { unit: "each", b_cost_centre: "cc100", b_brand: "Aqua", description: "hidden but held" } });
  });
  after(async () => {
    await db.close();
  });

  const attrs = async (t, type) => Object.fromEntries((await registry.effectiveType(db, t, type)).attributes.map((x) => [x.key, x]));
  const states = async (t, lifecycle) => (await registry.getDefinition(db, t, "lifecycle", lifecycle)).body.states.map((s) => `${s.key}:${s.category}`);

  describe("the worked example is data", () => {
    test("A sees Part and B sees Product; a customer with no rename sees Item", async () => {
      assert.equal((await registry.effectiveType(db, a, "item")).label, "Part");
      assert.equal((await registry.effectiveType(db, a, "a_part")).label, "Part");
      assert.equal((await registry.effectiveType(db, b, "item")).label, "Product");
      assert.equal((await registry.effectiveType(db, b, "b_part")).label, "Product");
      assert.equal((await registry.effectiveType(db, plain, "item")).label, "Item");
    });

    test("each customer has added fields in ext, and does not see the other's", async () => {
      const A = await attrs(a, "a_part");
      const B = await attrs(b, "b_part");
      assert.ok(A.a_material_grade && A.a_tolerance_class && !A.b_brand);
      assert.ok(B.b_cost_centre && B.b_brand && !B.a_material_grade);
      assert.equal(A.a_material_grade.required, true);
      assert.equal(rec.a.ext.a_tolerance_class, "IT7");
      assert.equal(rec.b.ext.b_brand, "Aqua");
    });

    test("a hidden core field is hidden for its customer only, still holds data and still passes core rules", async () => {
      assert.equal((await attrs(b, "b_part")).description.hidden, true);
      assert.equal((await attrs(a, "a_part")).description.hidden, false);
      assert.equal((await attrs(a, "a_part")).description.label, "Remarks", "A renames it instead");
      const held = await records.getRecord(db, b, rec.b.id);
      assert.equal(held.ext.description, "hidden but held");
      const saved = await records.updateRecord(db, b, rec.b.id, { name: "Bottle 0.5l" });
      assert.equal(saved.ext.description, "hidden but held", "saving through the screen does not drop it");
      // core rules still apply: a required core field stays required, an unknown field is still refused
      await assert.rejects(() => records.createRecord(db, b, { type_key: "b_part", name: "No unit", ext: { b_cost_centre: "cc100" } }), (e) => e.code === "REQUIRED_ATTRIBUTE");
      await assert.rejects(() => records.createRecord(db, b, { type_key: "b_part", name: "Wrong", ext: { unit: "each", a_material_grade: "s235" } }), (e) => e.code === "UNKNOWN_ATTRIBUTE");
      const withoutHidden = await records.createRecord(db, b, { type_key: "b_part", name: "Plain bottle", ext: { unit: "each" } });
      assert.ok(withoutHidden.id);
    });

    test("both release an item through their own lifecycle and core logic sees Released for both", async () => {
      const a2 = await records.createRecord(db, a, { type_key: "a_part", name: "Gear", ext: { unit: "each", a_material_grade: "s235" } });
      const b2 = await records.createRecord(db, b, { type_key: "b_part", name: "Cap", ext: { unit: "each" } });
      assert.deepEqual([a2.state, b2.state], ["sketched", "work_in_progress"]);
      assert.deepEqual([a2.state_category, b2.state_category], ["in_work", "in_work"]);
      await assert.rejects(() => records.changeState(db, a, a2.id, "cleared_for_use"), (e) => e.code === "TRANSITION_NOT_ALLOWED");
      await records.changeState(db, a, a2.id, "peer_checked");
      const relA = await records.changeState(db, a, a2.id, "cleared_for_use");
      await records.changeState(db, b, b2.id, "on_qa_hold");
      const relB = await records.changeState(db, b, b2.id, "in_service");
      assert.notEqual(relA.state, relB.state, "their own status names");
      assert.deepEqual([relA.state_category, relB.state_category], ["released", "released"]);
      assert.equal(await registry.isReleased(db, a, relA.lifecycle_key, relA.state), true);
      assert.equal(await registry.isReleased(db, b, relB.lifecycle_key, relB.state), true);
      rec.aRel = relA;
      rec.bRel = relB;
    });
  });

  describe("a core release adds a field and a status to Item", () => {
    const snapshot = async () => ({
      labels: [(await registry.effectiveType(db, a, "item")).label, (await registry.effectiveType(db, b, "item")).label],
      hiddenB: (await attrs(b, "b_part")).description.hidden,
      renameA: (await attrs(a, "a_part")).description.label,
      lifecycles: [await states(a, "a_part_flow"), await states(b, "b_item_flow")],
      versions: [await registry.currentVersion(db, a), await registry.currentVersion(db, b)],
      data: [(await records.getRecord(db, a, rec.a.id)).ext, (await records.getRecord(db, b, rec.b.id)).ext],
      states: [(await records.getRecord(db, a, rec.aRel.id)).state, (await records.getRecord(db, b, rec.bRel.id)).state],
    });

    // What a core release is: a migration that changes core rows. Customers' rows and versions are never touched.
    async function coreRelease() {
      await transactionAsync(db, async () => {
        await runAsync(db, "SELECT set_config('app.registry_core_write', 'on', true)");
        await runAsync(db, "INSERT INTO registry_definitions (namespace_key, kind, key, name, body) VALUES ('core', 'attribute', 'sustainability_class', 'Sustainability class', '{\"data_type\":\"string\"}')");
        await runAsync(
          db,
          `UPDATE registry_definitions SET body = jsonb_set(body, '{attributes}', (body->'attributes') || '[{"key":"sustainability_class"}]'::jsonb)
            WHERE namespace_key = 'core' AND kind = 'type' AND key = 'item'`
        );
        const basic = await queryOneAsync(db, "SELECT body FROM registry_definitions WHERE namespace_key = 'core' AND kind = 'lifecycle' AND key = 'basic'");
        const body = typeof basic.body === "string" ? JSON.parse(basic.body) : basic.body;
        body.states.push({ key: "on_hold", name: "On hold", category: "in_review" });
        body.transitions.push({ from: "in_work", to: "on_hold" }, { from: "on_hold", to: "in_work" });
        await runAsync(db, "UPDATE registry_definitions SET body = $1::jsonb WHERE namespace_key = 'core' AND kind = 'lifecycle' AND key = 'basic'", [JSON.stringify(body)]);
      });
    }

    test("A and B keep their names, hidden fields, lifecycles and data; the new field shows for both until an admin hides it", async () => {
      const before = await snapshot();
      assert.equal((await attrs(a, "a_part")).sustainability_class, undefined);
      await coreRelease();

      assert.deepEqual(await snapshot(), before, "nothing the customers configured or stored changed");

      // the new field reaches both customers by inheritance, visible
      for (const [t, type] of [[a, "a_part"], [b, "b_part"]]) {
        const x = (await attrs(t, type)).sustainability_class;
        assert.ok(x, `${type} has the new field`);
        assert.equal(x.hidden, false);
      }
      // the new status exists in core; their own lifecycles are theirs and do not gain it
      assert.ok((await states(plain, "basic")).includes("on_hold:in_review"));
      assert.ok(!(await states(a, "a_part_flow")).some((s) => s.startsWith("on_hold")));
      assert.ok(!(await states(b, "b_item_flow")).some((s) => s.startsWith("on_hold")));
      assert.equal(await registry.stateCategory(db, plain, "basic", "on_hold"), "in_review");

      // the field takes data on both sides straight away
      const ua = await records.updateRecord(db, a, rec.a.id, { ext: { sustainability_class: "low-carbon" } });
      const ub = await records.updateRecord(db, b, rec.b.id, { ext: { sustainability_class: "recycled" } });
      assert.equal(ua.ext.sustainability_class, "low-carbon");
      assert.equal(ub.ext.sustainability_class, "recycled");

      // A's admin hides it through the sandbox: hidden for A, still shown for B, and A's data is kept
      await registry.openSandbox(db, a);
      await registry.saveDefinition(db, a, { kind: "overlay", key: "a_hide_sustainability", name: "Hide sustainability (A)", body: { target_type: "a_part", add_attributes: [], hide: ["sustainability_class"], rename: {} } });
      assert.equal((await attrs(a, "a_part")).sustainability_class.hidden, false, "not live until published");
      const v = await registry.publish(db, a, { notes: "hide the new core field" });
      assert.equal(v, 2);
      assert.equal((await attrs(a, "a_part")).sustainability_class.hidden, true);
      assert.equal((await attrs(b, "b_part")).sustainability_class.hidden, false);
      assert.equal((await records.getRecord(db, a, rec.a.id)).ext.sustainability_class, "low-carbon", "hidden still holds the data");

      // and rollback gives it back
      assert.equal(await registry.rollback(db, a), 1);
      assert.equal((await attrs(a, "a_part")).sustainability_class.hidden, false);
      assert.equal(await registry.currentVersion(db, b), 1, "B was never touched");
    });
  });

  describe("PDM off for B", () => {
    test("B's PDM data is read-only, A's is unchanged", async () => {
      await registry.setLicence(db, a, "mod-pdm", true);
      await registry.setLicence(db, b, "mod-pdm", true);
      const pa = await records.createRecord(db, a, { type_key: "pdm_part", name: "A pdm", ext: { unit: "each", material: "steel" } });
      const pb = await records.createRecord(db, b, { type_key: "pdm_part", name: "B pdm", ext: { unit: "each", material: "pet" } });
      await registry.setLicence(db, b, "mod-pdm", false);

      const refused = (fn) => assert.rejects(fn, (e) => e.code === "MODULE_READ_ONLY");
      await refused(() => records.updateRecord(db, b, pb.id, { name: "renamed" }));
      await refused(() => records.changeState(db, b, pb.id, "in_review"));
      await refused(() => records.createRecord(db, b, { type_key: "pdm_part", name: "new", ext: { unit: "each" } }));
      assert.equal((await records.getRecord(db, b, pb.id)).ext.material, "pet", "still readable");
      // B's own core-type records and their lifecycle are not PDM data
      await records.updateRecord(db, b, rec.b.id, { name: "Bottle 1l" });
      // A is unchanged
      const ua = await records.updateRecord(db, a, pa.id, { name: "A pdm 2", ext: { material: "alu" } });
      assert.equal(ua.ext.material, "alu");
      assert.equal((await records.changeState(db, a, pa.id, "in_review")).state, "in_review");
    });
  });
});
