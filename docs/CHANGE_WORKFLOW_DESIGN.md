# Configurable change workflow (built 2026-12-04)

**Goal (owner, 2026-12-04):** a customer who subscribes configures its own change process, including which steps are skipped. What exists now is a template, not a customer workflow.

## What exists
- Each record has a fixed status list and a fixed transition table in code (`server/services/change/constants.js`): request DRAFT, SUBMITTED, SCREENING, APPROVED (REJECTED, WITHDRAWN, PROMOTED); order DRAFT, IN_REVIEW, APPROVED, RELEASED (REJECTED, CANCELLED); notice DRAFT, ISSUED, ACKNOWLEDGED. A customer can change only a few settings (`change_configuration`: minimum approvals, retention, whether release needs affected items).
- Fast Track is one hard-coded shortcut: a board member takes a draft or submitted request to approved with a justification.
- The platform already has a workflow engine (definitions, versions, nodes, transitions, routing rules, escalation, delegation, bindings, per-tenant rows). The order's board gate is bound to it; the rest of the change process is not.

## Proposal
1. **Process definition per customer.** For each record kind (request, order, notice) a customer administrator edits an ordered list of steps (a step has a name, a status it moves to, who may perform it by role, whether it needs a reason, and whether it may be skipped). Our product ships default templates; the customer's copy is its own and versioned. A record keeps the version it started on.
2. **Skips as rules, not code.** A skip is a rule on a step: "skip when priority is URGENT and category is QUALITY", "skip for these roles with a justification". Fast Track becomes the template's first such rule instead of special code.
3. **Guard rails that cannot be configured away:** separation of duties (the requester never decides their own change), every step and skip recorded in the history with who and why, release always creates effectivity and a baseline, and a skipped step always needs a written justification. A customer can relax the sequence, not the audit trail.
4. **Build on the existing engine** where it fits (routing rules, escalation, delegation, notifications) rather than a second one; the change module keeps its own statuses so reports and the existing API keep working.

## Build order
1. Step and skip model per record kind, stored per customer, with the shipped templates as defaults; the server enforces the customer's steps (the current behaviour is the default template, so nothing changes until a customer edits).
2. Admin screen: edit steps and skip rules, preview the path for a sample change, publish a new version.
3. Move Fast Track onto the skip rule; add the post-release review and notification options you choose.
4. Tests: a customer's change is governed by that customer's version only; another customer is unaffected; the guard rails hold under any configuration.

## Decisions (owner, 2026-12-04)
- **Customers define complete new workflows, with their own statuses and steps** (not only reorder or skip).
- **Who approves a skip is part of the workflow definition** (a step's skip rule can name an approver role, or none).
- **No mandatory follow-up review after a skip.** A skipped step is recorded as skipped in the history, with who and why, and that is the tracking.
- The "11 steps" question is dropped: that number came from the MES requirement FR-004, whose source specification I could not compare against. The first shipped template is the current flow.

## How customer statuses meet the product's rules
The product's own rules (release creates effectivity and a baseline, the requester cannot decide their own change, a request becomes an order, a notice is issued and acknowledged) cannot hang on status names, because customers choose the names. So every status a customer defines has a **kind**, and the rules attach to the kind:

| Kind | Meaning | Rule that attaches |
|---|---|---|
| start | where a record is created | none |
| working | being prepared or reviewed | edits allowed per step settings |
| decision | waiting for a board or approver | the requester cannot decide it; the minimum approvals applies |
| approved | accepted, not yet released | a request in this kind can be promoted; an order can be released |
| released | the change took effect (orders only) | creates effectivity and the baseline, once |
| closed-negative | rejected, withdrawn, cancelled | final unless the customer adds a way back |
| done | final positive (promoted, acknowledged) | final |

A step is a move from one status to another: name, who may do it (roles), whether it needs a reason, whether it can be skipped and who approves the skip. The shipped template reproduces today's statuses and moves exactly, so existing customers see no change until they edit their copy.

## What was built (all four stages, one PR)
1. **Model and engine** (`server/services/change/process.js`, tables `change_workflows`, `change_workflow_statuses`, `change_workflow_steps`, `change_step_approvals`). Each customer gets the shipped template as version 1 the first time it is needed; the fixed status checks of the three record tables were dropped and each record stores the workflow it started on. Every move (submit, approve, release, promote, issue, ...) now goes through one engine that applies the rules by kind: the requester cannot take a board step, entering a released status creates effectivity and the baseline, a request moves into a done status only from an approved one and raises the change order, a skip and any step marked "reason required" need a written reason, and every step is recorded in the history (`STATUS_CHANGED`, `STEP_SKIPPED` with the skipped steps, `STEP_REQUESTED`, `STEP_REJECTED`).
2. **Admin screen**: Change management > Workflows (`WorkflowDesigner`): edit statuses and steps, start from the shipped template, save a draft (every problem is listed), publish. Published versions are never edited; in-flight records keep theirs.
3. **Screens and other modules**: the row buttons of requests, orders and notices are the steps of the record's own workflow (`/workflows/:kind/in-use`); status colours come from the kind; "My work" asks the workflow which statuses are in front of the board. Records are returned with `status_kind` and `status_label`.
4. **Fast Track is now a skip step of the shipped template** (`fast_track_draft`, `fast_track_submitted`): one history entry `STEP_SKIPPED` names the skipped steps, the person and the reason, instead of replaying the skipped states.

Steps that name approval roles only ask when taken; a different person holding one of those roles approves or refuses in "Waiting for approval", and the record moves only on approval.

API: `GET/PUT /api/v1/change/workflows/:kind`, `POST .../publish`, `GET .../in-use`, `GET|POST /requests|orders|notices/:ref/steps[/:code]`, `GET /approvals`, `POST /approvals/:id/decide`. The old verb endpoints (submit, decide, release, fast-track, ...) still work: they take the step with that verb in the customer's workflow, and answer 409 when the customer's workflow has no such step.

Known limits: the synchronous service functions (used by seeders and some tests) still follow the shipped template only; the routes use the engine. A customer's role names for steps must exist as roles in the platform.
