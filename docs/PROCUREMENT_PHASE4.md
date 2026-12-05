# Procurement phase 4: purchase orders

Covers PR-030 to PR-035, PR-037, PR-038 of `docs/PROCUREMENT_PLAN.md`, on the owner's decisions of 2026-12-05: receiving is only linked here (tolerances and inspection are phase 6), dispatch is
an event plus a printable page, a price above a contract's is allowed and flagged, **limits only warn** (including a blanket release over the contract's maximum), and the order, not the agreement,
is what goes to the ERP.

## The order
`proc_orders` (header: vendor, mode PLATFORM or ERP, currency, incoterms, payment terms, ship-to, source, revision, subtotal, tax, total, ERP reference), `proc_order_lines` (item or service, quantity,
unit, price and tax in minor units, links to the requisition line and the contract line, price source and the contract price it was compared with), `proc_order_schedules` (a quantity per delivery date,
the vendor's confirmed date, what has arrived). Numbers `PO-000001`. Tax per line comes from the Phase 1 tax codes; the printed order splits it into CGST, SGST and IGST (the halves add up to the whole).

## Sources (the source stays linked)
| From | How | Price |
|---|---|---|
| Manual | `POST /orders` | typed |
| An approved requisition | `POST /orders/from-requisition` (vendor named, or the one the requisition names); the requisition takes its `convert` step and remembers the order | the vendor's executed contract price when there is one, else the requisition's estimate when the currency matches |
| An award's agreement | `POST /orders/from-agreement` | the awarded prices |
| A contract (blanket release) | `POST /orders/from-agreement` with the lines and quantities | the contract price for the quantity (breaks applied) |
| The ERP | `POST /orders/import` | the ERP's |

## Approval
The same engine and matrix as requisitions, with the record kind `purchase_order` (rules and the combine mode are chosen per kind in Approval setup). The customer defines the order's own statuses and steps;
the shipped template runs draft, in approval, approved, sent, acknowledged, partly received, received, closed (and returned, rejected, cancelled). The requester never decides their own order, nobody decides two
stages of one approval, reject and return need a reason, and approve, reject and return are taken through the stages only. A matrix amount is in the default currency (an order in another currency needs a rate).

## Dispatch and the vendor
`send` moves the order to "sent", records the dispatch and publishes `ProcOrderChanged` (action `send`) with everything an ERP or EDI adapter needs: lines, prices, tax codes, delivery dates. `GET /orders/:ref/print`
gives the printable order (the screen offers print or save as PDF); e-mail goes through the notification service later. `POST /orders/:ref/acknowledge` records the vendor's confirmed dates per line (a date later
than requested is flagged); `POST /orders/:ref/remind` records and publishes a reminder.

## Receiving
`POST /orders/:ref/receipts` (line, quantity, lot, location) writes the lot, the stock and a receipt linked to the order line, fills the delivery dates in order, and moves the order to part received or received
when the customer's workflow has those steps. More than ordered, and the person who raised or approved the order receiving it, are warnings that are recorded.

## Amendments
After approval, a numbered revision with a reason (quantity, price, delivery dates of existing lines). A change of the subtotal over the customer's threshold (default 10 percent, Approval setup) waits for approval
through the matrix and cannot be approved by the person who asked; a smaller one applies at once. Both are kept with the values before; the vendor is told through `ProcOrderChanged` (action `revise`). One pending amendment at a time.

## Late and open orders
`GET /orders?view=late|due_week|unacknowledged|open`: late means a delivery still open whose confirmed date (else requested date) has passed on a sent order; the list shows each order's next delivery.

## The ERP's orders
Idempotent on `erp_reference`: the same reference updates the order (lines by position, in place, so receipts keep their line; the ERP cannot lower a quantity below what has arrived). An order the ERP owns is read-only here
(no edit, amendment, submit or send); receiving, acknowledgement and reminders work as for any order. Making an order here while the customer's setting says the ERP issues them only warns.

## Warnings (never blocks)
Vendor not qualified, expired required document or approved-list block, no delivery date, deliveries not adding up to the quantity, no price, contract not executed or expired or not yet valid, below the contract
minimum, above its price (with the reason if given), released quantity above the contract maximum, a contract in another currency, over-delivery, receiving by the person who raised or approved the order.

## Tests
`server/tests/procurement-orders.test.js` (12); `web/src/pages/ProcurementOrdersPage.test.jsx`, `procurement/orderModel.test.js`.
