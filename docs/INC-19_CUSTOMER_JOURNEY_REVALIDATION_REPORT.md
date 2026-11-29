# INC-19: End-to-end customer journey revalidation

Baseline: `docs/INC-17_JOURNEY_VALIDATION_REPORT.md` (10 journeys, same scope, same acceptance ideas), plus the INC-18A/18B decisions.
Written for: the product owner and engineering lead deciding what to do next.

## 1. Executive summary

INC-17 could not verify anything that touched the database. This time it could. A real PostgreSQL 16 test instance was used, the real API was served from it, the real console was driven in a browser for the journeys where the earlier gaps were found, and persisted rows were read back.

**Result: the governance gaps found in INC-17 are resolved and now verified end to end. The Quality status-transition gap (B3) is still open. The AI journeys could not be validated.**

| Status | Journeys |
|---|---|
| PASS (UI, API and database all verified) | 4 Change management, 7 My Work / approvals / delegation |
| PARTIAL | 1 Onboarding, 2 Identity and administration, 3 Engineering data, 5 Manufacturing engineering, 10 Reporting |
| FAIL | 6 Quality management (B3 still present) |
| BLOCKED | 8 Knowledge and AI assistant, 9 Predictive intelligence and agents (no AI service in this environment) |

Evidence in numbers:
- **Journey driver (real API + PostgreSQL):** 85 checks. 80 pass, 1 partial (a probe aimed at the wrong URL, re-run and passed), 1 blocked (AI service), 3 failed. Of the 3 failures, 1 (a cross-tenant `GET` that returned `200 null` instead of 404) was fixed and covered by a regression test; 2 are the open Quality transition gap.
- **Browser (real console):** approver, delegate, initiator and board-member sessions on the approval, My Work and Change pages.
- **Backend suites on PostgreSQL:** 28 files, 415 tests, all green, listed in section 5.
- **Frontend:** 636 of 636 pass, build succeeds.

Two small defects were found and fixed (section 7). Nothing else was changed.

## 2. Validation environment

- **Database:** the dedicated PostgreSQL 16.15 container on `127.0.0.1:55432`, role `helix_test_admin`, protected-marker guard in force, database `helix_test_j19_*` (own namespace, separate from the test suites' `helix_test_wf_*`).
- **API:** the application's own `createApp` served on `127.0.0.1:4310` from a harness-created clone. Console: Vite dev server on `127.0.0.1:4311` proxying to it. Both were stopped afterwards.
- **Browser:** the existing Playwright tooling already installed for this session; no framework added.
- **Personas (no credentials recorded):** platform administrator; ordinary reader; workflow initiator, approver, delegate and stranger; a user with no approval rights; change requester and change-board member; quality engineer; lifecycle approver; a second tenant's user.
- **Not available:** the AI service (not running here), so journeys 8 and 9 are blocked.
- **Safety:** `mes-postgres-dev` and the other containers were not touched; `ff_bootstrap` was not used for any test.

## 3. Results for the 10 journeys

Legend: UI = executed in the browser; API/DB = real API plus rows read back; FT = frontend tests with mocked API (supporting only).

| # | Journey | Result | Verified how | Notes |
|---|---|---|---|---|
| 1 | First-time onboarding | PARTIAL | API/DB: state, 10 steps, ordinary user refused. `onboarding-api` 11/11 on PostgreSQL. UI not run (FT only) | Same wording gap as INC-17: "select modules" is a review step. Not a defect |
| 2 | Identity and administration | PARTIAL | API: admin lists users, groups, roles, organizations, tenants; ordinary user refused tenants, user create, role create. `iam`, `tenants`, `authz*` suites green. Browser: login and navigation for several personas | Removal-confirmation items from INC-17 not re-examined |
| 3 | Engineering and product data | PARTIAL | API: PDM items, BOM list, where-used respond; refused without rights | BOM compare not executed; UI not run |
| 4 | Engineering change management | **PASS** | UI: board member returned an order with a reason, persisted `DRAFT`. API/DB: all decision rules, history, impact (below) | B2 resolved |
| 5 | Manufacturing engineering | PARTIAL | API: coverage and gaps respond; `requirement-manufacturing-e2e` 10/10 | UI not run; coverage still states it is not production data |
| 6 | Quality management | **FAIL** | API/DB (below) | B3 open: no transition rules; no inspection update |
| 7 | My Work, approvals, delegation | **PASS** | UI + API/DB (below) | B1 resolved. Three usability gaps noted |
| 8 | Knowledge and AI assistant | BLOCKED | AI service not running | Python tests not re-attempted |
| 9 | Predictive intelligence and agents | BLOCKED | same | same |
| 10 | Reporting and analytics | PARTIAL | API: report list and a saved report executes; refused without rights; `reporting-api` 19/19 | Other tabs' older patterns and the missing run time not re-examined |

### Journey 7 and area A: approvals and delegation (UI, API and database)
Verified through a real session as approver, delegate and initiator:
- The assigned approver sees the approval in My Work with Approve / Reject / Request changes.
- A delegate of that approver sees it too, and the screen now says they can decide it for them. The delegate approved it in the browser; the database shows `decided_by` = the delegate, the audit record has `via = delegation` plus the original approver and the delegate, the original approver received "Your delegate decided an approval", exactly one decision event exists, and the instance completed.
- An initiator-approver sees only Reject and Request changes with the explanation "You started this workflow, so you cannot approve it". The API refuses approve with `WORKFLOW_SELF_APPROVAL`, allows request-changes, and allows approve once the start node enables self-approval.
- A platform administrator who is not the approver is refused (403); the denial is audited under the real actor.
- Revoked, expired and not-yet-active delegations each give 403 and leave the approval pending.
- A user without the approval permission gets 403; a stranger sees `can_decide = false` with a reason.
- Another tenant gets 404 for read and decide, and its list contains none of this tenant's approvals.
- Concurrent decisions: exactly one 200 and one 409, one event (PostgreSQL suite `workflow-approval-authz`).

### Journey 4 and area B: change management (API/DB, plus one UI flow)
- Request decisions accept only APPROVED and REJECTED: an unknown value and RETURNED both give 400; REJECTED without a reason gives 400.
- Order decisions accept APPROVED, REJECTED and RETURNED: an unknown value gives 400; RETURNED without a reason gives 400.
- Reasons are persisted and appear in the request and order history (searched for the reason text).
- The requester cannot decide their own request or order (403).
- Persisted state matched each decision (REJECTED, DRAFT after a return, REJECTED, released after approval).
- Impact analysis responds. Change actions are audited.
- UI: the "Return for changes" dialog asked for a reason, the button stayed disabled until one was typed, and the order moved to `DRAFT`.

### Journey 6 and area C: quality management
Works: issues are created OPEN; closing without a disposition is refused; resolving with a disposition persists; a stale version is refused (409); verifying an action without effectiveness is refused (409); actions and issues are audited.
**Does not work as an acceptance criterion would expect:**
- A `CLOSED` issue can be set back to `OPEN` with no reason (200). There is no transition graph (INC-17 B3).
- An `OPEN` corrective action can go straight to `CLOSED` (200), skipping implementation and verification.
- Inspections can be created in a final state but there is no update endpoint, so an in-progress inspection cannot be completed, verified or locked later. `PUT /inspections/:ref` is a 404.

### Area D: lifecycle management
- A user without lifecycle rights is refused (403).
- The administrator who requested a release cannot approve it (403); the administrator who is not the assigned approver cannot approve it (403). The administrator bypass is gone.
- The assigned approver approves; the object moves to `approved`; the audit row names the approver, not the administrator.
- A transition explicitly configured with `auto_approve` still skips the gate for the administrator (`gated = false`).
- Not audited: the refused lifecycle decisions (workflow denials are audited; lifecycle ones are not).

### Area E: tenant isolation and audit
- Another tenant cannot read or decide a change request (404), cannot modify a quality issue (404), cannot transition an object (403), and cannot read this tenant's audit log (403).
- A cross-tenant read of a quality issue returned `200` with a `null` body. No data leaked, but it should be a 404. Fixed (section 7).
- Audit rows exist for workflow, change, quality and lifecycle actions and carry the real acting user. Delegated decisions identify the original approver and the delegate.

## 4. Comparison with INC-17

| INC-17 finding | Now |
|---|---|
| B0: backend, authorization, tenant and audit unverified | **Resolved for the sampled scope** (sections 3 and 5). The full 178-file backend suite was not run |
| B1: delegate sees but cannot decide | **Resolved**: delegate decides, is recorded, original approver is notified |
| B2: unrecognised change-board decision becomes REJECTED; no segregation of duties; no return path | **Resolved**: strict values, reasons, self-decision refused, RETURNED for orders |
| B3: no status transitions for quality issues and actions | **Outstanding** (confirmed on PostgreSQL) |
| Platform administrator override on workflow approvals | **Resolved**: none exists; the dead branch is gone |
| Self-approval outside lifecycle rules | **Resolved** for workflow approvals and change decisions |
| Lifecycle administrator bypass | **Resolved**; configured `auto_approve` preserved |
| Journey 1 "select modules" | Unchanged (review step) |
| Journey 6 inspection completion | **New finding**: no update path |
| Journey 9 prediction feedback API; Journey 10 cached run time | Not re-examined |
| Menu flicker, older admin pages, one-click removals | Not re-examined |

## 5. Test evidence

PostgreSQL-backed suites, run sequentially against the dedicated instance (all pass, none skipped):

`workflow-approval-authz` 15, `workflow` 15, `workflow-api` 8, `workflow-async` 7, `mywork-api` 37, `lifecycle` 6, `lifecycle-api` 6, `workflow-delegation-authz` 35, `change-api` 18, `change-async` 17, `authz` 9, `authorization-async` 11, `security-authz-legacy` 9, `requirement-plm-e2e` 5, `requirement-plm-failure` 9, `manufacturing-quality-api` 14, `manufacturing-quality` 19, `onboarding-api` 11, `tenants` 10, `iam` 12, `notifications-api` 22, `reporting-api` 19, `audit-api` 17, `entitlement-enforcement` 32, `destructive-actions-api` 17, `deployment-api` 10, `requirement-manufacturing-e2e` 10, `api` 15.

Frontend: 636 of 636 pass; `vite build` succeeds. Two unhandled errors reported by Vitest come from an AI page test (`Inc13aStates2`) and predate this work.

Limits of the evidence:
- Not the whole backend suite. A first attempt hung on its first file because my own journey server was using the same database name as the suite; that was my mistake, not an application fault, and `api.test.js` passes in the second run.
- Browser coverage is limited to the approval, My Work and Change flows. The other journeys were validated through the API and database.
- No AI service, so journeys 8 and 9 and anything routed to it were not run.

## 6. Security and tenant isolation

No security defect found. Verified: platform administrators receive no approval authority; delegation limits hold at decision time; cross-tenant reads and writes are refused; the reassignment role is not implied by any administrator role; denied approval attempts are audited. Observations, not defects:
- The Approvals tab lists every approval in the tenant (`scope=all`) to anyone with the approvals read permission, including ones assigned to others. It is described as intentional ("so you can see where a request stands"), but it should be a conscious policy.
- Refused lifecycle decisions are not written to the audit log.

## 7. Defects found

| # | Severity | Journey | Finding | Status |
|---|---|---|---|---|
| D1 | Low | 6 / E | `GET /api/v1/manufacturing-quality/issues/:ref` returned `200 null` for a missing or other-tenant issue. Root cause: the route returned the service result without a not-found check (`router-manufacturing-quality.js`). | **Fixed**: 404 via the existing `issueNotFound`; test added in `manufacturing-quality-api.test.js` (passes on PostgreSQL) |
| D2 | Low-medium | 7 | My Work told a delegate "Only they can decide it" next to working Approve buttons; the Delegations text still described the old rule. | **Fixed**: `MyWorkPage.jsx`, `DelegationsPane.jsx`; test added (frontend 636 pass) |
| D3 | **Medium** | 6 | No quality status transition rules; reopening and skipping steps succeed without a reason | **Open**: needs a product decision on the allowed graph and reopen reason |
| D4 | Medium | 6 | Inspections cannot be updated, completed or verified after creation | **Open**: needs a design decision |
| D5 | Low | 7 | The Approvals tab shows the node key (for example "ok") and an instance number, not the workflow title | Open (usability) |
| D6 | Low | 7 | A user without notification permission triggers repeated 403s from the notification bell; the delegation form needs user-directory access, so ordinary approvers cannot create a delegation themselves | Open |
| D7 | Low | 6 | The Manufacturing and Quality overview shows 0 and "No check catalogue available" until data loads | Open |
| D8 | Low | all | Lifecycle denials are not audited | Open |
| T1 | Test fix | 4 | `requirement-plm-failure.test.js` still let the requester approve their own order (fixed in the PostgreSQL verification step) | Fixed |

## 8. Remaining limitations and blocked validations
- AI journeys 8 and 9 (including prediction feedback and agent approval gating) are unverified.
- No browser run for journeys 1, 2, 3, 5, 6, 10.
- The full backend suite was not run, only the 28 relevant files.
- Quality and reporting UIs were checked only for load and data display, not for completing actions.
- BOM compare and report schedules/exports were not exercised.

## 9. Customer-readiness assessment
- **Approvals, delegation, My Work, change decisions, lifecycle approvals:** ready to demonstrate. Rules are enforced by the server, shown consistently by the screens, persisted, audited and tenant-isolated.
- **Quality management:** not ready as a controlled process. Records can be moved freely between statuses and inspections cannot be completed, so a quality auditor would question the data.
- **Administration and engineering data:** the API behaves correctly; usability items from INC-17 are unchanged.
- **AI and predictive features:** cannot be assessed here.
- **A new customer without a developer:** can complete approval and change journeys. Delegation setup needs an administrator, and some screens are cryptic (D5, D6, D7).
- **Misleading functionality:** the Approvals tab titles and the zero counts before load are the only misleading items found in what was examined.
- **Consistency:** Workflow, Change and Lifecycle now follow one rule vocabulary; Quality is the outlier.

## 10. Recommendations for the next increment
1. Decide and implement Quality status transitions (issues and actions), with a required reason to reopen (D3). Smallest change: a transition table in the quality service, enforced in both sync and async paths, plus tests.
2. Decide the inspection completion path and add an update endpoint with locking (D4).
3. Show the workflow title and requester on approval rows and make the Approvals tab policy explicit (D5).
4. Hide the notification bell, or stop polling it, for users without the notification permission, and let approvers choose a delegate without directory-wide access (D6).
5. Audit refused lifecycle decisions (D8) and add a loading state to the Manufacturing and Quality overview (D7).
6. Provide a running AI service in a test environment so journeys 8 and 9 can be validated.
7. Run the complete backend suite on the dedicated instance and keep it as a gate.
