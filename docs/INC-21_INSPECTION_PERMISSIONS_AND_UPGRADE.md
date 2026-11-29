# INC-21 stage 5: inspection permissions on the Quality roles

Written for: tenant and platform administrators (sections 1 and 3) and the engineers who maintain the seed (section 2).

## 1. What the roles can do with inspections

The permission resource is **`iam.manufacturing-quality.inspections`** (a leaf resource under the module `iam.manufacturing-quality`; it already existed). Nothing is granted on the module root.

| Role | Grants on inspections | Practical meaning |
|---|---|---|
| `quality.engineer` | `read`, `create`, `update` | List and open inspections, create them (always `PLANNED`), edit them while `PLANNED` / `IN_PROGRESS`, **start**, **pass** and **fail** them |
| `quality.manager` | `read`, `create`, `update`, `execute` | Everything the engineer can do, plus the governed steps: **cancel**, **waive** and **reopen** (each needs a meaningful reason) |

The existing INC-20 grants on `iam.manufacturing-quality.issues` and `iam.manufacturing-quality.corrective-actions` are unchanged. Both roles remain `allow` grants with organization scope 0; where a person holds the role is set when the role is assigned (see INC-20A, section 1).

Rules that hold regardless of the role (unchanged by this stage): authorization is decided at the inspection's **persisted** organization, never one named in the request; the transition route needs `read` in addition to `update` or `execute`; an explicit deny beats any allow; another tenant's records are "not found"; platform and IAM administrators have no bypass.

## 2. Seed behaviour

* The two roles are created **once, when missing**. A fresh installation, and any database in which the roles do not yet exist, receives the inspection grants together with the issue and action grants.
* A role that **already exists is never touched**: no grant is added, removed or reconciled, the role is not recreated, and tenant customizations are kept. Running the seed any number of times changes nothing.
* There is **no automatic reconciliation and no migration** of existing roles. This is deliberate (decision D8, recommended option).

## 3. Upgrading an existing installation (manual, per tenant decision)

An installation that created `quality.engineer` / `quality.manager` before INC-21 has roles **without** inspection grants. Until an administrator adds them, holders of those roles cannot open or work inspections (they get 403 on the list and create, and "not found" for a single inspection). Administrators who hold the module-root grant are not affected.

Add the grants only if the tenant wants this behaviour; a tenant that customized the roles can choose a different split.

### Console
1. Console → **Roles** → *Quality Engineer*.
2. Open its permissions and add **Allow** for the resource **Quality inspections** (`iam.manufacturing-quality.inspections`): `read`, `create`, `update`.
3. Repeat for *Quality Manager* with `read`, `create`, `update`, `execute`.
4. Do **not** grant `execute` to the Engineer, and do **not** grant anything on the module root *Manufacturing & Quality Intelligence service*.

### API (administrator with `iam.permissions:update`)
1. Find the role id: `GET /api/roles` (look for the code `quality.engineer` or `quality.manager`).
2. Find the permission ids: `GET /api/permissions?resourceId=<id of iam.manufacturing-quality.inspections>` (the resource id is in `GET /api/resources`); each item has an `action`.
3. Grant one permission at a time:
   `POST /api/roles/<roleId>/permissions` with `{ "permission_id": <id>, "effect": "allow", "organization_id": 0 }`
   for `read`, `create`, `update` (Engineer) and additionally `execute` (Manager).
4. **Do not** use `PUT /api/roles/<roleId>/permissions`: it replaces the whole permission matrix of the role and would remove its other grants.

### Check
* As an Engineer-only user: `GET /api/v1/manufacturing-quality/inspections` is 200; `POST .../inspections/<ref>/transition` with `{"action":"cancel", ...}` is 403.
* As a Manager-only user: the same cancel, with a reason of at least 10 characters, is 200.

### Rollback
Remove the added grants in the console (or `DELETE /api/roles/<roleId>/permissions/<permissionId>`). Inspections already created or changed keep their history; only access is affected.

### Alternative
A role that has not been customized can be deleted and recreated by the next start of the application, which seeds the new definition. Do this only for roles that currently have no users assigned, or reassign the users afterwards: deleting a role removes its assignments.
