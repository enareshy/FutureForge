# Procurement phase 5: outside processing

Covers PR-036 of `docs/PROCUREMENT_PLAN.md`: a purchase order for a vendor to do an operation of a work order (heat treatment, plating, grinding) with the material sent out and the
processed parts brought back to the next operation. Built on the owner's standing decisions (limits only warn; the order is what goes to the vendor and the ERP). The approach was set
by the build, not by a separate question round, on the defaults below.

## How it works
1. **The link.** An order line (an item line: the part that is sent and comes back) can name a work order and one of its operations (`outside: { work_order, operation }` on the line, or
   `POST /orders/from-operation`, which makes the order for the quantity the operation has available at a price given). The work order must be released or in progress; the operation
   must not be completed or skipped, and must not be the one that makes the item's lot or serial numbers (that stays in the plant).
2. **Material out.** `POST /orders/:ref/outside/send` (line, lot, quantity, location) takes the parts out of stock as a stock adjustment that names the order and the work order, counts
   them as "at the vendor", and starts the operation and the work order. More than the stock holds is refused (stock integrity); everything else only warns: the order is not approved yet,
   more is at vendors than the operation has to process, more sent than the order line says.
3. **Parts back.** `POST /orders/:ref/outside/return` (line, accepted, rejected with a reason, the lot of the processed parts, location) receives the good parts against the order line like any
   delivery, writes down the spoiled ones, and records the batch as the operation's result (an ended execution marked as entered by hand, "Outside processing on PO-..."). The next operation
   receives what the vendor accepted. The operation completes when everything it had to account for is accounted for, or is closed short with a reason (`complete`, `short_close_reason`).
   A batch that would account for more than the operation has left is refused and rolled back (work order integrity); a batch larger than what was at the vendor only warns.
4. **Order status.** The order moves to part received and received as the good parts arrive; parts the vendor spoiled count as accounted for, so the order can be received in full without
   the spoiled ones. A spoiled quantity suggests a non-conformance in the response.
5. **Seeing it.** `GET /outside?view=at_vendor|late&work_order=` lists, per order line, what was sent, what came back, what was spoiled, what is still at the vendor and when it is due.

## Data
`proc_outside_ops` (one per order line: work order, operation) and `proc_outside_moves` (OUT and IN batches). Schema `postgres_046`, additive. Events `ProcOutsideSent` and
`ProcOutsideReturned`; the operation's completion uses the MES events.

## Screens
Purchase orders: outside processing columns on the order form, "For a vendor to do an operation" panel, an Outside processing panel on an order (send material, receive parts back, with warnings
and the completion shown), and an **At vendors** tab.

## Not in this phase
Material the vendor supplies itself (it is a normal order line), several operations in one trip (one order line each), a quality inspection of the returned parts (phase 6), the non-conformance
record itself (suggested only), operations that make the item's lot or serial numbers.
