# INC-20: Quality management governance and status-transition design

Status: **design for product-owner approval. No code, schema, permission or seed data was changed.**
Written for: the product owner (decisions in section 11) and the engineers who will implement INC-20 and INC-21.
Evidence: read from the repository, plus the INC-19 runs against the dedicated PostgreSQL test instance. Nothing new was executed against a database for this document. Statements marked **(observed)** were seen at runtime in INC-19; **(code)** means read in source only.

## 1. Executive summary

The Quality module (`server/services/manufacturing-quality`) records issues, corrective actions and inspections, but it **does not govern their lifecycle**. It validates that a status is a known value and applies three narrow rules; everything else is allowed.

Confirmed by code and by INC-19 runs:
- Any user who may *update* an issue can set any status, including reopening a `CLOSED` issue, with no reason and no record of why. **(observed)**
- Any user who may *update* an action can move it `OPEN -> CLOSED`, skipping implementation and verification. **(observed)** Existing tests assert the permissive paths (`OPEN -> RESOLVED` for issues, `OPEN -> VERIFIED` for actions).
- Inspections can only be created. There is no update, so an inspection cannot be started, completed, cancelled or waived afterwards. **(observed)** The "finished inspections are locked" claim in INC-17 was wrong: nothing locks them, there is simply nothing to edit them with.
- The "who" fields (`verified_by`, `performed_by`, `detected_by`) are taken from the request body, not from the signed-in user. **(code)**
- Status history is not stored. The audit row for an update says only `{ code }`; the status event carries from/to but no reason. **(code)**
- Updates are read-then-write with an optional version check and no status or version condition on the `UPDATE`. Two simultaneous transitions can both succeed and the last one wins. **(code)**

The proposal: an explicit, data-driven **transition matrix** per object, enforced in the service layer for both the sync and async paths and for every route (including the existing `PUT`), with reasons for the risky transitions, a guarded atomic update, a persisted status history, and audit/event records that name the actor, previous and new status, action and reason. It reuses the existing permissions (`update` for routine progress, `execute` for governed steps) and the existing audit and event services. It needs one additive table for history (decision D1) and no change to the status vocabularies or CHECK constraints.

Inspection update and completion are deliberately kept for INC-21.

Eleven product decisions are listed in section 11. Several defaults below are marked *proposed*; none is an approved policy.

## 2. Existing Quality architecture

| Layer | Implementation |
|---|---|
| UI | `web/src/pages/ManufacturingQualityPage.jsx` (tabs: Overview, Quality issues, Inspections, Corrective actions, Release readiness, Summaries, Configuration). `QualityWorkspacePage.jsx` (`/quality`) is read-only: attention lists and links. `AiManufacturingQualityPage.jsx` is the AI view. My Work lists corrective actions owned by the user (read-only, no actions) |
| UI status control | A free `<select>` of **all** statuses plus a disposition select, then "save" (`mq.updateIssue`, `mq.updateCorrectiveAction`). No reason field, no per-state buttons. The UI offers every status regardless of the current one |
| API | `router-manufacturing-quality.js`, mounted at `/api/manufacturing-quality` and `/api/v1/manufacturing-quality`. Issues: `GET/POST /issues`, `GET/PUT /issues/:ref`. Inspections: `GET /inspections` (list) and `POST /inspections` only. Actions: `GET /corrective-actions` (list), `POST /corrective-actions`, `PUT /corrective-actions/:ref` (no get-by-reference). Readiness, summaries, metrics, config |
| Authorization | Route middleware only: `canAsync(resource, action)` on `iam.manufacturing-quality.issues|inspections|corrective-actions` with `read|create|update`. The organization used for the check comes from the request (body/query `organization_id`), not from the record **(code)**. The services contain helpers (`requireMqAction`) that the quality functions do not call |
| Service | `quality.js`: `normalizeIssueInput`, `createQualityIssue`, `updateQualityIssue`, the inspection create functions, `normalizeActionInput`, `createCorrectiveAction`, `updateCorrectiveAction`, each with a sync and an async twin. Updates use `assertVersion` (`requirements/sql.js`) and `updateRow` |
| Database | `quality_issues`, `quality_inspections`, `quality_corrective_actions` (+ readiness tables). Status values are CHECK-constrained and match the application vocabulary. Each row has `version`, `created_by`, `updated_by`, `tenant_id`, `organization_id`. No history table |
| Audit | `writeAudit[Async]`: `manufacturing-quality.issue.create|update`, `...inspection.create`, `...corrective-action.create|update`, with `details: { code }` (+ severity on create) |
| Events | `QualityIssueCreated`, `QualityIssueStatusChanged` (from/to), `QualityInspectionRecorded` (only when created in a terminal status), `CorrectiveActionChanged` (from/to). Best-effort through the shared event framework |
| Workflow / lifecycle | None. Quality does not use the workflow engine, the lifecycle engine, approvals or delegation |
| Consumers of quality status | Release readiness (`ACTIVE_ISSUE_STATUSES`, `OPEN_ACTION_STATUSES`), predictive intelligence, summaries/metrics, My Work. Readiness evaluations are **not** marked stale when an issue changes: `markReadinessStale` is only reachable through its own endpoint |
| Tests | `manufacturing-quality.test.js` (19), `manufacturing-quality-api.test.js` (14) on PostgreSQL; frontend `ManufacturingQualityPage.test.jsx`, workspace tests. They assert `OPEN -> RESOLVED` and `OPEN -> VERIFIED` succeed |

Where transition decisions are made today: **only** in `normalizeIssueInput` / `normalizeActionInput` (backend). The frontend enforces nothing and hides nothing. That is the right place for rules, but the rules are almost empty.

## 3. Object and status inventory

### 3.1 Quality issue (`quality_issues`; also the non-conformance)
The repository has no separate non-conformance object: a non-conformance is a quality issue with `issue_type = NONCONFORMANCE` (other types: DEVIATION, COMPLAINT, DEFECT, OBSERVATION). **Existing implemented behaviour:**
- Statuses: `OPEN, INVESTIGATING, CONTAINED, RESOLVED, CLOSED, CANCELLED`. Active (counts against readiness): OPEN, INVESTIGATING, CONTAINED. "Closed" group in code: RESOLVED, CLOSED.
- Initial status: `OPEN` by default, but **create accepts any status**, including `CLOSED` (with a disposition).
- Transitions: any status to any status. One rule: RESOLVED/CLOSED need a disposition (`USE_AS_IS, REWORK, REPAIR, SCRAP, RETURN_TO_SUPPLIER, SORT`).
- Who: anyone with `issues:update`.
- Required fields: `title`; a disposition for RESOLVED/CLOSED.
- Reason/comment: none exists anywhere.
- Audit/event: audit `issue.update` without status; `QualityIssueStatusChanged` emitted when status **or disposition** changes.
- Missing: transition graph, reasons, reopen rule, actor-derived fields, verification of linked actions before closing, cancellation rule, history, atomicity.

### 3.2 Corrective / preventive action (`quality_corrective_actions`)
- Statuses: `OPEN, IN_PROGRESS, IMPLEMENTED, VERIFIED, CLOSED, CANCELLED`; types CORRECTIVE, PREVENTIVE, CONTAINMENT; effectiveness `'' | EFFECTIVE | NOT_EFFECTIVE | PENDING`.
- Initial: OPEN (create also accepts any status).
- Transitions: any to any. One rule: `VERIFIED` needs `effectiveness` EFFECTIVE or NOT_EFFECTIVE (409 `INVALID_TRANSITION`).
- Who: anyone with `corrective-actions:update`.
- Fields: `owner_user_id`, `due_at`, `implemented_at`, `verified_at`, `verified_by` are **caller-supplied**; nothing sets them from the actor or the transition.
- Reason: none. Evidence: free array, optional.
- Missing: graph, implemented/verified stamps from the server, verifier independent of the implementer, closure rule (CLOSED does not require VERIFIED), linkage to the parent issue's status.

### 3.3 Inspection (`quality_inspections`)
- Statuses: `PLANNED, IN_PROGRESS, PASSED, FAILED, WAIVED, CANCELLED` (terminal: PASSED, FAILED, WAIVED, CANCELLED).
- Creation: any status, including terminal ones; terminal creation publishes `QualityInspectionRecorded`. Result fields: `sample_size`, `passed_count`, `failed_count` (sum cannot exceed sample), `result_json`, `performed_by`, `performed_at` (caller-supplied).
- Update: **none** (no route, no service function). `immutableRecord` exists in the error catalogue and is never used here.
- Missing: everything after creation; see section 10.

### 3.4 Not in the repository
No separate Non-Conformance Report, CAPA header, or 8D object exists. Do not add one; "CAPA" is the pair issue + corrective/preventive actions.

## 4. Current versus missing behaviour

| Area | Implemented | Missing / wrong | Class |
|---|---|---|---|
| Status vocabulary | Fixed lists + CHECK constraints | none | implemented |
| Issue transitions | Any to any | Graph, reasons, reopen rule | **Confirmed defect (INC-19)** |
| Action transitions | Any to any (VERIFIED needs effectiveness) | Graph, step order, closure rule | **Confirmed defect (INC-19)** |
| Reopen CLOSED issue | Allowed, silent | Reason, permission, count, notification | **Confirmed defect** |
| Inspection update/complete | Not possible | Everything after create | **Confirmed defect (INC-19)** |
| Actor-derived stamps | Caller-supplied `verified_by`, `performed_by`, `detected_by` | Server must set them | Proposed (security-relevant) |
| History | None | Persisted from/to/actor/reason/time | Proposed |
| Concurrency | Optional version check; unguarded `UPDATE` | Guarded atomic claim | Proposed |
| Authorization | Route-level `update` for everything | Governed steps, record-organization check | Proposed |
| Denied-action audit | Platform `authz.deny` only | Business-rule refusals audited | Proposed |
| Downstream | Readiness reads status | Readiness not marked stale on change | Proposed (decision D9) |
| Create | Any initial status | Always OPEN / OPEN / PLANNED (or "record") | Proposed (D8) |
| GET missing issue | Fixed in INC-19: 404 | n/a | resolved |

## 5. Proposed status-transition matrices

Conventions: *update* / *execute* are the existing permissions on the object's resource. "Reason" means free text of at least 10 characters and at most 2000 containing a letter or digit (same shape as the Change Board and reassignment reasons). Every row writes audit + history + event (section 8). All rows require the current status to match (guarded update, section 9) and the record to be in the actor's tenant.

### 5.1 Quality issue
| Current | Action | Target | Authorization | Mandatory inputs | Validation | Audit |
|---|---|---|---|---|---|---|
| (new) | create | OPEN | create | title | status ignored/refused if not OPEN | create (exists) |
| OPEN | start-investigation | INVESTIGATING | update | none | | yes |
| OPEN | contain | CONTAINED | update | containment note *(proposed)* | | yes |
| INVESTIGATING | contain | CONTAINED | update | containment note *(proposed)* | | yes |
| CONTAINED | resume-investigation | INVESTIGATING | update | reason | | yes |
| INVESTIGATING / CONTAINED | resolve | RESOLVED | update | disposition + resolution note | disposition in vocabulary | yes |
| OPEN | resolve (fast track) | RESOLVED | update | same | **D2**: allow only for LOW/MEDIUM, or not at all | yes |
| RESOLVED | close | CLOSED | **execute** | closure comment (D4) | every linked corrective action is VERIFIED, CLOSED or CANCELLED (D3); closer differs from resolver (D5) | yes |
| RESOLVED | reopen | INVESTIGATING | **execute** | reason | | yes + reopen counter |
| CLOSED | reopen | INVESTIGATING | **execute** | reason | allowed at all? (D6) | yes + reopen counter |
| OPEN / INVESTIGATING / CONTAINED | cancel | CANCELLED | **execute** | reason | raised in error / duplicate | yes |
| CANCELLED | none | - | - | - | terminal | - |

Disposition and other non-status fields: editable with *update* while the issue is not CLOSED/CANCELLED; the status field is rejected on the generic `PUT` unless it equals the current status (so no route bypasses the matrix).

### 5.2 Corrective / preventive action
| Current | Action | Target | Authorization | Mandatory inputs | Validation | Audit |
|---|---|---|---|---|---|---|
| (new) | create | OPEN | create | title, parent issue not CLOSED/CANCELLED | | yes |
| OPEN | start | IN_PROGRESS | update | owner assigned *(D7)* | | yes |
| OPEN / IN_PROGRESS | cancel | CANCELLED | **execute** | reason | | yes |
| IN_PROGRESS | implement | IMPLEMENTED | update | implementation note; evidence recommended | server sets `implemented_at`; records implementer | yes |
| IMPLEMENTED | verify | VERIFIED | **execute** | effectiveness EFFECTIVE or NOT_EFFECTIVE, verification note | server sets `verified_by/at`; verifier differs from implementer and owner (D5) | yes |
| IMPLEMENTED | return-to-work | IN_PROGRESS | update | reason | | yes |
| VERIFIED | close | CLOSED | **execute** | none | only if EFFECTIVE (D10: NOT_EFFECTIVE must return to work or spawn a new action) | yes |
| VERIFIED | reopen | IN_PROGRESS | **execute** | reason | | yes |
| CLOSED | reopen | IN_PROGRESS | execute | reason | allowed at all? (D6) | yes |
| CANCELLED | none | - | - | - | terminal | - |

### 5.3 Inspection (design only; implemented in INC-21)
| Current | Action | Target | Authorization | Mandatory inputs | Validation |
|---|---|---|---|---|---|
| (new) | plan / record | PLANNED, or a terminal status when recording a finished one (D8) | create | title, type | |
| PLANNED | start | IN_PROGRESS | update | none | server sets performer/start |
| IN_PROGRESS | pass | PASSED | update | sample size, counts | `failed_count = 0` |
| IN_PROGRESS | fail | FAILED | update | counts, finding note | `failed_count > 0` or a reason |
| PLANNED / IN_PROGRESS | cancel | CANCELLED | execute | reason | |
| PLANNED / IN_PROGRESS | waive | WAIVED | execute | reason; linked waiver if the V&V module is used (D11) | |
| PASSED / FAILED / WAIVED / CANCELLED | none | - | - | - | terminal; a retest is a new inspection |

## 6. Role and authorization matrix

No new resource or permission is required for the proposal:

| Capability | Permission | Notes |
|---|---|---|
| Read | `issues|inspections|corrective-actions : read` | unchanged |
| Create | `... : create` | unchanged |
| Routine progress (start, contain, resolve, implement, return-to-work) | `... : update` | the existing permission |
| Governed steps (close, reopen, cancel, verify, waive) | `... : execute` | `execute` exists on these resources and is used by no quality route today; held today by platform and IAM administrators through the module root grant |

Enforcement requirements (all server-side; the UI only reflects them):
1. The transition endpoint authorizes against the **record's organization**, not an organization named in the request. The existing routes take the organization from the request body/query, which a caller can influence; this is the same defect class fixed for reassignment in INC-18B.3B. The existing `PUT` should be moved to the same check.
2. Tenant: records are looked up by `tenant_id`; another tenant gets 404 (verified in INC-19 for update).
3. Segregation of duties (D5) is evaluated from persisted history, never from the request.
4. Platform administrator status confers nothing beyond the ordinary permission: the same rules and the same refusals apply (consistent with INC-18).
5. A pure `planIssueTransition` / `planActionTransition` module (like `change/decisions.js`) holds the matrix so sync and async twins, tests and the UI's "available actions" response share one definition.
6. The generic `PUT` and `POST` routes may not change status except through the planner; create accepts only the initial status.
7. The API returns the allowed next actions for a record (`allowed_transitions` with reasons for the unavailable ones) so buttons reflect the server, as done for approvals.

## 7. Closure and reopening governance (the assessment asked for)

| Question | Proposal | Needs approval |
|---|---|---|
| Is a reason mandatory to close an issue? | Closure comment: yes for HIGH/CRITICAL, optional otherwise *(proposed)* | D4 |
| Is a reason mandatory to reopen? | **Yes, always** | - |
| Is resolution evidence required? | Disposition always (existing rule); resolution note always; attachments optional | D3 |
| Are corrective actions required before closing? | At least verify/close/cancel of all linked actions; whether HIGH/CRITICAL issues must have at least one action is a policy choice | D3 |
| Is verification required? | Yes for actions (EFFECTIVE/NOT_EFFECTIVE) before action closure. For issues: implicit through the actions | D3 |
| Effectiveness assessment | Required at VERIFY; NOT_EFFECTIVE blocks closure | D10 |
| Who may close / reopen | `execute` holders | D5, D6 |
| Verifier different from implementer | Proposed default **yes**, same person may not implement and verify the same action | D5 |
| Closer different from resolver | Proposed default yes for HIGH/CRITICAL | D5 |
| Can a CLOSED issue be reopened | Proposed: yes, with reason and `execute`, returns to INVESTIGATING, counted | D6 |

## 8. Audit and event requirements

Reuse `writeAudit[Async]` and `publishManufacturingQualityEvent[Async]`; add no new mechanism.

- **Success audit** `manufacturing-quality.<object>.transition`: actor (from the request, not the body), `from`, `to`, `action`, `reason`, `version_before/after`, record ref, and for issues the reopen count. The existing `*.update` audit remains for non-status edits.
- **Refused transitions** (invalid transition, missing reason, segregation of duties, linked actions open, stale version): audit `manufacturing-quality.<object>.transition.denied` with a machine reason, mirroring `workflow.approval.<decision>.denied`. Permission refusals continue to use the platform `authz.deny` record.
- **History table** (D1): one row per transition with entity type/id/ref, action, from, to, reason, actor id and username, created_at, version, tenant and organization.
- **Events**: keep `QualityIssueStatusChanged` / `CorrectiveActionChanged` (from/to) and add `action` and `reopen` flag to the payload; reason text stays out of the event payload (events fan out to other systems). Event emission stays best-effort and must not roll back a valid transition.
- **Readiness**: when an issue enters or leaves an active status for a product, mark that product's readiness evaluations stale through the existing `markReadinessStale` (D9).
- **Notifications**: reopen and cancel notify the issue creator and action owner through the platform notification service, with the same failure handling as the approval notices (never rolls back) (D9).

## 9. Database and concurrency considerations

- **Status constraints:** the CHECK constraints already match the vocabularies. The matrix is application logic over the existing values, so **no status schema change** is needed and no value is added.
- **History (D1):** an additive table (for example `quality_status_history`) added to `schema.sql` with `CREATE TABLE IF NOT EXISTS`, plus the `SCHEMA_VERSION` bump that the test harness uses to rebuild templates. No backfill is possible: older records simply have no history before the release. Alternative with no migration: audit rows only (weaker queries, retention-dependent).
- **Optional columns:** `closed_at/closed_by/reopen_count` on issues are convenient but derivable from history; recommend not adding them.
- **Concurrency:** replace read-then-write with a guarded `UPDATE ... WHERE id = ? AND status = ? AND version = ?`; zero rows changed is a 409 with no history, audit-of-success, event or stamp. The `version` becomes **required** on transitions (today omitting it silently disables the check). The history insert and the status update go in one transaction (`transaction` / `transactionAsync` exist); the event publish stays outside it.
- **Server stamps:** `implemented_at`, `verified_at`, `verified_by`, `performed_by` set in the same statement from the signed-in user and the clock.
- **Existing data:** every existing row is in a status the matrix recognises; nothing is rewritten. Records already CLOSED without a resolution note or an unverified linked action are not retroactively invalid; rules apply to the next transition only.
- **Test impact:** existing tests that move `OPEN -> RESOLVED` and `OPEN -> VERIFIED` must be deliberately updated, not weakened.
- **Not required:** new indexes beyond (`entity_type`, `entity_id`, `created_at`) on the history table.

## 10. Inspection functionality gap assessment

| Item | Finding |
|---|---|
| Create | `POST /inspections` accepts a status, result counts and performer, validated for count consistency and the optional issue link |
| Update | No route, no service function, no UI. There is not even a get-by-reference route; `PUT /inspections/:ref` returns 404 **(observed)** |
| Why completion is impossible | Completion was designed as "record the finished result at creation". The UI form therefore asks for the final status up front (default PLANNED), and nothing moves PLANNED / IN_PROGRESS forward |
| Result fields | `sample_size`, `passed_count`, `failed_count`, `result_json`, `performed_by`, `performed_at`, `characteristic_ref` |
| Validation | enum for type/status, counts not exceeding the sample; no rule tying the status to the counts |
| Authorization | `inspections: read|create` only; no `update` route |
| Audit/event | create audit; `QualityInspectionRecorded` only for a terminal status at creation |
| Consumers | readiness (`INSPECTIONS_COMPLETE`), predictive (failed inspections), summaries |
| Recommended INC-21 scope | Separate: an update/transition endpoint using the matrix in 5.3, locking of terminal inspections (`immutableRecord`), result recording with consistency rules, server-set performer/time, waiver rule (D11), optional "fail opens an issue" (decision), audit/event/history, UI actions for start/pass/fail/cancel, tests on PostgreSQL. It depends on D1 (history) from this increment |

## 11. Decisions requiring product-owner approval

| ID | Decision | Options | Recommendation |
|---|---|---|---|
| D1 | Persist status history in a new table? | A table / audit only | Table (additive migration) |
| D2 | May an OPEN issue be resolved without investigating? | never / LOW and MEDIUM only / always | LOW and MEDIUM only |
| D3 | What must be true before an issue is closed? | linked actions terminal / plus at least one action for HIGH and CRITICAL / nothing | Linked actions verified, closed or cancelled; one action required for HIGH and CRITICAL |
| D4 | Is a closure comment mandatory? | always / HIGH and CRITICAL / never | HIGH and CRITICAL |
| D5 | Independence: verifier differs from implementer and owner; closer differs from resolver | on / off / configurable | On by default, configurable per tenant with the existing `manufacturing_quality.*` config mechanism |
| D6 | May a CLOSED issue or action be reopened? | yes with reason / no, raise a new issue | Yes with reason and `execute` |
| D7 | Must an action have an owner before it starts? | yes / no | Yes |
| D8 | Creation: always initial status, or allow recording completed records? | initial only / allow terminal at creation | Initial only for issues and actions; inspections may be "recorded" completed (INC-21) |
| D9 | Mark readiness stale and notify on reopen/cancel? | yes / no | Yes |
| D10 | A NOT_EFFECTIVE verification: | must return to work / may close with a new action | Return to work |
| D11 | Inspection waiver: | `execute` + reason / link to the V&V waiver workflow | `execute` + reason first; link later |
| D12 | May platform administrators perform governed steps? | via ordinary permission only / never | Ordinary permission only; no bypass of D5 |

## 12. Recommended implementation scope for INC-20
1. Pure transition planners for issues and actions (matrix from section 5.1 and 5.2) with the approved decisions applied, shared by sync/async.
2. Transition endpoints `POST /issues/:ref/transition` and `POST /corrective-actions/:ref/transition` (`{ action, reason, version, ... }`), and the generic `PUT` routed through the planner so no path bypasses it.
3. Guarded atomic update with required version; history row in the same transaction; server-set stamps and actor fields (`verified_by` etc. no longer taken from the body).
4. Authorization against the record's organization; `update` vs `execute` per section 6; denied-transition audit.
5. Audit/event/notification and readiness-stale changes per section 8 (if D9 approved).
6. `allowed_transitions` on issue and action responses; the Quality page replaces the free status `<select>` with per-state actions and a reason dialog (reusing `DecisionReasonDialog`).
7. Tests: DB-free matrix and planner tests; scripted-driver sync/async twins; PostgreSQL HTTP tests for every refusal, the reopen path, concurrency (two simultaneous transitions: one wins), tenant isolation, history rows, audit rows; deliberate updates to the existing tests that rely on the permissive paths.
8. Additive migration for the history table only if D1 is approved.

Out of scope: inspections, new status values, workflow-engine integration, new permissions.

## 13. Recommended scope for INC-21 (inspections)
As in section 10: inspection transition/update endpoint and service, locking of terminal inspections, result recording rules, waiver rule (D11), server-set performer and time, history/audit/event, UI actions, PostgreSQL tests. Optional follow-ups after approval: an issue raised automatically from a failed inspection, and unified quality history display.

## Appendix: evidence references
- Status vocabulary and constraints: `manufacturing-quality/constants.js`, `schema.sql` (`quality_issues`, `quality_inspections`, `quality_corrective_actions`).
- Rules today: `quality.js` `normalizeIssueInput`, `normalizeActionInput`, `updateQualityIssue`, `updateCorrectiveAction`; `requirements/sql.js` `assertVersion`, `updateRow`.
- Routes and permissions: `router-manufacturing-quality.js`.
- INC-19 observations: `docs/INC-19_CUSTOMER_JOURNEY_REVALIDATION_REPORT.md` section 3 (Journey 6).
- Pattern to reuse: `change/decisions.js` (pure planner), V&V `DEFAULT_WAIVER_TRANSITIONS` (declarative graph), `workflow/approval-authority.js` (reasons, denial codes, audit shape).

## Implementation notes (INC-20, added after implementation)
Decisions D1-D10 and D12 were approved and implemented; D11 (inspection waiver) is deferred to INC-21.
- **Files:** `manufacturing-quality/transitions.js` (pure planner and declarative matrices), `governance.js` (authorization, facts, guarded update, history, audit, readiness invalidation, notifications; sync and async twins), `quality.js` (create and the four update functions delegate to it), `router-manufacturing-quality.js` (`POST .../transition` routes and `allowed_transitions` on responses), `schema.sql` (`quality_status_history` with UPDATE/DELETE triggers; `SCHEMA_VERSION` `postgres_011`), `config.js` (`manufacturing_quality.separation_of_duties`, default on), web `QualityTransitionDialog.jsx` and the Quality page.
- **Choices made where the decisions left room:** a reason means at least 10 characters with a letter or digit; "at least one linked corrective action" for HIGH and CRITICAL means at least one that is not cancelled; reopening a RESOLVED issue is a governed step like reopening a CLOSED one; an `organization_id` in a request body is ignored for authorization and organization changes through `PUT` are dropped; when a record predates the history table, separation of duties cannot be evaluated for it (no resolver or implementer is recorded) and is skipped.
- **Role mapping:** the repository defines no Quality business roles (seeded roles: `platform.admin`, `iam.admin`, `iam.auditor`, `app.reader`, `site.ops`, `workflow.approval.admin`). No `execute` grant was added. See the completion report for the exact gap.
