# Access management

Who can see, change and delete which record. One rule, enforced in one place, used by every module.

Status: **PDM items, revisions, structure, where-used, item relationships and BOMs, change management and quality issues / actions and requirements are protected**. Other modules are
being moved over one at a time; the table at the end says which.

## The model

A customer is a **tenant**. Inside it, the organization tree (company, plant, site, department, ...) is the unit of
ownership: **every protected record has an owning organization**, and access is granted by *where* it is held.

Access comes from four kinds of grant, all limited by an organization scope:

| Kind | Where it lives | Example |
|---|---|---|
| Role | `role_permissions` + `user_roles` | "Editor, held in Engineering" |
| Group | `group_roles` (members get the group's roles) | "Reviewers group has the Reader role" |
| Direct user grant | `access_user_grants` | "Alice may read PDM items in Manufacturing until 31 Jan" |
| Record share | `access_record_shares` | "Share this item with the Quality group (view, modify)" |

A permission is `resource:action`, for example `iam.pdm.items:update`. Actions are create, read, update, delete and execute.
A share's levels are view, modify and delete.

### The decision

For one user, one action and one record:

1. **Tenant wall.** Everything is filtered by tenant first. Nothing crosses it.
2. **Deny wins.** An explicit deny from a role, a group, a direct grant or a share is final, whatever else allows.
3. **Scope.** Otherwise the record is reachable when the user's grants cover its owning organization. A grant reaches the
   organization where the role is *held* and everything below it, narrowed by where the *permission* is granted (a grant
   held at the tenant root but granted only for Manufacturing reaches Manufacturing only). It never reaches a sibling or
   a parent. A grant held everywhere covers records with no owning organization too.
4. **Share.** Otherwise a share to the user, one of their groups, one of their roles, or their organization (optionally
   including sub-departments) at that level opens the record. Modify and delete imply view.
5. **Default deny.**

Two behaviours worth knowing:

* A change to a record the user **cannot see** answers 404, not 403, so the existence of other departments' records is not
  revealed. A change to a record they can see but may not change is 403.
* Creating a record needs the create permission **in the owning organization** (default: the creator's own department). Moving a
  record to another department is a creation there.

Time-limited grants and shares (`valid_from` / `valid_to`) stop applying on their own.

## Where it is enforced

| Layer | What | Code |
|---|---|---|
| Route guard | passes when the user has the permission *anywhere* or any share; the client does not choose the organization | `access-control/guard.js` |
| Service, one record | `guardRecord` on read / update / delete; `guardCreate` on create | `access-control/engine.js` |
| Service, lists | `listFilter` adds the same rule as SQL to list queries | `access-control/engine.js` |
| Service, traversals | `canReadItemRow`; hidden parents / children are left out and counted as `restricted_count` | `pdm/where-used.js`, `pdm/structure.js` |

The signed-in user comes from the **request context** (`request-context.js`), set by the authentication middleware. Anything
running inside a request is checked; anything outside one (jobs, imports, CLI, tests that call services directly) is a
*system context* and is not. A route therefore cannot forget the check.

The pure scope arithmetic is in `access-control/scope.js` and is unit-tested without a database (`access-scope.test.js`).

## Managing access

Only the customer's administrators (the `iam.access.*` permissions, held at their tenant root) can manage access.

* **API** (`/api/v1/access`): `user-grants`, `shares`, `object-types`, `explain`. Every change is audited.
* **UI**: *Access management* (Administration) for direct grants and "why can this user do this?"; the *Sharing* panel on a
  record (for example a PDM item) for record shares.
* **Rules for granting:** within your own scope only; never a permission you do not hold yourself; users, groups and
  organizations of your own tenant only.

## Protecting a new module

1. Make sure its table has `tenant_id` and `organization_id` (the owner).
2. Register the type in `access-control/registry.js` (`table`, `resource`).
3. In the service: call `guardRecord` after loading a record (action `read` / `update` / `delete`), `guardCreate` before creating
   (with `defaultOwnerOrg`), and `listFilter` in list queries. Records that hang off another (revisions, lines) follow their
   parent: load the parent with `guard...`.
4. Results that mention other records (search hits, links, traversals) go through `filterRows` / `canReadItemRow`.
5. Switch the route guard from `canAsync` to `createScopedGuard`.
6. Add a case to `access-control-db.test.js` / `access-control-http.test.js`.

Do not switch a route guard before the service enforces records: the scoped guard opens the door to department users.

## Module coverage

| Module | Status |
|---|---|
| PDM items, revisions, structure, where-used, relationships | protected |
| BOM headers, revisions, lines, structure, where-used | protected (other BOM areas - compare, rollup, transformation, baselines, variants, substitutes, effectivity - still need the global permission) |
| PDM datasets, representations, design data, CAD, baselines | to do (still need the global permission) |
| Change requests, orders, notices, affected items, CCB decisions | protected (a CCB decision needs the right on the order's department; overview, health, configuration and impact summaries still need the global permission) |
| Quality issues, corrective actions | protected (an action is owned by its issue's department; metrics, summaries, readiness, recurrence and gap endpoints aggregate across departments and still need the global permission). Inspections keep their own organization scoping from the inspection-governance work |
| Requirements (create, read, update, revise, transition, delete, children, history) | protected; requirement relationships, hierarchy, baselines and reviews, and the requirement-to-PDM / -to-manufacturing / verification links still need the global permission |
| Search (global, advanced, by-type, facets, saved runs) | protected: hits of items, BOMs and requirements (and their revisions / lines) are dropped unless the caller could open the record; counts and facets reflect visible hits only. Other indexed types keep the search layer's own permission check. Suggestions (tag words) are not filtered yet |
| Files (list, get, update, delete, restore, move, versions, locks, upload) | protected by the file's owning organization plus record shares; owners and explicit file permissions still apply. Folders, collections, file metrics and file permission admin still need the global permission; an invisible file answers 403 rather than 404 |
| Workflow instances, tasks, approvals | protected by owning organization (tasks / approvals inherit the instance's) plus record shares; **participants** (starter, and anyone a task or approval is handed to directly, by role, group, department queue or delegation) can always read and work on their items, and the starter may steer their instance. Templates, bindings and configuration stay tenant-wide; approval reassignment keeps its own permission |
| Requirement links: requirement-to-PDM, -to-manufacturing and verification & validation, only the routes about one requirement (`/requirements/:ref/...`, allocations by reference, creating an allocation) | protected: they follow the requirement's department and shares (changes need modify). Listing all allocations, matrices, impact sweeps, metrics and the master data (build processes, operations, work centers, characteristics, V&V test cases, procedures, executions, results, waivers) remain tenant-wide and need the global permission; the allocation's *target* (item, BOM...) is not checked against the caller |
| PDM sub-resources: datasets, representations, design data, CAD associations, baselines | protected, each as its own record type owned by its item's department (a standalone baseline by its creator's); shares and deny apply per record; revision-nested routes follow the revision. Where-referenced, revision / configuration rules and validation stay tenant-wide |
| BOM extras: baselines, substitutes, rollup, compare | baselines and substitutes are protected records owned by their BOM's department; rollup and compare run on revisions the caller can read (a hidden revision answers 404). Transformation definitions, variants and effectivity setup stay tenant-wide |
| MES operations, files, search, workflow | to do |
| AI platform (search, answers, graph, product, BOM, quality, proposals, background agent runs) | protected for synced records by database row-level policies driven by the caller's scope (see "The AI platform" below) |
| Database row-level security for the tenant wall (enterprise tables) | to do |

## Summaries, metrics and overviews

Aggregate endpoints (metrics, summaries, readiness, recurrence, gaps, overviews, health, configuration) count records across
every department, so they are deliberately **tenant-wide**: they need the permission held across the whole customer
(leadership and administrators). Department users see their own records through the lists. This is a decision, not a gap:
a per-department variant of each aggregate would be a new feature, not an enforcement fix.

## Tenant wall (database row-level security)

The application filters every query by `tenant_id`. The tenant wall adds a database-enforced backstop so a forgotten filter
cannot leak another customer's rows:

* `npm run tenant-wall -- enable` installs a `tenant_wall` policy on every table with a `tenant_id` column (`status` and
  `disable` also exist); `npm run tenant-wall -- backfill [--apply]` gives records that have no owning organization the
  customer's root organization (dry run by default).
* Start the API with `DB_TENANT_RLS=on`: each request then carries its tenant on the database session
  (`app.tenant_id`, see `server/db-async.js`). Jobs, scripts and seeders carry none and see everything.
* Rows with no tenant stay visible (shared catalogues); `organizations` shows a tenant its own root and what is below it.
* **The policies do not apply to superusers or roles with BYPASSRLS.** A production deployment must connect the API as an
  ordinary application role (and keep the migration / admin role separate). A platform administrator who works across
  tenants in one request is limited to the tenant of that request while the wall is on.
* In the dev stack `scripts/dev-tenant-wall.sh` does all of this for you (an ordinary `helix_app` role that owns the
  enterprise tables, the policies, the API and job worker restarted with `DB_TENANT_RLS=on`); `scripts/dev-sync-stack.sh`
  then keeps starting them that way, and `scripts/dev-tenant-wall.sh off` undoes it.
* Dedicated databases for regulated customers need no wall (one tenant); the same software runs unchanged.

## The AI platform

The AI platform keeps copies of PDM items, BOMs, change orders / requests and quality issues / actions (see
`docs/AI_SYNC_DESIGN.md`). It applies the same department rule to them:

* each synced record's **owning organization** travels in its snapshot and is stored in `ai.record_access`
  (migration 0029); graph entities remember which record they stand for;
* on every request the AI API fetches the caller's own scope from the enterprise (`GET /api/v1/access/scope`: owning
  organizations, shared and hidden record ids per record type) and sets it for the database transaction
  (`ai.access_scope`); **PostgreSQL row-level policies** then hide synced records the caller may not open, in search,
  answers, graph traversals, product / BOM / quality screens and Copilot context alike. Revisions, BOM lines and root
  causes follow their parent; a graph edge is shown only when both ends are visible;
* hide beats allow, shares open single records, a caller without a permission on a record type sees none of that type;
* records created inside the AI platform (not synced from the enterprise) are not governed by this rule;
* if the scope cannot be read, the caller is scoped to nothing (fail closed);
* a background agent run keeps the scope of the person who started it (stored with the run when it starts, so rights
  changed meanwhile apply only to the next run); work with no caller scope - the sync projector, schedules, the proposal
  scanner - is unscoped by design;
* a proposal records the record it is about (`access_type` / `access_id`, migration 0030), so a reader whose department
  cannot open that record does not see the proposal either;
* **after upgrading, give existing records their owner**: first `npm run tenant-wall -- backfill --apply` (enterprise
  records created before the access model have no owning organization; they go to the customer's root), then
  `npm run ai-sync -- backfill --all-tenants --refresh owners` (`--refresh <tag>` re-sends every record once; without it
  the backfill treats unchanged records as already known and sends nothing). A record with no recorded owner is visible
  only to callers who read everywhere.

## Known limits

* A record with **no** owning organization is visible only to users whose grant is held everywhere in the tenant. New records
  always get an owner; older ones may not.
* A hidden consumer in where-used / structure is *counted* but not described; a part's existence in a hidden department is
  otherwise not revealed.
* Roles are global rows; a customer-specific role needs a tenant-scoped role catalog (not built).

## Digital thread and trace links

A live traversal (explorer, impact, dependency, paths, matrices) judges every node as it goes. What is **stored** is judged again when it is read, against
the reader's current access (`server/services/thread/visibility.js`):

- A saved **snapshot**, a **baseline's members** and a **comparison** leave out every node the reader cannot open, and every edge that touches one. The
  view says `partial` and its counts do not include what was left out. A baseline member remembers its owning organization from the snapshot it was copied from.
- A **trace link** between business objects (the generic `objects` table) is listed, read, changed or deleted only when the reader can open **both ends**:
  department scope, grants and shares of the objects' resource (`iam.objects.instances`). A link to an object they cannot open is as if it did not exist
  (404), and creating a link to such an object is refused.
- **Background jobs** run as the person who submitted them and use the asynchronous traversal, so their counts, snapshots and baselines hold only what that
  person could open.
- The thread and trace routes accept a department user who holds the permission in their own department (the scoped guard); they see what the rules above allow.

Not covered: the generic business-objects API (`/api/objects`) does not itself apply department rules to its records yet, so an object with no owning organization is
visible in the thread only to someone who holds the permission everywhere.
