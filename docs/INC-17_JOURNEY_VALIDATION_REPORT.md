# INC-17 — End-to-End Customer Journey Validation Report

Scope: validate whether customers can complete the ten major journeys with the existing application.
Method: trace each journey through routes, frontend pages and backend APIs; run every test that can run in
this environment; read the authorization code rather than trusting what the UI shows. **PostgreSQL is not
available here**, so no backend HTTP or database-backed test was executed. This report separates what was
executed from what was only read.

> **Erratum (added during INC-18A, after reading the code more closely).** Two statements below are corrected:
> (1) the platform-administrator override on *workflow* approvals is dead code (`actor.is_platform_admin` is never
> set), so in practice it does not exist there — it does exist on *lifecycle* approvals; (2) delegates being unable
> to decide workflow approvals is deliberate (My Work says so), so "B1" is better described as an inconsistency in
> the Approvals tab I built in INC-15, which offered decision buttons to delegates. See
> `docs/INC-18A_GOVERNANCE_DECISION_REGISTER.md`, section 0.

## 1. Executive summary

**The product is not yet demonstrably customer-ready.** The frontend is in good shape and all of it that can be
tested is passing, and the code for each journey exists end to end. But the layer that matters most for an
enterprise customer — authorization, tenant isolation, workflow governance, audit — is verified here only by
reading code, because every backend integration test needs PostgreSQL. 1,964 of 2,185 backend tests could not
run. Frontend tests use mocked APIs and cannot prove backend behaviour.

Reading the code also found **two governance gaps that a customer would hit** (section 8, items B1 and B2):
workflow delegation does not actually let the delegate decide, and the Engineering Change Board decision has no
segregation-of-duties check and treats any unrecognised decision as a rejection.

| Result | Journeys |
|---|---|
| Passed (frontend and code path complete; backend unrun) | none can be called fully passed without the database tests |
| Partially supported | 1, 2, 3, 4, 6, 7, 8, 9, 10 |
| Supported, with the limits noted | 5 |
| Failed | none outright; Journey 7 has a concrete defect (delegate cannot decide) |
| Blocked from full verification | all backend/HTTP/audit/tenant checks (PostgreSQL), and the AI service tests (Python dependency mismatch) |

"Partially supported" below means: the screens and APIs exist and behave as designed in the code and in the
frontend tests, but at least one required step is missing, is unverified by an executed backend test, or has a
defect.

## 2. Journey-by-journey results

| # | Journey | Persona | Routes and APIs examined | Result | Evidence | Defects / limitations |
|---|---|---|---|---|---|---|
| 1 | First-time onboarding | Org admin (`iam.config` read/update) | `/onboarding`; `GET/PUT /api/onboarding`; `iam.onboarding*` | Partially supported | `OnboardingPage.test`, `App.onboarding.test` (frontend, mocked) pass; `onboarding-api.test.js` (11 HTTP tests incl. persistence, tenant ignore, audit) **blocked** | Server-verified steps are real (org, structure, users); "select modules" is an acknowledge-only review step (modules follow the edition, there is no customer module selection); "configure roles" is review plus the users step. Not a defect, but the journey as worded is only partly possible. |
| 2 | Identity and administration | Platform admin; org admin | `/users /groups /roles /permissions /organizations /tenants`; `/api/users …`; `iam.test.js`, `tenants.test.js`, `authz*.test.js` | Partially supported | Frontend: Users/Groups/Roles/Org page tests, destructive-confirm tests (INC-16), nav gating tests pass. Backend tests **blocked** | Platform vs org admin boundary is enforced by the server (`platform` nav section, role-delete guard, tenant routes) — read, not executed. Confirmation added in INC-16 for org deactivate and permission revoke; removing group/org members and role assignments is still one click. |
| 3 | Engineering and product data | Engineer (`iam.pdm/bom`) | `/pdm /bom`; `/api/v1/pdm/*`, `/api/v1/bom/*` incl. `compare`, `where-used`, `rollup` | Partially supported | BOM/PDM list loading/empty/error states tested (INC-13A); Where-used & compare tab exists in `BomPage`. `pdm-*`, `bom-*` backend tests **blocked** | UI exposes where-used and compare, but I executed neither against a real BOM. Lifecycle state and access restrictions per object rely on backend (unrun). |
| 4 | Engineering change management | Change owner, CCB member | `/change`; `change.submitRequest/screenRequest/promoteRequest/submitOrder/decideOrder/releaseOrder/impact`; `/api/v1/change/*` | Partially supported | `ChangeManagementPage` list states tested (INC-13A); `change-*` backend tests **blocked** | **B2**: ECO decision accepts only `APPROVED`; anything else, including a missing or mistyped value, becomes REJECTED. No "request changes" path at ECO/ECR level (it exists only on workflow approvals). No separation-of-duties check on the CCB decision. Impact analysis exists (`change.impact`). |
| 5 | Manufacturing engineering | Manufacturing engineer | `/manufacturing`; `/api/v1/requirement-manufacturing/coverage`, `/gaps`; links to BOP/MBOM tabs | Supported, within limits | 28 INC-14 tests pass: coverage from API, no OEE/throughput/work-order text, deep links, capability gating | Coverage is explicitly described as allocation of requirements, "says nothing about production results". No production-execution data exists in the platform (by design). `requirement-manufacturing-*` backend tests **blocked**. |
| 6 | Quality management | Quality engineer | `/quality`, `/manufacturing-quality`; `/api/v1/manufacturing-quality/*` | Partially supported | INC-14 workspace tests pass (attention lists, issue↔action↔inspection links, operation links to Manufacturing); backend `manufacturing-quality-api.test.js` **blocked** | **B3**: issue and action statuses are validated only against allowed values and a few rules (closing needs a disposition, verifying needs an effectiveness, finished inspections are locked). There is **no transition graph**: a record can move between any statuses, e.g. closed back to open. |
| 7 | My Work and notifications | Any user; delegate; approver | `/my-work /notifications /workflows`; `/api/my-work`, `/api/workflow-approvals`, `/api/workflow-delegations`, `/api/notifications` | **Failed on one step** | My Work, Notifications, Delegations frontend tests pass; delegation HTTP tests (creator-only revoke, list scope) **written but blocked** | **B1**: a delegate is *shown* the delegator's approvals (`scope=mine`) but the decision endpoint refuses anyone except the assigned approver or a platform admin. See section 8. Notification deep links: all 13 server-generated links match a web route (checked by script). |
| 8 | Knowledge and AI assistant | Knowledge user | `/ai/knowledge /ai/chat /ai/search`; AI service `rag`, assistant, citations | Partially supported | Frontend (INC-12/13A) tests pass: citations only as returned, insufficient evidence explained, no percentage from retrieval score. AI service tests (`test_citation_validation`, `test_access_control`, `test_conversation_ownership_security`, `test_document_listing_security`, …) **not run**: `ModuleNotFoundError: starlette.middleware.body_limit` (installed Starlette does not match the service's requirement); I did not change the environment | Authorization of retrieved sources happens in the AI service; the UI shows what it returns. Citation validation is structural, not proof that a source supports a sentence (stated in the UI). |
| 9 | Predictive intelligence and governed agents | Quality/analyst; agent approver | `/predictive-intelligence`, `/ai/predictive`, `/ai/agents/admin`; AI service predictive and agent APIs | Partially supported | Frontend tests pass: score/confidence meaning, factors, limitations, pending approval never shown as executed, hidden tool arguments/inputs. Python agent tests not run (same blocker) | There is no feedback API for predictions (only recommendation review). Human-in-the-loop enforcement lives in the AI service (unverified here). |
| 10 | Reporting and analytics | Analyst | `/reporting`; `/api/v1/reporting/*` incl. `reports/:ref/execute`, `query/execute` | Partially supported | INC-15 tests pass: loading/empty/failure/permission states, truncated and cached notes, labels from `columns`, security counters hidden. `reporting-*` backend tests **blocked** | Only the Saved reports tab was migrated to the new states; dashboards, KPIs, schedules and exports tabs still use older patterns. Cached results show no run time (the API doesn't record one). |

## 3. Security and tenant-isolation findings

All of these come from reading code; none was exercised over HTTP here.

* **Delegation revocation (INC-16A) and listing (INC-16B)** are implemented creator-only and party-only. The
  tests exist and are written but **blocked**.
* **B1 — delegation does not grant decision rights.** `decideApprovalAsync` (`services/workflow/approvals.js`)
  rejects any actor who is not `approval.approver_id` unless they are a platform administrator, with
  "You are not the assigned approver for this step". `scope=mine` listing, however, includes approvals whose
  approver is a delegator. So a delegate can see the approval and is refused when deciding. Either delegation
  is half-implemented, or deciding is meant to stay with the assignee. This needs a product decision; it is
  not a security hole (it fails closed) but it breaks the advertised journey.
* **Platform administrator override on workflow approvals** exists in code (`is_platform_admin`), though no
  explicit permission names it. Relevant to the open administrator-policy question from INC-16A.
* **Self-approval:** blocked only for lifecycle approval rules ("Self-approval is not permitted for this rule").
  Workflow approvals and Change Board decisions have no such check. My earlier UI wording implied a general
  ban; I corrected it in this increment (see section 9).
* **Deployment capabilities minimization (INC-16):** unit-tested (4/4); the HTTP behaviour for ordinary versus
  privileged callers is **unverified**.
* **Tenant isolation:** routes consistently scope by `req.tenantId`; delegations, onboarding and My Work were
  read and look correct. Not executed.
* **Audit:** audit writes are present for delegation create/revoke/denied, onboarding changes, change-order
  status changes and workflow decisions (read, not executed).

## 4. Navigation and usability issues

* Checked by script: all 90 menu entries have a matching route; all 13 server-generated notification/My Work
  links resolve to a web route; all dashboard and workspace shortcut targets resolve. **No dead links found.**
* Menu narrowing for Manufacturing/Quality depends on a separate capability request after the first render,
  so those two entries can briefly appear before disappearing for users without access.
* Several older administration pages still show their own loading/empty text (scoped config, metadata,
  numbering, versioning, file/content/search admin) and several one-click removals have no confirmation.
* Journey 1 asks users to "select modules"; the product offers a review, not a selection.

## 5. Missing backend capabilities that block a journey

* Delegated decision rights for workflow approvals (B1).
* "Request changes" at change-request / change-order level (Journey 4).
* A status transition model for quality issues and corrective actions (Journey 6).
* A feedback endpoint for predictions (Journey 9).
* A recorded run time for cached reports (Journey 10).
* Customer module selection (Journey 1), if that is intended.

## 6. Tests executed (actual counts)

| Suite | Passed | Failed | Cancelled / blocked | Notes |
|---|---|---|---|---|
| Frontend (vitest) | 618 | 0 | 0 | 44 files; run after the copy corrections in section 9 |
| Production build (`vite build`) | succeeds | | | |
| Backend, whole suite (`node --test server/tests/*.test.js`) | 120 | 101 | 1,964 | 2,185 tests, 380 suites. Every failure message is `ECONNREFUSED 127.0.0.1:5432` (311 entries) or one teardown TypeError that follows it. **No failure unrelated to the missing database was observed.** The 120 passes are the DB-free tests. |
| DB-free backend tests I added (INC-16 to 16B) | 20 | 0 | 0 | `workflow-delegation-scope`, `-owner`, `capabilities-minimization` |
| Python AI service (`pytest`) | 0 | 0 | not run | Collection error: installed Starlette lacks `starlette.middleware.body_limit`. Environment mismatch; I did not modify dependencies. |
| Link/route consistency script | pass | | | menu, server links, shortcuts |

## 7. PostgreSQL integration verification still outstanding

Unverified until an isolated PostgreSQL is available. Point `DATABASE_URL` at a throwaway instance whose role
can create databases (see README), then run:

`node --test --test-concurrency=1 server/tests/workflow-delegation-authz.test.js server/tests/deployment-api.test.js server/tests/workflow-api.test.js server/tests/workflow-async.test.js`

and then the rest of the backend suite (`npm test`). In particular these should be run before any release:
`onboarding-api`, `change-api/async`, `manufacturing-quality-api`, `requirement-manufacturing-*`,
`mywork-api`, `notifications-api`, `reporting-api`, `entitlement-enforcement`, `tenants`, `iam`, `authz*`,
`audit-api`, `destructive-actions-api`, and the AI service pytest suite once Starlette is aligned.

## 8. Prioritized defects and enhancements

**Customer-blocking (fix or decide before customers rely on these)**

* **B0 — Backend verification gap.** The authorization, tenant and audit claims above are unproven without
  the PostgreSQL run. This is the top item.
* **B1 — Delegation grants visibility but not the right to decide** (Journey 7).
* **B2 — Change Board decision:** unrecognised or missing `decision` becomes REJECTED instead of a 400;
  no segregation of duties; no "request changes" path (Journey 4).

**Significant**

* **B3 — No status transition rules** for quality issues and corrective actions (Journey 6).
* Platform-administrator override on workflow approvals has no explicit permission (policy decision, open
  since INC-16A).
* Self-approval is not prevented outside lifecycle rules.

**Enhancements**

* Prediction feedback API; cached-report run time; module selection in onboarding.
* Finish state/empty/confirmation consistency on the remaining admin and reporting tabs.
* Avoid the brief menu flash for Manufacturing/Quality by returning capabilities with `/api/auth/me`.

## 9. Corrections made in this increment

Two small, clearly necessary accuracy fixes to customer-facing wording I wrote earlier, because the code does
not support what they claimed (no business behaviour changed):

* `DelegationsPane.jsx`: no longer says a delegate "can decide" or that the self-approval ban applies; says the
  approval service decides who may record the decision. The revoke dialog now says the delegate "will no longer
  be shown" the approvals.
* `WorkflowPage.jsx` (Approvals): "Only the assigned approver can record the decision", and the intro says
  approvals are offered for decision while the approval service makes the final call.

## 10. Recommended next actions (INC-18)

1. Stand up an isolated PostgreSQL and run the full backend suite; triage whatever fails. Align the Starlette
   version and run the AI service tests.
2. Decide the delegation model (B1): honour delegation in `decideApprovalAsync`, or remove the "delegate" promise.
3. Decide change-board governance (B2): validate `decision`, add "request changes" if wanted, add
   segregation of duties; decide the administrator-override policy.
4. Decide whether quality statuses need a transition graph (B3).
5. After 1–4, add one scripted HTTP end-to-end test per journey on the isolated database (the repository's
   `cross-stage-e2e` and `requirement-*-e2e` tests are a starting point) and run them in CI.
