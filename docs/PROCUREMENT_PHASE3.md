# Procurement phase 3: sourcing and contracts

Covers PR-021 to PR-027 of `docs/PROCUREMENT_PLAN.md`. All new paths are under `/api/v1/procurement`; the old `/api/v1/mes-core` sourcing and agreement paths keep answering and
share the same handlers (so an award there also writes the new records).

## What was added
| Need | What it does | Where |
|---|---|---|
| Attachments (PR-021) | Files on an event and on a bid, by file reference. A file can be added until the event is awarded; a bid file needs that vendor's bid. | `sourcing-extras.js`, `/sourcing/:ref/files` |
| Questions, answers, addenda (PR-022) | Questions are written down by the buyer for an invited vendor (the supplier portal comes later); answers are shared with all invited vendors unless marked private. An addendum can move the deadline later; bids made before the latest addendum are listed. | `/sourcing/:ref/questions`, `/addenda` |
| Rounds (PR-023) | From "under review", ask for a better offer: offers are kept as round N in `proc_bid_history`, reviews and the recommendation start again, bidding reopens until a new date. A vendor that does not answer keeps its offer. The change per vendor is shown. | `/sourcing/:ref/rounds` |
| Split award and reasons (PR-024) | Without splits, an award to a bid that is not the lowest acceptable one (converted to the default currency) needs a `reason`. With `splits` ([{ item, vendor, quantity, reason }]) each item is shared between vendors that bid, one agreement per vendor; the shares must add up to the quantity, a share that is not the lowest for that item needs its own reason, the split itself needs a reason, the approval permission, and a person other than the recommender. Recorded in `proc_award_shares`. | `award` in `mes-core/procurement.js` |
| Contracts (PR-025) | A contract is a price agreement made directly: vendor, dates, currency, terms, lines with unit price, minimum and maximum quantity and quantity breaks (a break may never cost more than the smaller quantity). It is sent to the ERP and confirmed like an award's agreement. `GET /agreements/:ref/price?item=&quantity=` gives the price for a quantity and warns about the limits, the dates and a status that is not executed. `GET /contracts?expiring_within=N` lists what ends soon. | `contracts.js`, `/contracts` |
| Catalogue (PR-026) | What executed agreements that are in date offer, one row per vendor and item, with breaks; `quantity` shows the price at that quantity. Lines are loaded from a file with `/contracts/:ref/lines/import` (merged by item, all-or-nothing). The requisition form picks from it. | `/catalogue` |
| Ranking across currencies (PR-027) | Every bid is converted to the default currency with the rate entered for the day (today unless `rate_date`), and the rate and its date are shown. A bid in a currency with no rate is listed as "no rate" and is not ranked. Also included in the comparison. | `ranking.js`, `/sourcing/:ref/ranking` |

## Data
`mes_purchase_agreements` lost its one-per-event rule and its NOT NULL on event and bid, and gained `kind` (AWARD or CONTRACT), `title`, `valid_from`, `valid_to`. What an agreement covers now lives in
`proc_agreement_lines` (with `proc_price_breaks`); existing agreements are filled in once from their award, so receiving against old agreements works as before, now by agreement line.
New: `proc_sourcing_questions`, `proc_sourcing_addenda`, `proc_bid_history`, `proc_sourcing_rounds`, `proc_award_shares`; `mes_sourcing_events` gained `round` and `award_reason`. Schema `postgres_044`, additive.
Prices in these tables are decimals in major units (as bids were); requisition prices are minor units and the catalogue pick converts.

## Screens
Sourcing events (existing page, procurement licence only): files, questions, addenda, rounds, the ranking and the award with a reason or split. **Contracts and catalogue** (new): contracts, ending soon,
catalogue; typed or pasted lines; price check; send, confirm, cancel. Requisitions: pick from the catalogue.

## Tests
`server/tests/procurement-sourcing.test.js` (11) plus the existing FR-036 flow tests; `web/src/pages/ProcurementContractsPage.test.jsx`, `components/SourcingExtrasPanel.test.jsx`, `procurement/contractCsv.test.js`.

## Not in this phase
Supplier-side entry of questions and bids (portal), expiry reminders by e-mail (the list and the `days_left` are there; reminders belong with the notification rules), orders taking a contract's price (phase 4),
per-currency decimals.
