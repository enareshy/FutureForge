// Data model phase 1, step 5: the meta-model registry (docs/REGISTRY.md).
//   1. Customer A and B definitions load as data;
//   2. a customer cannot delete or alter a core definition;
//   3. publish creates version n+1 and rollback restores version n exactly;
//   4. no core code path compares against a customer status name.
// REQUIRES the dedicated PostgreSQL test instance (openTestDatabase refuses anything else).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate, openTestDatabase, queryOne, queryAll, run } from "../db.js";
import { queryAllAsync, queryOneAsync, runAsync, execAsync } from "../db-async.js";
import * as registry from "../services/registry/index.ts";

const EXAMPLES = new URL("../services/registry/examples/", import.meta.url);
const bundle = (name) => JSON.parse(readFileSync(new URL(name, EXAMPLES), "utf8"));
const refusal = (fn, code) => assert.rejects(fn, (e) => (code ? e.code === code : true));

function newTenant(db, code) {
  run(db, "INSERT INTO organizations (code, name, kind, status) VALUES (?, ?, 'tenant', 'active')", [code, code]);
  return queryOne(db, "SELECT id FROM organizations WHERE code = ?", [code]).id;
}

describe("meta-model registry", () => {
  let db;
  let a;
  let b;

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    a = newTenant(db, "reg-a");
    b = newTenant(db, "reg-b");
  });

  after(async () => {
    await db.close();
  });

  describe("core definitions ship with the schema", () => {
    test("namespaces, status categories and the six extension points", async () => {
      const ns = await queryAllAsync(db, "SELECT key, kind FROM registry_namespaces ORDER BY key");
      assert.deepEqual(ns.filter((n) => n.kind !== "customer").map((n) => n.key), ["core", "mod-pdm", "tpl-discrete"]);
      const cats = await queryAllAsync(db, "SELECT name FROM registry_status_categories ORDER BY sequence");
      assert.deepEqual(cats.map((c) => c.name), ["In work", "In review", "Released", "Superseded", "Obsolete"]);
      const points = await registry.extensionPoints(db);
      assert.deepEqual(points.map((p) => p.key).sort(), [...registry.EXTENSION_POINTS].sort());
      assert.ok(points.every((p) => p.contract_version === 1));
      assert.deepEqual(points.filter((p) => p.can_refuse).map((p) => p.key).sort(), ["before_create", "before_save", "before_status_change"]);
    });

    test("every kind has a core definition and types inherit", async () => {
      const kinds = await queryAllAsync(db, "SELECT DISTINCT kind FROM registry_definitions WHERE namespace_key = 'core' ORDER BY kind");
      assert.deepEqual(kinds.map((k) => k.kind), ["attribute", "extension_point", "lifecycle", "numbering", "relationship_type", "type", "value_list", "view"]);
      const part = await registry.effectiveType(db, a, "part");
      assert.deepEqual(part.ancestors, ["item", "record"]);
      assert.deepEqual(part.attributes.map((x) => [x.key, x.required]), [["description", false], ["item_type", false], ["classification_code", false], ["unit", true]]);
      assert.equal(part.lifecycle, "basic");
      const drawing = await registry.effectiveType(db, a, "drawing");
      assert.deepEqual(drawing.ancestors, ["document", "record"]);
      assert.deepEqual(drawing.attributes.map((x) => x.key), ["description", "classification_code", "drawing_sheet"]);
    });
  });

  describe("1. Customer A and B definitions load as data", () => {
    let versionA;
    let versionB;
    before(async () => {
      versionA = await registry.loadBundle(db, a, bundle("customer-a.json"), { by: "test" });
      versionB = await registry.loadBundle(db, b, bundle("customer-b.json"), { by: "test" });
    });

    test("each customer has its own namespace and version 1", async () => {
      assert.equal(versionA, 1);
      assert.equal(versionB, 1);
      const ns = await queryAllAsync(db, "SELECT key, tenant_id FROM registry_namespaces WHERE kind = 'customer' ORDER BY key");
      assert.deepEqual(ns.map((n) => [n.key, n.tenant_id]), [["customer-a", a], ["customer-b", b]]);
    });

    test("A and B keep different lifecycles that map to the same five categories", async () => {
      assert.equal(await registry.stateCategory(db, a, "a_part_flow", "cleared_for_use"), "released");
      assert.equal(await registry.stateCategory(db, b, "b_item_flow", "in_service"), "released");
      assert.equal(await registry.isReleased(db, a, "a_part_flow", "peer_checked"), false);
      assert.equal(await registry.isReleased(db, b, "b_item_flow", "in_service"), true);
      for (const [t, lc, keys] of [[a, "a_part_flow", ["sketched", "peer_checked", "cleared_for_use", "replaced_by_newer", "scrapped_a"]], [b, "b_item_flow", ["work_in_progress", "on_qa_hold", "in_service", "phased_out", "retired_b"]]]) {
        assert.deepEqual(await Promise.all(keys.map((k) => registry.stateCategory(db, t, lc, k))), ["in_work", "in_review", "released", "superseded", "obsolete"]);
      }
    });

    test("a customer sees its own definitions and not the other's", async () => {
      assert.ok(await registry.getDefinition(db, a, "lifecycle", "a_part_flow"));
      assert.equal(await registry.getDefinition(db, b, "lifecycle", "a_part_flow"), undefined);
      assert.equal(await registry.getDefinition(db, a, "lifecycle", "b_item_flow"), undefined);
      await assert.rejects(() => registry.stateCategory(db, b, "a_part_flow", "sketched"), (e) => e.code === "UNKNOWN_LIFECYCLE");
    });

    test("inheritance, overlays and extensions resolve", async () => {
      const aPart = await registry.effectiveType(db, a, "a_part");
      assert.deepEqual(aPart.ancestors, ["part", "item", "record"]);
      assert.equal(aPart.lifecycle, "a_part_flow");
      assert.equal(aPart.attributes.find((x) => x.key === "description").label, "Remarks");
      assert.equal(aPart.attributes.find((x) => x.key === "a_material_grade").required, true);
      const bPart = await registry.effectiveType(db, b, "b_part");
      assert.equal(bPart.numbering, "b_part_no");
      assert.equal(bPart.attributes.find((x) => x.key === "description").hidden, true);
      assert.equal(bPart.attributes.some((x) => x.key === "a_material_grade"), false);
      // the core type itself is not changed for anyone else
      const corePart = await registry.effectiveType(db, b, "part");
      assert.equal(corePart.attributes.find((x) => x.key === "description").hidden, true, "B's overlay applies to B");
      const forA = await registry.effectiveType(db, a, "part");
      assert.equal(forA.attributes.find((x) => x.key === "description").hidden, false, "and not to A");
    });

    test("a customer can build on a module only while it is licensed", async () => {
      assert.ok(await registry.isModuleLicensed(db, a, "mod-pdm"));
      assert.equal(await registry.isModuleLicensed(db, b, "mod-pdm"), false);
      await registry.openSandbox(db, b);
      await registry.saveDefinition(db, b, { kind: "type", key: "b_drawing", parent_key: "drawing", name: "Drawing (B)", body: {} });
      await refusal(() => registry.publish(db, b), "INVALID_DRAFT");
      const problems = await registry.validateSandbox(db, b);
      assert.match(problems[0].message, /not licensed/);
      await registry.discardSandbox(db, b);
      assert.equal(await registry.getDefinition(db, b, "type", "b_drawing"), undefined);
    });

    test("the data is rows, not code: nothing about A or B is in the migration", () => {
      const sql = readFileSync(new URL("../migrations/0016_registry.sql", import.meta.url), "utf8");
      assert.doesNotMatch(sql, /customer-a|customer-b|a_part_flow|b_item_flow/);
    });
  });

  describe("2. a customer cannot delete or alter a core definition", () => {
    test("through the service", async () => {
      await registry.openSandbox(db, a);
      await refusal(() => registry.saveDefinition(db, a, { kind: "lifecycle", key: "basic", name: "Mine", body: { initial: "x", states: [] } }), "CORE_DEFINITION_PROTECTED");
      await refusal(() => registry.saveDefinition(db, a, { kind: "type", key: "part", name: "Mine", body: {} }), "CORE_DEFINITION_PROTECTED");
      await refusal(() => registry.saveDefinition(db, a, { kind: "type", key: "drawing", name: "Mine", body: {} }), "CORE_DEFINITION_PROTECTED");
      await refusal(() => registry.removeDefinition(db, a, "type", "part"), "CORE_DEFINITION_PROTECTED");
      await refusal(() => registry.removeDefinition(db, a, "extension_point", "before_save"), "CORE_DEFINITION_PROTECTED");
      await registry.discardSandbox(db, a);
    });

    test("an extension point cannot be defined by a customer", async () => {
      await registry.openSandbox(db, a);
      await registry.saveDefinition(db, a, { kind: "extension_point", key: "a_hook", name: "Hook", body: { phase: "before", event: "save", contract_version: 1 } });
      await refusal(() => registry.publish(db, a), "INVALID_DRAFT");
      await registry.discardSandbox(db, a);
    });

    test("and the database refuses it too, whatever code asks", async () => {
      const core = (sql) => execAsync(db, sql);
      await assert.rejects(() => core("UPDATE registry_definitions SET name = 'x' WHERE namespace_key = 'core' AND key = 'part'"), /cannot be altered from a customer namespace/);
      await assert.rejects(() => core("DELETE FROM registry_definitions WHERE namespace_key = 'core' AND key = 'part'"), /cannot be deleted from a customer namespace/);
      await assert.rejects(() => core("UPDATE registry_definitions SET body = '{}' WHERE namespace_key = 'mod-pdm'"), /cannot be altered/);
      await assert.rejects(() => core("DELETE FROM registry_definitions WHERE namespace_key = 'tpl-discrete'"), /cannot be deleted/);
      await assert.rejects(() => core("INSERT INTO registry_definitions (namespace_key, kind, key, name) VALUES ('core', 'type', 'sneaky', 'Sneaky')"), /cannot be altered/);
      // shadowing a core key from a customer namespace is an alteration
      await assert.rejects(
        () => runAsync(db, "INSERT INTO registry_definitions (tenant_id, namespace_key, kind, key, name, stage) VALUES ($1, 'customer-a', 'type', 'part', 'Shadow', 'draft')", [a]),
        /already belongs to a core, module or template definition/
      );
      // a customer namespace cannot carry another customer's tenant
      await assert.rejects(
        () => runAsync(db, "INSERT INTO registry_definitions (tenant_id, namespace_key, kind, key, name) VALUES ($1, 'customer-a', 'type', 'stolen', 'S')", [b]),
        /must carry its namespace tenant/
      );
      const still = await queryOneAsync(db, "SELECT name FROM registry_definitions WHERE namespace_key = 'core' AND key = 'part' AND kind = 'type'");
      assert.equal(still.name, "Part");
    });

    test("keys never change, even for a customer's own definition", async () => {
      await assert.rejects(() => execAsync(db, "UPDATE registry_definitions SET key = 'a_part_renamed' WHERE key = 'a_part' AND stage = 'live'"), /keys, kinds and namespaces never change/);
      // the name (a label) may change
      await registry.openSandbox(db, a);
      await registry.saveDefinition(db, a, { kind: "type", key: "a_part", parent_key: "part", name: "Renamed part (A)", body: { attributes: [{ key: "a_material_grade", required: true }], lifecycle: "a_part_flow" } });
      await registry.discardSandbox(db, a);
    });

    test("a published version cannot be edited or deleted", async () => {
      await assert.rejects(() => execAsync(db, "UPDATE registry_versions SET notes = 'x'"), /immutable/);
      await assert.rejects(() => execAsync(db, "DELETE FROM registry_versions"), /immutable/);
    });
  });

  describe("3. publish creates version n+1; rollback restores version n exactly", () => {
    test("sandbox changes are invisible until publish; publish is n+1; rollback is exact", async () => {
      const t = newTenant(db, "reg-c");
      const v1 = await registry.loadBundle(db, t, bundle("customer-b.json").namespace.key === "customer-b" ? { ...bundle("customer-b.json"), namespace: { key: "customer-c", name: "Customer C" } } : null, { by: "test" });
      assert.equal(v1, 1);
      const live1 = await registry.exportLive(db, t);

      // sandbox: edit, add, remove
      await registry.openSandbox(db, t);
      await registry.saveDefinition(db, t, { kind: "value_list", key: "b_cost_centres", name: "Cost centres v2", body: { values: [{ key: "cc300", label: "CC 300", sequence: 1 }] } });
      await registry.saveDefinition(db, t, { kind: "numbering", key: "c_extra", name: "Extra", body: { pattern: "X{seq:4}" } });
      await registry.removeDefinition(db, t, "overlay", "b_part_tuning");
      assert.deepEqual(await registry.exportLive(db, t), live1, "nothing live changed while the sandbox was open");
      assert.equal(await registry.currentVersion(db, t), 1);

      const v2 = await registry.publish(db, t, { by: "test", notes: "second" });
      assert.equal(v2, 2);
      assert.equal(await registry.currentVersion(db, t), 2);
      const live2 = await registry.exportLive(db, t);
      assert.notDeepEqual(live2, live1);
      assert.equal(live2.find((d) => d.key === "b_cost_centres").name, "Cost centres v2");
      assert.ok(live2.some((d) => d.key === "c_extra"));
      assert.ok(!live2.some((d) => d.key === "b_part_tuning"));
      const stored = await queryAllAsync(db, "SELECT version, based_on FROM registry_versions WHERE tenant_id = $1 ORDER BY version", [t]);
      assert.deepEqual(stored.map((r) => [Number(r.version), Number(r.based_on)]), [[1, 0], [2, 1]]);
      const snap2 = JSON.parse((await queryOneAsync(db, "SELECT snapshot FROM registry_versions WHERE tenant_id = $1 AND version = 2", [t])).snapshot);
      assert.deepEqual(snap2, live2, "a version stores exactly what went live");

      const restored = await registry.rollback(db, t);
      assert.equal(restored, 1);
      assert.equal(await registry.currentVersion(db, t), 1);
      assert.deepEqual(await registry.exportLive(db, t), live1, "version 1 is back exactly");

      // history is kept; the next publish is 3, never a reused number
      await registry.openSandbox(db, t);
      await registry.saveDefinition(db, t, { kind: "numbering", key: "c_extra", name: "Extra again", body: { pattern: "Y{seq:4}" } });
      assert.equal(await registry.publish(db, t), 3);
      assert.equal((await queryAllAsync(db, "SELECT 1 FROM registry_versions WHERE tenant_id = $1", [t])).length, 3);
      // rolling back version 3 returns to the version it replaced, which was 1
      assert.equal(await registry.rollback(db, t), 1);
      assert.deepEqual(await registry.exportLive(db, t), live1);
    });

    test("publish refuses an invalid sandbox and leaves the live set alone", async () => {
      const before = await registry.exportLive(db, a);
      const version = await registry.currentVersion(db, a);
      await registry.openSandbox(db, a);
      await registry.saveDefinition(db, a, { kind: "lifecycle", key: "a_bad", name: "Bad", body: { initial: "x", states: [{ key: "x", name: "X", category: "finished" }] } });
      await registry.saveDefinition(db, a, { kind: "type", key: "a_loop", parent_key: "a_loop", name: "Loop", body: {} });
      await registry.saveDefinition(db, a, { kind: "type", key: "a_orphan", parent_key: "nope", name: "Orphan", body: {} });
      await refusal(() => registry.publish(db, a), "INVALID_DRAFT");
      const messages = (await registry.validateSandbox(db, a)).map((p) => p.message).join("\n");
      assert.match(messages, /needs a status category/);
      assert.match(messages, /inheritance cycle/);
      assert.match(messages, /parent type "nope" is not defined/);
      assert.deepEqual(await registry.exportLive(db, a), before);
      assert.equal(await registry.currentVersion(db, a), version);
      await registry.discardSandbox(db, a);
    });

    test("rollback needs a published version and no open sandbox; a sandbox needs to be open to edit", async () => {
      const t = newTenant(db, "reg-d");
      await registry.ensureCustomerNamespace(db, t, "customer-d", "Customer D");
      await refusal(() => registry.rollback(db, t), "NOTHING_TO_ROLL_BACK");
      await refusal(() => registry.saveDefinition(db, t, { kind: "numbering", key: "d_n", name: "N", body: { pattern: "{seq:3}" } }), "NO_SANDBOX");
      await refusal(() => registry.publish(db, t), "NO_SANDBOX");
      await registry.openSandbox(db, t);
      await registry.saveDefinition(db, t, { kind: "numbering", key: "d_n", name: "N", body: { pattern: "N{seq:3}" } });
      assert.equal(await registry.publish(db, t), 1);
      await registry.openSandbox(db, t);
      await refusal(() => registry.rollback(db, t), "SANDBOX_OPEN");
      await registry.discardSandbox(db, t);
      assert.equal(await registry.rollback(db, t), 0, "rolling back version 1 leaves nothing published");
      assert.deepEqual(await registry.exportLive(db, t), []);
    });

    test("one customer's publish never touches another's", async () => {
      const aBefore = await registry.exportLive(db, a);
      const bBefore = await registry.exportLive(db, b);
      await registry.openSandbox(db, b);
      await registry.saveDefinition(db, b, { kind: "numbering", key: "b_more", name: "More", body: { pattern: "M{seq:3}" } });
      await registry.publish(db, b);
      assert.deepEqual(await registry.exportLive(db, a), aBefore);
      assert.equal((await registry.exportLive(db, b)).length, bBefore.length + 1);
    });
  });

  describe("4. no core code path compares against a customer status name", () => {
    const ROOT = fileURLToPath(new URL("../", import.meta.url));
    const walk = (dir) =>
      readdirSync(dir).flatMap((f) => {
        const p = join(dir, f);
        if (statSync(p).isDirectory()) return f === "tests" || f === "node_modules" || f === "examples" ? [] : walk(p);
        return /\.(js|ts|mjs)$/.test(f) ? [p] : [];
      });

    test("the customers' status names and keys do not appear as literals in any server source file", () => {
      const names = new Set();
      for (const file of ["customer-a.json", "customer-b.json"]) {
        const lc = bundle(file).definitions.find((d) => d.kind === "lifecycle");
        for (const s of lc.body.states) {
          names.add(s.name);
          names.add(s.key);
        }
      }
      const hits = [];
      for (const file of walk(ROOT)) {
        const text = readFileSync(file, "utf8");
        for (const n of names) {
          if (new RegExp(`["'\`]${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["'\`]`).test(text)) hits.push(`${relative(ROOT, file).split(sep).join("/")}: "${n}"`);
        }
      }
      assert.deepEqual(hits, []);
      assert.ok(names.size >= 10);
    });

    test("the registry reads the five categories only, never a name", async () => {
      const source = readFileSync(new URL("../services/registry/index.ts", import.meta.url), "utf8");
      assert.match(source, /state\.category/);
      assert.doesNotMatch(source, /\.name\s*===|\.key\s*===\s*["']/);
      // renaming a customer state label changes nothing core logic decides
      const t = newTenant(db, "reg-e");
      await registry.ensureCustomerNamespace(db, t, "customer-e", "Customer E");
      const lifecycle = (label) => ({ kind: "lifecycle", key: "e_flow", name: "E", body: { initial: "s1", states: [{ key: "s1", name: label, category: "in_work" }, { key: "s2", name: "Two", category: "released" }], transitions: [{ from: "s1", to: "s2" }] } });
      await registry.openSandbox(db, t);
      await registry.saveDefinition(db, t, lifecycle("Alpha"));
      await registry.publish(db, t);
      assert.equal(await registry.isReleased(db, t, "e_flow", "s2"), true);
      await registry.openSandbox(db, t);
      await registry.saveDefinition(db, t, lifecycle("Totally different"));
      await registry.publish(db, t);
      assert.equal(await registry.isReleased(db, t, "e_flow", "s2"), true);
      assert.equal(await registry.stateCategory(db, t, "e_flow", "s1"), "in_work");
    });
  });
});
