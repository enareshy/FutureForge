process.env.FILE_STORAGE_PROVIDER = "memory";

// Parity tests for the PLM foundation rows of docs/MES_PARITY_CHECKLIST.md that had none:
//   FR-001  classification with a "has expiration" rule      FR-002  revision rules configured and enforced
//   FR-008  project (work order) documents, versioned        FR-009  eBOM import and structure view
//   FR-011  BOM line add / edit / delete limited by role
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { migrate, openTestDatabase, queryOne, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { startAccessHarness } from "./access-harness.js";
import * as Definitions from "../services/classification/definitions.js";
import * as Hierarchy from "../services/classification/hierarchy.js";
import * as Characteristics from "../services/classification/characteristics.js";
import * as ValidationService from "../services/classification/validation-service.js";
import * as Assignments from "../services/classification/assignments.js";
import * as Rules from "../services/classification/rules.js";

describe("FR-001: classification carries a 'has expiration' rule for materials", () => {
  let db, tenantId, actor;
  before(() => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    tenantId = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id;
    const row = queryOne(db, "SELECT id, username FROM users WHERE username = 'admin'");
    actor = { id: row.id, username: row.username };
  });
  after(() => db?.close());

  test("a perishable class requires an expiry date, a non-perishable class does not, and a subclass inherits the rule", () => {
    const classification = Definitions.createClassification(db, tenantId, { code: "MATERIALS_FR001", name: "Materials" }, actor);
    const root = Hierarchy.createClass(db, tenantId, { classification_id: classification.id, code: "MATERIAL", name: "Material" }, actor);
    const perishable = Hierarchy.createClass(db, tenantId, { classification_id: classification.id, parent_class_id: root.id, code: "PERISHABLE", name: "Perishable material" }, actor);
    const adhesive = Hierarchy.createClass(db, tenantId, { classification_id: classification.id, parent_class_id: perishable.id, code: "ADHESIVE", name: "Adhesive" }, actor);
    const metal = Hierarchy.createClass(db, tenantId, { classification_id: classification.id, parent_class_id: root.id, code: "METAL", name: "Metal stock" }, actor);

    const hasExpiration = Characteristics.createCharacteristic(db, tenantId, { code: "HAS_EXPIRATION_FR001", name: "Has expiration", data_type: "BOOLEAN" }, actor);
    const expiry = Characteristics.createCharacteristic(db, tenantId, { code: "EXPIRY_DATE_FR001", name: "Expiry date", data_type: "DATE" }, actor);
    Characteristics.addClassCharacteristic(db, tenantId, root.id, { characteristic_id: hasExpiration.id, required: true }, actor);
    Characteristics.addClassCharacteristic(db, tenantId, root.id, { characteristic_id: expiry.id, required: false }, actor);
    // Perishable materials must carry the date; the rule is set on the class and passes to every subclass.
    Characteristics.addClassCharacteristic(db, tenantId, perishable.id, { characteristic_id: expiry.id, required: true }, actor);
    Rules.createRule(db, tenantId, { class_id: perishable.id, characteristic_id: expiry.id, rule_type: "REQUIRED", severity: "ERROR", message: "A perishable material needs an expiry date" }, actor);
    for (const c of [classification]) Definitions.setClassificationStatus(db, tenantId, c.id, "ACTIVE", actor);
    for (const k of [root, perishable, adhesive, metal]) Hierarchy.setClassStatus(db, tenantId, k.id, "ACTIVE", actor);

    const check = (klass, values) => ValidationService.validateClassValues(db, tenantId, klass.id, values);
    // Perishable: expiry date missing is refused, present is accepted.
    const missing = check(perishable, { [hasExpiration.code]: true });
    assert.equal(missing.valid, false);
    assert.ok(missing.errors.some((e) => e.code === "RULE_REQUIRED" && Number(e.characteristic_id) === Number(expiry.id)), "the refusal is the expiry date rule");
    assert.equal(check(perishable, { [hasExpiration.code]: true, [expiry.code]: "2027-06-30" }).valid, true);
    // A subclass inherits the requirement.
    assert.equal(check(adhesive, { [hasExpiration.code]: true }).valid, false, "inherited from the perishable class");
    assert.equal(check(adhesive, { [hasExpiration.code]: true, [expiry.code]: "2027-06-30" }).valid, true);
    // Non-perishable: the flag is false and no date is needed.
    assert.equal(check(metal, { [hasExpiration.code]: false }).valid, true);
    // A date that is not a date is refused.
    assert.equal(check(perishable, { [hasExpiration.code]: true, [expiry.code]: "next spring" }).valid, false);

    // Assigned to a real item, the value is stored and read back.
    const assigned = Assignments.assignClass(db, tenantId, { object_type: "part", object_id: "ADH-FR001", class_id: adhesive.id, values: { [hasExpiration.code]: true, [expiry.code]: "2027-06-30" } }, actor);
    assert.equal(assigned.created, true);
    const refused = (() => {
      try {
        Assignments.assignClass(db, tenantId, { object_type: "part", object_id: "ADH-FR001-B", class_id: adhesive.id, values: { [hasExpiration.code]: true } }, actor);
      } catch (error) {
        return error;
      }
      return null;
    })();
    assert.ok(refused, "an item of a perishable class cannot be classified without its expiry date");
    assert.equal(refused.status, 422);
  });
});

describe("FR-002 and FR-008: revision rules and work order documents", () => {
  let h;
  const api = (who, method, path, body) => h.api(who, method, `/api/v1${path}`, body);
  before(async () => {
    h = await startAccessHarness({
      prefix: "frfound",
      grants: {
        "iam.pdm.items": "all",
        "iam.pdm.revisions": "all",
        "iam.pdm.revision-rules": "all",
        "iam.mes-core.overview": ["read"],
        "iam.mes-core.factory": "all",
        "iam.mes-core.resources": "all",
        "iam.mes-core.plans": "all",
        "iam.mes-core.work-orders": "all",
      },
    });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
  });
  after(() => h?.close());

  test("FR-002: a revision rule is configured, a revision created, and the rule decides which revision is selected", async () => {
    const created = await api("designer", "POST", "/pdm/items", { item_number: "FR002-PART", name: "Part", item_type: "PART" });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const rev = (n) => api("designer", "POST", "/pdm/items/FR002-PART/revisions", { revision_number: n });
    const a = await rev("A1");
    const b = await rev("B1");
    const c = await rev("C1");
    assert.deepEqual([a.status, b.status, c.status], [201, 201, 201]);
    // A revision number is unique for the item.
    assert.equal((await rev("A1")).status, 409);
    // Release A and B; C stays in work.
    for (const status of ["IN_WORK", "IN_REVIEW", "RELEASED"]) {
      for (const r of [a, b]) assert.equal((await api("designer", "POST", `/pdm/revisions/${r.body.revision_ref}/status`, { status })).status, 200, `${r.body.revision_number} to ${status}`);
    }
    assert.equal((await api("designer", "POST", `/pdm/revisions/${c.body.revision_ref}/status`, { status: "RELEASED" })).status, 409, "a revision cannot skip the review");
    assert.equal((await api("designer", "POST", `/pdm/revisions/${c.body.revision_ref}/status`, { status: "IN_WORK" })).status, 200);

    const configure = async (code, rule_type, config = {}) => {
      const res = await api("platform", "POST", "/pdm/revision-rules", { code, name: code, rule_type, config });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      return res.body;
    };
    await configure("FR002-RELEASED", "LATEST_RELEASED");
    await configure("FR002-WORKING", "LATEST_WORKING");
    await configure("FR002-SPECIFIC", "SPECIFIC_REVISION", { revision_number: "A1" });
    const selected = async (rule_code) => (await api("platform", "POST", "/pdm/revision-rules/resolve", { item_ref: "FR002-PART", rule_code })).body.revision?.revision_number;
    assert.equal(await selected("FR002-RELEASED"), "B1", "latest released, not the one still in work");
    assert.equal(await selected("FR002-WORKING"), "C1", "latest in work");
    assert.equal(await selected("FR002-SPECIFIC"), "A1", "the configured revision");
    // A rule code is unique; an unknown rule type is refused.
    assert.equal((await api("platform", "POST", "/pdm/revision-rules", { code: "FR002-RELEASED", name: "dup", rule_type: "LATEST_RELEASED" })).status, 409);
    assert.equal((await api("platform", "POST", "/pdm/revision-rules", { code: "FR002-BAD", name: "bad", rule_type: "WHATEVER" })).status, 400);
    // A released revision is no longer editable: it is controlled.
    const edit = await api("designer", "PUT", `/pdm/revisions/${a.body.revision_ref}`, { description: "changed after release" });
    assert.ok([400, 409, 422].includes(edit.status), `released revision edit refused, got ${edit.status}`);
    // Changing the rule changes the answer: publish a new version of the specific rule to pick B.
    const publish = await api("platform", "POST", "/pdm/revision-rules/FR002-SPECIFIC/versions", { config: { revision_number: "B1" }, change_note: "use B" });
    assert.ok([200, 201].includes(publish.status), JSON.stringify(publish.body));
    assert.equal(await selected("FR002-SPECIFIC"), "B1");
  });

  test("FR-008: a drawing is attached to a work order from PDM, shows its revision, and follows the next revision", async () => {
    const itemRow = (n, type) => Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, ?, 'RELEASED')", [h.tenant, h.DESIGN, n, n, type]).lastInsertId);
    const part = itemRow("FR008-PART", "PART");
    const drawingId = itemRow("FR008-DWG", "DOCUMENT");
    const revision = (n, seq, status) => run(h.db, "INSERT INTO pdm_item_revisions (revision_ref, tenant_id, item_id, revision_number, revision_sequence, status) VALUES (?, ?, ?, ?, ?, ?)", [`FR008-${n}`, h.tenant, drawingId, n, seq, status]);
    revision("A", 1, "RELEASED");
    void part;
    const mes = (who, method, path, body) => h.api(who, method, `/api/v1/mes-core${path}`, body);
    const site = (await mes("englead", "POST", "/factory/nodes", { node_type: "SITE", code: "F8-SITE", name: "Site" })).body;
    const area = (await mes("englead", "POST", "/factory/nodes", { node_type: "AREA", code: "F8-HALL", name: "Hall", parent_id: site.id, organization_id: h.DESIGN })).body;
    const cell = (await mes("designer", "POST", "/factory/nodes", { node_type: "CELL", code: "F8-C1", name: "Cell", parent_id: area.id })).body;
    const plan = (await mes("designer", "POST", "/process-plans", { code: "PP-F8", name: "Part", item: "FR008-PART" })).body;
    await mes("designer", "POST", `/process-plans/${plan.id}/operations`, { name: "Make", node_id: cell.id, run_minutes_per_unit: 1 });
    await mes("designer", "POST", `/process-plans/${plan.id}/operations/OP10/resources`, { resource_type: "OPERATOR" });
    assert.equal((await mes("designer", "POST", `/process-plans/${plan.id}/release`)).status, 200);
    const wo = (await mes("designer", "POST", "/work-orders", { plan: "PP-F8", quantity: 1 })).body;

    const attached = await mes("designer", "POST", `/work-orders/${wo.number}/documents`, { document: "FR008-DWG", kind: "DRAWING" });
    assert.equal(attached.status, 201, JSON.stringify(attached.body));
    const first = (await mes("designer", "GET", `/work-orders/${wo.number}/documents`)).body.items[0];
    assert.equal(first.released_revision, "A");

    // The drawing is revised in PDM: the work order's link is the same document, now showing the new released revision.
    revision("B", 2, "RELEASED");
    const second = (await mes("designer", "GET", `/work-orders/${wo.number}/documents`)).body.items;
    assert.equal(second.length, 1, "linked, not copied");
    assert.equal(second[0].released_revision, "B");
    assert.equal(second[0].item_number, "FR008-DWG");
    // A revision still in work is shown as the latest but is not the released one.
    revision("C", 3, "IN_WORK");
    const third = (await mes("designer", "GET", `/work-orders/${wo.number}/documents`)).body.items[0];
    assert.equal(third.released_revision, "B");
    assert.equal(third.latest_revision, "C");
  });
});

describe("FR-009 and FR-011: eBOM import, structure view and line controls", () => {
  let h;
  before(async () => {
    h = await startAccessHarness({
      prefix: "frbom",
      grants: {
        "iam.bom.boms": "all",
        "iam.bom.revisions": "all",
        "iam.bom.lines": ["read", "create", "update"], // the editor role cannot delete a line
        "iam.bom.structure": ["read"],
        "iam.bom.whereused": ["read"],
      },
      supervisorGrants: { "iam.bom.lines": ["delete"] }, // the engineering lead is also a supervisor
    });
  });
  after(() => h?.close());

  test("FR-009: an eBOM is imported with its lines and shown in the structure view", async () => {
    const part = (number, name) => ({ "part.number": number, "part.name": name, "part.category": "mechanical", "part.status": "draft" });
    const payload = JSON.stringify({
      bom_number: "FR009-EBOM",
      name: "Imported eBOM",
      bom_type: "EBOM",
      revision_number: "A1",
      lines: [
        { child_ref: "FR009-SHAFT", child_name: "Shaft", child_attributes: part("FR009-SHAFT", "Shaft"), quantity: 1, uom: "EA", find_number: "10" },
        { child_ref: "FR009-BOLT", child_name: "Bolt", child_attributes: part("FR009-BOLT", "Bolt"), quantity: 8, uom: "EA", find_number: "20" },
        { child_ref: "FR009-SEAL", child_name: "Seal", child_attributes: part("FR009-SEAL", "Seal"), quantity: 2, uom: "EA", find_number: "30" },
      ],
    });
    const definition = await h.api("platform", "POST", "/api/v1/standards-exchange/definitions", { code: "FR009_BOM_IMPORT", name: "eBOM import", format_code: "BOM_EXCHANGE", direction: "IMPORT", target_object_type: "bom" });
    assert.equal(definition.status, 201, JSON.stringify(definition.body));
    const preview = await h.api("platform", "POST", "/api/v1/standards-exchange/import/preview", { definition_code: "FR009_BOM_IMPORT", payload });
    assert.equal(preview.status, 201, JSON.stringify(preview.body));
    assert.equal(preview.body.status, "PREVIEW");
    assert.equal((await h.api("platform", "GET", "/api/v1/bom/boms/FR009-EBOM")).status, 404, "a preview writes nothing");

    const imported = await h.api("platform", "POST", "/api/v1/standards-exchange/import", { definition_code: "FR009_BOM_IMPORT", payload });
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    assert.equal(imported.body.status, "COMPLETED", JSON.stringify(imported.body));

    const bom = (await h.api("platform", "GET", "/api/v1/bom/boms/FR009-EBOM")).body;
    assert.equal(bom.bom_type, "EBOM");
    const revisions = (await h.api("platform", "GET", `/api/v1/bom/boms/${bom.id}/revisions`)).body.items;
    assert.equal(revisions.length, 1);
    const lines = (await h.api("platform", "GET", `/api/v1/bom/revisions/${revisions[0].id}/lines`)).body;
    assert.equal(lines.total, 3);
    assert.deepEqual(lines.items.map((l) => [l.find_number, Number(l.quantity)]).sort(), [["10", 1], ["20", 8], ["30", 2]]);
    const tree = await h.api("platform", "GET", `/api/v1/bom/revisions/${revisions[0].id}/tree`);
    assert.equal(tree.status, 200);
    assert.equal(tree.body.line_count, 3, "the structure view shows the imported lines");
    // Where-used works for an imported child.
    const whereUsed = await h.api("platform", "GET", "/api/v1/bom/where-used/FR009-BOLT");
    assert.equal(whereUsed.status, 200);
    // Lines refer to the child by part code, like the line form and the MES material checks do, not by an internal number.
    assert.deepEqual(lines.items.map((l) => l.child_object_id).sort(), ["FR009-BOLT", "FR009-SEAL", "FR009-SHAFT"]);
    assert.ok(JSON.stringify(whereUsed.body).includes("FR009-EBOM"), "where-used by part number finds the imported eBOM");
  });

  test("FR-011: lines are added and edited by the editor role; deleting is limited to the supervisor role", async () => {
    const bom = (await h.api("designer", "POST", "/api/v1/bom/boms", { bom_number: "FR011-BOM", name: "Lines", bom_type: "EBOM" })).body;
    const rev = (await h.api("designer", "POST", `/api/v1/bom/boms/${bom.id}/revisions`, { revision_number: "A1" })).body;
    const added = await h.api("designer", "POST", `/api/v1/bom/revisions/${rev.id}/lines`, { child_object_id: "FR011-CHILD", quantity: 2, uom: "EA", find_number: "10", usage: "DESIGN" });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const edited = await h.api("designer", "PUT", `/api/v1/bom/lines/${added.body.id}`, { quantity: 5 });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(Number(edited.body.quantity), 5);
    assert.equal((await h.api("designer", "POST", `/api/v1/bom/revisions/${rev.id}/lines`, { child_object_id: "FR011-BAD", quantity: -1, uom: "EA" })).status, 400);

    // The editor cannot delete; the line stays.
    assert.equal((await h.api("designer", "DELETE", `/api/v1/bom/lines/${added.body.id}`)).status, 403);
    assert.equal((await h.api("designer", "GET", `/api/v1/bom/lines/${added.body.id}`)).status, 200);
    // A user with no role at all can do none of it.
    assert.equal((await h.api("nobody", "DELETE", `/api/v1/bom/lines/${added.body.id}`)).status, 403);
    // The supervisor (engineering lead, who reaches the design department) can.
    assert.equal((await h.api("englead", "DELETE", `/api/v1/bom/lines/${added.body.id}`)).status, 200);
    assert.equal((await h.api("designer", "GET", `/api/v1/bom/lines/${added.body.id}`)).status, 404);
  });
});
