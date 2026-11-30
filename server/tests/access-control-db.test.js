process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { migrate, openTestDatabase, queryOne, queryAll, run } from "../db.js";
import { seedDatabase } from "../seed.js";
import { ensureNumberingFoundation } from "../services/numbering.js";
import { ensureVersioningFoundation } from "../services/versioning.js";
import { ensurePdmFoundation, Configuration as PdmConfiguration, Items, Revisions } from "../services/pdm/index.js";
import * as users from "../services/users.js";
import * as roles from "../services/roles.js";
import * as groups from "../services/groups.js";
import { runWithRequestContext, setRequestValue } from "../request-context.js";
import { createUserGrant, deleteUserGrant, createShare, deleteShare, listShares, explain } from "../services/access-control/admin.js";

// End-to-end behaviour of the access layer on the PDM item, with real users, roles, groups, departments and shares.
//
//        tenant (helix)
//        ├── ENG ── DESIGN
//        └── MFG
describe("access control on PDM items", () => {
  let db;
  let tenant;
  let ENG;
  let DESIGN;
  let MFG;
  let otherTenant;
  const U = {};
  const item = {};

  const org = (code, parentId) => {
    run(db, "INSERT INTO organizations (code, name, kind, parent_id, tenant_id, status) VALUES (?, ?, 'department', ?, ?, 'active')", [code, code, parentId, tenant]);
    return Number(queryOne(db, "SELECT id FROM organizations WHERE code = ?", [code]).id);
  };
  const permission = (resource, action) => queryOne(db, "SELECT p.id FROM permissions p JOIN resources r ON r.id = p.resource_id WHERE r.code = ? AND p.action = ?", [resource, action]).id;
  const grantRole = (roleId, resource, actions, effect = "allow", organizationId = 0) => {
    for (const action of actions) run(db, "INSERT INTO role_permissions (role_id, permission_id, effect, organization_id) VALUES (?, ?, ?, ?)", [roleId, permission(resource, action), effect, organizationId]);
  };
  let employeeSeq = 100;
  const makeUser = (name, organizationId) => {
    const created = users.createUser(db, { username: name, email: `${name}@acl.example`, employee_id: `ACL${++employeeSeq}`, display_name: name, organization_id: organizationId, password: "AclTest!4242" });
    return queryOne(db, "SELECT id, username, email, employee_id, display_name, status, organization_id, tenant_id FROM users WHERE id = ?", [created.id]);
  };
  const makeRole = (code) => roles.createRole(db, { code, name: code, description: "access test" }, null, null);
  const assign = (user, role, organizationId) => roles.assignUserRole(db, user.id, role.id, organizationId, null, null);

  // Run `fn` as `user` inside a request context, exactly as an authenticated HTTP request would.
  const as = (user, fn) => runWithRequestContext(() => {
    setRequestValue("actor", user);
    return fn();
  });
  const create = (user, number, extra = {}) => as(user, () => Items.createItemAsync(db, tenant, { item_number: number, name: number, ...extra }, user, null));
  const list = (user) => as(user, async () => (await Items.listItemsAsync(db, { tenantId: tenant, pageSize: 500 })).items.map((i) => i.item_number).sort());
  const status = (promise) => promise.then(() => 200, (error) => error.status ?? 500);

  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    ensureNumberingFoundation(db);
    ensureVersioningFoundation(db);
    tenant = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id;
    ensurePdmFoundation(db);
    PdmConfiguration.ensurePdmConfig(db, tenant);

    ENG = org("acl-eng", tenant);
    DESIGN = org("acl-design", ENG);
    MFG = org("acl-mfg", tenant);
    run(db, "INSERT INTO organizations (code, name, kind, status) VALUES ('acl-other', 'Other customer', 'tenant', 'active')", []);
    otherTenant = Number(queryOne(db, "SELECT id FROM organizations WHERE code = 'acl-other'").id);
    run(db, "UPDATE organizations SET tenant_id = id WHERE id = ?", [otherTenant]);

    const editor = makeRole("acl.pdm.editor");
    grantRole(editor.id, "iam.pdm.items", ["read", "create", "update", "delete"]);
    grantRole(editor.id, "iam.pdm.revisions", ["read", "create", "update", "delete"]);
    const reader = makeRole("acl.pdm.reader");
    grantRole(reader.id, "iam.pdm.items", ["read"]);
    grantRole(reader.id, "iam.pdm.revisions", ["read"]);
    const admin = makeRole("acl.admin");
    grantRole(admin.id, "iam.pdm.items", ["read", "create", "update", "delete"]);
    grantRole(admin.id, "iam.access.grants", ["read", "create", "delete"]);
    grantRole(admin.id, "iam.access.shares", ["read", "create", "delete"]);
    grantRole(admin.id, "iam.access.explain", ["read"]);
    const designEditor = makeRole("acl.design.editor");
    grantRole(designEditor.id, "iam.pdm.items", ["read", "create", "update", "delete"]);
    grantRole(designEditor.id, "iam.pdm.items", ["update"], "deny", DESIGN); // may not change items in DESIGN, even though the role allows it

    U.engLead = makeUser("eng.lead", ENG);
    assign(U.engLead, editor, ENG);
    U.designer = makeUser("designer", DESIGN);
    assign(U.designer, editor, DESIGN);
    U.mfgUser = makeUser("mfg.user", MFG);
    assign(U.mfgUser, editor, MFG);
    U.mfgReader = makeUser("mfg.reader", MFG);
    assign(U.mfgReader, reader, MFG);
    U.tenantAdmin = makeUser("tenant.admin", tenant);
    assign(U.tenantAdmin, editor, tenant); // held at the tenant root: reaches every department
    assign(U.tenantAdmin, admin, tenant);
    U.restricted = makeUser("restricted", DESIGN);
    assign(U.restricted, designEditor, DESIGN);
    U.nobody = makeUser("nobody", MFG); // no roles at all

    item.eng = await create(U.engLead, "ACL-ENG-1");
    item.design = await create(U.designer, "ACL-DESIGN-1");
    item.mfg = await create(U.mfgUser, "ACL-MFG-1");
    // A record in a different customer's tenant, owned by nobody here.
    run(db, "INSERT INTO pdm_items (item_ref, tenant_id, organization_id, item_number, name) VALUES ('ACL-OTHER', ?, ?, 'ACL-OTHER-1', 'other customer')", [otherTenant, otherTenant]);
  });

  after(() => db?.close());

  test("a new item is owned by its creator's department unless another is named", () => {
    assert.equal(item.eng.organization_id, ENG);
    assert.equal(item.design.organization_id, DESIGN);
    assert.equal(item.mfg.organization_id, MFG);
  });

  test("a user cannot create records in a department outside their scope", async () => {
    assert.equal(await status(create(U.mfgUser, "ACL-BAD-1", { organization_id: ENG })), 403);
    assert.equal(await status(create(U.designer, "ACL-BAD-2", { organization_id: MFG })), 403);
    assert.equal(await status(create(U.nobody, "ACL-BAD-3")), 403);
  });

  test("a department sees its own records and those of the departments below it, never its siblings", async () => {
    assert.deepEqual(await list(U.engLead), ["ACL-DESIGN-1", "ACL-ENG-1"], "the parent sees its child");
    assert.deepEqual(await list(U.designer), ["ACL-DESIGN-1"], "a child does not see its parent");
    assert.deepEqual(await list(U.mfgUser), ["ACL-MFG-1"], "a sibling is not visible");
    assert.deepEqual(await list(U.tenantAdmin), ["ACL-DESIGN-1", "ACL-ENG-1", "ACL-MFG-1"], "a tenant-wide role sees every department");
    assert.deepEqual(await list(U.nobody), []);
  });

  test("another customer's records are never visible, even to a tenant-wide user", async () => {
    assert.ok(!(await list(U.tenantAdmin)).includes("ACL-OTHER-1"));
    const other = queryOne(db, "SELECT id FROM pdm_items WHERE item_number = 'ACL-OTHER-1'");
    assert.equal(await status(as(U.tenantAdmin, () => Items.getItemAsync(db, tenant, other.id))), 404);
  });

  test("reading a record in another department looks like it does not exist", async () => {
    assert.equal(await status(as(U.mfgUser, () => Items.getItemAsync(db, tenant, item.eng.id))), 404);
    assert.equal(await status(as(U.engLead, () => Items.getItemAsync(db, tenant, item.design.id))), 200);
  });

  test("read-only access cannot modify or delete, and the failure is a 403 not a 404", async () => {
    const own = await create(U.mfgUser, "ACL-MFG-RO");
    assert.equal(await status(as(U.mfgReader, () => Items.getItemAsync(db, tenant, own.id))), 200);
    assert.equal(await status(as(U.mfgReader, () => Items.updateItemAsync(db, tenant, own.id, { name: "x" }, U.mfgReader, null))), 403);
    assert.equal(await status(as(U.mfgReader, () => Items.deleteItemAsync(db, tenant, own.id, U.mfgReader, null))), 403);
    assert.equal(await status(as(U.mfgUser, () => Items.updateItemAsync(db, tenant, own.id, { name: "renamed" }, U.mfgUser, null))), 200);
  });

  test("a user cannot move an item into a department they may not own records in", async () => {
    assert.equal(await status(as(U.mfgUser, () => Items.updateItemAsync(db, tenant, item.mfg.id, { organization_id: ENG }, U.mfgUser, null))), 403);
  });

  test("an explicit deny beats an allow from the same role", async () => {
    assert.equal(await status(as(U.restricted, () => Items.getItemAsync(db, tenant, item.design.id))), 200);
    assert.equal(await status(as(U.restricted, () => Items.updateItemAsync(db, tenant, item.design.id, { name: "no" }, U.restricted, null))), 403);
  });

  test("without any role a user can do nothing", async () => {
    assert.equal(await status(as(U.nobody, () => Items.getItemAsync(db, tenant, item.mfg.id))), 404);
    assert.equal(await status(as(U.nobody, () => Items.updateItemAsync(db, tenant, item.mfg.id, { name: "x" }, U.nobody, null))), 404);
  });

  test("outside a request nothing is filtered (jobs, imports, tests)", async () => {
    const all = (await Items.listItemsAsync(db, { tenantId: tenant, pageSize: 500 })).items.map((i) => i.item_number);
    assert.ok(["ACL-ENG-1", "ACL-DESIGN-1", "ACL-MFG-1"].every((n) => all.includes(n)));
  });

  describe("record sharing", () => {
    test("a share opens one record to one user, at exactly the level granted", async () => {
      const share = await as(U.tenantAdmin, () => createShare(db, tenant, U.tenantAdmin, null, { objectType: "pdm_item", objectId: item.mfg.id, subjectType: "user", subjectId: U.engLead.id, canView: true }));
      assert.equal(await status(as(U.engLead, () => Items.getItemAsync(db, tenant, item.mfg.id))), 200);
      assert.ok((await list(U.engLead)).includes("ACL-MFG-1"));
      assert.ok(!(await list(U.engLead)).includes("ACL-MFG-RO"), "only the shared record, not its department");
      assert.equal(await status(as(U.engLead, () => Items.updateItemAsync(db, tenant, item.mfg.id, { name: "x" }, U.engLead, null))), 403, "view does not allow modify");
      await as(U.tenantAdmin, () => deleteShare(db, tenant, U.tenantAdmin, null, share.id));
      assert.equal(await status(as(U.engLead, () => Items.getItemAsync(db, tenant, item.mfg.id))), 404, "revoking takes effect at once");
    });

    test("a modify share lets the user edit but not delete", async () => {
      const share = await as(U.tenantAdmin, () => createShare(db, tenant, U.tenantAdmin, null, { objectType: "pdm_item", objectId: item.mfg.id, subjectType: "user", subjectId: U.designer.id, canModify: true }));
      assert.equal(await status(as(U.designer, () => Items.getItemAsync(db, tenant, item.mfg.id))), 200, "modify implies being able to see it");
      assert.equal(await status(as(U.designer, () => Items.updateItemAsync(db, tenant, item.mfg.id, { description: "edited by designer" }, U.designer, null))), 200);
      assert.equal(await status(as(U.designer, () => Items.deleteItemAsync(db, tenant, item.mfg.id, U.designer, null))), 403);
      await as(U.tenantAdmin, () => deleteShare(db, tenant, U.tenantAdmin, null, share.id));
    });

    test("a share to a group, a role or a whole department reaches its members", async () => {
      const group = groups.createGroup(db, { name: "ACL reviewers", code: "acl-reviewers", organization_id: tenant }, null, null);
      run(db, "UPDATE groups SET tenant_id = ? WHERE id = ?", [tenant, group.id]);
      groups.addGroupMember(db, group.id, U.designer.id, null, null);
      const shareGroup = await as(U.tenantAdmin, () => createShare(db, tenant, U.tenantAdmin, null, { objectType: "pdm_item", objectId: item.mfg.id, subjectType: "group", subjectId: group.id, canView: true }));
      assert.equal(await status(as(U.designer, () => Items.getItemAsync(db, tenant, item.mfg.id))), 200);
      await as(U.tenantAdmin, () => deleteShare(db, tenant, U.tenantAdmin, null, shareGroup.id));
      assert.equal(await status(as(U.designer, () => Items.getItemAsync(db, tenant, item.mfg.id))), 404);

      const shareDept = await as(U.tenantAdmin, () => createShare(db, tenant, U.tenantAdmin, null, { objectType: "pdm_item", objectId: item.eng.id, subjectType: "organization", subjectId: MFG, canView: true }));
      assert.equal(await status(as(U.mfgUser, () => Items.getItemAsync(db, tenant, item.eng.id))), 200, "members of the department");
      assert.equal(await status(as(U.designer, () => Items.getItemAsync(db, tenant, item.eng.id))), 404, "a share to MFG does not reach anyone outside it");
      await as(U.tenantAdmin, () => deleteShare(db, tenant, U.tenantAdmin, null, shareDept.id));
      assert.equal(await status(as(U.mfgUser, () => Items.getItemAsync(db, tenant, item.eng.id))), 404);
    });

    test("a share to a department can include or exclude its sub-departments", async () => {
      const exact = await as(U.tenantAdmin, () => createShare(db, tenant, U.tenantAdmin, null, { objectType: "pdm_item", objectId: item.mfg.id, subjectType: "organization", subjectId: ENG, includeDescendants: false, canView: true }));
      assert.equal(await status(as(U.engLead, () => Items.getItemAsync(db, tenant, item.mfg.id))), 200, "ENG itself");
      assert.equal(await status(as(U.designer, () => Items.getItemAsync(db, tenant, item.mfg.id))), 404, "DESIGN is below ENG but the share is not recursive");
      await as(U.tenantAdmin, () => deleteShare(db, tenant, U.tenantAdmin, null, exact.id));
      const deep = await as(U.tenantAdmin, () => createShare(db, tenant, U.tenantAdmin, null, { objectType: "pdm_item", objectId: item.mfg.id, subjectType: "organization", subjectId: ENG, includeDescendants: true, canView: true }));
      assert.equal(await status(as(U.designer, () => Items.getItemAsync(db, tenant, item.mfg.id))), 200);
      await as(U.tenantAdmin, () => deleteShare(db, tenant, U.tenantAdmin, null, deep.id));
    });

    test("a deny share hides a record from someone who would otherwise see it, and wins over an allow share", async () => {
      const hide = await as(U.tenantAdmin, () => createShare(db, tenant, U.tenantAdmin, null, { objectType: "pdm_item", objectId: item.design.id, subjectType: "user", subjectId: U.engLead.id, effect: "deny", canView: true }));
      assert.equal(await status(as(U.engLead, () => Items.getItemAsync(db, tenant, item.design.id))), 404);
      assert.ok(!(await list(U.engLead)).includes("ACL-DESIGN-1"));
      assert.ok((await list(U.designer)).includes("ACL-DESIGN-1"), "others are unaffected");
      const allowToo = await as(U.tenantAdmin, () => createShare(db, tenant, U.tenantAdmin, null, { objectType: "pdm_item", objectId: item.design.id, subjectType: "user", subjectId: U.engLead.id, canView: true }));
      assert.equal(await status(as(U.engLead, () => Items.getItemAsync(db, tenant, item.design.id))), 404, "deny wins");
      await as(U.tenantAdmin, () => deleteShare(db, tenant, U.tenantAdmin, null, hide.id));
      await as(U.tenantAdmin, () => deleteShare(db, tenant, U.tenantAdmin, null, allowToo.id));
      assert.equal(await status(as(U.engLead, () => Items.getItemAsync(db, tenant, item.design.id))), 200);
    });

    test("an expired share no longer applies", async () => {
      const share = await as(U.tenantAdmin, () => createShare(db, tenant, U.tenantAdmin, null, { objectType: "pdm_item", objectId: item.mfg.id, subjectType: "user", subjectId: U.nobody.id, canView: true }));
      run(db, "UPDATE access_record_shares SET valid_to = '2000-01-01 00:00:00', valid_from = '1999-01-01 00:00:00' WHERE id = ?", [share.id]);
      assert.equal(await status(as(U.nobody, () => Items.getItemAsync(db, tenant, item.mfg.id))), 404);
      await as(U.tenantAdmin, () => deleteShare(db, tenant, U.tenantAdmin, null, share.id));
    });

    test("only someone who can change a record can share it, and only with people in the same tenant", async () => {
      const body = { objectType: "pdm_item", objectId: item.eng.id, subjectType: "user", subjectId: U.mfgUser.id, canView: true };
      assert.equal(await status(as(U.mfgUser, () => createShare(db, tenant, U.mfgUser, null, body))), 404, "cannot even see the record");
      assert.equal(await status(as(U.mfgReader, () => createShare(db, tenant, U.mfgReader, null, { ...body, objectId: item.mfg.id }))), 403, "read-only cannot share");
      const foreigner = makeUser("foreign.user", otherTenant);
      run(db, "UPDATE users SET tenant_id = ? WHERE id = ?", [otherTenant, foreigner.id]);
      assert.equal(await status(as(U.tenantAdmin, () => createShare(db, tenant, U.tenantAdmin, null, { ...body, subjectId: foreigner.id }))), 404, "another tenant's user is not a valid subject");
      assert.equal(await status(as(U.tenantAdmin, () => createShare(db, tenant, U.tenantAdmin, null, { ...body, objectType: "no_such_type" }))), 400);
      assert.equal(await status(as(U.tenantAdmin, () => createShare(db, tenant, U.tenantAdmin, null, { ...body, canView: false }))), 400, "needs at least one level");
    });
  });

  describe("direct user grants", () => {
    test("a user with no role can be granted access to one department's items, and have it revoked", async () => {
      assert.deepEqual(await list(U.nobody), []);
      const grant = await as(U.tenantAdmin, () => createUserGrant(db, tenant, U.tenantAdmin, null, { userId: U.nobody.id, resource: "iam.pdm.items", action: "read", organizationId: MFG }));
      assert.ok((await list(U.nobody)).includes("ACL-MFG-1"));
      assert.ok(!(await list(U.nobody)).includes("ACL-ENG-1"), "limited to the department granted");
      await as(U.tenantAdmin, () => deleteUserGrant(db, tenant, U.tenantAdmin, null, grant.id));
      assert.deepEqual(await list(U.nobody), []);
    });

    test("a direct deny removes access a role would give", async () => {
      const grant = await as(U.tenantAdmin, () => createUserGrant(db, tenant, U.tenantAdmin, null, { userId: U.mfgUser.id, resource: "iam.pdm.items", action: "read", organizationId: MFG, effect: "deny" }));
      assert.deepEqual(await list(U.mfgUser), []);
      await as(U.tenantAdmin, () => deleteUserGrant(db, tenant, U.tenantAdmin, null, grant.id));
      assert.ok((await list(U.mfgUser)).includes("ACL-MFG-1"));
    });

    test("a time-limited grant stops applying when it expires", async () => {
      const grant = await as(U.tenantAdmin, () => createUserGrant(db, tenant, U.tenantAdmin, null, { userId: U.nobody.id, resource: "iam.pdm.items", action: "read", organizationId: MFG, validFrom: "2000-01-01 00:00:00", validTo: "2000-01-02 00:00:00" }));
      assert.deepEqual(await list(U.nobody), []);
      await as(U.tenantAdmin, () => deleteUserGrant(db, tenant, U.tenantAdmin, null, grant.id));
    });

    test("nobody can grant what they do not hold, outside their scope, or to another tenant", async () => {
      const make = (actor, body) => as(actor, () => createUserGrant(db, tenant, actor, null, body));
      assert.equal(await status(make(U.mfgUser, { userId: U.nobody.id, resource: "iam.pdm.items", action: "read", organizationId: MFG })), 403, "no access to administer grants at all");
      assert.equal(await status(make(U.tenantAdmin, { userId: U.nobody.id, resource: "iam.pdm.baselines", action: "read", organizationId: MFG })), 403, "the admin does not themself hold baselines access to hand on");
      const foreigner = queryOne(db, "SELECT id FROM users WHERE username = 'foreign.user'");
      assert.equal(await status(make(U.tenantAdmin, { userId: foreigner.id, resource: "iam.pdm.items", action: "read", organizationId: MFG })), 404);
      assert.equal(await status(make(U.tenantAdmin, { userId: U.nobody.id, resource: "iam.pdm.items", action: "fly", organizationId: MFG })), 400);
      assert.equal(await status(make(U.tenantAdmin, { userId: U.nobody.id, resource: "iam.pdm.items", action: "read", organizationId: otherTenant })), 404);
    });
  });

  describe("revisions follow their item", () => {
    test("revisions of an item in another department cannot be listed, read or created", async () => {
      const revision = await as(U.engLead, () => Revisions.createRevisionAsync(db, tenant, item.eng.id, { revision_number: "REV-A" }, U.engLead, null));
      const listed = (user) => as(user, async () => (await Revisions.listRevisionsAsync(db, { tenantId: tenant, itemId: item.eng.id })).items.length);
      assert.equal(await listed(U.engLead), 1);
      assert.equal(await listed(U.mfgUser), 0, "hidden item, hidden revisions");
      assert.equal(await status(as(U.mfgUser, () => Revisions.getRevisionAsync(db, tenant, revision.id))), 404);
      assert.equal(await status(as(U.mfgUser, () => Revisions.createRevisionAsync(db, tenant, item.eng.id, { revision_number: "REV-B" }, U.mfgUser, null))), 404);
      assert.equal(await status(as(U.mfgReader, () => Revisions.createRevisionAsync(db, tenant, item.mfg.id, { revision_number: "REV-A" }, U.mfgReader, null))), 403, "read-only cannot create a revision");
    });
  });

  describe("explaining access", () => {
    test("explains why a user can or cannot reach a record", async () => {
      const yes = await as(U.tenantAdmin, () => explain(db, tenant, { userId: U.engLead.id, resource: "iam.pdm.items", action: "read", objectType: "pdm_item", objectId: item.design.id }));
      assert.equal(yes.decision.allowed, true);
      assert.equal(yes.decision.via, "scope");
      assert.ok(yes.scope.allow_organizations.includes(DESIGN));
      assert.ok(yes.matches.some((m) => m.role === "acl.pdm.editor"));

      const no = await as(U.tenantAdmin, () => explain(db, tenant, { userId: U.mfgUser.id, resource: "iam.pdm.items", action: "read", objectType: "pdm_item", objectId: item.eng.id }));
      assert.equal(no.decision.allowed, false);
      assert.equal(no.decision.via, "none");
      assert.equal(no.record.owner_organization_id, ENG);
    });

    test("explain refuses users of another tenant", async () => {
      const foreigner = queryOne(db, "SELECT id FROM users WHERE username = 'foreign.user'");
      assert.equal(await status(as(U.tenantAdmin, () => explain(db, tenant, { userId: foreigner.id, resource: "iam.pdm.items", action: "read" }))), 404);
    });
  });

  test("shares can be listed for a record", async () => {
    const share = await as(U.tenantAdmin, () => createShare(db, tenant, U.tenantAdmin, null, { objectType: "pdm_item", objectId: item.mfg.id, subjectType: "user", subjectId: U.nobody.id, canView: true, reason: "audit" }));
    const listed = await listShares(db, tenant, { objectType: "pdm_item", objectId: item.mfg.id });
    assert.ok(listed.items.some((s) => s.id === share.id && s.subject_name === "nobody" && s.reason === "audit"));
    await as(U.tenantAdmin, () => deleteShare(db, tenant, U.tenantAdmin, null, share.id));
    assert.equal(queryAll(db, "SELECT 1 FROM access_record_shares WHERE tenant_id = ? AND subject_id = ?", [tenant, U.nobody.id]).length, 0);
  });
});
