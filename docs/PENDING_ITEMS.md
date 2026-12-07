# Pending items

Status at 2026-12-04, after platform Phases 1 and 2 (PR #121) and procurement phase 1. What is open, what proves it, and what the owner decided. Finished work is in
`docs/PLATFORM_COMPLETION_PLAN.md` and the feature documents (`CUSTOM_PROPERTIES.md`, `CHANGE_WORKFLOW_DESIGN.md`, `TENANT_FAIRNESS.md`, `MONITORING.md`,
`CONTROL_PLANE.md`, `ACCESS_MANAGEMENT.md`).

## Backup and operations
- **Scheduled backup.** The task (`backup.ps1 -Schedule`) was never registered or run. Proof: register it, let it run once, check the evidence file.
- **Object store restore is manual.** Proven by hand (copy `objects\` into the volume, start the store); not part of the drill. An upload made during a backup can be missing from the copy.

## AI platform
- **Real hosted model.** Wiring is proven against a stand-in OpenAI-style server; no real model was tried (no key or internet here).
- **Agent, reconciler and event consumer** start healthy but have no test that makes them do real work.
- **AI cost quota.** The daily quota counts tokens, not money, and there is no warning before it is reached.
- **AI panels on the Change Overview show "Not found"** (the AI health call returns 404 through the web proxy). Seen, not investigated.
- **AI usage in the metering snapshot** needs AI sync enabled; it is covered by tests, not exercised live (sync is off in this install).

## Change management
- **Preview of a workflow's paths before publishing**, and a diagram view of a workflow.
- **The synchronous change service functions** (used by seeders and some tests) still follow the shipped workflow only; the API routes use the customer's workflow.
- **Other modules that read change statuses** (requirement-PLM, predictive, AI sync) still see status names. They work for the shipped workflow and need the status kind for a customer's own names.
- **Built-in list columns.** The request list has no requester, created date or reason column and the notice list no distribution or issue/acknowledge dates. Customers can add their own through custom properties; the built-in ones are not added.
- **Item picker** covers parts only; other kinds of affected object are still typed by hand.

## Custom properties
- Properties on other modules; search and filter by property; import and export of values; the user's column choice saved on the server (it is kept in the browser).

## Procurement
- **Phase 1 (master data) built** (`docs/PROCUREMENT.md`): module, vendor master with documents and the lapse rule, approved vendor list, terms, tax, settings, grant copy. Phases 2 to 10 follow the plan (`docs/PROCUREMENT_PLAN.md`).
- **Old MES paths** (`/api/v1/mes-core/vendors`, `/sourcing`, `/purchase-agreements`) and the grants on `iam.mes-core.procurement*` are kept for one release, then removed.
- **Phase 2 (requisitions and approval matrix) built** (`docs/PROCUREMENT_PHASE2.md`): platform process engine generalised, requisitions, matrix with three combine modes, cost centres with a warning budget,
  exchange rates, delegations, shortage-driven requisitions, consolidation into sourcing.
- **Phase 3 (sourcing and contracts) built** (`docs/PROCUREMENT_PHASE3.md`): files, Q&A, addenda, rounds, split award with reasons, contracts with quantity breaks, catalogue and import, cross-currency ranking. Checked in a browser on the dev stack.
- **Phase 4 (purchase orders) built** (`docs/PROCUREMENT_PHASE4.md`): orders from every source, approval, dispatch event and printable order, acknowledgement, receiving link, amendments, late and open views, ERP import. Limits only warn (owner, 2026-12-05).
- **Phase 5 (outside processing) built** (`docs/PROCUREMENT_PHASE5.md`): order line linked to a work order operation, material out, parts back, operation result, At vendors view.
- **Phase 6 (receiving checks, inspection, returns) built** (`docs/PROCUREMENT_PHASE6.md`): tolerances with a review list, advance notices, inspection plans with quarantine and quality-module records, returns to vendor.
- **Phase 7 (invoices, plant routing, three-way match, payment proposals) built** (`docs/PROCUREMENT_PHASE7.md`). A customer adds a notification rule on `ProcInvoiceRouted` to tell the plant.
- **Phase 8 (analytics, vendor scorecards) built** (`docs/PROCUREMENT_PHASE8.md`). **Not done:** digital-thread nodes, AI-sync entries and Copilot tool registration for procurement records (PR-073 to PR-075); charts and exports.
- **Phase 9 (supplier portal) built** (`docs/PROCUREMENT_PHASE9.md`). **Not done:** mail for invitations (the link is given to the inviter), email password reset, two-factor for vendor users, file upload, vendors entering invoices, the portal security review (Phase 10).
- **Phase 10 (hardening) built** (`docs/PROCUREMENT_PHASE10.md`, `docs/PROCUREMENT_RUNBOOK.md`): volume test, portal security review (7 findings, 5 fixed, 2 intended), generic starter template. **Not done:** stored summaries beyond a few hundred thousand orders a year, concurrent-load test of the portal, the customer's real process, two-factor for vendor users.
- **Pending round built** (`docs/PROCUREMENT_PENDING_ROUND.md`): reorder-point and change-driven requisitions, vendor mail, two-factor and password reset for vendor users, portal files and vendor-entered invoices, digital-thread nodes, AI sync and Copilot tools for purchasing, CSV export and charts, per-currency decimals. **Still open:** a mail provider in each environment (messages queue until one is set up), sourcing bid totals and the ranking are rounded to two decimals, stored summaries beyond a few hundred thousand orders a year, the customer's real process, a concurrent-load test of the portal.
- **Remaining round built** (`docs/PROCUREMENT_REMAINING_ROUND.md`): exact bid decimals, stored spend summaries for very large volumes, portal concurrent-load test (and password hashing moved off the main thread), vendor catalogue lists, EDI (X12 850/855/856/810/997 and JSON). **Still open:** a mail provider in each environment, the customer's real process, hardware-key sign-in for vendor users, AS2/SFTP and EDIFACT transport, synchronous password hashing for staff sign-in.
- **Customer configuration built** (`docs/PROCUREMENT_CONFIGURATION.md`): setup guide, customer-chosen document numbers, and real SMTP delivery through the customer's own mail provider (replaces the queue-only stub for SMTP). Other mail provider types (SES API, SendGrid, Graph) still only record the message.
- **E-mail delivery to vendors not yet proven end to end (pilot, 2026-12-06).** SMTP delivery is built and tested against a fake mail server, and the platform reached Gmail from the dev stack, but Gmail refused the login (BadCredentials), so no real message has been delivered yet. To do: enter a valid Google app password (no spaces) in Delivery services, Providers, "Email (SMTP)" (host smtp.gmail.com, port 587, the sender address as username), press Test with a real address and confirm the message arrives; then switch on "Send mail to vendors" under Supplier portal, Settings, and check an invitation, a sent order and a reminder reach the vendor. Repeat for each environment with that customer's own mail server. Other provider types (SES API, SendGrid, Graph) still only record the message.
- **Not built yet:** reorder-point and change-driven requisitions (the source kinds are reserved; both need the owner's rules for when to propose), per-currency decimals (all currencies are treated as two decimals),
  banking details (decided: a finance reference only), orders, receiving checks, invoices. Not yet checked in a browser (no known dev login).

## Advanced Planning
- **Stages 1 to 3 built** (`docs/ADVANCED_PLANNING.md`): customer demand (screen, file, API), item parameters (with phantom assemblies), coverage, capacity view, saved runs; forecast by version with consumption; planning runs through the bills of materials with pegging, review (firm, merge, split, capacity warnings) and release to MES work orders and Procurement requisitions. **Open:** the scheduler's finite placement as an optional per-order check; bill of materials effectivity and variants; a multi-level run of 2,000 lines takes about 6 s (per-item reads could be batched); the stage 1 review's deferred minors that remain (outside-processing purchase lines possibly counted twice, capacity N+1 per make item, overlapping work centres).

## MES planning
- **Detailed planning built** (`docs/MES_PLANNING.md`): automatic scheduling (propose, review, apply; what-if runs; profiles) and a purchasing-aware material outlook. **Still open:** an optimising solver for bottleneck machines (the interface is ready), sequence-dependent setup (changeover), the **Advanced Planning module** (planner workbench, customer demand and planned orders, forecast and multi-level MRP, owner decision 2026-12-06: build A+B+C in stages after this), and a browser check of the new panel by a person.

## Platform
- **The generic business-objects API** (`/api/objects`) has no department rules of its own (owner organization on create, list filter, record guard). The digital thread and trace links already apply them to what they show.
- **Billing and invoicing** on top of the usage figures.
- **Control plane:** sign-up, per-operator admin identity, customer hostnames and DNS, its own deployment manifest, bootstrapping a cell's service account, removing the old copy after a move (all in `CONTROL_PLANE.md`).
- **Fairness:** limits for the event-bus consumers and the AI platform's own background agents.
- **Helm packaging** of the Kubernetes profiles (only if wanted) and enterprise-side egress policies per customer.
- **Needs a real cluster or cloud account** (nothing here can run these): `terraform apply` in a sandbox account, a Kubernetes apply, the load and failover plan in a deployed cell, running the dashboards, the Vector log pipeline and the new alerts live, tuning thresholds and limits with the load-test results.

## Verification gaps
- The monitoring files (dashboards, Vector configuration, worker alerts) are checked against the code and by `promtool` in CI, not run live.
- Not exercised in a browser: trace-link and saved-snapshot filtering, the AI token quota, customer moves in the control plane. They are covered by tests.
- PRs #107, #108 and #111 had no CI checks (scripts or docs only); they were verified locally.

## Decisions made by the owner
- Fast Track is a skip step of the customer's workflow, recorded as skipped in the history; no follow-up review is required. Who approves a skip is part of the workflow. (The old "11 steps" question is closed.)
- Customers define complete workflows with their own statuses; the product's rules attach to the status kind.
- Releasing an order warns about affected parts missing from the product data and does not block.
- Requisitions (2026-12-05): the customer chooses how approval rules combine (first by priority, most specific, or all); the budget only warns; manual, service and shortage-driven requisitions first; several currencies with entered rates.
- Purchase orders (2026-12-05): receiving only linked in phase 4; dispatch is an event plus a printable page; a price above the contract is allowed with a flag; contract limits (including blanket-release maximum) only warn; the order, not the agreement, goes to the ERP.
- Procurement defaults (2026-12-04): banking referenced by a finance reference; cost centres a small imported table; exchange rates entered or imported; legacy record type codes kept.
- Custom properties: global ones by the platform team, customer ones by the customer's administrator and visible only to that customer; the user chooses list columns.

## Deferred by the owner
- AWS sandbox, Windows Server and Hyper-V proofs (this machine has Docker only).
- PLM extras and the rest of Phase 5 of `docs/PLATFORM_COMPLETION_PLAN.md`.

## Test records
The test users `ft.requester`, `ft.board`, `wf.approver` and `wf.approver2` are deactivated, not deleted (the platform only deactivates users). Everything else made by the checks was removed on 2026-12-04; the demo data stays.
