# INC-18A — Product Governance Decision Register

Status: **proposal for product-owner decision. No application code, schema, migration or configuration was
changed.** Source of the questions: `docs/INC-17_JOURNEY_VALIDATION_REPORT.md`.

## Approved decisions (recorded in INC-18B.1)

The product owner has approved the policies below. They **supersede the "Recommendation" column of section 8**
wherever they differ (D5 and D10 differ from the recommendations; the rest follow them). Sections 1-4 still
describe the *current* behaviour and the original reasoning; implementation must follow this table.

| ID | Approved policy | Implementation stage | Status |
|---|---|---|---|
| D1 | Delegates may decide workflow approvals when the delegation is valid and active **at decision time**. | Shared approval authorization | Approved, not implemented |
| D2 | Delegation applies to **workflow approvals only**, not lifecycle approvals or Change Board decisions. | Shared approval authorization | Approved, not implemented |
| D3 | Delegates cannot approve submissions they originally initiated. | Shared approval authorization | Approved, not implemented |
| D4 | Remove the platform-administrator bypass from lifecycle approval authorization. | Separate lifecycle task | Approved, not implemented |
| D5 | Workflow self-approval is **configurable per workflow**, default **disabled**, enabled only by an authorized workflow configuration. | Shared approval authorization | Approved, not implemented |
| D6 | Server-enforced Quality transition rules, including reasoned reopening. | Quality stage | Approved, not implemented |
| D7 | Inspections must be completable through the API. | Quality stage | Approved, not implemented |
| D8 | `RETURNED` for change orders only, using the existing in-review to draft transition. | Change Board stage (INC-18B.2) | **Implemented in INC-18B.2** (DB-free tested; HTTP tests written, blocked) |
| D9 | Delegation creation validates tenant membership, prevents self-delegation, validates date ranges. | **INC-18B.1** | **Implemented in INC-18B.1** (see below) |
| D10 | An authorized tenant workflow administrator may reassign a pending approval with a mandatory reason and audit trail. Reassignment does not grant decision authority. | Shared approval authorization (or its own stage) | Approved, not implemented |

### Design decisions D-A to D-H (approved for INC-18B.3B)

Raised in `docs/INC-18B.3A_APPROVAL_AUTHORIZATION_DESIGN.md` and approved by the product owner.

| ID | Approved policy | Notes recorded at implementation |
|---|---|---|
| D-A | Preserve explicitly configured lifecycle `auto_approve`. D4 removes the administrator bypass, not the configured automatic-approval mechanism. | The transition gate (`lifecycle/engine.js`, `auto_approve = 1` with an administrator) is **kept as configured**; the decision-time bypasses are removed. A transition without `auto_approve` still gates administrators. |
| D-B | Enabling workflow self-approval requires `iam.workflow.config:update`. | Enforced server-side in the designer write paths, in addition to `iam.workflow.designer:update`. |
| D-C | A dedicated permission for approval reassignment. | **Deviation:** the literal `iam.workflow.approvals:reassign` cannot be created: `permissions.action` has a database CHECK limited to `create, read, update, delete, execute`, widening it needs a schema migration, and adding the action to the shared list would make the platform root grants cover it automatically. Implemented instead as a dedicated, **parentless** resource `iam.workflow.approval-reassignment` with action `execute` (no ancestor grants can reach it), granted only to the seeded role `workflow.approval.admin`. Not granted to `platform.admin` or `iam.admin`. See the INC-18B.3B notes below. |
| D-D | The self-approval restriction applies to APPROVE only. | Initiators may reject or request changes on their own submissions. |
| D-E | A delegate cannot approve when the delegator is the initiator. | Implemented **unconditionally** (stricter than design matrix row 7): not affected by the per-workflow self-approval switch. |
| D-F | Self-approval defaults to disabled for all existing and new workflows. | Absent or non-boolean-`true` value = disabled. |
| D-G | When self-approval is disabled the initiator cannot be the reassignment target. | Enforced in the reassignment planner. |
| D-H | Notify the original approver when a delegate decides. Notification failure must not roll back a valid decision. | Best effort; a delivery failure is recorded as a safe workflow event. |

Also approved: delegation applies to workflow approvals only; it must be active at decision time; platform-administrator status alone grants no approval
authority; reassignment grants the actor no decision authority; every decision and reassignment is audited.

#### INC-18B.3B implementation notes

- **Evaluator:** `server/services/workflow/approval-authority.js` (`evaluateApprovalAuthority`, sync/async loaders, list annotation, `planReassignment`). Used by the decision paths, `listApprovals[Async]` (`can_decide`, `can_reject`, `cannot_decide_reason`, `decide_via`) and My Work.
- **Concurrency:** both decision twins and both reassignment twins claim the row with `UPDATE ... WHERE id = ? AND status = 'pending' AND approver_id = ?`; zero rows changed is a 409 with no event, audit-of-success or notification.
- **Unassigned approvals** (`approver_id` null) can no longer be decided by anyone (previously any holder of the permission could). Reassignment is the way to give one an approver.
- **Self-approval switch:** `allow_self_approval` (strict JSON boolean) in the start node's `config_json`; enforced by a guard on every `/api/workflow-templates` write (`self-approval-guard.js`). Disabling or omitting it needs no extra permission (the safe direction). The audit event `workflow.template.self_approval.changed` records the requested value (`enabled: true`), not a before/after diff.
- **Reassignment:** `POST /api/workflow-approvals/:id/reassign` with `{ approver_id, reason }`. Authorised inside the service against the dedicated resource in the approval's own organization. Role `workflow.approval.admin` is created by the seed (also on upgraded databases); no UI for reassignment was added.
- **Lifecycle:** the four administrator-bypass terms in `lifecycle/approvals.js` are removed. `auto_approve` on a transition is unchanged (D-A). My Work no longer treats platform administrators as exempt from the self-approval rule, and offers *Reject* on your own lifecycle request (the service only forbids approving it).
- **Not done / limits:** PostgreSQL tests are written but unrun; no UI to reassign; the delegate notification and reassignment notifications use fixed text (no templates); `iam.workflow.approvals:reassign` is realised as `iam.workflow.approval-reassignment:execute` (see D-C).

### D5 clarification (binding)

* Self-approval concerns **workflow approvals only**. It must be explicitly configured **per workflow**; the
  default stays **disabled**. The server evaluates the policy; the UI never decides it.
* The initiator and the approver identity are recorded in audit for every decision.
* **Delegation never bypasses the restriction against a delegate approving their own submission** (D3 holds even
  when a workflow allows self-approval for its assigned approvers).
* **Change Board self-approval remains prohibited** (registered recommendation R2.4 stands, without a per-tenant switch).
* Removing the lifecycle administrator bypass (D4) is a separate task; lifecycle keeps its own existing per-rule
  `allow_self_approval` flag for non-administrators.

### Points the approved decisions leave open for the implementing stage (not decided here)

1. **Where D5's per-workflow switch lives.** Workflow approval steps already reference `approval_rules`, which
   has an `allow_self_approval` column used today only by lifecycle. Reusing it would be a rule-level switch;
   "per workflow" may mean per template/definition. Needs a choice (and, if a new column is wanted, a migration).
2. **Which existing permission authorizes D5 enabling and D10 reassignment.** Candidates already in the model
   are `iam.workflow.config` (workflow configuration) for D5 and the same or `iam.workflow.approvals:execute`
   for D10. A new permission is justified only if neither expresses "may reassign but not decide".
3. **D10 and D1 interact:** reassignment changes `approver_id`; a reassigned approval must still pass the D3
   initiator rule for its new approver.

### Change Board decisions (R2.1-R2.5, D5 Change Board clause, D8) as implemented in INC-18B.2

Decision values: change request `APPROVED | REJECTED`; change order `APPROVED | REJECTED | RETURNED` (case-insensitive,
trimmed). Missing, empty, non-string, mistyped or unsupported values (including `RETURNED` on a change request) return
`400 CHANGE_INVALID_DECISION` and nothing is read-modified or written - the submitted-to-screening step included.
`REJECTED` and `RETURNED` need a meaningful reason (3+ characters with a letter or digit, at most 2000;
`reason`, `comment` or `notes` accepted) or `400 CHANGE_DECISION_REASON_REQUIRED`. `RETURNED` is valid only from
`IN_REVIEW` (the existing transition to `DRAFT`); from any other state it is `409`. Separation of duties: the actor may not
decide a change they requested or created, and for an order also not one promoted from a change request they requested
or created (`403 CHANGE_SELF_DECISION`, no role exception, no administrator bypass). Callers with no identity
(seeders) are unrestricted, as every HTTP route is authenticated. Audit: the existing `change.status_changed`
event and change-history row now carry `{decision, reason, from, to}` and the authenticated actor; a refused
self-decision writes `change.request.decision.denied` / `change.order.decision.denied` and no success event. A new
domain event `ChangeOrderReturned` is registered. No schema change; no new lifecycle state.

### Delegation creation (D9) as implemented

Rules (enforced identically in the sync and async paths via `services/workflow/delegation-rules.js`):
creator is the authenticated user; the delegate must be an active user whose home tenant equals the tenant the
delegation is created in; self-delegation rejected; `starts_at`/`ends_at` must be real UTC timestamps written
`YYYY-MM-DD HH:MM:SS` (the one format the active-window query compares correctly), stored exactly as given,
`ends_at` not earlier than `starts_at`. A missing/inactive/other-tenant delegate all return the same
`400 "Delegate user not found"`. Refusals write `workflow.delegation.create.denied` with only a reason code.
Overlapping/duplicate delegations are **not** rejected (not required by D9).

How to read this document. Every section separates **A. Confirmed current behaviour** (read from the code, with
file references) from **B. Recommendation**. Nothing in A was executed against a database: PostgreSQL is
unavailable here, so all "current behaviour" is from reading source, and every proposed test is listed as
**not yet run**. A recommendation is a recommendation until the owner approves it (section 8).

## 0. Corrections to the INC-17 report

Two statements in INC-17 were wrong or imprecise; this investigation corrects them.

1. *"Platform-administrator override on workflow approvals exists in code."* It exists in the source text but is
   **dead**: `workflow/approvals.js` tests `actor?.is_platform_admin === true`, and no code anywhere sets that
   property (`req.actor` is built in `app.js` from `id, username, email, employee_id, display_name, status,
   organization_id, tenant_id`). So in practice **platform administrators have no override on workflow
   approvals**. They *do* have one on lifecycle approvals (section 4).
2. *B1, "delegation does not grant decision rights", was described as a defect.* The workflow service and My
   Work were designed this way on purpose: `mywork.js` states "Only the assigned approver may decide; a
   delegate sees the item but the owning service would refuse the decision, so it is not offered." The real
   inconsistency is in **my INC-15 Approvals tab**, which offers Approve/Reject to a delegate (because it treats
   the server's "mine" list as "can decide"); the server then refuses. That is a front-end bug to fix whichever
   policy is chosen.

## 1. Delegated approvals

### 1.A Confirmed current behaviour

| Topic | Behaviour (file) |
|---|---|
| Table | `workflow_delegations(from_user_id, to_user_id, starts_at, ends_at, reason, status, tenant_id)`; `status` check allows `active`, `revoked`, `expired` (`schema.sql`). Nothing in the code ever writes `expired`. |
| Create | `POST /api/workflow-delegations` needs `iam.workflow:execute`. `from_user_id` is the authenticated user. Only checks that `to_user_id` is given and is an **active user by id** (`workflow/tasks.js`). **No tenant check on the delegate; no check that the delegate is not oneself; no `ends_at >= starts_at` check; no duplicate/overlap check.** |
| Revoke | Creator only (INC-16A): non-creator gets 403 and a `workflow.delegation.revoke.denied` audit event. Revoking an already-revoked, expired or not-started delegation succeeds again (idempotent); no status gate. |
| List | Scoped to delegations the caller is a party to (INC-16B). |
| Effect on listing approvals | `scope=mine` includes approvals whose `approver_id` is a delegator **if** a delegation to the caller is `status='active'` and inside its `starts_at`/`ends_at` window (`workflow/approvals.js`, sync and async list). Expired and revoked are therefore excluded from *visibility*. |
| Effect on deciding | `decideApprovalAsync` accepts only `actor.id === approval.approver_id` (the dead admin flag aside). Delegation is **not consulted**. A delegate gets 403 "You are not the assigned approver for this step". |
| My Work | Shows delegated approvals read-only, with `delegated: true`, and omits the decision actions (`mywork.js`). |
| Recording the decision | `workflow_approvals.decided_by` = actor, `decided_at`, `comment`; audit `workflow.approval.<decision>` with `{instance_id, decision, comment}`. There is **no field for "on behalf of"**; the original approver stays in `approver_id`, so original approver and decision-maker are both recoverable *only if a delegate could decide* — which today they cannot. |
| Self-approval (workflow) | **None.** The workflow decision path never compares the actor with `workflow_instances.started_by`. |
| Lifecycle approvals | Separate system (`object_approvals`/`object_releases`). Same assigned-approver rule; **no delegation consulted**; self-approval is blocked unless `approval_rules.allow_self_approval` is set. |
| Change Board | Not an approval-assignment system at all; decisions are gated by the `iam.change.ccb:execute` permission only. Delegation is irrelevant. |

### 1.B Recommendation

**R1.1 Scope.** Delegation applies **only to workflow approvals (`workflow_approvals`)**, the system it was built
for. It must **not** extend automatically to lifecycle approvals or Change Board decisions. Each of those would
need its own explicit decision and test set.

**R1.2 When a delegate may act.** Either of two coherent policies; I recommend **Policy A**:

* **Policy A (recommended): delegates can decide.** A delegate may record a decision on a pending approval whose
  `approver_id` is the delegator when, *at decision time*, there is a delegation row in the same tenant with
  `from_user_id = approver_id`, `to_user_id = actor.id`, `status = 'active'`, `starts_at <= now`, and
  (`ends_at` is null or `>= now`). The check is made by the server at the moment of the decision, not at listing time.
* **Policy B (current design, make it consistent): delegation is view-only.** Keep the decision endpoint as it
  is, and fix the UI so delegates are not offered decision buttons; rename the feature to "share visibility".

**R1.3 Expired, revoked, not-started.** Rejected with 403 (same message as a non-assignee, so the response does
not reveal delegation state). Never rely on the stored `status` alone: always evaluate the window.

**R1.4 Recording.** Keep `approver_id` unchanged (original approver). Set `decided_by` = the actual decider.
Add the delegation's id and the original approver to the audit details
(`{ on_behalf_of: <approver_id>, delegation_id: <id> }`). The existing columns are sufficient; a new
`decided_via_delegation_id` column is optional and **would need a migration** — avoid unless reporting needs it.

**R1.5 Delegates and requests they submitted.** A delegate may not approve an approval on a workflow instance
they started. This is the self-approval rule of section 4 applied to the *actor*, whoever the nominal approver
is, so delegating to the person who started the instance does not get around it.

**R1.6 Fix the delegation creation gaps** (independent of A/B): require the delegate to be an active user **in
the same tenant**; reject self-delegation; reject `ends_at < starts_at`; optionally reject overlapping duplicates.
The tenant gap is a security issue (it lets a user probe whether a user id exists in another tenant and
create a cross-tenant delegation).

### 1.C Business impact
Policy A makes the visible feature actually work for leave cover, at the cost of a deliberate widening of who
can approve. Policy B is smaller and safer but means "delegation" is a notification feature only.

### 1.D Security implications
A widens the approval surface; mitigated by the decision-time window check, same-tenant check, no self-approval
by the actor, and audit of both identities. B has none. Either way, R1.6 should be done.

### 1.E Required code changes (if A)
* `workflow/approvals.js`: replace the assignee test (sync and async decide) with a shared
  `canDecideApproval(db, approval, actor, tenantId, now)` that returns `{allowed, via_delegation}`.
* Audit details: add `on_behalf_of`, `delegation_id`.
* `workflow/tasks.js` create: tenant/self/date validation.
* `mywork.js`: offer decision actions to a delegate only when `canDecideApproval` says so.
* `WorkflowPage.jsx` Approvals tab: base the buttons on a server-provided `can_decide` field instead of the
  "mine" list (small API addition) — or keep the list and rely on the server's refusal. (Under B: hide buttons for delegates.)

### 1.F Required tests (all **not yet run**)
| Test | Type | Infra today |
|---|---|---|
| `canDecideApproval` truth table: assignee, delegate active, expired, revoked, not-started, wrong tenant, delegate==requester | DB-free (pure function with an injected delegation list) | Supported (pattern: `workflow-delegation-scope.test.js`) |
| Delegate decides inside window → 200, audit has both identities; outside window → 403 | HTTP | Supported (`workflow-delegation-authz.test.js` fixtures) — needs PostgreSQL |
| Delegate cannot approve instance they started | HTTP | Needs a started workflow fixture — supported by `workflow-api.test.js` helpers |
| Cross-tenant delegate rejected at creation; cross-tenant delegation ignored at decision | HTTP | Supported |
| Self-delegation / bad dates → 400 | DB-free validation + HTTP | Supported |
| My Work offers actions only when allowed | DB-free (service) + frontend | Frontend supported today |

**Release gate until runnable:** the HTTP rows above.

## 2. Change Board governance

### 2.A Confirmed current behaviour

* **States.** Change request (ECR): `DRAFT, SUBMITTED, SCREENING, APPROVED, REJECTED, WITHDRAWN, PROMOTED`;
  transitions `DRAFT→SUBMITTED|WITHDRAWN`, `SUBMITTED→SCREENING|WITHDRAWN`, `SCREENING→APPROVED|REJECTED|WITHDRAWN`,
  `APPROVED→PROMOTED`, others terminal. Change order (ECO): `DRAFT, IN_REVIEW, APPROVED, REJECTED, RELEASED, CANCELLED`;
  `DRAFT→IN_REVIEW|CANCELLED`, `IN_REVIEW→APPROVED|REJECTED|DRAFT`, `APPROVED→RELEASED|CANCELLED`, `REJECTED→DRAFT`.
  The tables are constants (`change/constants.js`); the "DEFAULT_" prefix is naming only, there is no tenant configuration.
* **Decision endpoints.** `POST /requests/:ref/screen {decision, notes}` and `POST /orders/:ref/decide {decision}`;
  permission `iam.change.ccb:execute` (orders also have separate `submit`, `release`, `cancel`).
* **Validation defect.** Both compute `approved = String(decision).toUpperCase() === "APPROVED"`; **any other
  value, including missing, `undefined`, a typo or `"request_changes"`, is treated as REJECTED** (`change/orders.js`,
  `change/requests.js`). Nothing returns 400.
* **Request-changes.** ECO: the graph already contains `IN_REVIEW→DRAFT`, i.e. "send back for rework", but no
  endpoint triggers it except as a side effect of other calls (it is reachable only through `transition`).
  ECR: `SCREENING` has no return-to-`DRAFT` edge, so it **cannot be represented** today.
* **Separation of duties.** None. Orders and requests store `requested_by`/`created_by`; the decision code never
  compares them with the actor.
* **Audit.** Every status change calls `recordChange` (entity, action `STATUS_CHANGED`, before/after, actor, ip)
  and publishes a domain event (`ChangeOrderApproved|Rejected`, `ChangeRequestScreened`). The ECO decision accepts
  **no reason/comment**; the ECR `notes` are appended to the request's `reason` text.
* **Side effect.** ECO approval fires the `lifecycle.release.approved` workflow binding (best effort; failures are swallowed).

### 2.B Recommendation

* **R2.1 Explicit decision values.** ECR screen: `APPROVED | REJECTED`. ECO decide: `APPROVED | REJECTED | RETURNED`
  (see R2.3). Normalise case, trim; **anything else → HTTP 400** `decision must be one of: APPROVED, REJECTED, RETURNED`.
  A missing decision → 400. Same message style as the workflow/lifecycle decision validators.
* **R2.2 Reason.** Require a non-empty `comment` for REJECTED and RETURNED; store it in the change history
  `after`/audit details (no new column needed — the history record carries JSON).
* **R2.3 Request-changes.** Support it **only at ECO level**, as `RETURNED`, mapped to the **existing**
  `IN_REVIEW → DRAFT` transition (no new state). Do **not** add it at ECR level: the model cannot represent it
  without a new edge, and the owner can instead use REJECTED or WITHDRAWN. If the owner wants ECR rework, that is
  a model change (add `SCREENING → DRAFT`) and a separate decision.
* **R2.4 Separation of duties.** A user must not decide an ECR/ECO they requested or created
  (`actor.id` equals `requested_by` or `created_by`). Keep it simple and symmetric: **block every CCB decision
  (approve, reject, return) by the requester**; the requester can still withdraw (ECR) or cancel (ECO). Whether to
  make this configurable per tenant, like `allow_self_approval` on lifecycle rules, is **open decision D5**.
* **R2.5 Audit.** For each decision write an explicit audit event `change.request.screen.<decision>` /
  `change.order.decide.<decision>` with `{ref, from, to, comment}` in addition to the history row, and a denied
  event `…denied` with reason (`self_decision`, `invalid_decision`) so refusals are visible.

### 2.C Business impact
Prevents silent rejection through a malformed call, makes rework explicit for ECOs, and gives auditors
evidence of independent review. Requires CCB teams of at least two people.

### 2.D Security implications
Closes an integrity gap (a typo or malicious payload rejects work) and a governance gap (requester approves own
change). The "requester" test must use server-held ids only.

### 2.E Required code changes
`change/validation.js` (decision normaliser), `change/orders.js` and `change/requests.js` (use it; add RETURNED
→ `IN_REVIEW→DRAFT`; SoD check; audit), `router-change.js` (pass `comment`), `ChangeManagementPage.jsx`
(Return button for ECOs, comment box), `web/src/api.js` (`decideOrder(ref, decision, comment)`).

### 2.F Required tests (**not yet run**)
| Test | Type | Infra today |
|---|---|---|
| `normalizeDecision` accepts/rejects values, case, whitespace, undefined | DB-free | Supported (pure function) |
| Missing/invalid decision → 400, record unchanged | HTTP | Supported (`change-api.test.js` style) — needs PostgreSQL |
| RETURNED moves IN_REVIEW→DRAFT only; illegal from other states → existing `orderStatusInvalid` | DB-free (transition table) + HTTP | Table test supported today |
| Requester cannot approve/return/reject their own ECR/ECO; another CCB member can | HTTP | Needs two users with `iam.change.ccb` — pattern in `workflow-delegation-authz.test.js` |
| Audit event and history row written for each decision and for each denial, with comment | HTTP | Supported |
| Cross-tenant ref → 404 | HTTP | Supported |

**Release gate until runnable:** all HTTP rows.

## 3. Quality status transitions

### 3.A Confirmed current behaviour

* **Statuses.** Issue: `OPEN, INVESTIGATING, CONTAINED, RESOLVED, CLOSED, CANCELLED` (active = first three, closed =
  `RESOLVED, CLOSED`). Corrective action: `OPEN, IN_PROGRESS, IMPLEMENTED, VERIFIED, CLOSED, CANCELLED`
  (open = `OPEN, IN_PROGRESS`). Inspection: `PLANNED, IN_PROGRESS, PASSED, FAILED, WAIVED, CANCELLED`.
* **Validation that exists.** Status must be one of the enumerated values; a `RESOLVED`/`CLOSED` issue needs a
  `disposition`; a `VERIFIED` action needs `effectiveness` of `EFFECTIVE` or `NOT_EFFECTIVE`.
* **No transition graph** for issues or actions: any value may be set from any value (e.g. `CLOSED→OPEN`,
  `OPEN→CLOSED`, `CANCELLED→INVESTIGATING`). Reopening needs no reason.
* **Inspections have no update endpoint.** Only `GET /inspections` and `POST /inspections` exist. An inspection
  can be *created* in `PLANNED` or `IN_PROGRESS` but can never be completed through the API; the "terminal
  statuses are locked" check applies only on creation.
* **Audit.** Updates write `manufacturing-quality.issue.update` / `…corrective-action.update` with
  `details: { code }` only: **no before/after status, no reason.** Creation writes an audit event and, for terminal
  inspections, a domain event.
* **Permissions.** `iam.manufacturing-quality.issues|corrective-actions|inspections` with `create`/`update`.

### 3.B Recommendation

**R3.1 Issue transition model (server-enforced, no data migration).**

| From | Allowed to |
|---|---|
| OPEN | INVESTIGATING, CONTAINED, CANCELLED |
| INVESTIGATING | CONTAINED, RESOLVED, CANCELLED |
| CONTAINED | INVESTIGATING, RESOLVED, CANCELLED |
| RESOLVED | CLOSED, INVESTIGATING *(reopen)* |
| CLOSED | OPEN *(reopen — requires reason)* |
| CANCELLED | *(terminal)* |

Prohibit: `OPEN→RESOLVED|CLOSED` directly; any move out of `CANCELLED`; `CLOSED→` anything but a reasoned reopen to `OPEN`.
RESOLVED/CLOSED keep requiring `disposition`.

**R3.2 Corrective action model.** `OPEN→IN_PROGRESS|CANCELLED`, `IN_PROGRESS→IMPLEMENTED|CANCELLED`,
`IMPLEMENTED→VERIFIED|IN_PROGRESS`, `VERIFIED→CLOSED|IN_PROGRESS` *(reopen, reason)*, `CLOSED`/`CANCELLED` terminal.
`VERIFIED` keeps requiring `effectiveness`. Prohibit skipping `IMPLEMENTED` and `VERIFIED`.

**R3.3 Inspections.** Decide whether inspections should be completable (**open decision D7**). Minimum: add
`PUT /inspections/:ref` to move `PLANNED→IN_PROGRESS→PASSED|FAILED|WAIVED`, `PLANNED|IN_PROGRESS→CANCELLED`;
terminal statuses immutable. Without it, remove `PLANNED`/`IN_PROGRESS` from the create allow-list.

**R3.4 Reopening.** Require a non-empty `reason` for any transition that leaves `RESOLVED`, `CLOSED` (issues) or
`VERIFIED`, `CLOSED` (actions). Record it in the audit event.

**R3.5 Audit.** Audit details become `{ code, from, to, reason }` for every status change; add a dedicated
`…status-change` action name for filtering.

**R3.6 Existing data.** Enforce the model only on *changes of status*: records already in a state the new
graph would not have produced remain readable and editable in non-status fields. No data migration.

### 3.C Business impact
Matches normal CAPA practice (cannot jump to closed, reopening is deliberate and explained). Risk: users who
today edit freely will see 409/400 errors; communicate and provide a clear message listing allowed next statuses.

### 3.D Security / integrity
Prevents back-dating or silently reopening closed quality records. The audit change makes quality history usable
as evidence.

### 3.E Required code changes
`manufacturing-quality/constants.js` (transition tables), `quality.js` (`assertIssueTransition`, action
equivalent, wired into the sync and async update paths; audit details), `errors.js` (reuse `invalidTransition`),
router (inspection update if D7), and the Quality workbench (show allowed next statuses; reason prompt).

### 3.F Required tests (**not yet run**)
| Test | Type | Infra today |
|---|---|---|
| Transition tables exhaustively (every from/to pair) incl. reopen needs reason | DB-free | Supported (pure) |
| Disposition/effectiveness invariants preserved | DB-free (normalise functions) | Supported |
| Illegal transition → 409/400 and record unchanged; legal transition audits `{from,to,reason}` | HTTP | Supported (`manufacturing-quality-api.test.js` style); needs PostgreSQL |
| Existing records in non-conforming states can still update non-status fields | HTTP | Supported |
| Tenant isolation / permission for each update | HTTP | Supported |

**Release gate until runnable:** HTTP rows.

## 4. Self-approval and administrator authority

### 4.A Confirmed current behaviour

| System | Assigned approver | Self-approval | Platform administrator | Tenant administrator | Delegation |
|---|---|---|---|---|---|
| Workflow approvals | Required (`approver_id`) | **Not checked** | **No override in practice** (dead `is_platform_admin` flag) — but holds `iam.workflow.approvals` grants through role `platform.admin`, which are needed to reach the endpoint | No special handling | Visible only; cannot decide |
| Lifecycle approvals | Required | Blocked unless `rule.allow_self_approval`; **a platform admin bypasses both the assignee check and the self-approval check** (`tenants.isPlatformAdmin` = `iam.platform:read`) | Override exists | Not treated as admin there | None |
| Change Board (ECR/ECO) | n/a — permission only (`iam.change.ccb:execute`) | **Not checked** | Holds the permission only if granted (role-based; seeded `platform.admin` has broad grants) | Only if granted | n/a |
| Delegation create/revoke | Creator-only revoke (INC-16A) | n/a | No override (no explicit permission) | No override | — |

Two different "is platform admin" tests exist (`iam.platform:read` check in `tenants.js`; the unset
`actor.is_platform_admin` in the workflow service). `isTenantAdmin` (`iam.tenants:read`) exists but is not used
in any approval path. Seeded roles: `platform.admin` (broad), `iam.admin` (tenant-scoped administration),
`iam.auditor`, `app.reader`.

### 4.B Recommendation (one policy for all approval-type decisions)

* **R4.1 Principle.** *Administrative status does not confer business approval authority.* The authority to
  decide is held by (a) the assigned approver, (b) a delegate under section 1 if Policy A is adopted, or (c) for
  the Change Board, a holder of `iam.change.ccb:execute`. Being platform or tenant administrator adds nothing.
* **R4.2 Self-approval.** Nobody may record an **approving** decision on something they requested/started/created,
  in any of the three systems. Lifecycle keeps its per-rule `allow_self_approval` exception for non-administrators
  (existing, explicit, configurable); workflow and Change Board get the rule without an exception until the owner
  asks for one (D5).
* **R4.3 Platform administrators.** Remove the lifecycle bypass of the assignee and self-approval checks, or
  convert it to an *explicit, audited emergency override* if the business needs one (D4). Also delete the dead
  `is_platform_admin` branch in the workflow service so the code states the real policy.
* **R4.4 Tenant administrators.** No approval authority by virtue of the role. They may *reassign* an approver
  only if such a function is built and permissioned (out of scope).
* **R4.5 Explicit overrides.** If required (e.g. an approver has left), model them as: a named permission is
  **not** needed if the override is "an administrator reassigns the approval to someone else", because that
  keeps the approver rule intact and is audited. A new permission (e.g. `iam.workflow.approvals:override`) is
  only warranted if owners want an administrator to *decide directly*; the existing model cannot express that
  distinction (an administrator holds the same `execute` grants as an approver), so a new permission would then
  be justified. **Recommendation: do not build a direct-decision override.**
* **R4.6 Consistency.** One helper (`authorizeApprovalDecision`) used by workflow, lifecycle and change decisions,
  returning the reason for refusal; one audit action shape.

### 4.C Business impact
Stronger audit story for regulated customers; removes surprising administrator powers; small operational cost
when approvers leave (reassignment needed).

### 4.D Security implications
Closes the lifecycle administrator bypass (a single compromised administrator account can currently approve
anything and its own requests). Reduces blast radius of platform-admin accounts.

### 4.E Required code changes
`lifecycle/approvals.js` (two decision paths, sync and async: remove `!isAdmin` exemptions), `workflow/approvals.js`
(actor-based SoD, remove dead flag), `change/*` (SoD), shared helper, tests/fixtures that currently rely on the
administrator bypass.

### 4.F Required tests (**not yet run**)
| Test | Type | Infra today |
|---|---|---|
| Helper truth table: assignee, delegate, requester, administrator, tenant admin, CCB member | DB-free | Supported |
| Platform admin cannot decide others' lifecycle approval / own request; assignee can | HTTP | Supported (`lifecycle-api.test.js`); needs PostgreSQL |
| `allow_self_approval` rule still permits a non-admin requester | HTTP | Supported |
| Workflow: requester cannot approve own instance's approval | HTTP | Supported |
| Existing tests that approve as `admin` continue to pass or are updated deliberately | HTTP | **Must be reviewed:** several suites log in as `admin`; this is the main regression risk |

**Release gate until runnable:** every HTTP row, and a review of existing tests that depend on the administrator bypass.

## 5. Consolidated verification plan

* **DB-free tests (can be written and run now):** decision normaliser, transition tables (change and quality),
  `canDecideApproval`/`authorizeApprovalDecision` truth tables, delegation creation validation, audit-detail builders.
  The repository's pattern is `server/tests/workflow-delegation-scope.test.js` (pure function plus a static source guard).
* **HTTP integration tests:** supported by existing infrastructure (`openTestDatabase`, `seedDatabase`, `createApp`,
  helpers for users/roles/tenants as in `workflow-delegation-authz.test.js` and `entitlement-enforcement.test.js`).
  **None can run until an isolated PostgreSQL exists.**
* **Audit and tenant-isolation tests:** same infrastructure; audit rows are readable via `audit_logs`
  (`action`, `resource_type`, `resource_id`, `actor_id`).
* **Release verification gates (must pass before release, currently unverified):**
  1. Backend suite on isolated PostgreSQL: `workflow-delegation-authz`, `deployment-api`, `workflow-api`,
     `workflow-async`, plus any new tests above.
  2. Existing suites impacted by section 4: `lifecycle-*`, `change-*`, `manufacturing-quality-*`, `mywork-api`.
  3. AI service suite after aligning Starlette (unrelated to this register, but part of INC-17's gate).
* Nothing in this register has been executed; no test is reported as passed.

## 6. Suggested sequencing for implementation (INC-18B onward)

1. Stand up isolated PostgreSQL and run the existing suites (gate 1–2) to get a green baseline.
2. Section 2 (Change Board validation: smallest, highest integrity value).
3. Section 4 helper + lifecycle administrator bypass, then workflow SoD.
4. Section 1 delegation (after D1/D2 decided), including creation validation (R1.6, independent).
5. Section 3 quality transitions (after D6/D7), then inspection completion.

## 7. Risks and non-goals

* Several fixtures in the existing backend suites approve as `admin`; tightening section 4 will fail them until
  they are updated — expected, and the reason sequencing step 1 comes first.
* No schema change is proposed except an *optional* delegation id column on approvals (R1.4). Everything else
  uses existing columns, audit JSON and the existing change history.
* Not in scope here: reassignment of approvals, notification wording, UI redesign, the AI approvals system.

## 8. Decisions (original questions and recommendations)

The approved outcome of each is recorded in "Approved decisions" at the top of this document; where it differs
from the recommendation below, the approved policy governs.

| ID | Decision | Recommendation (original) |
|---|---|---|
| D1 | Delegation: delegates can decide (Policy A) or view-only (Policy B)? | A, workflow approvals only |
| D2 | Should delegation ever extend to lifecycle approvals or the Change Board? | No, not without a separate decision |
| D3 | Delegates blocked from approving instances they started? | Yes |
| D4 | Keep any administrator bypass on lifecycle approvals (as an audited emergency override), or remove? | Remove; reassign instead |
| D5 | Self-approval: never allowed, or configurable per tenant/rule for workflow and Change Board? | Never for now; keep the existing lifecycle rule flag |
| D6 | Adopt the issue/action transition tables in section 3 (including reasoned reopen)? | Yes |
| D7 | Make inspections completable via API, or restrict creation to terminal statuses? | Make completable |
| D8 | Support RETURNED (request changes) for ECOs only, and not for ECRs? | Yes, ECO only |
| D9 | Require same-tenant, non-self delegates and valid dates at delegation creation (security fix)? | Yes, regardless of D1 |
| D10 | Who may reassign an approver when one has left? | Out of scope; decide before removing administrator bypass |
