# Pending items (for review, then implementation)

Status at 2026-12-04. Nothing here is started. Each item says what is missing and what would prove it.

## Backup and operations
- **Scheduled backup.** The task (`backup.ps1 -Schedule`) was never registered or run. Proof: register it, let it run once, check the evidence file.
- **Object store restore is manual.** Proven by hand (copy `objects\` into the volume, start the store); not part of the drill. An upload made during a backup can be missing from the copy.

## AI platform
- **Real hosted model.** Wiring is proven against a stand-in OpenAI-style server; no real model was tried (no key or internet here).
- **Agent, reconciler and event consumer** start healthy but have no test that makes them do real work.

## Change management
- **Fast Track scope.** It skips only the separate submit and screening review. The specification's 11 Fast Track steps were not available; the owner decides whether more should be skipped.

## Decisions for the owner (found in the change screens review, 2026-12-04)
- **Affected items are not checked for existence when added** (decided 2026-12-04: warn at release, do not block). Releasing now returns `warnings` for `pdm_item`/`part` items missing from the product data, shown in the change screen and recorded in the order history. Other object types are not checked.
- **Object id is free text** in the affected item form (no picker, no search), as in the BOM line form.
- **Change request list** has no requester, created date or reason column; the notice list shows no distribution list or issue/acknowledge dates.

## Verification gaps
- **Real browser check: done 2026-12-04** on the compose stack (Fast Track: own request refused with the dialog kept open, another person's request approved with history; BOM import: preview, run, structure view). It found one defect, fixed: imported BOM lines pointed at the internal part id instead of the part code. The test records from those checks were cleared on 2026-12-04.
- **PR #107, #108 and #111** had no CI checks (scripts or docs only); they were verified locally.

## Deferred by the owner
- AWS sandbox, Windows Server and Hyper-V proofs (this machine has Docker only).
- PLM extras.
- Phase 4 of docs/PLATFORM_COMPLETION_PLAN.md: agree the approach first.

## Custom properties (built 2026-12-04, docs/CUSTOM_PROPERTIES.md)

- Done in the same PR: list columns with a per-user chooser, the item picker, change notices panel.
- Still open: properties on other modules; search and filter by property; import and export of values; the column choice saved on the server.

- Browser check done 2026-12-04 on the rebuilt stack: the Custom properties admin page added a customer property and a global one (the platform admin is offered "Applies to"); the part's panel saved values; the parts list showed the default column and the Columns chooser added the global one (choice kept in the browser); on change requests a required property refused an empty save with the server's message and then saved. Found and fixed: a saved value did not appear in the list column until the page was reloaded.
- Test records of the properties check were cleared on 2026-12-04.

## Configurable change workflow (built 2026-12-04, docs/CHANGE_WORKFLOW_DESIGN.md)

- Browser check done 2026-12-04 against the rebuilt stack: the Workflows tab shows the shipped workflow from the database; an order workflow with an "Emergency release" skip (approver role platform.admin) was published from the screen (version 2); the part picker found DEMO-SEAL-004; the requester was refused; a second user asked for the skip (order stayed Draft, "waiting for approval"), a third approved it in "Waiting for approval", the order moved to Approved, and Release created baseline 2. History reads CREATED, STEP_REQUESTED, STEP_SKIPPED (skipped steps, reason, requested_by, approved_by), RELEASED. An invalid workflow lists its problem and is not published.
- Found and fixed: a status message from an earlier action stayed on screen when switching tabs.
- Seen, not caused by this work: the AI platform panels on the change Overview show "Not found" (the AI health call returns 404 through the web proxy).
- Test records of the workflow check were cleared on 2026-12-04.
- Preview of a workflow's paths before publishing; a diagram view.
- The synchronous change service twins still follow the shipped template only.
- Other modules that read change statuses (requirement-PLM, predictive, AI sync) still see the status names; they work for the shipped template and need the kind for a customer's own names.

## Cleared 2026-12-04

All change requests, orders, notices, their release baselines and effectivity, the customer workflows and review workflow instances they created, the three test properties and their values, and the BRCHK BOMs and parts were removed from this install (the demo data stays). The test users ft.requester, ft.board, wf.approver and wf.approver2 are deactivated, not deleted: the platform only deactivates users.

## Platform Phases 1 and 2 (2026-12-04)

Done: see `docs/PLATFORM_COMPLETION_PLAN.md`. Left open on purpose:

- The generic business-objects API (`/api/objects`) has no department rules of its own (owner organization on create, list filter, record guard); the digital thread and trace links already apply them to what they show.
- Phase 2 items that need a real cluster or cloud account (real `terraform apply` in a sandbox account, a Kubernetes apply, the load and failover plan in a deployed cell, running the dashboards, Vector and the new alerts live, the control plane's own deployment manifest, customer hostnames) were not touched: no cluster or cloud account exists here, and the AWS proofs are deferred by the owner.
- Billing and invoicing on top of the usage figures; the control plane's sign-up and per-operator admin identity.
- An AI cost quota and a warning before a token quota is reached; limits for the event-bus consumers.
- Helm packaging of the Kubernetes profiles (only if wanted), enterprise-side egress policies per customer.
- Browser check done 2026-12-04 on the rebuilt stack: the Tenants screen lists each module with what the customer may use and its usage; switching "Requirements manager" off for the customer removed it from the menu, and "Reset" brought it back. The API of every new module answered 200 for the customer. A snapshot reported the AI figure as "not_configured" because AI sync is off in this install (the AI usage call is covered by tests, not exercised live).
