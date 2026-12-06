# Procurement pilot (dev stack)

One real purchase from requisition to payment, run by people, with a real mail account. The aim is to find what a first customer would trip over. Everything runs on the dev stack at http://localhost:8088; there is no staging or production yet.

## Set up (done 2026-12-06)
- Procurement and MES core are on for the Helix tenant.
- Two sign-ins (passwords were given to the pilot owner once and are not kept in the repository; change them at first sign-in):
  - `pilot.buyer`: raises requisitions, buys, receives, enters invoices. Role "Pilot buyer".
  - `pilot.approver`: approves requisitions and orders, qualifies vendors. Role "Pilot approver" (the generic template's approval path uses this role for both bands).
- The generic starter template is applied (payment terms, categories, a two-band approval path).
- One qualified vendor, `PILOT-V1`.

## Still to do by the pilot owner
1. **Tax codes.** Settings, Tax profiles and codes (the Setup guide shows this as the one required item still open).
2. **E-mail.** Delivery services, Providers, new SMTP provider: host `smtp.gmail.com`, port 587, username (the Gmail address), from address (the same), and as password a Google *app password* (Google account, Security, 2-step verification, App passwords; a normal password does not work). Enter it in the form yourself; it is stored encrypted and never shown again. Use Test with your address: you should receive one message. The dev stack must allow the mail host: Gmail is public, so nothing extra is needed.
3. Supplier portal, Settings: portal address `http://localhost:8088`, switch "Send mail to vendors" on.
4. An item to buy (Product data) and a stock location (receiving).

## Walk-through
1. Requisition: `pilot.buyer` creates and submits one. `pilot.approver` approves it (My tasks and approvals).
2. Sourcing (or skip): request quotation from `PILOT-V1`; invite a portal user for it (the link appears on screen, and is mailed once step 2 above works); the vendor bids in the portal; award.
3. Purchase order: create, submit, approve, send. Check the vendor mail arrived and the order shows in the portal.
4. Vendor portal: acknowledge with dates; send a shipping notice.
5. Receiving: receive against the order; inspect if a plan applies.
6. Invoice: the vendor enters it in the portal (or the buyer captures it); check the three-way match; route and pay (payment proposal).
7. Analytics: the order appears in spend; the vendor has a scorecard.
8. Configuration: change a document number format, edit an approval rule, and check the next document follows.

## Record
For each step: worked, worked with a workaround, or failed; what was confusing; anything you expected to find and did not. Put it in a table (step, result, note) and keep it in this file under "Findings".

## Exit
The pilot is done when steps 1 to 8 pass without help, the mail arrives, and the findings list has no open item that blocks a first customer.

## Findings
Run 1 (2026-12-06, API-driven by the assistant on the dev stack, no e-mail): the whole walk-through from requisition to payment proposal, spend and the numbering change.

| Step | Result | Note |
|---|---|---|
| Setup guide | worked | 5 of 5 required items after adding the tax code; the guide pointed to the right screens. |
| 1 Requisition, submit, approve (two people) | worked | |
| 3 Order from requisition, submit, approve, send | worked | |
| 2 Vendor portal invitation and acceptance (link shown, no mail) | worked | |
| 4 Vendor acknowledges with a date | **failed, fixed** | An order made from a requisition has no delivery date, so the vendor had nothing to confirm ("no open delivery to confirm") and the order never reached "Acknowledged". Now the date the vendor confirms becomes the delivery date. Test added. |
| 4 Shipping notice | worked | |
| 5 Receiving | worked | |
| 6 Vendor enters invoice; buyer sees match; hand-off; payment proposal | worked | The portal invoice arrives as "received" and must be routed by the buyer. |
| 7 Spend and scorecard | worked | Ordered, received and invoiced all show 250.00. |
| 8 Change the number format | worked | The next number followed the new format; restored afterwards. |
| E-mail | not tested | Gmail refused the login (bad credentials): needs a correct Google app password. The platform reached Google and reported its answer. |

Observations for the next run (people, in the browser):
- The buyer role has no right to create items in Product data; the administrator made the pilot item. Decide who maintains items in a customer's setup.
- Real mail, vendor-side screens in the browser, and an approver working in My tasks and approvals have not been walked through by a person yet.

Run 2 (2026-12-06, vendor portal in a browser, as the pilot vendor user):
- **Fixed:** a delivered but never acknowledged order read "awaiting acknowledgement" (and still offered the acknowledge and shipping forms). It now reads "delivered" or "partly delivered" and the forms are hidden once delivered.
- **Fixed:** the order page showed "Ship to -." when no address was set; the sentence is left out now.
- **Fixed:** the vendor price list showed two stacked tables with no headings or empty-state text; it now has headings and "No prices listed yet."
- **Noted:** the invoice "Due" column shows "-" when the order has no payment terms. Give orders payment terms (the starter template adds net 30 and others) or set a default.
- **Not checked in a browser:** the buyer and approver screens (vendor prices and EDI tabs, My tasks and approvals). The assistant was not allowed to read the pilot sign-in passwords, so a person should walk those.
