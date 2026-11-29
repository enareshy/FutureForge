# INC-18B.3A — Shared Approval Authorization: Design and Implementation Readiness

Status: **design only.** No application code, schema, migration, configuration or frontend behaviour was changed.
PostgreSQL is unavailable, so every statement below is from reading source; nothing was executed against a database.

Convention. Each section marks content as **[VERIFIED]** (read in the repository, with file and function) or
**[RECOMMENDED]** (a design proposal that needs product-owner agreement where flagged). Approved policy comes from
`docs/INC-18A_GOVERNANCE_DECISION_REGISTER.md` (D1-D5, D10). Line numbers are approximate and for orientation.

---

## 0. Summary

* Workflow approvals today allow only the **assigned approver** to decide. Delegation is consulted when *listing*,
  never when *deciding*. A platform-admin override exists in the source but is **dead** (the property it tests is never set).
  There is **no self-approval check** on workflow approvals. A decision UPDATE is **not guarded** against a concurrent decision.
* Lifecycle approvals have a **real platform-administrator bypass in four places** (decision sync/async, and the
  transition gate sync/async). Three of them are in D4's scope; the fourth (the transition `auto_approve` gate) is a design
  question for the owner (D-A below).
* **D5 storage:** put the flag in the workflow's **start-node `config_json`** (workflow-level, versioned, immutable once
  published, pinned to running instances through `workflow_instances.version_id`, no schema change). Do not reuse
  `approval_rules.allow_self_approval` (shared with lifecycle, a mutable live row, shared between workflows).
* **D10 permission:** no dedicated reassignment permission exists. `iam.workflow.approvals:update` already exists, is used
  by no route, and is not granted to ordinary users; it is the recommended candidate, **combined with a same-tenant
  membership check** so that platform-administrator status alone cannot reassign. This is reported as a *gap with a
  recommended minimal answer*, needing owner approval (D-C).
* The largest risk is **regression**: many existing tests (and demo flows) start and approve as the same user, and lifecycle
  tests approve as the platform administrator who requested the transition. These break by design and must be updated.

---

## 1. Current architecture and actual behaviour [VERIFIED]

### 1.1 Data model

| Table | Relevant columns | Notes |
|---|---|---|
| `workflow_definitions` | `code, status, current_version, published_version, tenant_id, is_system` | the logical workflow |
| `workflow_versions` | `definition_id, version, status (draft/published/archived), snapshot (JSON), published_at/by` | publishing sets `snapshot = snapshotGraph(...)` (`templates.js` `publishDefinition`) |
| `workflow_nodes` | `version_id, node_key, type (start,end,task,approval,...), config_json` | one row per node **per version**; approval nodes carry `approval_rule_id` / `approval_rule_code` in `config_json` |
| `workflow_instances` | `definition_id, version_id, started_by, tenant_id, status, context_json` | `version_id` pins the instance to the version it started on; `started_by` is the **initiator** |
| `approval_rules` | `kind ('release','approval'), allow_self_approval, mandatory_comment_on_reject, ... tenant_id` | **shared by lifecycle and workflow**; live, mutable rows |
| `approval_rule_steps` | `rule_id, code, approver_type, approver_id, approval_mode` | steps resolve to individual users when approvals are created |
| `workflow_approvals` | `instance_id, node_id, node_key, approval_rule_id, step_id, sequence, parallel, approver_type, approver_id, status (pending/approved/rejected/changes_requested/cancelled/skipped), decided_by, decided_at, comment, tenant_id` | one row per resolved approver; `approver_id` is the user responsible for the decision |
| `workflow_delegations` | `from_user_id, to_user_id, starts_at, ends_at, reason, status (active/revoked/expired), tenant_id` | creation validated since INC-18B.1; list scoped since INC-16B; revoke creator-only since INC-16A; `expired` is never written |
| `workflow_events` | `instance_id, node_key, event_type, actor_id, message, details_json, tenant_id` | the instance event stream |

### 1.2 Approval creation (`workflow/approvals.js`: `createApprovalsForNode`, `...Async`)
For an approval node: resolve the rule (`resolveApprovalRule`, by id or code, tenant-scoped, **live**), load its steps, and for
every step resolve eligible users with `usersForAssignee`. An empty set throws `409 "No eligible approvers resolved for approval step ..."`.
One `workflow_approvals` row is inserted per approver (`approver_id` = that user), a notification is dispatched, and an
`approval.requested` instance event is recorded. With no rule or no steps the node auto-approves.

### 1.3 Approval listing
`listApprovals` / `listApprovalsAsync` (`scope=mine`): `a.approver_id = actor` **or** `a.approver_id IN (SELECT from_user_id FROM
workflow_delegations WHERE to_user_id = actor AND status='active' AND (starts_at IS NULL OR starts_at <= utc_now) AND (ends_at IS
NULL OR ends_at >= utc_now))`, where `utc_now` is `to_char(now() at time zone 'utc','YYYY-MM-DD HH24:MI:SS')`. The delegation window
is evaluated on the **database clock** as fixed-width text, which is correct only because delegation creation now enforces that format
(INC-18B.1). `scope=all` lists every approval in the tenant. **The listing does not filter by delegation tenant**, only the approval's tenant.

### 1.4 Approval decision (`decideApproval`, `decideApprovalAsync`, ~lines 257 and 557)
In order: load the approval; `assertReadable` (tenant); validate `decision` in `approve | reject | request_changes` (`APPROVAL_DECISIONS`,
400); load the rule; then

```
const isAdmin = actor?.is_platform_admin === true;            // never true: req.actor has no such field
if (approval.approver_id && !isAdmin && approval.approver_id !== actor.id) -> 403 "You are not the assigned approver for this step"
if (approval.status !== "pending") -> 409
assertStepOpen(...)                                           // sequential steps
mandatory reject comment (rule.mandatory_comment_on_reject)   // 400
UPDATE workflow_approvals SET status, decided_by, decided_at, comment WHERE id = ?     // no status guard
recordEvent  approval.{approved|rejected|changes_requested}   (actor, node_key)
writeAudit   workflow.approval.<decision>  details { instance_id, decision, comment }
approve        -> evaluateCompletion -> advance the instance
reject         -> advance along the reject path if the node has one, else node 'failed' + instance 'failed'
request_changes-> node 'blocked' + instance 'failed'      (the workflow engine has no resubmit)
```

* **Delegation is not consulted.** A delegate sees the approval (listing) and is refused when deciding.
* **No self-approval check**; `rule.allow_self_approval` is read by lifecycle only. The initiator (`workflow_instances.started_by`) is
  never compared with the actor.
* **No transaction** wraps the read-check-update-advance sequence, and the UPDATE does not require `status = 'pending'`, so two concurrent
  decisions can both pass the earlier status check.
* The audit record has the actor (`decided_by`) but not the original approver, whether a delegation was used, or the initiator.
* `req.actor` is built in `app.js` from `id, username, email, employee_id, display_name, status, organization_id, tenant_id`; there is no `is_platform_admin`.
  Hence **platform administrators currently have no override on workflow approvals**.

### 1.5 My Work (`mywork.js`)
For workflow approvals it computes `delegated = approver_id !== actor.id`, and offers Approve/Reject/Request-changes only when `!delegated`
("a delegate sees the item but the owning service would refuse the decision"). `mywork-api.test.js` (~lines 471-490) asserts that a delegate is
not offered decisions and that a direct approve by the delegate is refused. D1 reverses this expectation.

### 1.6 Lifecycle approvals (`lifecycle/approvals.js`, `lifecycle/engine.js`)
Four platform-administrator bypasses, all keyed on `tenants.isPlatformAdmin[Async]` = **`iam.platform:read`** permission (not a role name):

| # | Location | Effect |
|---|---|---|
| L1 | `approvals.js` ~664-666 (`decideApproval`, sync) | admin may decide an approval **not assigned to them** |
| L2 | `approvals.js` ~668 | admin may **approve a release they requested** even when `rule.allow_self_approval` is off |
| L3 | `approvals.js` ~1344-1348 (async twin) | same as L1 and L2 |
| L4 | `engine.js` ~201 (sync) and ~449 (async) | `bypass = transition.auto_approve === 1 && isPlatformAdmin`: for a transition configured with `auto_approve`, an admin **skips the approval gate entirely** (`requires_approval && !bypass`) |

L1-L3 are plainly "approval authorization" (D4). L4 is a per-transition configuration (`lifecycle_transitions.auto_approve`) that lets
an administrator perform a gated transition without any approval; whether D4 covers it is **decision D-A**.

### 1.7 Where the self-approval flag exists today
`approval_rules.allow_self_approval` (default 0) is written and read **only by lifecycle** (`lifecycle/approvals.js`). Workflow approval rows reference
`approval_rules`, so the column is reachable, but nothing in workflow reads it.

---

## 2. Relevant files, functions, routes and data models [VERIFIED]

| Area | Files / symbols |
|---|---|
| Workflow approvals | `server/services/workflow/approvals.js`: `createApprovalsForNode[Async]`, `listApprovals[Async]`, `getApproval[Async]`, `decideApproval[Async]`, `assertStepOpen[Async]`, `evaluateCompletion[Async]` |
| Delegations | `server/services/workflow/tasks.js`: `createDelegation[Async]`, `revokeDelegation[Async]`, `listDelegations[Async]`, `delegationScope`; `workflow/delegation-rules.js` |
| Instances | `server/services/workflow/engine.js`: `startInstance[Async]` (writes `started_by`), `advance[Async]` |
| Templates / designer | `workflow/templates.js` (`publishDefinition`, version snapshot), `workflow/designer.js` (`assertDraft`, node add/patch/save), `workflow/validation.js` (graph validation) |
| My Work | `server/services/mywork.js` (approval items, `delegated`), `web/src/mywork/model.js` |
| Lifecycle | `lifecycle/approvals.js` (L1-L3), `lifecycle/engine.js` (L4) |
| Routes | `app.js` ~2399-2860: `/api/workflow-templates/*` (templates/designer), `/api/workflow-approvals` (list/get/`decision`/`approve`/`reject`/`request-changes`), `/api/workflow-delegations`; lifecycle: `/api/objects/:ref/approvals/:id` |
| Permission gates | `canWorkflowTemplatesAsync`, `canWorkflowDesignerAsync`, `canWorkflowApprovalsAsync`, `canWorkflowConfigAsync`, `canWorkflowAsync` (`app.js` ~2388-2396) |
| Console | `web/src/pages/WorkflowPage.jsx` (Approvals tab: buttons from the "mine" list), `web/src/workflow/DelegationsPane.jsx`, `web/src/workflow/model.js` (`canDecide`) |

---

## 3. Existing permissions and their current enforcement [VERIFIED]

Permissions are `resource:action` pairs; actions are `create, read, update, delete, execute` (`validation.js ACTIONS`). A permission check
runs in the request's organization context (`contextOrg`: body/query/params `organization_id`, default 0 = global). Grants on a module
resource are **inherited by its child resources** (comment in `seed.js` `reconcileReaderGrants`).

| Capability | Route(s) | Permission | Held by (seed) |
|---|---|---|---|
| Read/edit workflow templates; **publish** | `/api/workflow-templates*`, `/publish` | `iam.workflow.templates` read/create/update/delete | `platform.admin`, `iam.admin` (all actions); `app.reader`: read |
| Edit the graph (node config, transitions) | `/designer*` | `iam.workflow.designer` create/update/delete/read | `platform.admin`, `iam.admin` |
| "Workflow configuration" | routing rules, escalation rules, notification templates, bindings | `iam.workflow.config` CRUD (+`execute` for the escalation sweep) | `platform.admin`, `iam.admin` |
| List/read approvals | `GET /api/workflow-approvals*` | `iam.workflow.approvals` read | admins, `app.reader` |
| **Decide** approvals | `.../decision`, `/approve`, `/reject`, `/request-changes` | `iam.workflow.approvals` **execute** (plus the assignee check) | admins, `app.reader` |
| Create / read / revoke delegations | `/api/workflow-delegations` | `iam.workflow` read / execute (module level) | admins; not `app.reader` |
| **Reassign** a pending approval | none | none exists | - |
| Lifecycle approval decision | `/api/objects/:ref/approvals/:id` | `iam.lifecycle.approvals` (execute) plus assignee check, **plus the platform-admin bypass** | admins, `app.reader` per its grants |
| `iam.workflow.approvals` **update / create / delete** | none | permission rows exist (`for action of ACTIONS`), **no route uses them**; `app.reader` has only read+execute | admins (grantAll), anyone with module-level `iam.workflow` grants by inheritance |

Not used for approval decisions: `iam.workflow.config` is **not** about approval rules or self-approval; approval rules are managed in the lifecycle/approval-rule
module, not under `iam.workflow.config`.

---

## 4. Recommended storage for D5 (workflow self-approval)  [RECOMMENDED]

### 4.1 Options considered

| Option | Persisted where | Versioned | Pinned to running instances | Per workflow | Verdict |
|---|---|---|---|---|---|
| **A. Start-node `config_json.allow_self_approval`** | `workflow_nodes` (exactly one `start` node per version, enforced by validation) | yes (nodes belong to a version; published versions are immutable via `assertDraft`; included in `workflow_versions.snapshot`) | yes (`workflow_instances.version_id`) | yes | **Recommended** |
| B. Approval-node `config_json` | same table, per approval node | yes | yes | per node (finer than "per workflow") | possible later extension / override |
| C. `approval_rules.allow_self_approval` | `approval_rules` | **no** (live row) | **no** (edits apply to in-flight approvals) | **no** (rules are shared across workflows and with lifecycle) | rejected: wrong granularity, shared with lifecycle, mutable |
| D. New column on `workflow_definitions` | schema change | no | no | yes | rejected: needs a migration and is not versioned |

### 4.2 Recommended behaviour
* Key: `allow_self_approval` (boolean) in the **start node** `config_json`. Missing or non-`true` = **disabled** (the D5 default).
  Only the JSON value `true` enables it; strings such as `"true"` or `1` do not (avoid truthy surprises).
* Read at decision time from the instance's pinned version: `workflow_nodes WHERE version_id = instance.version_id AND type = 'start'`.
  Because published versions are immutable, an already-running instance keeps the setting it started with; a new version changes
  the setting only for instances started afterwards.
* Validation (`workflow/validation.js`): if present, must be boolean; emit a *warning* on publish when enabled ("this workflow allows approvers to
  approve their own submissions") so reviewers see it.
* **Who may enable it [RECOMMENDED]:** the designer endpoints already require `iam.workflow.designer:update`. Enabling or changing
  the flag additionally requires **`iam.workflow.config:update`** ("Workflow configuration"), checked server-side in the node
  add/patch/save paths whenever the start node's `allow_self_approval` value would differ from its current value. This is the only
  existing permission whose meaning fits "authorized workflow configuration" without inventing one; it is held today by the
  same administrator roles, so no existing user loses access. (Open decision D-B: accept this, or restrict further.)
* Copying (clone / new draft from a published version) carries the flag along; it is a configuration value, not a new grant, and the publish step already
  requires `iam.workflow.templates:update`.
* UI: the designer's start-node panel needs a checkbox with an explicit warning. That is a front-end task for INC-18B.3B or later and is not required for
  server enforcement.

---

## 5. Recommended permission for D10 (reassignment)  [RECOMMENDED; gap reported]

**Gap:** there is no reassignment permission, no reassignment route, and no existing service function that changes `workflow_approvals.approver_id`.
(`/api/tasks/:id/assign` and `/delegate` apply to *tasks*, not approvals.)

**Recommended minimal answer:** use the existing, currently unused **`iam.workflow.approvals:update`**, plus two server-side conditions that the permission alone cannot express:

1. **Same-tenant membership.** The actor's *home tenant* (`tenants.homeTenantId(actor)`) must equal the approval's `tenant_id`, and the request must not use a tenant override
   (`?tenantId=` / `X-Tenant-Id`). This is how "platform administrator status alone must not authorize reassignment" is made true: the platform role *does* hold
   `iam.workflow.approvals:update` (grantAll), so the permission by itself would let any platform administrator reassign in any tenant they switch into. Requiring home-tenant
   membership removes cross-tenant administration; a platform administrator who is also a member of the tenant and holds the permission through their role can still reassign
   in that tenant, which is "permission plus membership", not status alone.
2. **No reassignment to oneself,** and the replacement must be eligible (section 6.4).

Why not the alternatives: `iam.workflow.config` governs routing/escalation/bindings, not individual approvals; `iam.workflow.approvals:execute` is held by every ordinary approver (it gates *deciding*), so using it would let any
approver reassign; `iam.workflow:execute` (module level) would also authorize creating delegations. A **new** resource such as `iam.workflow.approvals.reassign` is the strictest option but needs seed/migration work and
would still inherit from module-level grants; it is **not** recommended unless the owner wants reassignment separated from every other approval-update right (D-C).

Reach caveat [VERIFIED mechanism, effect unverified]: module-level grants are inherited into child resources, so a custom role holding `iam.workflow:update` for template editing would inherit
`iam.workflow.approvals:update`. Seeded ordinary roles do not hold it.

---

## 6. Detailed authorization decision matrix [RECOMMENDED]

### 6.1 Inputs (all resolved by the server)
`approval` (status, approver_id, tenant_id, node_id), `instance` (status, started_by, version_id), `initiator = instance.started_by` (may be null for system-started instances),
`allowSelf = start-node allow_self_approval === true`, `actor` (authenticated), `delegation` = an `active` delegation with `tenant_id = approval.tenant_id`, `from_user_id = approval.approver_id`,
`to_user_id = actor.id`, whose window contains **now** (database clock, same predicate as the listing), `decision`.

### 6.2 Common preconditions (apply before the matrix)
Approval in the actor's tenant (else 404); `approval.status = 'pending'` (else 409); instance `running` (else 409); `iam.workflow.approvals:execute` (route gate, else 403);
valid decision (400); sequential-step rule (`assertStepOpen`, 409); mandatory reject comment (400).

### 6.3 Matrix (who may decide)

"Self" = the person who would decide is the initiator. The restriction applies to **approve**; whether it also applies to reject and request-changes is **open decision D-D** (recommended: no,
rejecting or sending back your own submission is harmless, and lifecycle restricts only approve).

| # | Actor relationship | approve | reject / request changes | Audit `via` | Notes |
|---|---|---|---|---|---|
| 1 | Assigned approver, not initiator | allow | allow | assignee | normal case |
| 2 | Assigned approver **is** initiator, `allowSelf` off | **deny 403 `WORKFLOW_SELF_APPROVAL`** | allow (D-D) | - | default (D5) |
| 3 | Assigned approver is initiator, `allowSelf` on | allow | allow | assignee, `approver_is_initiator: true` | D5 explicit enablement; recorded |
| 4 | Active delegate of the approver, delegate is not initiator, delegator is not initiator | allow | allow | delegation | D1 |
| 5 | Active delegate **is the initiator** | **deny** whatever `allowSelf` is | allow (D-D) | - | D3: delegation never bypasses; independent of D5 |
| 6 | Active delegate, **delegator is the initiator**, `allowSelf` off | **deny** | allow (D-D) | - | **Recommended (D-E):** a delegate has no more authority than the delegator, otherwise delegation becomes a way to approve one's own request through a colleague |
| 7 | Active delegate, delegator is the initiator, `allowSelf` on | allow | allow | delegation, both flags recorded | consistent with row 3 |
| 8 | Delegation expired, revoked (`status<>'active'`), not yet started, or `ends_at < now` | deny 403 (same message as not assigned) | deny | - | evaluated at decision time; response does not reveal delegation state |
| 9 | Delegation from a different user than `approval.approver_id`, or to another user | deny | deny | - | |
| 10 | Delegation row in a different tenant | ignored | ignored | - | tenant must equal `approval.tenant_id` |
| 11 | Platform administrator, not assignee, no valid delegation | deny | deny | - | the dead `is_platform_admin` branch is removed; no override |
| 12 | Tenant workflow administrator (reassign permission), not assignee | deny | deny | - | D10: reassignment grants no decision authority |
| 13 | Reassigned-to user | as row 1/2/3 | | assignee | `approver_id` is now the new user |
| 14 | Original approver after reassignment | deny | deny | - | no longer assigned (unless delegate of the new approver) |
| 15 | `initiator` is null (system-started) | n/a | n/a | - | restriction cannot apply; audit records `initiator: null` |
| 16 | Actor belongs to another tenant | 404 | 404 | - | |

### 6.4 Reassignment preconditions (D10) [RECOMMENDED]
Permission `iam.workflow.approvals:update` **and** actor home tenant = approval tenant; approval `pending`; instance `running`; **reason required** and meaningful (same rule as the Change Board:
3+ characters with a letter or digit, max 2000 - move `isMeaningfulReason` to a shared helper rather than copying it);
replacement is an **active user of the same tenant**, differs from the current approver, is **not the acting administrator**, holds `iam.workflow.approvals:execute`
(otherwise the approval is stuck), and is **not the initiator unless `allowSelf`** is on (otherwise the reassigned approval could never be approved).
Completed, rejected, changes-requested, cancelled or skipped approvals, and approvals of finished instances, are refused with 409.
(There is no approval "expiry" state; escalation rules exist but do not change `status`.)

---

## 7. Sync and async implementation strategy [RECOMMENDED]

The repository keeps parallel sync and async functions. To avoid drift (as in INC-18B.1/18B.2):

1. **One pure module, `workflow/approval-authority.js`**, exporting `evaluateApprovalAuthority({ approval, instance, initiatorId, allowSelf, actor, delegation, decision, now? })`
   -> `{ allowed, via: 'assignee'|'delegation', denial: 'not_assigned'|'delegation_inactive'|'self_approval'|'delegate_is_initiator'|'delegator_is_initiator', audit: { original_approver_id, acting_user_id, delegation_id, initiator_id, approver_is_initiator, self_approval_allowed } }`.
   All matrix logic lives here. Fully DB-free testable.
2. **Two thin loaders** (`loadApprovalAuthorityInputs` and `...Async`): one query for the approval + `workflow_instances.started_by` + `version_id`, one for the start node config at that version, one for the delegation using
   the *same* predicate text as the listing (extract it to a shared SQL fragment so the two cannot diverge), all tenant-filtered in SQL.
3. `decideApproval` and `decideApprovalAsync` call loader + evaluator, **before** the mandatory-comment check and before any write; on denial they write a denial audit and throw; on success they pass `audit` into the existing audit and event calls.
4. **Listing and My Work** use the same evaluator through a batch loader (a single delegation query for the actor, a single IN-query for instances and start nodes) to add **additive** fields `can_decide` and `cannot_decide_reason` to each item. The console then stops guessing from the "mine" list. Response shape otherwise unchanged.
5. **Lifecycle**: remove L1-L3 inline (`!isAdmin` terms) in both twins; keep assignee check and `rule.allow_self_approval` check. L4 per D-A.
6. **Reassignment** gets one new service pair `reassignApproval` / `reassignApprovalAsync` sharing a pure `planReassignment` validator, and one route `POST /api/workflow-approvals/:id/reassign` with the guard in section 5.
7. **Designer guard** for D5: a pure `assertSelfApprovalConfigChange(oldConfig, newConfig, hasConfigPermission)` used by node add/patch/save (sync and async) and a check that the flag is boolean.

---

## 8. Audit event design [RECOMMENDED]

All through the existing audit service (`writeAudit[Async]`) and the instance event stream (`recordEvent[Async]`).

| Event | When | Details |
|---|---|---|
| `workflow.approval.<approve|reject|request_changes>` (existing, **extended**) | successful decision | `instance_id, decision, comment` **plus** `original_approver_id, acting_user_id, via ('assignee'|'delegation'), delegation_id, initiator_id, approver_is_initiator, self_approval_allowed` |
| `workflow.approval.<decision>.denied` (new) | authorization refusal | `approval_id, instance_id, decision, reason` (a code only), **no** names of other users, **no** success event written |
| `workflow.approval.reassigned` (new) | successful reassignment | `approval_id, instance_id, from_user_id, to_user_id, reason, acting_admin_id` |
| `workflow.approval.reassign.denied` (new) | reassignment refusal | `approval_id, reason code` |
| `workflow.template.self_approval.changed` (new) | the D5 flag changes in the designer | `definition_id, version, from, to, actor` |
| instance events `approval.approved|rejected|changes_requested` (existing) | decision | add the same attribution fields to `details_json` |
| instance event `approval.reassigned` (new) | reassignment | original, replacement, reason, actor |

Timestamps come from the audit and event rows' `created_at`. Original approver for a reassigned approval is recoverable **only** from these events (the table keeps only the current `approver_id`); this is acceptable without a schema change, but means
the event write must succeed with the reassignment (write both in one transaction).

---

## 9. Tenant isolation [RECOMMENDED, mechanisms VERIFIED]

* Approval lookup stays tenant-filtered (`assertReadable(approval, tenantId)`); a foreign approval is a 404 for decide and reassign alike.
* The delegation lookup must include `d.tenant_id = approval.tenant_id` in SQL (the current listing does not filter delegations by tenant; correct the listing at the same time).
* Reassignment ignores any tenant override: the actor's *home* tenant must equal the approval tenant; the replacement is resolved server-side and must be an active user of that tenant (reuse `tenants.homeTenantId`, as in INC-18B.1). All "not eligible" outcomes return the same message so the response does not reveal users of other tenants.
* The D5 flag is read from the instance's own version, whose definition is tenant-scoped; no cross-tenant read.
* Lifecycle changes do not touch tenant scoping.

---

## 10. Concurrency and backward-compatibility risks

### 10.1 Concurrency [VERIFIED current gap, RECOMMENDED fix]
* Decision today: read -> check -> UPDATE (no status guard) -> advance, without a transaction. Two simultaneous decisions can both succeed, the later `decided_by` overwriting the earlier, and `advance` can run twice.
  **Fix:** `UPDATE workflow_approvals SET ... WHERE id = ? AND status = 'pending' AND approver_id = ?` (the `approver_id` is the value read during authorization, so a reassignment in between makes it fail); require `changes === 1`, else 409; only then record events and advance. Prefer wrapping decision plus event writes in `transactionAsync`.
* Reassignment vs decision: same guarded UPDATE (`WHERE id = ? AND status = 'pending' AND approver_id = <original>`); whichever commits first wins, the other gets 409.
* Delegation revoked between the authorization lookup and the UPDATE: the window is the same as for any permission check; acceptable. If stricter is wanted, re-check the delegation inside the transaction (`SELECT ... FOR UPDATE` on the delegation row).
* The loaders read the database clock for the window; do not mix with the application clock.

### 10.2 Backward compatibility
* **Self-approval becomes denied by default** for every existing workflow (flag absent = off). Workflows where one person both starts and approves will stop working until a new version enables the flag or another approver is assigned. In-flight instances are pinned to old versions that lack the flag, so they are restricted too. The D10 reassignment is the unblock path. A release note is required. A one-time data change to enable the flag on the seeded demo workflows is *not* recommended without owner sign-off (D-F).
* **A sole eligible approver who is also the initiator** produces an approval nobody may approve. The design leaves approval creation unchanged (no new 409 at start/advance) and surfaces `cannot_decide_reason` in the console; reassignment resolves it. Alternative (rejected): drop the initiator from the resolved approvers, which can leave zero approvers and fail workflow starts.
* **My Work contract:** item fields are added, not changed; the delegated-approval actions become available when the evaluator allows them. The Approvals tab (INC-15) should switch from the "mine" heuristic to `can_decide`.
* **Lifecycle (D4):** administrators lose the ability to approve unassigned releases and their own requests. Seeded flows where `admin` requests and approves the same release will fail. Operationally, releases need a second approver or a rule with `allow_self_approval`.
* **Existing tests that depend on current behaviour (must be updated deliberately):**
  `workflow.test.js` (the same `actor` starts and decides, ~lines 148, 167-170, 228, 238), `workflow-api.test.js` (~189-192), `workflow-async.test.js` (~395), `mywork-api.test.js` (~384-432 and the delegate expectation ~471-490, which flips under D1), `lifecycle.test.js` (~92-94, admin requests and approves), `lifecycle-api.test.js` (~144) and any suite that releases objects through a gated transition as `admin` (e.g. suites touching lifecycle approvals indirectly: `reference*.test.js` use `/approvals/`).
* The L4 gate (D-A) changes which transitions administrators can perform without approval; any seeded transition with `auto_approve = 1` is affected.

---

## 11. Focused test plan

Legend: **DB-free** = executable here; **HTTP** = needs an isolated PostgreSQL (blocked now, written but not run); infra = what exists today.

### 11.1 DB-free (can be written and run now)
| Test | Infra |
|---|---|
| `evaluateApprovalAuthority`: the full matrix in 6.3 (all 16 rows, each decision), including null initiator, id types (string vs number), and that an administrator flag/role never changes the result | pure; same style as `workflow-delegation-scope.test.js` |
| Delegation window predicate fixtures (start/end boundaries, equal, revoked, wrong tenant, wrong from/to) against the shared predicate | pure + fake rows |
| `planReassignment`: reason rules, self-reassign, same-approver, initiator-without-allowSelf, status/instance checks | pure |
| `assertSelfApprovalConfigChange`: only booleans accepted; change requires the extra permission; no-change needs none; clone keeps flag | pure |
| Sync and async `decideApproval` / `reassignApproval` under the stateful scripted driver (pattern in `change-board-decisions.test.js`): no UPDATE/event/advance on denial, denial audit written exactly once, success audit carries both identities, identical outcomes on both paths for each matrix row, guarded UPDATE `changes === 0` -> 409 | scripted driver; supported |
| Lifecycle decide twins: admin who is neither assignee nor requester denied; admin requester denied unless `allow_self_approval`; assignee unaffected; static check that no `isPlatformAdmin` remains in the decision functions | scripted driver + source guard |
| Static guards: both decide twins call the evaluator before the first write | supported |

### 11.2 HTTP integration (PostgreSQL required; **not yet run**)
Delegate decides inside the window and not outside; revoked/expired/not-started refused; response identical to a non-assignee; delegate cannot approve what they started (even with `allowSelf`); delegator-initiator case (D-E); default-off self-approval refusal; enabling the flag via designer needs `iam.workflow.config:update`, takes effect only for instances started after publish, and not for already-running ones; platform admin cannot decide an unassigned approval; reassignment: permission and membership both required, platform admin without membership refused, reason required, replacement validation, self-reassign refused, completed/cancelled refused, old approver loses authority, new approver can decide, admin gains none; concurrent decide vs reassign (two requests) yields one winner and one 409; audit rows for every success and denial with both identities; cross-tenant approval/delegation/replacement ignored or 404; lifecycle: admin bypass gone, assigned approver unaffected, `allow_self_approval` honoured.

### 11.3 Release gates until PostgreSQL is available
All of 11.2; the updated existing suites listed in 10.2; `workflow-delegation-authz.test.js`; `deployment-api.test.js`; `workflow-api.test.js`; `workflow-async.test.js`; `mywork-api.test.js`; `lifecycle*.test.js`.

---

## 12. Recommended implementation sequence for INC-18B.3B

1. **Baseline first.** Obtain an isolated PostgreSQL and run the existing workflow, My Work, lifecycle and change suites to record the starting state. (If still unavailable, proceed with DB-free work and keep section 11.3 as an explicit gate.)
2. **Concurrency fix** (smallest, independent): status-guarded UPDATE in both workflow decide twins, 409 on `changes = 0`. Add DB-free tests.
3. **`approval-authority.js`** (pure) with the full matrix tests, then the loaders and the shared delegation predicate (also fix the listing's delegation tenant filter).
4. **Wire the evaluator** into `decideApproval[Async]` with denial audits and extended success audit/event details (D1, D3, D5 server side; D5 reads the start-node flag, default off).
5. **Listing/My Work** additive `can_decide` / `cannot_decide_reason`; update `mywork.js`; then change the console Approvals tab to use it.
6. **D5 configuration path**: boolean validation, designer guard requiring `iam.workflow.config:update`, change audit event, publish warning.
7. **Lifecycle D4** (L1-L3, both twins) with its own tests; L4 only after D-A is decided. Update the lifecycle suites that approve as `admin`.
8. **D10 reassignment**: pure planner, service pair, route, audit, notifications, tests.
9. **Update existing tests** deliberately (list in 10.2) in the same commits as the behaviour they cover.
10. **Run the HTTP gates** (11.2) on the isolated database before declaring the stage complete.

---

## 13. Unresolved decisions for the product owner

| ID | Question | Recommendation |
|---|---|---|
| D-A | Does D4 also remove the lifecycle transition `auto_approve` administrator gate (L4)? | Yes, treat it as part of D4; otherwise an administrator can still skip approval by transition |
| D-B | Enabling `allow_self_approval` requires `iam.workflow.config:update` in addition to designer rights? | Yes |
| D-C | Use `iam.workflow.approvals:update` + home-tenant membership for reassignment, or create a dedicated permission/resource? | Use the existing permission; revisit only if reassignment must be separable from all other approval-update rights |
| D-D | Does the self-approval restriction apply to reject / request-changes by the initiator? | No, approve only (matches lifecycle) |
| D-E | May a delegate approve when the **delegator** is the initiator and self-approval is off? | No: a delegate cannot do what the delegator cannot |
| D-F | Enable the flag on existing/seeded workflows to keep current behaviour, or let the default (off) apply everywhere? | Default off everywhere; use reassignment for stuck approvals |
| D-G | Should the initiator be barred from being named as a reassignment target when `allowSelf` is off? | Yes (else the approval is undecidable) |
| D-H | Should a decision by a delegate notify the original approver? | Recommended yes (in-app notification), low risk |

Existing approved decisions D1-D5 and D10 are not reopened by this document; D5's per-workflow granularity is realised as the workflow-level start-node flag, with an approval-node override left as a possible later extension.
