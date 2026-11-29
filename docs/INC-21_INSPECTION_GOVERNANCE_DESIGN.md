# INC-21: Inspection governance, design assessment

Status: **design for approval. Nothing has been implemented.** No application code, test, schema, seed, configuration or database was changed to produce this document.
Written for: the product owner (decisions in section 18) and the engineers who will implement INC-21.
Legend: **[implemented]** exists today and was read in the code; **[gap]** confirmed missing or wrong, with evidence; **[proposed]** a change this design recommends; **[decision]** needs your approval.
Evidence base: the repository as it stands after INC-20B, read directly; INC-19 runs against the dedicated PostgreSQL instance for the runtime observations.

## 1. Executive summary

Inspections are the last Quality object without governance. They can be **created and listed, and nothing else**: there is no read-by-reference route, no update, no status change, no completion, and no history. A record created as `PLANNED` therefore stays `PLANNED` for ever, and the readiness check `INSPECTIONS_COMPLETE` (which fails while any inspection is `PLANNED` or `IN_PROGRESS`) can only be satisfied by a record that was *created already finished*. That finished status, the inspector (`performed_by`) and the time (`performed_at`) are all taken from the request body, so a creator can state any result and attribute it to anyone, including a user of another tenant, with no service-level permission check.

The design applies the INC-20 pattern unchanged in kind: a **declarative transition matrix and pure planner** (new `inspection` section in `transitions.js`), a **governed service path** shared by sync and async (generalising `governance.js`), **server-owned identity**, **record-organization authorization**, an **atomic version-and-status guarded update**, **immutable status history** (the existing `quality_status_history` table, with one additive constraint change), the existing **audit and event** services, and the existing **transition dialog** in the console. It adds the things that are specific to inspections: result recording while in progress, completion rules that tie the status to the counts, a governed **waiver** (a lifecycle transition, not a separate subsystem), and read-only presentation after completion.

Recommended lifecycle: `PLANNED -> IN_PROGRESS -> PASSED | FAILED`, with `WAIVED` and `CANCELLED` as governed exits from `PLANNED`/`IN_PROGRESS`, and a governed **reopen** of a completed result for correction. No new status value is needed. No new permission resource is needed. The only schema change is widening one CHECK constraint.

Eight decisions need your approval (section 18); the design is complete enough to proceed on the recommended defaults.

## 2. Current-state assessment (traced)

### 2.1 Files inspected
Backend: `server/services/manufacturing-quality/` (`quality.js`, `router-manufacturing-quality.js`, `constants.js`, `errors.js`, `events.js`, `readiness.js`, `governance.js`, `transitions.js`, `security.js`, `configuration.js`, `index.js`), `server/schema.sql` (`quality_inspections`, `quality_status_history`, `quality_readiness_evaluations`), `server/seed.js` (Quality resources and roles), `server/services/predictive-intelligence/assessment.js`, `server/services/mywork.js`. Frontend: `web/src/pages/ManufacturingQualityPage.jsx`, `QualityWorkspacePage.jsx`, `web/src/components/QualityTransitionDialog.jsx`, `web/src/api.js`. Tests: `manufacturing-quality.test.js`, `manufacturing-quality-api.test.js`, `quality-governance.test.js`, `quality-roles.test.js`, `quality-transitions.test.js`, `cross-stage-e2e.test.js`, `workspace-api.test.js`, web `Inc13aStates.test.jsx`, `Inc14Workspaces.test.jsx`.

### 2.2 Data model [implemented]
`quality_inspections`: `id`, `inspection_ref`, `tenant_id` (NOT NULL), `organization_id` (nullable), `code` (UNIQUE per tenant), `title`, `inspection_type` (INCOMING, IN_PROCESS, FINAL, AUDIT, SUPPLIER, PERIODIC), `requirement_text`, `status` (PLANNED, IN_PROGRESS, PASSED, FAILED, WAIVED, CANCELLED; default PLANNED; CHECK-constrained), `product_object_id`, `product_revision`, `operation_object_id`, `component_object_id`, `characteristic_ref`, `quality_issue_id` (ON DELETE SET NULL), `performed_by`, `performed_at`, `sample_size`, `passed_count`, `failed_count`, `result_json`, `metadata_json`, `version`, `created_by`, `updated_by`, `created_at`, `updated_at`.
- There is **no `plant_id`** (issues have one). Organization is the only scoping column.
- The statuses and their meaning are already in the vocabulary (`constants.js`: `INSPECTION_STATUSES`, `TERMINAL_INSPECTION_STATUSES`), and the database CHECK matches. No status needs to be added.
- `quality_status_history.entity_type` is CHECK-constrained to `quality_issue` and `quality_corrective_action`, so it cannot hold inspection rows yet.

### 2.3 Service and API [implemented]
| Capability | Where | State |
|---|---|---|
| Create | `quality.js` `createInspection[Async]`, `POST /inspections` (`canInspectionsAsync("create")`) | Accepts **any status**, `performed_by`, `performed_at`, `organization_id` from the body |
| List | `quality.js` `listInspections[Async]`, `GET /inspections` (`read` at the request's organization) | Tenant filter only; filters: status, type, product, operation, issue |
| Get by reference | `getInspectionRow` exists in the service; **no route** | `GET /inspections/:ref` and `PUT /inspections/:ref` return 404 (observed in INC-19) |
| Update / transition / complete | none | The error catalogue has `immutableRecord` and `invalidTransition`; neither is used for inspections |
| Validation | `normalizeInspectionInput` | Enums; `passed_count + failed_count <= sample_size`; linked issue must exist in the tenant; subjects resolved through the owning module |

### 2.4 Authorization [implemented, with gaps]
Route middleware only: `inspections:read|create`. The organization used is the request's (`organization_id` body/query, default 0). **No service-level permission check** exists for inspections, unlike issues and actions after INC-20. The seeded Quality roles (`quality.engineer`, `quality.manager`, INC-20B) hold **no** grant on `iam.manufacturing-quality.inspections`; only administrators (module-root inheritance) can use inspections today.

### 2.5 Tenant, organization and plant scoping [implemented, with gaps]
- Rows are looked up by `tenant_id`; another tenant's records are not found. `getInspectionRow` is tenant-scoped.
- Lists are **tenant-wide**: the `read` check happens once at the request's organization, so a user with a plant-scoped role either cannot list (the request org defaults to the tenant root) or sees every organization's inspections. The same limitation exists for issue and action lists.
- `organization_id` on create is taken from the body and is not validated to belong to the tenant. `performed_by` is not validated to belong to the tenant.

### 2.6 Audit, events, notifications [implemented, thin]
- Audit: `manufacturing-quality.inspection.create` only, `details: { code }`.
- Event: `QualityInspectionRecorded` only when an inspection is **created** in a terminal status.
- No history, no notifications.
- Consumers of the status: readiness `INSPECTIONS_COMPLETE` (pending = PLANNED/IN_PROGRESS, failing = FAILED, WAIVED and PASSED pass), predictive intelligence (`failed_inspections`), summaries/metrics (`failed_inspections`), the Quality workspace (`FAILED` list).

### 2.7 Frontend [implemented]
`ManufacturingQualityPage.jsx`, Inspections tab: a "Record an inspection" form (code, type, **status select with all six values**, title, product, sample size, passed, failed) and a read-only table. No row action, no detail view, no edit. `QualityWorkspacePage.jsx` lists inspections read-only. The issue and action panels now use `allowed_transitions` and `QualityTransitionDialog` (INC-20); inspections do not.

### 2.8 Tests [implemented]
`manufacturing-quality.test.js` creates a `PASSED` inspection and checks the count rule; `manufacturing-quality-api.test.js` creates one over HTTP with a `PASSED` status; `cross-stage-e2e.test.js` and `workspace-api.test.js` rely on inspections created already `PASSED`; INC-19 found `PUT` returns 404.

## 3. Functional and governance gaps (with evidence)
| # | Gap | Evidence | Severity |
|---|---|---|---|
| G1 | Inspections cannot be retrieved by reference | no `GET /inspections/:ref` route in `router-manufacturing-quality.js` | Medium |
| G2 | Inspections cannot be updated, started, completed, cancelled or waived | no update/transition function in `quality.js` | **High** (INC-19 confirmed) |
| G3 | A PLANNED/IN_PROGRESS inspection is permanent; readiness `INSPECTIONS_COMPLETE` fails for ever | `readiness.js` pending = PLANNED/IN_PROGRESS | High |
| G4 | The result is whatever the creator states: status, counts and performer are caller-supplied | `normalizeInspectionInput`, `createInspection` | **High** (integrity) |
| G5 | `performed_by` / `performed_at` are caller-supplied; `performed_by` can name a user of another tenant | same | High (identity) |
| G6 | No service-level authorization; no record-organization check | `createInspection` has none | High |
| G7 | Finished inspections are not locked | INC-17 said "locked"; nothing enforces it (there is only no edit path) | Medium |
| G8 | Status is not tied to the data: `PASSED` with `failed_count > 0`, or `PASSED` with no counts, is accepted | `normalizeInspectionInput` checks only the sum | Medium |
| G9 | No history, no previous/new status record, no reasons | no table rows for inspections; audit holds only the code | High |
| G10 | Waiver does not exist as an operation; `WAIVED` can only be asserted at creation with no reason | as above | **High** (approved in INC-20 D11) |
| G11 | No concurrency control (no update path); a future update path would need it | `version` exists, unused for inspections | Medium |
| G12 | `organization_id` unvalidated; lists are tenant-wide | `normalizeInspectionInput`, `inspectionFilters` | Medium |
| G13 | Readiness is not invalidated when an inspection changes | no call in the inspection code | Medium |
| G14 | The Quality roles carry no inspection grants | `seed.js` Quality role block (issues and actions only) | Medium |
| G15 | UI shows a free status picker for inspection creation and no row actions | `ManufacturingQualityPage.jsx` | Medium |

## 4. Proposed inspection lifecycle and transition matrix [proposed]

Statuses are the existing six. Initial status is always `PLANNED`. "update"/"execute" are the existing permissions on `iam.manufacturing-quality.inspections`. A "reason" is a meaningful reason as defined in INC-20 (at least 10 characters with a letter or digit, at most 2000).

| Current | Action | Target | Permission | Mandatory inputs | Validation | Server effects |
|---|---|---|---|---|---|---|
| (new) | create | PLANNED | create | title, type | status ignored/refused if not PLANNED; `organization_id` validated to the tenant | `created_by`, no performer |
| PLANNED | start | IN_PROGRESS | update | none | | performer = actor (the inspector); start recorded in history |
| PLANNED / IN_PROGRESS | (edit) | same | update | `version` | field rules in section 6 | `updated_by` |
| IN_PROGRESS | pass | PASSED | update | `sample_size`, `passed_count`, `failed_count` (stored or supplied) | `failed_count = 0`; `passed_count + failed_count <= sample_size`; `passed_count >= 1`; completeness rule **D3** | `performed_at` = completion time; performer stays the inspector |
| IN_PROGRESS | fail | FAILED | update | counts as above, finding note (reason) | `failed_count >= 1` **or** a finding note; counts consistent | `performed_at` |
| PLANNED / IN_PROGRESS | cancel | CANCELLED | **execute** | reason | | none |
| PLANNED / IN_PROGRESS | waive | WAIVED | **execute** | reason | meaningful reason; **D4** whether FAILED may also be waived | `performed_by` unchanged; waiver actor in history |
| PASSED / FAILED | reopen | IN_PROGRESS | **execute** | reason | **D5**; previous result preserved in history | clears `performed_at`; counts kept for correction |
| WAIVED / CANCELLED | none | | | | terminal | |

Why no new status: every governance step above maps onto a state that already exists and is already understood by readiness, predictive intelligence and the metrics. Reopening returns to `IN_PROGRESS` rather than inventing `CORRECTED`/`SUPERSEDED`.
Why `WAIVED` stays terminal: a waived inspection is an exception granted on the record; changing it again would mean undoing the exception, which should be a new, audited inspection.
Rejection / invalid results: the domain model's only negative outcome is `FAILED`; no separate "rejected" status is warranted.

## 5. Authorization and permission matrix [proposed]

No new resource or permission. The mapping mirrors INC-20 (routine = `update`, governed = `execute`).

| Capability | Permission on `iam.manufacturing-quality.inspections` | Notes |
|---|---|---|
| List, get, `allowed_transitions` | `read` | |
| Create | `create` | |
| Start, edit while open, pass, fail | `update` | routine inspection work |
| Cancel, waive, reopen | `execute` | governed; reason mandatory |

Rules, all enforced in the service, not only in the route:
1. Authorization is evaluated against the **persisted record's `organization_id`**, never one named in the request (the INC-20 approach). The route gate used by the older routes is evaluated at a request-supplied organization and would lock out plant-scoped users, so the new routes follow the INC-20 transition routes: authentication at the route, everything else in the service.
2. A user needs `read` plus the permission the action requires, at the record's organization.
3. Platform and IAM administrators have **no bypass**: they can act only where the ordinary permission is granted, and the waiver reason and audit apply to them identically.
4. Cross-tenant and unauthorized requests: a record outside the caller's tenant is "not found"; a record in the tenant that the caller cannot read in that organization is also "not found" for `GET` (no disclosure), and refused with 403 plus a denied-audit entry for an action by someone who can read but not act.
5. Seed: `quality.engineer` gains `read, create, update` and `quality.manager` gains `read, create, update, execute` on the **inspections** leaf resource (never on the module root). See the seed note in section 12 and decision **D8**.

### Route-level versus record-level authorization (conflict found)
Existing inspection routes use `canInspectionsAsync(...)` at the request's organization. That is compatible with tenant-wide roles but wrong for organization-scoped roles, and it cannot protect a specific record's organization. The design removes the route gate from the new record routes and keeps it for the list route only (unchanged behaviour), with list filtering addressed in decision **D6**.

## 6. Field-level mutability and server-controlled identity [proposed]

| Field | PLANNED | IN_PROGRESS | PASSED / FAILED | WAIVED / CANCELLED |
|---|---|---|---|---|
| `code`, `inspection_ref`, `tenant_id`, `organization_id`, `created_by`, `created_at` | immutable | immutable | immutable | immutable |
| `inspection_type`, `title`, `requirement_text`, `characteristic_ref` | editable (update) | `title`/`requirement_text` editable; type and characteristic frozen | immutable | immutable |
| `product_object_id`, `product_revision`, `operation_object_id`, `component_object_id` | editable | immutable (the subject of a started inspection does not change) | immutable | immutable |
| `quality_issue_id` | editable | editable (link a finding) | immutable | immutable |
| `sample_size`, `passed_count`, `failed_count`, `result_json` | editable | editable | immutable (reopen to correct) | immutable |
| `metadata_json` | editable | editable | immutable | immutable |
| `status` | only through a transition | only through a transition | only through a transition | terminal |
| `performed_by`, `performed_at`, `updated_by`, `version`, `updated_at` | **server-owned** | **server-owned** | **server-owned** | **server-owned** |

Server-owned means: removed from any request body (the INC-20 `withoutServerFields` approach), stamped from the authenticated actor and the clock. `performed_by` is set to the actor at `start`; `performed_at` at `pass`/`fail`. A legitimate historical attribution (importing past inspections) is **not** supported through ordinary APIs; it would need a separate, explicitly authorized import mechanism (outside INC-21).

Optimistic concurrency: **required**. Every edit and transition needs the current `version`; a missing version is a 400 and a stale one a 409.

## 7. Audit and history design [proposed]

Reuse, do not rebuild:
- **History:** the existing immutable `quality_status_history` table (INC-20), with `entity_type = 'quality_inspection'`. One row per transition: action, from/to, reason, actor, versions, time, plus `detail_json` carrying the recorded result (sample size, counts, finding note) so a **reopen/correction preserves the previous result** without a second table. Editing results while in progress is not a status change and is audited, not historied.
- **Audit:** `manufacturing-quality.inspection.transition` (success), `manufacturing-quality.inspection.transition.denied` (refusals, machine reason, no record content), `manufacturing-quality.inspection.update` for plain edits (changed field names, not values). Action names avoid words that the audit classifier maps to a READ (lesson from INC-20B: any name containing "read"); the existing names do not, and a static test guards it.
- **Events:** keep `QualityInspectionRecorded` for outcomes (pass, fail, waive, cancel) and add **one** event type, `QualityInspectionStatusChanged`, for every transition (payload: ref, from, to, action, version, reopened flag; never the reason or the findings). Registered in `constants.js` and ensured by the existing foundation (see **D7**).
- **Notifications:** reopen, cancel and waive notify the creator, the inspector and the linked issue's creator through the existing `deliverDirect` path, idempotency key `quality:inspection:<id>:<action>:<version>:<recipient>`, never the actor, never rolling back the transition (INC-20 behaviour).
- **Readiness:** a transition that moves an inspection across the "pending/failed" versus "passed/waived" boundary invalidates the affected product's evaluations through the INC-20 helper, with the explicit state-change audit entry from INC-20A/B.
- **Transactions:** the guarded update, the history row and the success audit are written in one transaction; event, readiness invalidation and notifications run after commit and are best effort.

## 8. Concurrency and transaction design [proposed]
Identical to INC-20, with inspection columns added to the guarded `UPDATE`:
`UPDATE quality_inspections SET status = ?, performed_by = ?, performed_at = ?, sample_size = ?, passed_count = ?, failed_count = ?, result_json = ?, version = ?, updated_by = ?, updated_at = ? WHERE id = ? AND version = ? AND status = ?`.
- Zero rows changed means 409 with no history, success audit, event, notification or readiness change.
- Plain edits also use the guarded form (`WHERE ... AND version = ? AND status = ?`) and require the version. This is stricter than the INC-20 plain-edit path for issues and actions, whose version check is optional and whose update is unguarded; INC-21 should not copy that gap. Aligning the INC-20 plain edits is a separate small follow-up and is **not** part of INC-21.
- Duplicate completion is impossible: `pass`/`fail` start from `IN_PROGRESS` only, and a second concurrent completion finds a changed status/version.

## 9. Waiver governance [proposed]
A waiver is a **lifecycle transition** (`waive`: PLANNED/IN_PROGRESS to WAIVED), not a separate record or workflow:
- It already exists as a status that readiness and metrics understand. A separate waiver object would need a new table and would duplicate the V&V waiver module (`vv_waivers`), which this phase does not use and has no dependency on: readiness reads only `quality_inspections.status`.
- Requirements (INC-20 D11): `execute` permission at the record's organization, a meaningful reason, authenticated actor, audit and history, no administrator bypass. Added: the reason is shown in the inspection detail, notifications go to creator and inspector, and readiness is invalidated.
- Open points: whether a **FAILED** inspection may be waived (**D4**), and whether the waiver must be by someone other than the creator/inspector (**D2**; INC-20's separation-of-duties setting could be reused, but no policy has been approved).
- Integration with the V&V waiver workflow stays out of scope; a later increment could link `quality_status_history` to a `vv_waivers` reference without schema change here.

## 10. API changes [proposed]
All in `router-manufacturing-quality.js` and `quality.js`/`governance.js`, following the INC-20 shapes.

| Method and path | Behaviour |
|---|---|
| `GET /inspections` | unchanged filters; items gain `allowed_transitions`; list scoping per **D6** |
| `GET /inspections/:ref` **new** | read at the record's organization; 404 for missing, other-tenant or unreadable; returns the inspection with `allowed_transitions` and `version` |
| `POST /inspections` | creates `PLANNED` only (400 for another status); `performed_by`, `performed_at`, `status` ignored/refused; `organization_id` validated to the tenant; service-level `create` check; `created_by` stamped |
| `PUT /inspections/:ref` **new** | plain edits per section 6; `version` required; refuses a status change in the same request (as INC-20); 409 on a terminal record ("reopen it first") |
| `POST /inspections/:ref/transition` **new** | body `{ action, version, reason?, sample_size?, passed_count?, failed_count?, result?, finding_note? }`; returns the updated inspection with `allowed_transitions`; errors reuse the INC-20 refusal shape (`code`, `reason`) |
| `GET /inspections/:ref/history` **new, optional** | the immutable history rows for the inspection (read permission); see **D1** |

Error vocabulary: reuse `QualityRefusal` reasons (`invalid_state`, `version_required`, `reason_required`, `immutable`, `permission`) and add `results_incomplete`, `results_inconsistent`.

## 11. Frontend changes [proposed]
Files: `ManufacturingQualityPage.jsx` (Inspections tab), `QualityTransitionDialog.jsx` (extended), `api.js`, new tests; follow the INC-20 issue/action panel.
- **List:** existing `DataState` loading/empty/error/retry; status filter; row "Open".
- **Detail panel:** fields, status badge, performer and completion time, history list; **read-only banner** for PASSED/FAILED/WAIVED/CANCELLED with the reason of any waiver/cancellation; a "Reopen to correct" action where allowed.
- **Controlled editing:** inputs enabled only per the section 6 matrix; Save sends `version`; a 409 shows "This inspection changed. Refresh and try again" and keeps the user's input.
- **Actions:** buttons come from `allowed_transitions` only (nothing governed is shown without `execute`). Start, Pass, Fail, Cancel, Waive, Reopen.
- **Dialogs:** `QualityTransitionDialog` gains a results section (sample size, passed, failed, finding note) used by Pass/Fail, and the reason section for Cancel/Waive/Reopen, with the same client hints and the server as the judge.
- **Create form:** the status select is removed (always PLANNED); a "Record a finished inspection" shortcut depends on **D3**.
- **Authorization awareness:** also covers the case where the user lacks `read` on the tab (existing 403 state).

## 12. Database, schema and migration changes [proposed]
1. **Widen one CHECK** on `quality_status_history.entity_type` to include `quality_inspection`. Additive and backward compatible: existing rows are unaffected. Implemented in `schema.sql` as `ALTER TABLE ... DROP CONSTRAINT IF EXISTS quality_status_history_entity_type_check; ALTER TABLE ... ADD CONSTRAINT ... CHECK (entity_type IN (...))` and a `SCHEMA_VERSION` bump in `db.js` (the constraint name is the PostgreSQL default and should be confirmed against a built database before coding). Rollback: restore the narrower CHECK (only possible while no inspection history rows exist, otherwise keep the wider one).
2. **Optional (not recommended)**: `plant_id` on `quality_inspections`. Authorization already keys on `organization_id`, as it does for issues and actions (`plant_id` on issues is informational). See **D6**.
3. **Event type registration:** one new code in `constants.js` (`MANUFACTURING_QUALITY_EVENT_TYPES`) if **D7** is approved; `ensureManufacturingQualityEventTypes` creates it idempotently.
4. **Seed:** add the inspections leaf grants to the two Quality role definitions in `seed.js` for new installs. **Existing installs already created the roles**, and the seed never overwrites existing roles, so their roles lack inspection grants until a tenant adds them (documented step) or an explicit one-off reconcile is approved (**D8**).
5. No backfill. Existing inspections (including those created already finished) have no history and keep their status; they are treated like INC-20 legacy records (no fabricated history).

## 13. Reuse of INC-20 components (verified paths)
| Reused | Path | Change needed |
|---|---|---|
| Pure planner pattern, `QualityRefusal`, reason rules, `allowedTransitions` | `server/services/manufacturing-quality/transitions.js` | add `INSPECTION_TRANSITIONS` and `planInspectionTransition`; extend `allowedTransitions` for the `inspection` kind |
| Governed service path (permission at record organization, guarded update, history, audit, after-commit event/readiness/notifications, `decorateAsync`) | `server/services/manufacturing-quality/governance.js` | add an `inspection` entry to `KIND` (table, columns, resource, ref column) and result-column handling; reuse `transitionRow[Async]`, `guardPlainEdit[Async]`, `withoutServerFields`, `invalidateReadiness`, `notify*` |
| Status history | `quality_status_history` | widen the CHECK only |
| Readiness invalidation and its audit | `invalidateReadiness` in `governance.js`, `auditReadinessStale` in `events.js` | none (generalise the source record label) |
| Transition dialog | `web/src/components/QualityTransitionDialog.jsx` | add a results section |
| Page pattern | `ManufacturingQualityPage.jsx` issue and action panels | copy for the inspection panel |
| Roles and seed block | `server/seed.js` Quality roles | add the inspections resource |
No second governance framework is introduced.

## 14. Security, tenant and plant-scoping considerations
- **Disclosure:** `GET` by reference must be "not found" for other tenants and for unreadable organizations; `allowed_transitions` is computed from the caller's real permissions.
- **Forgery:** `performed_by`, `performed_at`, `status` and `organization_id` in a body are ignored/validated; a `performed_by` naming another tenant's user is impossible once the server stamps it.
- **Plant scoping:** inspections have `organization_id` only. A plant is an organization in this platform, so organization-subtree authorization is the plant scoping. The list route is still tenant-wide unless **D6** is approved.
- **Administrators:** no bypass; waivers by administrators are audited exactly like anyone else's.
- **Quality gate integrity:** because readiness treats `WAIVED` as passing, the waiver is the most security-relevant transition; hence `execute`, reason, history, notification and readiness invalidation.
- **Legacy:** inspections that were created already finished keep their status; their `performed_by` values cannot be trusted and are shown as recorded, not verified. No history is invented.

## 15. Test strategy
**DB-free (new `quality-inspection-transitions.test.js`, extending the INC-20 style):** the declarative model (every transition from/to valid, terminal states without exits); `planInspectionTransition` matrix (every state x action allowed/refused); completion rules (counts, `failed_count` vs PASSED/FAILED, sample sizes, missing data); reason rules for cancel/waive/reopen; field-mutability table; server-field stripping; `allowedTransitions` by permission; static guards (no path bypasses the planner, identity never read from the body, guarded update predicate, no word "read" in new audit action names).
**PostgreSQL integration (new `quality-inspections.test.js`, sync and async):** retrieval by reference (found, missing, other tenant, unreadable organization); create hardening (initial status only, forged identity, organization validated, service-level create check); plain edits by state (allowed, refused, terminal immutable, version required/stale); every transition with persisted history, audit, event; completion consistency; waiver (execute, reason, admin gets no bypass, readiness invalidated, notification, audit/history); reopen preserving the previous result; concurrency (simultaneous completion: one 200, others 409, one history row, one audit); denial auditing; role grants (extended `quality-roles.test.js`); readiness audit rows; regression of INC-20 suites and the fixtures that create inspections already finished.
**Frontend:** component tests for the list, detail, read-only banner, results dialog validation, waiver dialog reason, 409 handling, double-click protection, authorization-aware actions.
**Acceptance** is expressed per row in the traceability matrix below.

## 16. Requirements traceability matrix
| Req | Requirement | Implementation area | Acceptance test |
|---|---|---|---|
| A1 | Retrieve by reference | `router` GET `/inspections/:ref`; `quality.js` get + record-org read check | found / missing 404 / other tenant 404 / unreadable org 404 |
| A2 | Scoped lists, tenant and plant isolation | list route; **D6** | other tenant sees none; organization-scoped user sees only permitted rows (if D6) |
| A3 | No disclosure to unauthorized | service read check | unauthorized and cross-tenant return the same not-found |
| B1 | Which fields update | section 6 table; `governance.js` plain edit | per-state edit matrix tests |
| B2 | Immutable after completion | `guardPlainEdit` | PUT on PASSED/FAILED/WAIVED/CANCELLED is 409 |
| B3 | Server-controlled identity | `withoutServerFields`, stamps | forged `performed_by`/`status`/`organization_id` ignored |
| B4 | Version checks | guarded update | missing 400, stale 409 |
| C1 | Creation | create hardening | only PLANNED |
| C2 | In-progress recording | `start` + edit | counts editable only while IN_PROGRESS |
| C3 | Completion and validation | `pass`/`fail` planner | consistency matrix |
| C4 | Failed/invalid results | `fail` | requires failed count or note |
| C5 | Reopen / correction | `reopen` (D5) | previous result in history; reason required |
| C6 | Invalid/unauthorized transitions refused | planner + permission | 409 / 403 matrix, denied audit |
| D1 | Acting user from the session | stamps | `performed_by` equals the actor |
| D2 | Permissions for read/create/update/complete/waive | section 5 | role tests |
| D3 | Record-organization authorization | `hasPermission(... row.organization_id)` | scoped-role tests |
| D4 | Route vs record authorization conflict | no route gate on record routes | plant-scoped user succeeds |
| D5 | No admin bypass | ordinary permissions only | admin without grant is refused |
| E1 | History for create/updates/transitions | `quality_status_history` | rows per transition |
| E2 | Actor, time, previous/new state | history + audit | field assertions |
| E3 | Reasons for exceptional operations | planner | missing/short reason 400 |
| E4 | Immutable history, audit in transaction | triggers; one transaction | edit/delete refused; rollback leaves nothing |
| F1 | Concurrency | guarded update | simultaneous transitions: one wins |
| F2 | No duplicate completion/history/audit | status+version predicate | exactly one of each |
| G1 | Waiver: execute, reason, audit, no bypass | `waive` transition | role/reason/admin tests |
| G2 | Waiver as transition not subsystem | matrix | no new table |
| H1 | List/detail/edit/complete/waive UI | page and dialog | component tests |
| H2 | Read-only after completion | detail panel | banner and disabled inputs |
| H3 | Loading/empty/error/conflict states | `DataState`, dialog | tests per state |

## 17. Phased implementation plan (each stage independently executable and testable)
| Stage | Content | Files | Done when |
|---|---|---|---|
| 0 | Foundations: widen history CHECK + `SCHEMA_VERSION`; `inspection` model and planner in `transitions.js`; DB-free tests | `schema.sql`, `db.js`, `transitions.js`, new DB-free test | planner tests green; schema builds on the dedicated instance |
| 1 | Read path: `GET /inspections/:ref`, record-organization read check, list decoration, 404 semantics | `quality.js`, `governance.js`, router | retrieval and isolation tests green |
| 2 | Create and edit hardening: PLANNED only, server-owned identity, organization validation, service-level create/update checks, guarded plain edits, immutability | `quality.js`, `governance.js`, router; update fixtures that create finished inspections | edit-matrix tests; existing suites adapted deliberately |
| 3 | Transitions: start, pass, fail, cancel, waive, reopen, with history, audit, events, readiness invalidation, notifications | `governance.js`, `events.js`, `constants.js`, router | full transition and concurrency tests |
| 4 | Roles and seed: inspection grants on the two Quality roles; documentation; upgrade note (**D8**) | `seed.js`, docs, `quality-roles.test.js` | exact-grant and capability tests |
| 5 | UI: list, detail, dialogs, read-only presentation, conflict handling | `ManufacturingQualityPage.jsx`, `QualityTransitionDialog.jsx`, `api.js`, tests | component tests, build |
| 6 | Verification: PostgreSQL integration and regression of INC-20 and Quality suites; report | tests | all green on the dedicated instance |
Stages 0-2 can ship without 3, leaving inspections hardened but still without completion (not recommended: G3 would remain). Stage 3 depends on 0-2; stage 5 on 3; stage 4 is independent after 0.

## 18. Risks, dependencies and unresolved decisions

### Decisions requiring approval
| ID | Decision | Options | Recommendation |
|---|---|---|---|
| D1 | Expose history through the API | none / `GET /inspections/:ref/history` | expose it (read permission) |
| D2 | Waiver independence | no rule / waiver actor differs from creator and inspector (reuse the separation setting) | no rule in INC-21; revisit with a policy |
| D3 | Creation of finished inspections and completeness | PLANNED only, with a 3-click UI shortcut / allow "record a finished inspection" in one call by an `update` holder; require `passed + failed = sample_size` or only `<=` | PLANNED only; completion needs counts; require `passed + failed = sample_size` for PASSED |
| D4 | May a FAILED inspection be waived | yes (concession) / no (retest or raise an issue) | no; retest, or resolve through a quality issue disposition |
| D5 | Correction of a completed result | governed reopen with reason / immutable, retest only | governed reopen (`execute`, reason, previous result kept) |
| D6 | List and plant scoping | tenant-wide as today / filter lists to organizations the caller can read / add `plant_id` | filter lists by readable organizations as a later stage; no `plant_id` |
| D7 | New event type `QualityInspectionStatusChanged` | add / reuse `QualityInspectionRecorded` | add one event type |
| D8 | Existing Quality roles lack inspection grants | documented manual step / one-off idempotent reconcile for roles that hold the issue and action grants and none on inspections | documented step; reconcile only if you want it |
| D9 | Meaning of `performed_at` | completion time / start time | completion time (start is in the history) |

### Risks and dependencies
- **Fixtures:** existing tests and demo flows create inspections already `PASSED`/`FAILED` (`manufacturing-quality.test.js`, `manufacturing-quality-api.test.js`, `cross-stage-e2e.test.js`, `workspace-api.test.js` and web fixtures). Stage 2 breaks them by design; they must be updated deliberately, not weakened.
- **Readiness coupling:** completing inspections will change readiness results; invalidation must not create churn (reuse the boundary rule).
- **Legacy data:** inspections created finished have unverified `performed_by` and no history; they remain readable and immutable.
- **Schema change:** only the CHECK widening; the test harness rebuilds templates on the version bump, and a disposable seed template must be refreshed if `seed.js` changes without a version bump.
- **Dependencies:** INC-20 transition/governance code (read, not modified), the audit classifier behaviour (guarded by a static test), and the dedicated PostgreSQL instance for verification.
- **Out of scope:** V&V waiver integration, automatic issue creation from a failed inspection, import of historical inspections, and aligning INC-20 plain edits with the stricter concurrency used here.
