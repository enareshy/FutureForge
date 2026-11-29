# INC-20A: Quality roles, legacy records and the readiness audit

Written for: tenant administrators (section 1) and the engineers who maintain Quality governance (sections 2 and 3).

## 1. Quality roles and how a tenant uses them

### Definitions
Two roles are seeded. They are created once, when missing, on a fresh install and when an existing installation starts with the new release; a role that already exists is left exactly as the tenant edited it.

| Role | Quality issues | Corrective actions | Practical meaning |
|---|---|---|---|
| `quality.engineer` ("Quality Engineer") | `read`, `create`, `update` | `read`, `create`, `update` | Sees and raises records and moves work forward: start investigation, contain, resume, resolve, start, implement, return to work |
| `quality.manager` ("Quality Manager") | `read`, `create`, `update`, `execute` | `read`, `create`, `update`, `execute` | Everything the engineer can do, plus the governed steps: close, reopen, cancel, verify |

The grants are on the two **leaf** resources `iam.manufacturing-quality.issues` and `iam.manufacturing-quality.corrective-actions` only. Nothing is granted on the module root `iam.manufacturing-quality` (a root grant would be inherited by every Quality resource, including readiness, administration and configuration). Both roles are `allow` grants with organization scope 0 (the role itself); the **scope in which a person holds the role is set when the role is assigned** (below).

(INC-20A first seeded the roles with `update`/`execute` only; INC-20B added `read` and `create` so a user holding just the role can work. Installations that already created the roles under INC-20A keep them as they are, because the seed never overwrites an existing role: add the two grants to those roles in the console, or delete the role and let the next start recreate it.)

### Assigning a role (tenant administrator)
1. Console → **Roles** → find *Quality Engineer* or *Quality Manager*.
2. **Assign to user**, choose the person, and choose the **organization** where they hold it.
   - Organization 0 / the tenant's root: the role applies to every Quality record in the tenant.
   - A plant or department: it applies to records of that organization and the organizations below it, and to nothing else. Records with no organization (tenant-wide) are then out of reach.
3. Nothing else is needed for Quality work: the role carries read and create.

Equivalent API: `POST /api/roles/:roleId/users` with `{ "userId": <id>, "organizationId": <id or 0> }`.

### Rules that hold regardless of the role
- The check is made against the **record's own organization**, never one named in the request.
- A person in another tenant gets "not found" for this tenant's records even if they hold the role in their own tenant.
- Platform and IAM administrators have no special bypass: they can do a governed step only because the ordinary permission is granted to them (through the existing module-root inheritance), and the separation-of-duties rule applies to them like anyone else.
- Separation of duties (the verifier differs from the implementer, the closer from the resolver) is on for every tenant until an administrator with the Quality administration permission turns it off for that tenant; that change is audited.

### Limitation
The two roles are global definitions (roles have no tenant owner in this platform); tenancy is enforced by where the role is assigned and by the tenant-scoped data. A tenant that needs a different split can create its own role from the same permissions.

## 2. Legacy records and separation of duties

### What identity evidence exists
| Record | Field / source | Reliable for "who resolved / who implemented"? |
|---|---|---|
| Issue | `created_by`, `detected_by` | No: these are the creator and the reporter |
| Issue | `updated_by` | **No**: it changes on every later edit, so it is not the resolver |
| Issue / action | `audit_logs` `…issue.update`, `…corrective-action.update` | **No**: the old entries record only the code, not the status change |
| Issue / action | **domain event** `QualityIssueStatusChanged` / `CorrectiveActionChanged` in `event_records` (`actor_id` and payload `from`/`to`) | **Yes, when present**: the event was published by the same call that changed the status and names the actor |
| Action | `verified_by` | Names the verifier of an already verified action, not the implementer |
| Any record changed after INC-20 | `quality_status_history` | Yes: the authoritative source |

A record lacks evidence when it reached RESOLVED / IMPLEMENTED before INC-20, was not covered by a published event (events are best effort, can be disabled, or may have been purged by retention), or was loaded directly into the database.

### Treatment (implemented)
1. The status history is used first; if there is no row, the latest matching domain event naming an actor is used. Nothing else is inferred.
2. If neither exists and separation of duties is on, the governed step is **refused** (409, reason `separation_unverifiable`, audited as a denied attempt) with a message saying who-did-it is not on record. It is not allowed silently.
3. Two ways forward, neither of which rewrites or invents history:
   - **Do the step again**: reopen an issue (or return an action to work) with a reason and resolve (or implement) it again. That creates a real history row naming the person; the close or verify can then be done by someone else.
   - **Tenant decision**: an administrator switches `separation_of_duties` off for the tenant (audited). This is the explicit, auditable exception for tenants that do not want to redo old work.
4. No data is migrated or back-filled.

**Decision for the product owner:** whether tenants would rather have a one-off, per-record, audited acknowledgement ("close despite unknown resolver") instead of redoing the step or switching the rule off tenant-wide. It was not built because it adds an override path to a control the product owner approved as default-on.

## 3. Why the readiness invalidation produced no audit record

### Path traced
`updateQualityIssue` → governed transition committed → `afterCommit` → `invalidateReadiness`: select the product's non-stale evaluations → set `stale = 1` and `stale_reason` → `writeAudit(...)` with action `manufacturing-quality.readiness.stale` → publish `ReleaseReadinessStale`.

### Cause
`writeAudit` does not write whatever it is given: it classifies the event from words in the action name and applies the tenant's audit policy. The classifier maps any name containing `read` (here **read**iness) to a READ/VIEW event, and the default policy deliberately does not record reads. The call therefore returned `null` and wrote nothing, with no error. The flag and reason were saved by a separate statement, so the evaluation was stale with no evidence. The older `markReadinessStale` used the same action name and had the same hole. This was reproduced against the dedicated test database: `writeAudit` with that action returned `null` for any resource type, while the same call with the name `manufacturing-quality.issue.transition` was written.

### Correction
- Both paths now record the change through the audit framework's state-change entry point with an explicit event type (`LIFECYCLE_TRANSITION`), so the classification no longer depends on the wording: action `manufacturing-quality.evaluation.invalidated`, resource `quality_readiness_evaluation` (the evaluation reference), before/after `stale 0 → 1`, the reason, the related source record (`quality_issue` + its reference, or the readiness subject for the explicit endpoint), the actor and the timestamp.
- The stale flag and its audit entry are written in one transaction per evaluation. If the audit write fails the flag is rolled back too, so an evaluation is never marked stale without a trace; the valid Quality transition is not undone, and the failure is logged (`quality.readiness.invalidate.failed`).
- Follow-up (INC-20B): all Quality audit actions were classified. The only other state-changing action that read as a READ was `manufacturing-quality.readiness.evaluate`, which creates an evaluation row and was being dropped. It now uses an explicit `CREATE` event type with the evaluation reference, actor, subject and result. See `server/tests/quality-readiness-audit.test.js`.

### Developer note
The test harness keeps a seeded template database per schema version. A change to `seed.js` that does not change the schema version is not picked up until that template is rebuilt (drop `helix_test_<base>__seed_<version>` on the dedicated instance; the harness recreates it).
