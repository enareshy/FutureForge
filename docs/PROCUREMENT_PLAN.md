# Procurement: requirements and implementation plan

Proposal of 2026-12-04. **The owner answered the open questions the same day (section 5): all recommendations accepted, with the invoice also going to the manufacturing site.**
Nothing here is built except what is marked **Exists**. The data model, state machines and migration of the existing records are in `docs/PROCUREMENT_DESIGN.md`.

## 1. What exists today

Procurement started inside the MES core as FR-036 (`docs/MES_CORE.md`, "Procurement"): **vendors** (candidate, qualified, suspended, disqualified, with reasons),
**sourcing events** (scope, items, invited qualified vendors, bids due date, bids with unit price, currency and lead time, technical and commercial review,
recommendation, a second person approves), a **comparison** per item and vendor, **extending the deadline**, drafting an event **from the shortages of a work order**,
**award** into a **purchase agreement**, **hand-off to the customer's ERP** by an event and the ERP's own reference recorded back (`EXECUTED`), and **goods received**
against an executed agreement into lots. Vendors, events and agreements are protected records (department rules), searchable, in the digital thread and in the AI sync,
and there is a Procurement page. Tests: `mes-core-procurement*.test.js` and `ProcurementPage.test.jsx`.

What it is not: a procurement **process**. There is no requisition, no purchase order of its own, no approval by amount, no incoming inspection, no invoice, no
supplier history or scorecard, no contracts with validity, and it lives under the MES licence and menu. The gaps are the requirements below.

## 2. Scope

**In (first release):** procurement of **direct materials and outside processing for manufacturing**, from need to receipt, with approvals, and the hand-off to the
customer's finance system for invoice and payment. **Later:** the supplier portal, indirect spend (services, capex), invoice matching inside the platform, e-invoicing.
This is the owner's call (section 5, question 2).

## 3. Requirements

Priority: **M** must (first release), **S** should (second release), **C** could (later). Status: **Exists**, **Partial** (something to build on), **New**.

### A. Demand and requisition
| ID | Requirement | Pri | Status |
|---|---|---|---|
| PR-001 | A **purchase requisition** records what is needed: item (from the product data), quantity, unit, need-by date, reason, requester, cost centre or project, and the department that owns it | M | New |
| PR-002 | Requisitions come from five sources: typed by a person, **from a work order's shortage**, from **reorder points** on stock, from a **service request** (spare part), and from an **approved change order** (new parts to buy) | M | Partial (shortage) |
| PR-003 | A requisition needs **approval** by rules on amount, category, department and cost centre; approvers cannot approve their own | M | New |
| PR-004 | Approved requisitions are **consolidated** by item and vendor into one sourcing event or one purchase order; each line keeps the requisitions it came from | M | New |
| PR-005 | **Budget check** against the cost centre or project at requisition and at order (warn or block, configurable); committed and spent shown | S | New |
| PR-006 | A requisition can carry specifications and drawings (links to the PDM item and its documents) | M | Partial |

### B. Supplier management
| ID | Requirement | Pri | Status |
|---|---|---|---|
| PR-010 | **Vendor master**: legal name, addresses, contacts, tax identifiers (GSTIN, PAN), payment terms, currency, incoterms, categories, banking details (restricted to a few roles, audited) | M | Partial (code, name, status) |
| PR-011 | **Onboarding and qualification workflow** with documents and expiry (quality certificates, audit reports, insurance); qualification lapses when a required document expires | M | Partial (qualify/suspend) |
| PR-012 | **Approved vendor list** per item or category: preferred, approved, trial, blocked; ordering from a vendor not on the list needs a reason and approval | M | New |
| PR-013 | **Supplier scorecard** from real data: on-time delivery, quantity accuracy, quality (rejections, non-conformances), price stability, responsiveness; shown on the vendor and at award | S | New |
| PR-014 | Supplier **risk and compliance** flags (sanctions or debarment check, single source, country, financial) with a review date | C | New |
| PR-015 | Supplier **self-service** (portal): update details and documents, answer RFQs, acknowledge orders, send shipping notices, view invoices and payments | S | New |

### C. Sourcing and contracts
| ID | Requirement | Pri | Status |
|---|---|---|---|
| PR-020 | RFQ and RFP with invited qualified vendors, bids, deadline, comparison, technical and commercial review, recommendation and approval by a second person | M | **Exists** |
| PR-021 | **Attachments** on an event and on a bid (drawings, specifications, quotations as files) | M | New |
| PR-022 | **Questions and answers** shared with all invited vendors; **addenda** that restart or extend the deadline | S | Partial (extend) |
| PR-023 | **Rounds**: ask for a better offer, compare rounds, keep the history | S | New |
| PR-024 | **Split award** between vendors by item or share; award reasons recorded when not the lowest | M | New |
| PR-025 | **Price agreements and contracts**: vendor, items, price with quantity breaks, currency, validity, minimum and maximum quantity, terms; orders against an agreement take its price; expiry warnings | M | Partial (agreement from an award) |
| PR-026 | **Catalogue** of agreed items and prices for requisitions to pick from, imported from a file | S | New |
| PR-027 | **Ranking across currencies** with a stated exchange-rate source and date | S | New |

### D. Purchase orders
| ID | Requirement | Pri | Status |
|---|---|---|---|
| PR-030 | **Purchase order** with lines (item, quantity, unit, price, tax), **schedule lines** (quantity per delivery date), ship-to, incoterms, payment terms, currency, notes | M | New |
| PR-031 | POs are created from an approved requisition, a sourcing award, a price agreement, or a **blanket release**; the source stays linked | M | New |
| PR-032 | **Approval matrix** by amount, category, department and vendor status, with separation of duties (requester, approver and receiver are different people) and delegation while away | M | New |
| PR-033 | PO **lifecycle**: draft, in approval, approved, sent, acknowledged, partly received, received, closed, cancelled; every step in the history | M | New |
| PR-034 | **Dispatch** to the vendor: printable PDF, e-mail, and the event on the bus for the ERP or an EDI adapter; the vendor's **acknowledgement** and confirmed dates recorded | M | Partial (event) |
| PR-035 | **Amendments** after approval (quantity, price, date) as a numbered revision with the reason; a change over a threshold goes back to approval; the vendor is told | M | New |
| PR-036 | **Outside processing**: a PO that sends material to a vendor for an operation of a work order (heat treatment, plating) and brings the processed parts back to the next operation | M | New |
| PR-037 | **Late and open orders** view for buyers: overdue, due this week, unacknowledged, with a reminder to the vendor | M | New |
| PR-038 | The **ERP mode** is a setting per customer: the platform issues the PO, or the ERP does and the platform follows it (section 4, design D2) | M | Partial |

### E. Receiving and inspection
| ID | Requirement | Pri | Status |
|---|---|---|---|
| PR-040 | **Goods receipt** against a PO line: quantity, lot, expiry, location, delivery note number, certificate of conformance; partial receipts | M | **Exists** (against an agreement) |
| PR-041 | **Tolerances**: over- and under-delivery limits per item or vendor; outside them the receipt needs approval | M | New |
| PR-042 | **Advance shipping notice** from the vendor; the receiver checks the delivery against it | S | New |
| PR-043 | **Incoming inspection**: an inspection plan per item (and vendor), stock held in quarantine until accepted, then released or rejected; a rejection raises a non-conformance in the quality module | M | New (the quality module exists) |
| PR-044 | **Return to vendor** with reason, credit or replacement expected, and the stock movement | M | New |
| PR-045 | Received lots keep their **purchase order, vendor and certificate** for as-built and recall trace | M | Partial |

### F. Invoice and payment
| ID | Requirement | Pri | Status |
|---|---|---|---|
| PR-050 | **Vendor invoice capture** (entered or uploaded) with tax lines | M | New |
| PR-051 | **Three-way match** of PO, receipt and invoice with price and quantity tolerances; mismatches go to a queue with a reason | S | New |
| PR-052 | **Hand-off to finance**: the invoice and its PO and receipts sent to the finance system; **payment hold** and release; payment proposal exported (the platform does not pay) | M | New |
| PR-053 | **Accrual of goods received not invoiced** at period end | C | New |
| PR-054 | Statutory handling for India: GST breakdown, TDS flag, e-invoice reference captured | S | New |
| PR-055 | **The invoice goes to the manufacturing site too** (owner, 2026-12-04): each invoice is routed to finance **and** to the plant that received the goods; the plant sees the invoices of its own receipts (department rules), is notified, and can record a site comment or dispute against the invoice | M | New |

### G. Governance and audit
| ID | Requirement | Pri | Status |
|---|---|---|---|
| PR-060 | Every record follows the platform's **department rules**, shares and the customer's custom properties; the module is **licensed per customer** and metered | M | Platform |
| PR-061 | **Separation of duties** enforced by the product: nobody approves their own requisition or order, qualifies and then orders from their own recommendation, or receives and approves the invoice for the same order | M | Partial |
| PR-062 | **Audit trail** of every step with who, when and why; reasons mandatory for exceptions (off-list vendor, split, override, amendment, tolerance) | M | Platform |
| PR-063 | **Customer-defined approval steps**: a customer can change the approval path and who may skip a step, as the change workflow allows | M | Partial (engine exists for change) |
| PR-064 | Retention of procurement records for the customer's required period, and legal hold | S | Platform |

### H. Analytics and assistance
| ID | Requirement | Pri | Status |
|---|---|---|---|
| PR-070 | **Spend** by vendor, category, item, department and period; open commitments; savings against the last or agreed price | S | New |
| PR-071 | **Cycle times**: requisition to order, order to receipt, and where orders wait | S | New |
| PR-072 | **Supplier performance** over time (on-time, quality, price) | S | New |
| PR-073 | Copilot tools: "what is on order for this work order", "which orders are late", "who is the cheapest approved vendor for this item" (read-only, department rules, licensed) | S | Partial |
| PR-074 | Records in the **digital thread**: requisition, order, receipt, lot, work order and non-conformance linked both ways | M | Partial |
| PR-075 | Usage and AI-sync entries for every new record type | M | Platform |

### I. Integration
| ID | Requirement | Pri | Status |
|---|---|---|---|
| PR-080 | **ERP adapter** (events out, confirmations in) for requisition, PO, receipt and invoice; idempotent, retried, with a failure queue | M | Partial |
| PR-081 | **File import and export** for vendors, items, prices and catalogues through the standards and exchange module | S | New |
| PR-082 | **E-mail** to vendors (RFQ, PO, reminders) through the notification framework | M | Partial |
| PR-083 | EDI or e-invoicing adapters | C | New |

### Not in scope of this plan
Payment execution, bank integration, treasury, full accounts payable (the customer's finance system keeps these), tendering for services and construction, import customs, and
the supplier-side system.

## 4. Design decisions proposed

- **D1. A module of its own.** `procurement` becomes a product module (feature code, licence, menu, `iam.procurement.*` permissions, usage metering, Copilot tools), so a customer can
  buy procurement without MES and the other way round. The current vendors, sourcing events, agreements and receipts **move** into it; the MES core keeps working through a thin
  compatibility layer for one release (same API paths answered, same records), then the old paths are removed. Tables are renamed by migration, not copied.
- **D2. Who is the system of record for the order.** Per customer setting:
  *Platform-issued* (the platform creates and approves the PO, sends it, receives against it, and tells the ERP) or *ERP-issued* (the ERP creates it; the platform imports it by event and handles
  everything around it: sourcing, receiving, inspection, scorecards). One data model, two modes; the receiving, inspection and analytics work the same in both.
- **D3. Approvals.** Generalise the customer-defined workflow engine built for change management (statuses with kinds, steps, skips and approvers, versions) so a customer can define the
  requisition and PO approval path; the **approval matrix** (amount, category, department) chooses which path applies. Separation of duties is a rule the engine enforces, not a setting.
- **D4. Stock stays in the MES inventory** (locations, lots, ledger). A receipt creates lots in quarantine when the item needs inspection; acceptance releases them. Procurement never
  keeps a second stock figure.
- **D5. Quality link, not a copy.** Incoming inspection reuses the quality module's inspection plans and non-conformances; procurement adds the vendor and PO as context.
- **D6. Money is always an amount with a currency**, stored as integer minor units, with the rate source and date kept when a figure is converted. Tax is a set of tax lines on the order and the
  invoice; the India rules (GST, TDS) are the first tax profile, others are added as profiles.
- **D7. Supplier portal** is a separate, later release: it needs an external identity type (a vendor user who sees only their own records), which the platform does not have yet.

## 5. Decisions (owner, 2026-12-04)

1. **Who issues orders: both.** A setting per customer: the platform issues the PO (and tells the ERP), or the ERP issues it and the platform follows it.
2. **Scope: direct materials and outside processing first.** Indirect spend and services later.
3. **Invoices: hand off to finance first, three-way match as the second release. The invoice must also go to the manufacturing site** (PR-055). The first release therefore includes
   invoice capture and the hand-off to finance and to the receiving plant; the match, tolerances and mismatch queue come after.
4. **Supplier portal: later** (needs the external identity type first).
5. **Tax and country: India (GST) first.**
6. **Real process: build generic.** The process differs from customer to customer, so every approval path, approval limit, inspection rule and tolerance is configuration, not code, and the
   first template is generic. This makes PR-063 (customer-defined approval steps) a **must**, not a should.

## 6. Implementation plan

Each phase is one branch and one pull request (or two when large), is tested, ends with a browser check on the Compose stack, and leaves the product working. Sizes: **S** a few days,
**M** one to two weeks, **L** two to four weeks of focused work. Order follows dependencies.

| Phase | What it delivers | Requirements | Size |
|---|---|---|---|
| **0. Decisions and design** | Answers to section 5; the data model and the state machines written down; the MES-to-procurement move planned table by table | all | S |
| **1. Module and master data** | The `procurement` module (feature code, licence, menu, permissions, metering, manifests); move of vendors, sourcing events, agreements and receipts with the compatibility layer; vendor master (tax ids, terms, categories, restricted banking), documents with expiry, approved vendor list; money and tax model; numbering schemes; custom properties on the new records | PR-010 to PR-012, PR-060, PR-075 | L |
| **2. Requisitions and approval** | Requisitions from the five sources, the approval matrix and the generalised workflow engine for the path, SoD rules, consolidation into a sourcing event or an order, budget warning | PR-001 to PR-006, PR-032, PR-061, PR-063 | L |
| **3. Sourcing and contracts** | Attachments, Q&A and addenda, rounds, split award with reasons, price agreements with validity and quantity breaks, catalogue import, cross-currency ranking | PR-021 to PR-027 | M |
| **4. Purchase orders** | PO and schedule lines, creation from every source, lifecycle and history, dispatch (PDF, e-mail, bus event), acknowledgement, amendments as revisions, late and open orders, ERP mode setting and adapter | PR-030 to PR-035, PR-037, PR-038, PR-080, PR-082 | L |
| **5. Outside processing** | PO linked to a work-order operation, material sent out and processed parts back, operation status follows the receipt | PR-036 | M |
| **6. Receiving and inspection** | Receipt against PO lines with tolerances, ASN, quarantine and incoming inspection through the quality module, non-conformance on rejection, return to vendor, lot trace to PO and vendor | PR-040 to PR-045 | L |
| **7a. Invoice capture and hand-off** (first release) | Invoice capture with tax lines, routing to finance **and to the receiving plant** with notification and site comment, payment hold and proposal export, GST/TDS fields | PR-050, PR-052, PR-054, PR-055 | M |
| **7b. Three-way match** (second release) | Match of PO, receipt and invoice with price and quantity tolerances, mismatch queue, accrual report | PR-051, PR-053 | M |
| **8. Analytics, thread and AI** | Spend, cycle-time and supplier-performance dashboards, scorecards, thread links and AI sync for every new record, Copilot tools | PR-013, PR-070 to PR-074 | M |
| **9. Supplier portal** | External vendor identity, portal for RFQ answers, order acknowledgement, ASN, documents, invoice view | PR-015 | L |
| **10. Hardening** | Load test with realistic volumes, security review of the portal and the banking fields, runbooks, the customer's real-process template (question 6) | all | M |

**First useful release = phases 1 to 4, 6 and 7a** (a requisition becomes an approved order, is received and inspected, the invoice reaches finance and the plant, and the ERP is told).
Second release: 5, 7b and 8. Then 9 (portal) and 10.

### What each phase includes (so none is "done" without it)
Schema and migration (with the schema version bump), API with department rules and licence gate, the screen, search and thread and AI-sync registration, usage figures, custom properties
where the record is customer-facing, tests for every rule (including separation of duties and the department rules), a browser check recorded in `docs/PENDING_ITEMS.md`, and the
documentation of the module (`docs/PROCUREMENT.md`, replacing the procurement section of `docs/MES_CORE.md`).

### Risks
- **Moving existing records.** FR-036 data and the AI graph entities (`mes_vendor`, `mes_sourcing_event`, `mes_purchase_agreement`) are in use; the compatibility layer and a migration test on a copy of real data are part of phase 1.
- **Scope creep into finance.** Payment, accounts payable and tax filing stay outside; section "Not in scope" is the line.
- **Approval engine generalisation** touches the change module. It is done behind the same tests (the change workflow suites) and only after phase 1.
- **No real process yet.** Without question 6 the first template is generic; expect a round of change when the first customer's process is known, which is why approvals are configurable.
