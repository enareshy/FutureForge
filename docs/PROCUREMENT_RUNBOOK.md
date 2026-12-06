# Procurement runbook

For the people who run the platform for a customer. Each entry says what you see, what to check and what to do. Nothing here needs a code change.

## Turn the module on for a customer
Platform administrator: licence the `procurement` module for the tenant (and `mes_core` if the customer receives into stock or does outside processing). The menu, the permissions
(`iam.procurement.*`) and the supplier portal follow it. Turning it off blocks the staff screens and the portal at once (403); the data stays.
After enabling: give roles the permissions (admin, vendors, orders, receipts, inspection, invoices, analytics, vendor-portal), then **Procurement settings → Starter template** to add terms,
categories and an approval path (name the two approver roles), then check **Approval setup**.

## Onboard a vendor to the supplier portal
1. The vendor must exist (Vendors). 2. **Supplier portal → Vendor users**: enter the vendor code, invite the vendor's administrator by email address and name. 3. Copy the link shown and
send it to that person yourself (the platform does not send mail; a notification rule on `ProcPortalInvited` can). It works once and expires in 7 days. 4. They set a password and sign in at
`/portal`; they invite their own colleagues. **Forgotten password:** Vendor users → "New link" (it ends their old sessions when used). **Someone left the vendor:** Disable (ends their sessions at
once). **Locked account:** five wrong passwords lock it for 15 minutes; wait, or issue a new link. **A link was sent to the wrong person or leaked:** disable that user and invite again.
Vendor requests for changes to their details appear in **Change requests**; approve or reject with a reason. A change that fails the vendor checks (for example a malformed GSTIN) stays pending
with the reason shown.

## Files on a request for quotation
Files attached to an event are **internal** unless "Share with the invited vendors" was ticked. If a vendor says they cannot see a drawing, check that box (remove and attach again with it ticked).
Do not put internal remarks in the purchase order's notes: they are printed on the order the vendor sees.

## An order is stuck
- Not yet sent: it is waiting for approval stages (Approval setup shows the path; the order's stages show who is pending). A deputy (delegation) decides with the delegator's roles.
- Sent, not acknowledged: **Cycle times → where open orders wait**; use the order's reminder. In ERP mode the ERP owns the order (read-only here).
- Received less than ordered: Receiving shows the lines still open; over- and under-delivery limits only warn and list the receipt for review.
- Invoice on hold: **Invoices → Match queue and holds** lists the reasons; waive with a reason, or match again after goods arrive. A hold never blocks capture, only payment proposals.

## Goods in quarantine
Rejected or inspected-pending lots sit in the MES status `QUARANTINED`, which blocks issuing. Decide the inspection (Receiving → Inspection). A rejection raises a non-conformance in the quality
module; if raising it failed, the inspection shows the error.

## Slow screens
Run the volume check on a copy (`PROC_VOLUME=1`, see `docs/PROCUREMENT_PHASE10.md`). The analytics are computed on each call: if "Vendor scorecards" or "Savings" is slow for a very large tenant,
use a shorter period. Check that schema `postgres_052` is applied (it adds the index on order lines by item that the price comparisons use).

## Backups, restore, retention
Procurement records live in the platform database and are covered by its backup and restore (`docs/` backup runbooks). The module has no retention rules of its own; retention and legal hold are the platform's data-lifecycle features. After a restore, vendor portal sessions older than the backup are gone or
expired; vendors sign in again. Invitation links issued after the backup no longer exist: issue them again.

## Incidents
- **Suspected portal abuse:** Supplier portal → Activity shows what a vendor did (and when); the audit log has `procurement.portal.*`. Disable the vendor's users to cut access immediately.
- **Wrong data entered by a vendor user:** the records say `vendor:CODE/Name` in their history; correct it as a normal change and tell the vendor.
- **A staff member entered or approved something they should not have:** separation of duties warns and records; business limits do not block by design (see `docs/PROCUREMENT.md`).

## Monitoring
Events `ProcOrderChanged`, `ProcOrderAcknowledged`, `ProcInvoiceRouted`, `ProcInvoiceHandedOff`, `ProcInvoicePaid`, `ProcPortalRequest`, `ProcPortalInvited` are published for notification rules and the
ERP or EDI adapter. A failed adapter delivery appears in the integration failure queue, not in procurement.

## Reorders and change-driven requisitions
Set a reorder point and an "order up to" quantity per item (Reorders & changes → Reorder points). Open **Reorder proposals** when you plan purchasing: tick the items, adjust the quantity, make one
requisition. Nothing is created without a click. **From released changes** lists the new-revision parts of recently released changes that nothing covers; enter the quantity needed and make the
requisition. If a proposal seems wrong, check the three numbers beside it (on hand, on order, on requisition); stock committed to work orders is not subtracted.

## Vendor mail
Supplier portal → Settings: give the portal address (the link in every message), then switch vendor mail on. The **Mail log** shows each message and its status. A message that stays `queued` means
the delivery layer has no email provider configured (or is not running): configure one under the platform's delivery providers; the portal and orders work without it, and invitation links are
always shown to the inviter as well.

## Two-factor for vendor users
A user enrols under Security in the portal. Lost device: the vendor's administrator, or you (Supplier portal → Vendor users → Reset two-factor), clears it and the user enrols again. To require
it for every vendor user, tick it in the portal settings: users without it can then only reach the Security tab. Recovery codes work once each.

## Vendor files and invoices
Vendors' files are listed under Supplier portal → Vendor files with a download button (always downloaded, never opened in the browser). An invoice a vendor entered shows "entered through the portal"
and goes through the normal match and hold; the TDS and the hold are yours. A file the virus scan refuses is never stored.


## Summaries, vendor prices and EDI (remaining round)
- **Spend summaries.** For a customer with more than `PROC_SUMMARY_MIN_ORDERS` orders (default 100000) spend answers come from stored monthly summaries for months older than 45 days. After a late change to an old record, rebuild the month: `POST /api/v1/procurement/analytics/summaries/rebuild` with `{"months":["2026-03"]}`. `GET .../analytics/summaries` shows what is built and when. If a figure looks wrong, ask with `?source=live` to compare.
- **Vendors behind one address.** The API allows 300 requests a minute and the sign-in 10 attempts a minute per address. If a customer's vendors reach the portal through one proxy, set `HELIX_API_RATE_PER_IP_PER_MINUTE` higher and make the proxy pass the real address.
- **EDI key lost or leaked.** Supplier portal, tab EDI, "Make a new key" (or `POST /vendors/:code/edi/key`): the old key stops at once and the new one is shown once. To stop an exchange, set the partner's status to disabled.
- **An EDI document was refused.** The EDI tab lists it with the reason (and the 997 the vendor's system received). Fix the cause with the vendor and have them send it again; a refused document changes nothing.
