# Procurement phase 6: receiving checks, incoming inspection and returns

Covers PR-040 to PR-044 of `docs/PROCUREMENT_PLAN.md` on the owner's standing decision that business limits only warn: a delivery at the door is always taken in and recorded; what is
outside the customer's limits is kept and put on a review list. The approach was set in the build on the defaults below.

## Receiving (PR-040, PR-041, PR-042)
`POST /orders/:ref/receipts` (phase 4) now also takes `delivery_note` and `certificate` (a file reference) and checks the delivery:
- **Tolerance.** Over-delivery is judged on what the line has received in total against what was ordered. The limit is the most specific of: item and vendor, item, vendor, then the customer's
  default (`default_over_percent`, 10 unless changed). Outside it the receipt is **kept**, flagged `outside_tolerance`, a warning is returned, and it appears on `GET /receiving/review` until someone
  marks it reviewed with a note. Under-delivery (`under_percent`) is judged when an order is closed short: lines short by more than the limit are listed under "closed short".
- **Advance shipping notice.** `POST /orders/:ref/asn` records what the vendor says is on its way ([{ line_no, quantity, lot_number }]). A delivery that is more than the notice said, or in another lot, warns;
  the notice becomes MATCHED when everything it announced has arrived.
- **Certificate.** An inspection plan can require a certificate of conformance; a delivery without one warns.

## Incoming inspection (PR-043)
`proc_inspection_plans`: an item (optionally only from one vendor; the vendor's own plan replaces the item's) with a sample percentage, the characteristics to check and whether a certificate is required.
Receiving an item that has a plan puts the **lot in quarantine** (the MES lot status `QUARANTINED`, which already stops a lot being issued) and creates a pending inspection with its sample size.
`POST /inspections/:id/decide`:
- `ACCEPT`: the lot is released (`AVAILABLE`).
- `ACCEPT_WITH_DEVIATION`: released, with a reason, and a **deviation** is raised in the quality module.
- `REJECT`: with a reason; the lot stays in quarantine and a **non-conformance** (disposition return to supplier) is raised in the quality module with the order, vendor and lot; the response suggests a return.
A quality-module call that is refused (no permission) never undoes the decision: the inspection keeps the reason in `nc_error` and the response says so. The person who received the goods deciding
the inspection is recorded as a warning, not refused. Results are recorded per characteristic; accepting despite a failed characteristic warns.

## Returns to the vendor (PR-044)
`POST /returns` (from an order line and lot, or from a rejected inspection) with the reason and what is expected, a **credit** or a **replacement**. A return is DRAFT, then SHIPPED (the stock leaves the
named location as a stock adjustment that names the return; with a replacement expected the quantity comes off what the order line has received, so the order shows what is still owed), then CLOSED
with the outcome and the credit note reference; a draft can be cancelled. Returning more than was received only warns; stock itself cannot go below zero.

## Data and screens
Schema `postgres_047`, additive: tolerances, inspection plans, advance notices, inspections, returns and return lines, and the new fields on receipts. New permission resources
`iam.procurement.inspection` and `iam.procurement.returns`; events `ProcReceiptInspected` and `ProcReturnChanged`.
Screens: **Receiving and inspection** (To inspect, Needs review, Returns, Plans and limits) and, on an order, delivery note, certificate and advance notice fields.

## Not in this phase
Partial acceptance of one lot (split the lot in MES first, then decide each part), inspection result import from measuring equipment, vendor scorecards from these results (phase 8), vendor-side
quality claims through the portal (phase 9).
