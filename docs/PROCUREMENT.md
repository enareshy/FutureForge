# Procurement

The licensed module `procurement` (permission prefix `iam.procurement`, API `/api/v1/procurement`, menu group "Procurement"). The plan is `docs/PROCUREMENT_PLAN.md`, the design and decisions
`docs/PROCUREMENT_DESIGN.md`. This page describes what is built; it grows with each phase.

**Built: phase 1 (master data).** Requisitions, purchase orders, receiving, invoices and the supplier portal follow in later phases.

## What phase 1 gives

- **The module.** A licence per customer like the other modules (Tenants, Modules panel), the menu group, usage metering of its record tables, and the module contract tests.
- **Existing FR-036 records stay where they are.** Vendors, sourcing events, purchase agreements and receipts (the MES core tables `mes_vendors`, `mes_sourcing_events`, `mes_purchase_agreements`,
  `mes_purchase_receipts`) are *extended in place*, not copied: ids, links, the digital thread and the AI graph stay valid. The old `/api/v1/mes-core/` paths answer the same handlers for one more
  release; the web page uses the new paths when the customer has the procurement licence and the old ones when it has only MES core. Record type codes keep their legacy names (`mes_vendor`,
  `mes_sourcing_event`, `mes_purchase_agreement`) so record shares and department rules on existing records keep working.
- **Permissions.** Own resources: `iam.procurement.vendors`, `.vendor-approval` (qualify, suspend, disqualify), `.sourcing`, `.sourcing-approval` (approve, return), `.agreements`, `.receipts`,
  `.overview` (read the module and the master lists), `.admin` (categories, payment terms, tax, settings). **Grants carry over:** at start, once, every role grant and per-user grant on
  `iam.mes-core` (root), `iam.mes-core.procurement` and `iam.mes-core.procurement-approval` is copied to the matching new resources, with the same effect and department. It is marked in
  `proc_migrations`, so a copied grant an administrator later removes does not come back. The old grants are left in place.

## Vendor master

`mes_vendors` gained: legal name, GSTIN (`tax_id`), PAN, address, e-mail, phone, country, currency, incoterms, category, payment terms, risk (low, medium, high) with a review date, and
`finance_reference`.

- **Banking is not stored here.** A vendor carries the identifier it has in the customer's finance system (`finance_reference`); bank details stay in that system. If a customer asks for it, an
  encrypted, restricted banking record can be added later.
- **India checks (country `IN`).** The GSTIN must be 15 characters in the GSTIN pattern, the PAN 10 characters, and the PAN must equal characters 3 to 12 of the GSTIN. Currency is a three-letter code.
- **Documents** (`/vendors/:ref/documents`): certificates, audits, insurance, with number, issue and expiry date and a file reference. A document marked *required for qualification* needs an expiry
  date; **from the day after it expires the vendor can no longer be invited, issued to or awarded** (even while its status says qualified), and the vendor view shows the holds and the date its
  qualification lapses. Renewing the document releases it. The check is in the sourcing steps themselves (`addBidder`, `issueRfp`, `award`), not only in the screen.
- **Approved vendor list** (`/vendors/:ref/approved`, `/items/:ref/vendors`): per item (or per category) a standing of preferred, approved, trial or blocked; a block needs a reason and stops the vendor
  for sourcing events that contain that item. Setting a standing again changes it. `GET /items/:ref/vendors` lists the vendors for an item, best standing first.
- **Department rules.** Documents and the list follow the vendor's department: a user of another department cannot read or change them.

## Customer settings

- **Categories** and **payment terms** (days to pay, optional early-payment discount with its period).
- **Tax profiles and codes**, India GST first: rate, split (`SINGLE`, `CGST_SGST` half each, `IGST` whole) and HSN/SAC (4 to 8 digits). `taxOf(amountMinor, code)` splits an amount in integer minor units
  so the halves always add up to the whole.
- **Settings** (`/settings`): order mode `PLATFORM` (orders are made here) or `ERP` (the ERP makes them and the platform receives them), whether the plant sees invoice amounts, default currency,
  default tax profile. Used by the later phases.
- Money in the new tables is **integer minor units plus a currency code**; the old FR-036 amounts stay `double precision`.

## API (all under `/api/v1/procurement`)

`GET /health`; the FR-036 operations as before (`/vendors`, `/sourcing`, `/purchase-agreements`, receipts); `GET/PATCH /vendors/:ref/profile`; `/vendors/:ref/documents`; `/vendors/:ref/approved`;
`/items/:ref/vendors`; `/categories`; `/payment-terms`; `/tax-profiles` and `/tax-profiles/:id/codes`; `GET/PATCH /settings`. Reading the lists needs `iam.procurement.overview:read`, changing them
`iam.procurement.admin`.

## Screens

Procurement menu group: **Sourcing & agreements** (the existing page; also open to a customer with only MES core), **Vendors** (list, profile, documents, approved vendor list), **Settings** (order mode,
categories, payment terms, tax). Both new screens show the server's refusals.

## Tests

`server/tests/procurement-master.test.js` (profile checks, documents and the lapse, the approved list, tax split, settings, department rules, old paths, grant copy and no re-copy),
`procurement-module.test.js` (module contract: licence gate, permission, metering), the FR-036 tests `mes-core-procurement.test.js` and `mes-core-procurement-flow.test.js` (on the new grants),
`web/src/pages/ProcurementVendorsPage.test.jsx` and `ProcurementSettingsPage.test.jsx`.

## Phase 2: requisitions and the approval matrix

Design in `docs/PROCUREMENT_PHASE2.md`. In short:

- **Requisitions** (`proc_requisitions`, lines, attachments, history in `proc_approvals`). Item lines point at the item master; service lines are free text (outside processing). Prices are integer minor units
  with a currency; the total is kept in the customer's default currency with the rates used. Numbers `REQ-000001` (templates `RQT-`). Sources today: manual, service and work-order shortage; reorder-point and
  change-driven are reserved and refused until built.
- **The process engine** (`server/services/change/process.js`) now serves any registered kind of record. Change management is unchanged (its tests are the proof); procurement registers `requisition`
  with its own shipped template (draft, in approval, returned, approved, rejected, cancelled, sourced or ordered). The customer defines its own statuses and steps; a requisition workflow must keep a
  `submit` step into a decision status, an `approve` step into an approved status and a done status.
- **The approval matrix** (`proc_approval_rules`) says who approves: ordered stages, one role each, chosen from the value, category, department and the status of suggested vendors. The customer picks how
  rules combine (`proc_settings.approval_rule_match`): first by priority, most specific, or all matching rules in sequence. The workflow is the customer's; the matrix is only the "who".
- **Fixed rules:** the requester never decides (they may withdraw); nobody decides two stages of one submission; approve, reject and return happen only through the stages (a reason for reject and return);
  a submit needs a rate for every foreign currency, at least one line and a matching rule. A deputy named for a period (`proc_delegations`) decides with the roles of the person who named them, and the record says so.
- **Warnings, never blocks:** cost-centre budget (approved this calendar year plus this requisition), need-by date in the past, no price, a suggested vendor that is not qualified, has an expired required document,
  or is blocked on the approved vendor list for the item.
- **Exchange rates** are entered or imported (`/exchange-rates`, `/exchange-rates/import`); the newest on or before the day applies, the inverse of the opposite pair is used when only that exists. Cost centres
  are a small table with an optional budget, loaded by hand or by import.
- **Consolidation:** approved requisitions are added up by item and unit into one sourcing event (`POST /requisitions/consolidate`); each then takes its `convert` step.

New API (all under `/api/v1/procurement`): `/requisitions` (list, create, get, patch, `/steps/:code`, `/decide`, `/copy`, `/template`, `/attachments`), `/requisitions/approvals`, `/requisitions/from-shortages`,
`/requisitions/consolidate`, `/approval-rules` (+ `/test`), `/cost-centres` (+ `/import`), `/exchange-rates` (+ `/import`), `/delegations`, `/workflows/requisition`, `/step-approvals`. New permission resources:
`iam.procurement.requisitions` and `iam.procurement.requisition-approval`. New events: `ProcRequisitionSubmitted`, `ProcRequisitionApproved`, `ProcRequisitionDecided`, `ProcRequisitionStepTaken`.

Screens: **Requisitions** (my, all, waiting for me, templates; form with lines; stages, decision, history, attachments; consolidate; from a shortage) and **Approval setup** (matrix with a "try a value" panel,
cost centres, exchange rates, the requisition workflow designer).

Tests: `server/tests/procurement-requisitions.test.js`; `web/src/pages/ProcurementRequisitionsPage.test.jsx` and `ProcurementApprovalSetupPage.test.jsx`.

## Phase 3: sourcing and contracts

Design and rules in `docs/PROCUREMENT_PHASE3.md`: files, questions and answers, addenda, rounds, ranking across currencies, award reasons and split awards, contracts with validity and quantity breaks,
catalogue (including file import), expiry list. Screens: **Contracts & catalogue**, and extra panels on a sourcing event.

## Phase 4: purchase orders

Design and rules in `docs/PROCUREMENT_PHASE4.md`: orders with tax and delivery dates from a requisition, an award, a contract release or the ERP; approval through the matrix and the customer's own workflow;
dispatch event and printable order; the vendor's acknowledgement; receiving against lines; amendments as revisions; late and open views; ERP mode. Business limits only warn.

## Phase 5: outside processing

Design in `docs/PROCUREMENT_PHASE5.md`: an order line names a work order operation; material is sent out of stock and counted at the vendor; processed parts are received against the line and recorded as the
operation's result so the next operation sees them; the operation completes or is closed short with a reason; an At vendors view.

## Phase 6: receiving checks, inspection and returns

Design in `docs/PROCUREMENT_PHASE6.md`: delivery note and certificate, over- and under-delivery limits with a review list, advance shipping notices, inspection plans that hold a lot in quarantine until it is
decided (a rejection raises a non-conformance in the quality module), and returns to the vendor with a credit or a replacement expected.

## Phase 7: invoices

Design in `docs/PROCUREMENT_PHASE7.md`: invoices captured against orders with the GST breakdown, TDS and e-invoice reference; routed to finance and to the receiving plant (which confirms, comments or disputes);
three-way match with hold; hand-off to the finance system and its payment report; payment proposals and export; goods received not invoiced.

## Phase 8: analytics and vendor scorecards

Design in `docs/PROCUREMENT_PHASE8.md`: spend, commitments, savings, cycle times, weighted vendor scorecards with trend (the customer sets the weights), and read-only lookups by work order, item and order.

## Phase 9: the supplier portal

Design in `docs/PROCUREMENT_PHASE9.md`: separate vendor accounts with their own sign-in and API, RFQ answers and bids, order acknowledgement and shipping notices, invoice and payment view, profile and document change requests the buyer decides.

## Phase 10: hardening

Design in `docs/PROCUREMENT_PHASE10.md` (volume test, security review of the portal, starter template) and the operating guide `docs/PROCUREMENT_RUNBOOK.md`.

## The pending round

Design in `docs/PROCUREMENT_PENDING_ROUND.md`: reorder-point and change-driven requisitions, vendor mail and two-factor, portal files and invoices, thread, AI sync and Copilot, exports and currency decimals.

The procurement plan's ten phases are complete. What remains is listed in `docs/PENDING_ITEMS.md`.
