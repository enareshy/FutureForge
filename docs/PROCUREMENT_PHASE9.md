# Procurement phase 9: the supplier portal

Covers PR-015 of `docs/PROCUREMENT_PLAN.md`, on the owner's decisions: **separate vendor accounts**; a vendor can answer RFQs and bid, acknowledge orders and send shipping notices,
see invoices and payments, and ask for profile and document changes; **the buyer invites the first vendor administrator, who manages their own company's users**; vendor actions are
**the same records and events as staff actions, marked as entered by the vendor**.

## Identity and isolation
- A vendor user is a row in `proc_vendor_users` (tenant, vendor, email, role `ADMIN` or `USER`, status `INVITED`, `ACTIVE` or `DISABLED`). It is **never** a row in `users`: a staff address cannot be
  used for a vendor user, and a vendor user has no staff role, department or grant.
- The portal is its own API, `/api/v1/portal`. It does not use the staff sign-in. A vendor signs in with email and password (`POST /login`) and sends the token in the header `X-Portal-Token`.
  A staff token is refused there; a portal token is refused everywhere else (as a bearer token, as `X-Portal-Token` or as `X-Session-Token`). The tenant comes from the vendor user, never from a header.
- Behind the sign-in the usual module metering, licence and entitlement of procurement apply: when the module is off for the customer, vendors get 403.
- Every portal query is filtered by the vendor of the session, in the portal service itself (the staff department rules do not apply to a vendor). A record of another vendor is a 404.
- Passwords: at least 10 characters, stored with scrypt and a salt. Five wrong passwords lock the account for 15 minutes; a wrong password and an unknown email give the same answer and take the
  same work. Sessions last 8 hours, are stored as hashes, and end when a user is disabled. The portal answers are never cached. The general API rate limit applies.
- **Invitations:** `POST /procurement/portal/vendors/:ref/users` (buyer) or `POST /portal/users` (a vendor administrator, for their own company) creates the user and returns a link
  `/portal/accept?token=...`. The token works once, expires in 7 days and only its hash is stored. **The platform does not send mail**: the inviter passes the link on, or the customer adds a
  notification rule on the event `ProcPortalInvited`. Buyer invitations default to administrator, vendor-administrator invitations to ordinary user. Nobody can disable themselves.

## What a vendor can do
| Area | Portal | Through |
|---|---|---|
| Requests for quotation | See the RFQs it was invited to (not drafts, not others'), the items, addenda and documents; ask a question; send and revise a bid until bidding closes; decline | `recordBid`, `ask`, `declineBidder` |
| Questions | Sees its own questions and the answers the buyer shared; never another vendor's private answer or bid | |
| Orders | See sent orders in vendor terms (state, lines, due dates, terms; no approvals, history, warnings or internal references); acknowledge with confirmed dates; send a shipping notice | `acknowledge`, `addAsn` |
| Invoices and payments | Read only: status (`RECEIVED`, `UNDER_REVIEW`, `APPROVED_FOR_PAYMENT`, `PAID`, `CANCELLED`), amounts, paid date and payment reference. The match result and hold reasons stay internal | |
| Company | Ask for a profile change (administrator only) or a new document; withdraw a request | change requests |

The staff records show who did it: history and audit carry `vendor:CODE/Name`, bids have no staff user as receiver, and `proc_portal_log` keeps one row per action
(`GET /procurement/portal/vendors/:ref/activity`). Cancelled orders take no acknowledgement or notice. Bids after the close are refused as for staff.

## Change requests
A profile change (legal name, tax number, PAN, address, email, phone, country) or a document (type, number, dates, file reference) becomes a **request**; nothing changes until the buyer decides
(`GET /procurement/portal/requests`, `POST /procurement/portal/requests/:id/decide` with `approve` or `reject`; a rejection needs a reason the vendor sees). Approving applies the change through the
normal vendor profile or document service, so its checks apply (a malformed GSTIN cannot be applied: the request stays pending with the reason, and the buyer can reject it). One profile request
may wait at a time. The event `ProcPortalRequest` lets a customer notify the buyers.

## Permissions, data and screens
New permission `iam.procurement.vendor-portal` (read, update) for the buyer's side: users, invitations, change requests, activity. Schema `postgres_050`, additive: `proc_vendor_users`,
`proc_vendor_sessions`, `proc_portal_log`, `proc_vendor_change_requests`. Screens: the vendor portal at `/portal` (its own sign-in; requests for quotation, purchase orders, invoices and payments,
company, users) and, for staff, **Supplier portal** (`/procurement/portal`: vendor users and links, change requests, activity).

## Not in this phase
Sending mail (invitation links are given to the inviter), password reset by email (the buyer or vendor administrator issues a new link), two-factor sign-in for vendor users, uploading files
(documents and bid attachments carry a file reference only), vendors entering invoices, catalogue maintenance by vendors, and the security review of the portal (Phase 10).
