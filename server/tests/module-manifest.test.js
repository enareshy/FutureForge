import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { defineModule } from "../modules/define.js";
import { loadModules, checkModuleSet } from "../modules/index.js";
import { FEATURE_CODES } from "../services/deployment/constants.js";
import { listObjectTypes, searchTypeInfo } from "../services/access-control/registry.js";
import { AI_SYNC_EVENT_TYPES } from "../services/ai-sync/event-types.js";

const good = { code: "demo", name: "Demo", resourcePrefix: "iam.demo", permissionResources: ["iam.demo", "iam.demo.items"] };

describe("defineModule", () => {
  test("accepts a minimal manifest and fills empty lists", () => {
    const m = defineModule(good);
    assert.deepEqual(m.searchTypes, []);
    assert.ok(Object.isFrozen(m));
  });
  test("rejects a bad code, a missing prefix and a resource outside the prefix", () => {
    assert.throws(() => defineModule({ ...good, code: "Demo" }), /lower_snake_case/);
    assert.throws(() => defineModule({ ...good, resourcePrefix: "" }), /resourcePrefix/);
    assert.throws(() => defineModule({ ...good, permissionResources: ["iam.other.items"] }), /outside iam\.demo/);
  });
  test("rejects duplicates and non-lists", () => {
    assert.throws(() => defineModule({ ...good, eventTypes: ["A", "A"] }), /duplicates/);
    assert.throws(() => defineModule({ ...good, searchTypes: "x" }), /must be a list/);
    assert.throws(() => defineModule({ ...good, navigation: [{ to: "/x" }] }), /navigation\[0\]/);
  });
});

describe("shipped manifests agree with the platform", () => {
  const modules = loadModules();
  test("every module is a deployment feature and the set is consistent", () => {
    for (const m of modules) assert.ok(FEATURE_CODES.includes(m.code), `${m.code} is not in the feature catalog`);
    assert.deepEqual(checkModuleSet(modules), []);
  });
  test("access object types are registered and use the module's resources", () => {
    const registered = new Map(listObjectTypes().map((t) => [t.type, t]));
    for (const m of modules) {
      for (const type of m.accessObjectTypes) {
        const info = registered.get(type);
        assert.ok(info, `${m.code}: access type ${type} is not registered`);
        assert.ok(m.permissionResources.includes(info.resource), `${m.code}: ${type} uses ${info.resource}, not in the manifest`);
      }
    }
  });
  test("every record type registered for a module's resources is claimed by that module", () => {
    const claimed = new Set(modules.flatMap((m) => m.accessObjectTypes));
    for (const t of listObjectTypes()) {
      const m = modules.find((x) => t.resource === x.resourcePrefix || t.resource.startsWith(`${x.resourcePrefix}.`));
      if (m) assert.ok(claimed.has(t.type), `${t.type} (${t.resource}) belongs to ${m.code} but is not in its manifest`);
    }
  });
  test("search types that the access layer knows are claimed once and by an existing module", () => {
    for (const m of modules) for (const s of m.searchTypes) assert.ok(typeof s === "string" && s);
    const claimed = modules.flatMap((m) => m.searchTypes);
    for (const s of ["pdm_item", "bom", "bom_line", "pdm_revision"]) {
      assert.ok(searchTypeInfo(s), `${s} should be known to access control`);
      assert.ok(claimed.includes(s), `${s} is not in any manifest`);
    }
  });
  test("AI sync types are real sync events and each belongs to one module", () => {
    const all = modules.flatMap((m) => m.aiSyncTypes);
    for (const t of all) assert.ok(AI_SYNC_EVENT_TYPES.includes(t), `${t} is not an AI sync event`);
    const covered = AI_SYNC_EVENT_TYPES.filter((t) => /^(Pdm|Bom|Change|Mes)/.test(t));
    assert.deepEqual([...new Set(all)].sort(), [...covered].sort());
  });
});
