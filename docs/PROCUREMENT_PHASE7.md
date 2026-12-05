# Procurement phase 7: invoices, the receiving plant and the three-way match

Covers PR-050 to PR-055 of `docs/PROCUREMENT_PLAN.md` (7a and 7b together), on the owner's decisions: the invoice goes to finance first **and to the plant that received the goods**; the
platform does not pay; business differences only warn. The approach was set in the build on the defaults below.

## Capture and routing (PR-050, PR-054, PR-055)
`POST /invoices` (vendor, the vendor's invoice number, dates, lines [{ order, line, quantity, unit_price_minor?, tax_code? }]). Price and tax code default to the order line's. The invoice keeps the
GST breakdown by code (the CGST and SGST halves add up to the whole), the vendor's GSTIN as it was, an e-invoice reference (IRN), the TDS section and amount, and an optional total as printed on the
invoice (a difference only warns). The due date comes from the order's payment terms when not given. A vendor's invoice number is booked once per vendor (a cancelled invoice frees it).
It is **routed at once to two places**: finance (the invoice record, `iam.procurement.invoices`) and the **receiving plant** (`iam.procurement.invoice-site`). The plant is the order's ship-to site, else
the ordering department; the plant's users see the invoices of their own receipts through the department rules, never the finance record. The routing is the event `ProcInvoiceRouted`: a customer
adds a notification rule on it (recipients: the plant's role) to have people told. The plant confirms ("received as invoiced"), comments or **disputes**; a dispute needs a reason and puts the
invoice on hold until finance resolves it with a note. The customer's setting `site_sees_amounts` decides whether the plant sees prices and totals or only quantities.

## Three-way match (PR-051)
Every invoice line is compared with its order line and with what was received: price against the order's within the customer's limit (default 2%), the quantity invoiced in all (this invoice and
earlier ones) against what was received (items) and against what was ordered, and the currency. Differences are listed in plain sentences and the invoice goes on **hold** (`Three-way match differences`).
"Match again" runs it after goods arrive and lifts the hold the match put on. Waiving needs a reason. A hold keeps the invoice out of payment proposals and is said to finance; it never stops capture
or hand-off.

## Hand-off, payment and proposals (PR-052)
`POST /invoices/:ref/hand-off` publishes `ProcInvoiceHandedOff` with the invoice, its lines and tax, its orders and the receipts behind them, the hold and match status; a hold, a mismatch or an
unconfirmed plant only warns. The finance system reports back with `POST /invoices/:ref/paid` (payment and finance references). **Payment proposals** list invoices that are handed off, not held,
matched or waived, due by the date asked and not proposed before, at the total less TDS; everything left out is listed with its reasons; the export gives a CSV file and marks the proposal exported.
Entering or handing off an invoice for goods one received is recorded as a warning (separation of duties as a flag, not a wall).

## Received, not invoiced (PR-053)
`GET /invoices/received-not-invoiced?as_of=` values goods received and not yet invoiced at the order price, per vendor and currency, with the lines behind it: what a period-end accrual needs.

## Data and screens
Schema `postgres_048`, additive: invoices, lines, tax by code, notes (the routing and plant history), payment proposals and lines. Events `ProcInvoiceRouted`, `ProcInvoiceChanged`,
`ProcInvoiceHandedOff`, `ProcInvoicePaid`. Screen **Invoices**: invoices, match queue and holds, for my plant, payment proposals, received not invoiced.

## Not in this phase
Reading the invoice from a scanned file (the file reference is kept), e-invoice validation against the government portal, TDS calculation (the amount is entered), accrual journals (the figures are given).
