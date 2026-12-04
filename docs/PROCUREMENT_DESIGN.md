# Procurement: design (phase 0)

Follows `docs/PROCUREMENT_PLAN.md` and the owner's answers of 2026-12-04. This is the data model, the state machines, the rules and the way the existing FR-036 records move into the
new module. It is a proposal until the owner says "go" for phase 1; the open points are listed at the end.

## 1. Module

- Feature code `procurement` (category "modules", Enterprise edition floor, `licensing: "licensed"`), permission prefix `iam.procurement`, manifest `server/modules/manifests/procurement.js`
  created with `scripts/new-module.js`, mounted at `/api/v1/procurement`. Menu: its own group "Procurement" (today it sits under Production and is gated by `mes_core`).
- Permission resources (each with read, create, update, delete, execute): `iam.procurement.vendors`, `.vendor-approval` (qualify, suspend, block), `.vendor-banking` (restricted),
  `.requisitions`, `.requisition-approval`, `.sourcing`, `.sourcing-approval`, `.agreements`, `.orders`, `.order-approval`, `.receipts`, `.inspection`, `.invoices`, `.invoice-site`
  (the plant's view and comments), `.returns`, `.admin` (matrix, tolerances, tax profiles, settings), `.analytics`.
- **Existing grants are carried over**, not lost: the migration copies every role grant on `iam.mes-core.procurement` and `iam.mes-core.procurement-approval` to the matching new resources.
  The old resources keep working for one release and are then removed.

## 2. The records that exist and how they move

| Today (MES core) | Becomes | How |
|---|---|---|
| `mes_vendors` | the **vendor master** (`proc_vendors` is not created; the table is **extended**) | new columns added in place (tax ids, terms, currency, category, risk, blocked flag); ids and links unchanged |
| `mes_sourcing_events`, `_lines`, `_bidders`, `_bids`, `_bid_lines` | the **sourcing event** | extended in place (attachments, rounds, award share) |
| `mes_purchase_agreements` | the **price agreement / contract** and, for an award, its first order | extended in place; an executed agreement is still receivable until orders replace the practice |
| `mes_purchase_receipts` | the **goods receipt** | extended with the order line, tolerance outcome, delivery note, certificate, quarantine state |
| API paths under `/api/v1/mes-core/` for vendors, sourcing, agreements, receipts | the same operations under `/api/v1/procurement/` | the old paths keep answering for one release (same handler, same records, same permissions mapped), then are removed |

Decisions that keep the move safe:

- **Tables are not renamed and rows are not copied.** They are extended with `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`. Ids, foreign keys, the digital thread links and the AI
  graph entities (`mes_vendor`, `mes_sourcing_event`, `mes_purchase_agreement`) therefore stay valid with no re-sync. New tables use the prefix `proc_`.
- **The record type codes stay** (`mes_vendor` and so on) in the access registry, so record shares and department rules on existing records keep working. New record types are
  `proc_requisition`, `proc_order`, `proc_invoice`, `proc_return`. The legacy names are documented as legacy; renaming them would need a migration of shares and an AI re-sync, which is not worth it.
- **Money.** Existing amounts are `double precision`. New tables store **integer minor units plus a currency code** (paise for INR); the existing columns are left as they are and read through
  one conversion function, so old and new figures can be compared. A later migration can convert them once nothing reads the old shape.
- **Rollback.** Every schema change is additive; the compatibility paths mean the old screens work until the new ones are verified. Nothing is dropped in phase 1.

## 3. New tables (phase by phase)

All have `tenant_id`, `organization_id` (the owning department), `created_by/at`, `updated_at`, a per-customer number from the numbering service, and are protected records.

**Phase 1 (master data).** `proc_vendor_documents` (vendor, kind, number, issued, expires, file reference), `proc_vendor_items` (the **approved vendor list**: vendor, item or category, status
preferred / approved / trial / blocked, reason), `proc_categories`, `proc_payment_terms`, `proc_tax_profiles` and `proc_tax_codes` (India GST first: rate, CGST/SGST/IGST split, HSN/SAC), `proc_settings`
(per customer: order mode, tolerances default, approval matrix switch), and the extended `mes_vendors`.

**Phase 2 (requisitions).** `proc_requisitions` (number, requester, department, cost centre or project, need-by, source kind `MANUAL | SHORTAGE | REORDER | SERVICE | CHANGE`, source reference, status,
reason), `proc_requisition_lines` (item, quantity, unit, suggested vendor, estimated price in minor units, specification links), `proc_cost_centres`, `proc_approval_rules` (the **matrix**: record kind,
amount from/to, category, department, vendor status, required workflow id), `proc_approvals` (who decided which step, when, why), and the generalised workflow tables (section 5).

**Phase 3 (sourcing and contracts).** `proc_attachments` (record kind and id, file reference, who), `proc_sourcing_questions` (question, answer, shared to all invited), `proc_sourcing_rounds`,
`proc_award_shares` (event line, vendor, share, reason), `proc_price_breaks` (agreement line, from quantity, price), `proc_agreement_lines`, catalogue items.

**Phase 4 (orders).** `proc_orders` (number, vendor, mode `PLATFORM | ERP`, status, currency, incoterms, payment terms, ship-to site, source kind and reference, revision, total in minor units, ERP reference),
`proc_order_lines` (item, quantity, unit, price, tax code, source requisition line), `proc_order_schedules` (line, due date, quantity, confirmed date, received), `proc_order_revisions` (number, what changed,
reason, approved by), `proc_order_events` (dispatch, acknowledgement, reminder).

**Phase 5 (outside processing).** `proc_order_lines.operation_id` links a line to a work-order operation; `proc_outsourced_moves` (material sent, parts back) tying MES lots to the order.

**Phase 6 (receiving).** Receipt extended; `proc_receipt_inspections` (inspection plan used, result, quantity accepted / rejected, non-conformance reference, who), `proc_returns` and lines, tolerance fields on orders.

**Phase 7 (invoices).** `proc_invoices` (vendor invoice number, dates, currency, totals, **receiving site**, finance status, hand-off reference, hold flag, match status), `proc_invoice_lines` (order line, receipt,
quantity, price, tax lines), `proc_invoice_tax` (code, base, amount), `proc_invoice_site_notes` (the plant's comments and disputes), `proc_payment_proposals`.

## 4. State machines

Statuses are the customer's to define where a path is configurable (section 5); these are the **shipped templates**.

- **Requisition:** `DRAFT -> SUBMITTED -> IN_APPROVAL -> APPROVED -> SOURCED | ORDERED | CLOSED`; `REJECTED`, `RETURNED`, `CANCELLED`. Approved lines are consolidated into a sourcing event or an order.
- **Sourcing event:** as today (`DRAFT, RFP_ISSUED, UNDER_REVIEW, RECOMMENDED, APPROVED, AWARDED, CANCELLED`) plus `ROUND_2` and so on as rounds.
- **Purchase order:** `DRAFT -> IN_APPROVAL -> APPROVED -> SENT -> ACKNOWLEDGED -> PARTLY_RECEIVED -> RECEIVED -> CLOSED`; `CANCELLED`, and `AMENDING` while a revision is in approval.
- **Receipt line:** `RECEIVED -> IN_INSPECTION -> ACCEPTED | REJECTED | ACCEPTED_WITH_DEVIATION`; accepted stock moves from quarantine to its location, rejected stock to the return or scrap location.
- **Invoice:** `RECEIVED -> ROUTED -> SITE_CONFIRMED | SITE_DISPUTED -> HANDED_OFF -> PAID` (paid is reported by finance; the platform records it). Phase 7b adds `MATCHED | MISMATCH | ON_HOLD`.

## 5. Approvals: one engine, customer-defined

The change workflow engine (`server/services/change/process.js`) already gives a customer its own statuses with **kinds**, steps with roles, skips with a named second approver, versions that
records keep, and a history. Phase 2 generalises it into a platform **process engine** that any module registers record kinds with (change management is the first user and its tests must stay green);
procurement registers `requisition`, `order`, `receipt`, `invoice`. The **approval matrix** (`proc_approval_rules`) picks which published workflow applies to a record from its amount, category,
department and vendor status. Rules the customer cannot configure away, as in the change module: nobody decides a record they requested, every step and skip is recorded with a reason, and
(procurement-specific) the person who qualified or recommended a vendor cannot approve the award, and the receiver of an order cannot approve its invoice.

## 6. Order mode (both)

`proc_settings.order_mode` is `PLATFORM` or `ERP` per customer (and may be overridden per vendor or per plant).

- **PLATFORM:** the order is created, approved and sent here; the event `ProcOrderChanged` goes to the ERP adapter; the ERP's reference and confirmations come back by event.
- **ERP:** the ERP creates the order; the adapter calls `POST /api/v1/procurement/orders/import` (idempotent on the ERP reference); the platform handles sourcing, receiving, inspection,
  invoices and analytics around it. Orders imported this way are read-only for fields the ERP owns.
- Everything after the order (receipt, inspection, invoice routing, scorecards) is identical in both modes.

## 7. Invoices to finance and to the site

An invoice names the **receiving site** (from the receipts it covers; a plant is an organization in the department model). On capture it is **routed** to two places: the finance queue (hand-off
event to the finance system) and the receiving plant, where users with `iam.procurement.invoice-site` see the invoices of their own plant's receipts (department rules apply), get a notification, and can
confirm ("received as invoiced") or dispute with a reason. A dispute puts the finance hand-off on hold until resolved. The plant sees amounts only if the customer's setting allows it
(`proc_settings.site_sees_amounts`, default on).

## 8. Integration events

Out (all idempotent, signed, retried by the integration framework): `ProcRequisitionApproved`, `ProcOrderChanged` (create, revise, cancel), `ProcReceiptPosted`, `ProcInvoiceRouted`, `ProcInvoiceHandedOff`.
In: `ProcOrderConfirmed` (ERP reference, confirmed dates), `ProcOrderImported`, `ProcInvoicePaid`. The existing `MesPurchaseAgreementChanged` keeps being published for compatibility.

## 9. Everything the platform already gives

Department rules, record shares and the customer's own properties on every record; licence gate, menu and usage metering from the manifest; search, digital thread links (requisition, order, receipt, lot,
work order, non-conformance both ways) and AI-sync allowlists (no banking, no terms text); the Copilot tools gated by the licence; backups and audit.

## 10. Phase 1 build list (what the first pull request contains)

1. The module (scaffold, manifest, feature code, menu group, permission resources and the grant copy, usage metering with its record tables).
2. Schema: the extended `mes_vendors` columns and the new phase-1 tables; schema version bump; indexes.
3. Services and API: vendor master, documents with expiry (a qualification that depends on an expired document lapses at a stated moment and is shown), approved vendor list, categories, payment
   terms, tax profiles and codes, settings; compatibility mapping of the old MES procurement paths and permissions.
4. Screens: Procurement menu group; Vendors (master, documents, AVL, banking restricted), Settings (terms, tax, order mode); the existing Procurement page moves under the new group.
5. Tests: every new rule, the department rules, the licence gate, the grant copy, the old paths still answering, a migration test on a database holding FR-036 records (vendors, an event, an agreement, receipts),
   thread and AI-sync unchanged for existing records.
6. Docs: `docs/PROCUREMENT.md` begun; the procurement section of `docs/MES_CORE.md` points to it.

## 11. Open points

- **Banking details:** stored in the platform (restricted, audited, encrypted at rest) or only held by the finance system and referenced? Recommended: referenced by default, stored only if a customer asks.
- **Cost centres and budgets:** a small table here, or read from the ERP? Recommended: small table here, imported from a file, enough for the budget warning.
- **Exchange rates:** entered per day by a finance user, or imported? Recommended: entered or imported file; no live rate service in the first release.
- **Legacy record type codes** (section 2) kept as they are: confirm.
