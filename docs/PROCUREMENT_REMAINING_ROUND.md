# Procurement: the remaining items round

Built after the pending round (`PROCUREMENT_PENDING_ROUND.md`). Everything here is in the dev stack; nothing touches staging or production, which do not exist yet.

## 1. Exact decimals in bids and the ranking
Sourcing bid totals, the side-by-side comparison, award totals and the cross-currency ranking used to round to two decimals whatever the currency. They now round to the currency's own decimals
(`roundMajor` in `server/services/procurement/currency.js`): none for yen and won, three for dinars and rials, two otherwise. A converted total is rounded in the default currency's decimals.

## 2. Stored spend summaries (very large volumes)
`GET /analytics/spend` reads order lines. Over a few hundred thousand orders a year that is slow, so whole months that ended more than 45 days ago can be answered from a stored summary
(`proc_spend_summary`, built by `server/services/procurement/summary.js`).

- **What is stored:** per month, metric (ordered, received, invoiced, order count), vendor, item, department and currency, in minor units. The department and category groupings are read from these rows.
- **What is read live:** the last 45 days and the part of a period that is not a whole month. The answer adds the two, and says `source: "summary"` and how many months came from it.
- **When it is used:** `?source=summary` forces it, `?source=live` forbids it, and the default (`auto`) uses it once the customer has `PROC_SUMMARY_MIN_ORDERS` orders or more (default 100000).
- **Who it answers:** only a caller who may see every order (a grant for all departments and no order hidden from them). Anyone limited to some departments or records is answered live, so no one is shown more than they may see.
- **Staleness:** a month is built the first time it is asked for and kept. After a late change to an old order, receipt or invoice, `POST /analytics/summaries/rebuild` (body `{ "months": ["2026-03"] }`, or empty for all) rebuilds it; `GET /analytics/summaries` lists the months and when they were built. The test proves the summary equals the live answer for every grouping and for periods that start or end inside a month.
- **Not stored:** scorecards, savings, cycle times and trends are still computed per call; they are per vendor or per period and were within budget in the volume test.

## 3. Concurrent-load test of the portal
`server/tests/procurement-portal-load.test.js` (opt-in: `PROC_LOAD=1`, `PROC_LOAD_VENDORS`, `PROC_LOAD_BUDGET_MS`). Many vendors sign in, read and bid on one request for quotation at the same moment, then all revise.
It checks that no call fails, each vendor's bid is stored once with its own figures, and no call exceeds the budget. With 40 vendors at once on a laptop-class database: sign-in about 3.2 s, bid about 2.3 s, reads under 0.5 s.

Findings:
- **Sign-in blocked the whole server.** Password hashing (scrypt) ran synchronously, so a burst of vendor sign-ins stalled every other request, staff included. The portal now hashes and checks passwords on the thread pool (`hashPasswordAsync`, `verifyPasswordAsync` in `server/crypto.js`). Staff sign-in still uses the synchronous form (not changed here).
- **The per-address caps are working as designed.** Forty vendors from one address hit the 300-requests-a-minute cap and the 10-sign-ins-a-minute cap. Real vendors come from their own addresses; the test raises both for its run. A customer whose vendors all reach the portal through one proxy address must raise `HELIX_API_RATE_PER_IP_PER_MINUTE` or forward the real address.

## 4. Vendor catalogue lists
A vendor keeps its own list prices in the portal (tab "Price list"): item, price (typed in ordinary units; the currency's decimals apply), the vendor's part number, minimum quantity, lead time, valid dates.
- Every change (set or remove, up to 50 at a time) is a request the buyer approves under Change requests, like profile and document changes. Nothing changes before approval; a rejection needs a reason.
- Mistakes are refused when asked (unknown item, price zero or below the smallest unit, bad currency or dates, removing a price that is not there).
- Only a portal administrator of the vendor can ask; a vendor sees only its own list. The buyer sees all lists (Supplier portal, tab "Vendor prices") and can set a price directly (`PUT /vendors/:code/catalogue`).
- A list price never overrides a contract price. The cheapest-vendor lookup (and the Copilot tool) uses: contract price, then the vendor's list price (named "vendor catalogue"), then the last order price.
- Tables: `proc_vendor_catalogue`; request kind `CATALOGUE` on `proc_vendor_change_requests`. Audit entries `procurement.catalogue.set` and `.remove`.

## 5. EDI
One trading-partner record per vendor (Supplier portal, tab "EDI"; `PUT /vendors/:code/edi`): format X12 (version 004010) or JSON, our id and their id, and a key for the vendor's system, shown once.

- **Out:** when an order is sent, an order document (X12 850 or JSON) goes to the vendor's outbox, once per revision. The buyer can re-issue it (`POST /edi/orders/:ref/generate`).
- **In:** the vendor's system collects the outbox (`GET /api/v1/edi/outbox`, header `X-EDI-Key`) and sends back 855 (acknowledgement with confirmed dates), 856 (shipping notice with lots) and 810 (invoice) as X12 text or JSON to `POST /api/v1/edi/inbox`. An X12 document is answered with a 997 (accepted, or rejected with the reason).
- **Same records, same checks:** an inbound document becomes the call the portal makes for a person (acknowledge, shipping notice, enter an invoice) through a hidden portal user "EDI connection" of that vendor. It can touch only that vendor's own orders, invoices are matched like any vendor-entered invoice, and the history and portal log show it.
- **Everything is kept:** `proc_edi_documents` holds each document in and out with its outcome; a refused document is kept with the reason. The buyer sees them in the EDI tab.
- **Security:** the key is stored as a hash, is accepted only on `/api/v1/edi`, never on the portal or staff API (and no portal or staff token works there); wrong keys are rate-limited by address; a new key stops the old one at once; a disabled partner stops working at once; the interchange sender must match "their id"; documents are limited to 1 MB; the module's licence, metering and entitlement apply as to the portal.
- **Supported:** the segments listed at the top of `edi-x12.js`. Anything else in a document is ignored; a document missing what is needed is refused naming the segment.

**Not built:** AS2 or SFTP transport (the vendor's system calls HTTPS with the key), EDIFACT, other transaction sets (860 change, 820 payment, 810 credit notes), and tested interoperability with a real partner's translator. Each partner's real documents will differ in small ways (qualifiers, units, where the order reference sits); expect to adjust the reader on first contact.

## Schema
`postgres_059`: `proc_spend_summary`, `proc_spend_summary_months`, `proc_vendor_catalogue`, `proc_edi_partners`, `proc_edi_documents`, and `CATALOGUE` allowed as a change-request kind.

## Tests
`procurement-currency` (bid decimals), `procurement-summary` (summary equals live, split of periods, rebuild), `procurement-catalogue`, `procurement-edi` (X12 writing and reading, outbox, 855/856/810, isolation, key rotation), `procurement-portal-load` (opt-in), and web tests for the portal price list, the buyer's vendor prices and EDI tab.

## Still open
A mail provider in each environment (messages queue until then); the customer's real process; hardware-key sign-in for vendor users (declined for now); AS2/SFTP and EDIFACT; staff sign-in still hashes synchronously.
