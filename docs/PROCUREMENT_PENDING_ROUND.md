# Procurement: the pending items round

Builds what the Phase 8 to 10 documents listed as not done, on these decisions: **reorder points** are min and max per item and proposals are made on request; **change-driven requisitions**
come from released changes with new revisions of parts that nothing covers; **vendor mail** goes through the platform's delivery layer; the **vendor portal** gets files, invoices and two-factor
sign-in; and the **thread, AI sync, Copilot, exports and currency decimals** are added. Schema `postgres_056`, additive.

## Reorder-point and change-driven requisitions
- `PUT /reorder-points` {item, reorder_point, order_up_to, preferred_vendor?}, `GET`, `DELETE /reorder-points/:item`. `GET /reorder-proposals` lists items whose **available** stock (on hand + still to
  arrive on sent orders + waiting on a requisition no order line has taken up) is at or below the point, with the quantity that brings them up to "order up to". Stock committed to work orders is
  **not** subtracted (stated in the answer). `POST /reorder-proposals/requisition` {items:[{item, quantity?}]} makes one requisition (source `REORDER`, the preferred vendor suggested); an item no
  longer at its point is refused, and once the requisition exists it counts as covering the item.
- `GET /change-proposals?days=` lists, for released change orders, the affected parts whose disposition is a new revision and that no stock, order or requisition covers, and that no requisition
  for that change has taken up. A change order says which parts change, not how many are needed, so **the quantity is entered when the requisition is made** (`POST /change-proposals/requisition`
  {change, lines:[{item, quantity}]}, source `CHANGE`, the change number as source reference); "quantity rises" is not derived. Covered parts are listed apart.
- Screen **Reorders & changes**. Permissions are the requisition ones; setting reorder points needs procurement admin.

## Vendor mail and portal security
- **Mail** (`mail.js`): off until the customer sets the portal address and switches vendor mail on (Supplier portal → Settings). Then invitation and password-reset links, a purchase order sent, an order
  reminder and a request for quotation issued are queued as email delivery requests (to the vendor's active portal users and its profile address, once each; keyed so a repeat is not sent twice). Queuing
  never stops the order or the invitation. The mail log lists every message and its status. **The platform's email transports queue and report; reaching a mail server is the delivery layer's provider
  setup**, which is outside the module: until a provider is configured, messages stay `queued`.
- **Two-factor** for vendor users (authenticator app, TOTP): enrol in the portal (Security tab), recovery codes shown once and stored as hashes, each 30-second code works once, a wrong code counts toward
  the lock, a lost device is reset by the vendor's administrator or the buyer (which ends the user's sessions). The customer can **require** it: an unenrolled user can then only enrol, and nobody can turn it off.
- **Password reset**: a new link for an active user (and, with mail on, it is mailed).

## Portal files and vendor invoices
- Vendors upload files (`POST /portal/files?name=&purpose=`, the bytes as the body): at most 10 MB, a short list of document types, the content checked against the type, scanned by the platform's scan
  provider, kept in the database, never served inline (a download is always an attachment with a fixed type). A vendor sees only its own files; the buyer sees all of them (Supplier portal → Vendor files).
  They attach to a bid, a document request, a shipping notice and an invoice (`portal-file:<id>`).
- A vendor enters its **own invoice** against its sent orders (`POST /portal/invoices`): routed and matched exactly like one entered by staff, marked entered through the portal; the buyer's TDS is not the
  vendor's to set. An order that is not the vendor's, not sent or cancelled is refused.
- Files on a request for quotation are still internal until shared (Phase 10).

## Thread, AI sync, Copilot
- **Digital thread** (`provider-mes.js`): requisitions, purchase orders and invoices are nodes; edges requisition → work order and items, order → vendor, items, requisitions, agreement, work orders (outside work)
  and lots received, invoice → order. Found from either end; a caller sees a node only if they may read the record.
- **AI sync** (enterprise `snapshots-procurement.js`, AI `sync_projection.py` and the graph): the three record types with a fixed status vocabulary (the customer's own status wording travels as `status_label`),
  backfill (requisitions, then orders, then invoices; templates are not records) and drift counts. Never sent: notes, warnings, hold reasons, match details, TDS, finance and payment references, file
  references, portal users or files.
- **Copilot** tools (read-only, through the enterprise API with the caller's token, licensed with the procurement module): `procurement.on_order`, `procurement.late_orders`, `procurement.cheapest_vendors`.

## Exports, charts and currency decimals
- `?format=csv` on the spend, commitments, savings, cycle-time and scorecard answers (amounts in major units of the report currency), a **Download CSV** button, bars for shares and a line for a vendor's
  trend. A text cell starting with `= + - @` is prefixed with an apostrophe so a spreadsheet does not run it (vendors can now supply names and invoice numbers); the payment export uses the same writer.
- **Currencies have their own decimals** (`currency.js`): yen and won have none, dinars three. Conversion between currencies scales by the difference, contract prices and displays use the currency's decimals.
  Prices can be typed in major units (`unit_price`, `price`, `stated_total`, `tds`) and the record's own currency decides the minor unit; the `_minor` forms stay exact and win when both are given. Not
  scaled: sourcing bid totals and the ranking (they are decimals in major units and are rounded to two places), and a cost centre's budget and the approval limits (in the default currency, shown with its decimals).

## Not done
Mail delivery to an actual mail server (the delivery layer's provider), hardware-key sign-in, virus scanning beyond the platform's provider, vendor catalogue maintenance, EDI.
