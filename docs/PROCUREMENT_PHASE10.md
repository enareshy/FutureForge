# Procurement phase 10: hardening

Covers the plan's last phase: a volume test with realistic data, a security review of the supplier portal and of the places money and bank details could sit, runbooks, and the generic
starter template (open question 6: the customer's real process is not known yet, so the first template is generic and everything it makes is configuration).

## Volume test
`server/tests/procurement-volume.test.js` seeds a year of purchasing straight into the tables and times what people wait for. It runs only with `PROC_VOLUME=1`
(`PROC_VOLUME_ORDERS` sets the size, `PROC_VOLUME_BUDGET_MS` the per-call budget, default 3000 ms). Default size: **20,000 orders with three lines each (60,000 lines), receipts for about half of the lines, invoices for about two orders in three,
200 vendors, 500 items**. Command (on the throwaway test database, never two at once):
`PROC_VOLUME=1 PGHOST=127.0.0.1 PGPORT=55432 PGUSER=postgres PGPASSWORD=postgres PGDATABASE=postgres node --test server/tests/procurement-volume.test.js`.

Result on a laptop-class Postgres, milliseconds per call (one call, warm):
| Call | ms |
|---|---|
| Vendors list / one order in full | 66 / 79 |
| Orders: first page / a late page / search by number / one vendor / late and open | 324 / 810 / 157 / 50 / 267 |
| Invoices: open / mismatched or on hold / received, not invoiced | 540 / 503 / 161 |
| Spend by vendor / item / month / department / category | 821 / 943 / 771 / 557 / 664 |
| Open commitments / cycle times | 874 / 542 |
| Savings | 1,644 (was 17,219) |
| Vendor scorecards, all vendors / one vendor's 12-month trend | 1,971 / 731 |
| Portal: my orders / one order / my invoices / my requests for quotation | 10 / 24 / 11 / 6 |

**Found and fixed:** the "last price paid" reference used by savings and by the scorecard's price measure looked up the previous order line for every line (quadratic): 17 seconds at this size.
It is now one pass with a window function over the vendor, item and currency (`analytics.js`), plus an index on `proc_order_lines (item_id, order_id)` (schema `postgres_052`). A vendor's
trend now restricts that pass to the one vendor. The analytics are computed from the records on each call (nothing is stored), which is fine at this size; a customer beyond a few hundred
thousand orders a year should expect the all-vendor scorecard and savings to need a period narrower than a year, or a stored summary (not built).

## Security review of the supplier portal and of money and bank data
Scope: `portal.js`, `router-portal.js`, the portal mount in `app.js`, the buyer-side portal routes, and every field a vendor can read or write. Method: reading the code against a
checklist (identity, sessions, isolation, input, disclosure, abuse, audit), with a test for each finding.

| # | Finding | Severity | Resolution |
|---|---|---|---|
| 1 | Event attachments (specifications, but also a buyer's internal cost sheet) were shown to every invited vendor | High | A file is **internal until the buyer shares it**; only shared files reach the portal (`proc_attachments.share_with_vendors`, a checkbox when attaching). Test: an internal file is not shown. |
| 2 | A vendor user who forgot their password could not be helped (a new link was only for users who had not accepted) | Medium | A new link for an active user is a **password reset**: it sets a new password and **ends every session** of that user; the user keeps access meanwhile. Audited. |
| 3 | Sign-in and invitation acceptance were limited per account only | Medium | Also limited per address and account (and per address for invitations) with the platform's sign-in limiter, on top of the 15-minute lock after five wrong passwords and the general API limit. |
| 4 | No audit of sign-ins and lockouts | Medium | `procurement.portal.login`, `.locked`, `.invite`, `.reinvite`, `.password_reset_link`, `.user.disable/enable`, `.accept`, request decisions are audited. |
| 5 | A vendor user could send very large lists or leave unlimited requests waiting | Medium | At most 500 rows per bid, acknowledgement or shipping notice; 1,000 characters per profile or document field and 2,000 per question; 20 documents waiting at a time; 100 portal users per vendor. |
| 6 | The order shown to a vendor includes the order's `notes` | Info | Intended: the notes are printed on the purchase order that goes to the vendor. Buyers should not put internal remarks there; the order screen says so in the runbook. |
| 7 | A disqualified or suspended vendor can still sign in | Info | Intended: it still has orders to deliver and invoices to see. It cannot bid (a bid needs a qualified vendor). Disable the users to cut access. |

Checked and found sound: a vendor token is a random 256-bit value stored as a hash, sent in its own header, never accepted by the staff API and a staff token never by the portal; the
tenant comes from the vendor user; every portal query is filtered by the session's vendor (a record of another vendor is a 404, tested for RFQs, orders, invoices, users, requests);
passwords use scrypt with a salt and a 10-character minimum; a wrong password and an unknown email answer identically and take the same work; invitation tokens are random, single-use,
expire in 7 days and are stored as a hash; the portal answers are never cached; no cookies are used, so cross-site request forgery does not apply; output is escaped by the web framework.

**Banking fields:** none are stored. The decision (Phase 1) was a finance reference only; the vendor profile has no account number, IFSC or SWIFT field, the portal cannot read the finance
reference, and payment proposals list invoices with the finance reference but never bank details. If a customer later needs bank details in the platform, that is a new, separately
reviewed change (restricted field, change request with approval, audit, masked display); it is not covered by this review.

**Residual risks accepted:** no two-factor sign-in for vendor users; no mail (invitation links travel by whatever channel the inviter uses, and they expire and work once); no file upload
(references only), so there is no malware surface; no captcha. A leaked invitation link before use gives account takeover of that one invitation: disable the user, issue a new invitation.

## Starter template
`GET /procurement/templates`, `POST /procurement/templates/GENERIC/apply` ({ roles: { first_approver, second_approver } }, optional), and a panel in **Procurement settings**.
It adds payment terms (net 30, 45, 60 and 2% in 10 days), six purchase categories, and for requisitions and for orders two approval rules: below 50,000.00 one approver, from 50,000.00 the
two roles in sequence. Existing codes and rule names are left alone and reported, so applying twice changes nothing; roles that do not exist are refused. Without roles the approval
path is not created and the answer says so. All of it is ordinary configuration the customer edits.

## Not in this phase
Stored summaries for very large volumes, load testing of the portal under many concurrent vendors (the portal calls above are single-call timings), the customer's real process (to be
captured when the first customer is onboarded), bank details (not stored), two-factor sign-in for vendor users, mail.
