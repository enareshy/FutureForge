# The procurement path (D6)

From the committed plan to stock on the shelf, with every check visible. Nothing here is a new rule: it puts requisitions, orders, receiving, inspection, returns and invoices in one path.

## The buying list (`/procurement/buying-list`)
`GET /api/procurement/plan-requisitions` lists the requisitions the committed plan raised (source PLANNING) that no order has taken yet, by supplier and need date. Each line says why it exists: the customer orders pegged to its planned order. `POST /plan-requisitions/approve-supplier { vendor }` is the one tap: drafts are submitted, then everything the person may approve is approved. The approval rules, roles and limits are the existing ones; what the person may not approve is returned in `skipped` with its reason.

## In transit
A delivery (an order schedule) can be shipped: `shipped_at`, `carrier`, `tracking_ref`, `expected_at` (migration 0028). The buyer marks it with `POST /orders/:ref/ship { expected_at, carrier?, tracking_ref?, lines? }`; the supplier's shipping notice (`addAsn`, which the supplier portal uses) does the same. Planning counts a shipped delivery as supply on its expected date (basis "in transit", not "unconfirmed"), so the next plan nets the quantity and still shows when it arrives late.

## The dock (`/procurement/dock`)
`GET /dock` lists orders to receive (in transit first). `GET /dock/:ref` shows each line: ordered, delivered, on the way, invoiced; the invoice price against the order price; the checks with the customer's settings (price tolerance `match_price_percent`, quantity tolerance, over-delivery limit), and each lot with its inspection. Receiving is the existing `POST /orders/:ref/receipts`. Large buttons for a tablet at the dock.

## Accept, reject, accept with deviation
`POST /inspections/:id/lot-decision { decision, reason? }`:
- **ACCEPT / ACCEPT_WITH_DEVIATION** releases the lot and emits `stock.received` (event `ProcStockReceived`) to stores, planning, the shop floor and the dock; a deviation also raises a deviation record.
- **REJECT** raises the supplier non-conformance (existing quality service) and the return to the supplier (existing returns, from the location the lot sits in). The lot stays in quarantine and never counts as stock; nobody is told it is stock.
- A delivery with no inspection plan is stock at once and announces `stock.received` when received.

`stock.received` reaches the browser through `GET /api/live` (D5); the planning watcher also treats it as a reason to check the committed plan again.

## Sample company
Bought parts are lot-tracked, the sample orders are sent, and one order for CAST-IMP is on its way. Sign in as `sample.admin` to receive; `sample.planner` and `sample.operator` see `stock.received` live.

## Tests
`server/tests/procurement-path.test.js`, `web/src/procurement/procurement.test.jsx`.
