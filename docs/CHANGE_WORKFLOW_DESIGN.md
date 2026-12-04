# Configurable change workflow: proposal (for the owner's decision)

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

## Decisions needed
- Is the engine's per-tenant model enough, or should customers be able to define entirely new statuses (not only reorder or skip)?
- Which skips need a second person to approve the skip itself?
- Should a skipped step trigger a required follow-up review after release?
- The specification's 11 steps (if they exist) become the first shipped template.
