# Procurement phase 8: analytics and vendor scorecards

Covers PR-013 (the customer's weights) and PR-070 to PR-072 of `docs/PROCUREMENT_PLAN.md`, and the read-only lookups behind PR-073. All figures are read-only, follow the reader's department rules, and
need the new permission `iam.procurement.analytics` (read). Cancelled and rejected orders are never counted (except in the order trace).

## Spend, commitments and savings (PR-070)
- `GET /analytics/spend?from=&to=&group=&vendor=`: group by `vendor`, `category`, `item`, `department` or `month`. Each row shows ordered (by approval date), received (by receipt date) and invoiced
  (by invoice date) side by side, the number of orders and the share of the total. The period defaults to the current year to date.
- Amounts in other currencies are converted to the default currency with the newest rate on or before the date (or the inverse of the opposite pair). The rates used are shown. **Without a rate the
  amount is listed under `missing_rates` and left out of the totals**, with a note: nothing is guessed.
- `GET /analytics/commitments?vendor=`: value still to arrive on sent orders, by vendor and by month due.
- `GET /analytics/savings?from=&to=`: against the last price paid to the same vendor for the same item, and against the contract price the line was priced from; saved, overspent and net, and the
  biggest differences.

## Cycle times (PR-071)
`GET /analytics/cycle-times?from=&to=`: requisition to order, order approval, approval to dispatch, dispatch to acknowledgement, dispatch to first receipt and order to first receipt: count, average,
median and slowest tenth in days. `waiting_now` shows where open orders are waiting, by status.

## Vendor scorecards (PR-072, PR-013)
`GET /analytics/vendors?from=&to=&vendor=` scores each vendor 0 to 100 on five measures and ranks them:
| Measure | Score |
|---|---|
| Delivery | share of receipts on or before the date asked |
| Quality | 100 less the share of received quantity that was rejected on inspection or returned |
| Price | 100 less 5 points per percent above the reference (contract price, else the last price) |
| Invoices | share of invoices that matched cleanly (a mismatch or a waived difference counts against; plant disputes are shown) |
| Acknowledgement | share of sent orders acknowledged within 3 days (fixed in this phase) |

The **weights are the customer's** (`scorecard_weights` in the procurement settings, each 0 to 100, at least one above zero; default 40/30/15/10/5) and are edited on the screen. A measure with no
data (for example price for a first order) is **left out and the others re-weighted**, never counted as zero. `GET /analytics/vendors/:code/trend?months=` gives the score month by month.

## Lookups an assistant can use
These are plain read endpoints; they are **not** registered as Copilot tools in this phase.
- `GET /analytics/work-orders/:ref/on-order`: requisitions, orders and outside-processing operations for a work order, and what is still open.
- `GET /analytics/items/:ref/cheapest-vendors`: contract price, else last order price, in the default currency. A vendor that is blocked or not qualified is shown with its holds, not chosen.
- `GET /analytics/trace/orders/:ref`: the order with its linked requisition, receipts, lots, inspections, non-conformances, invoices and work order operation, as nodes and links.

## Data and screens
Schema `postgres_049`, additive: `proc_settings.scorecard_weights_json` and two indexes. Screen **Analytics and scorecards** (`/procurement/analytics`): spend, open commitments, savings, cycle
times, vendor scorecards with trend and weights, lookups.

## Not in this phase
Digital-thread nodes and links for procurement records, AI-sync entries for them, and Copilot tool registration (PR-073 as tools, PR-074, PR-075) are **not built**: they change shared platform
contracts and are left for their own step. Charts (the screen uses tables), scheduled reports and export of the figures are also not built.
