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

## Next

Phase 2: requisitions and the approval matrix (the change workflow engine generalised into a platform process engine). See the plan.
