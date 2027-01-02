# Sales quotes (D3)

Sales configures an existing model, gets a cost and a realistic delivery date, and an approved quote becomes customer orders.
Module `sales` (licensed per customer), API `/api/v1/sales`, code in `server/services/sales` (TypeScript), screens `web/src/quotes`.

## How a quote works

1. **Models and options are data.** A model is an item that is made. `PUT /api/v1/sales/models` saves it with its option groups
   (motor, seal, casing ...) and options. An option names the versioning variant whose **rules** decide if it may be combined
   with the other choices (`variant_code`), and the variant code its bill-of-materials lines carry (`bom_variant`). A bill
   line may name the standard lines it takes the place of (`attributes.replaces`, for example stainless takes the place of the
   cast-iron casing).
2. **Configurator** (`POST /configure`): the choices are valid, or the broken rule comes back in plain words (the rule's own name,
   for example "Stainless needs a mechanical seal"); a valid choice returns the resolved bill of materials (every level) and the
   routing of every made item.
3. **Cost** (`services/sales/cost.ts`): material from the items' standard costs, plus routing time (set-up once per batch plus run
   time per unit) at each work centre's rate per hour, plus overhead (a percent of both). Missing costs or rates are warnings that
   name them. The list price is the cost plus the target margin. A price can be overridden on the line.
4. **Promised date** (`services/sales/promise.ts`, capable to promise): the planning engine (`mrp()`) is run as a dry run with the
   open customer orders plus this line as one more demand (nothing is saved); a model whose choices change its bill is planned as
   its own item, so a stainless casing is bought, not taken from cast-iron stock. Then a rough-cut check lays the make orders into
   the machine time still free (the capacity view). If anything would have to start in the past, or finish after its due date
   for lack of machine time, the date moves later by exactly that and the run repeats. The date, and the one thing that sets it
   ("Motor 11 kW from MotorX Drives, 30 days", or "Test waits for machine time ..."), come back with the line.
5. **Approval.** A quote needs the Sales head (`iam.sales.quote-approval`) when its value is over `sales.approval_limit` or a line sells
   below `sales.min_margin_percent`; otherwise whoever builds quotes can approve. **Approving creates exactly one customer order
   (demand line) per quote line**, with the quote number as external reference and the line number as line reference, due on the
   promised date, and publishes the event `QuoteWon` (payload `event: "quote.won"`). Approving twice is refused.
6. **Print**: `GET /quotes/:ref/pdf`, laid out from the customer's template (`sales.quote_template`: title, introduction, terms,
   footer, whether the delivery date is shown) with the customer's name from its brand settings.

Statuses: Draft, Sent, Approved, Rejected, Won, Lost. Draft -> Sent (prices and dates are worked out again) -> Approved (orders
created) -> Won (the customer confirmed). Draft/Sent -> Rejected (Sales head) or Lost (with a reason).
A rejected quote goes back to whoever made it: they get an inbox message with the reason, the quote shows who sent it back and
why, and they can change it and send it again (the approver then decides afresh) or mark it Lost.
Until they do, it waits for them everywhere by one rule (rejected, made by me): the quote list's "Sent back to me" tab (also
`/quotes?view=sent-back-to-me`) and the Sales menu show how many; My work lists it ("Quotes sent back"); in the Factory view it is a
quest at the Sales office, whose card says "N quotes sent back to you" and whose light needs a look. Sending it again or marking it
lost takes it off all of them and marks the sent-back message read.
The Sales head (the quote-approval right) sees the team's side: how many quotes are sent back and still waiting for changes, on the
Sales menu, the quote list's Rejected tab (each row says who it waits with) and the Sales office card. It is not their quest: the
Sales office light does not change for it. `GET /api/sales/quotes/sent-back/counts` gives both numbers: `{ to_me, waiting }`, with
`waiting` null for anyone without the approval right.
The Sales head can remind the maker of a quote sent back (Send a reminder on the quote, `POST /api/sales/quotes/:ref/remind` with an
optional `note`): a high-priority inbox message with the note and the reason, opening the quote. At most one every
`sales.reminder_gap_hours` (default 4; 0 for no limit; too soon is refused with the time it may go again). The quote, its list row and the
maker's My work say how many reminders went and who sent the last; sending the quote again starts the count over and marks them read.
A maker whose account is no longer active cannot be reminded: change the quote yourself or mark it lost.
Sending a quote again after it was sent back may carry a note to whoever sent it back (Note for … on the quote; `POST
/api/sales/quotes/:ref/submit` with `note`, up to 1000 characters, refused on a first send). They get "Quote … is back with changes"
in their inbox, with the note if there is one, and the quote and its list row show the note with what it was sent back for
(`resent`: note, at, by, rejected_for, rejected_by). Approving or sending it back again reads their messages about it.

## Settings (all editable per customer in the settings screen)

`sales.currency`, `sales.number_prefix`, `sales.number_digits`, `sales.overhead_percent`, `sales.target_margin_percent`,
`sales.min_margin_percent`, `sales.approval_limit`, `sales.valid_days`, `sales.promise_buffer_days`, `sales.promise_horizon_days`,
`sales.quote_template`. Standard costs and work-centre rates: `GET/PUT /costs` (permission `iam.sales.admin`).

## Permissions

`iam.sales.quotes` (build, send, print), `iam.sales.quote-approval` (approve over the limit, reject), `iam.sales.admin` (models,
costs, rates). The standard personas **Sales coordinator** (quotes) and the new **Sales head** (everything) hold them.
A customer that already received its standard personas keeps them as they are; its administrator adds the Sales head persona
and the grants in the Personas screen.

## Sample company

`npm run sample:seed` also loads the three PX models with motor, seal and casing choices, standard costs and work-centre rates
(made-up numbers in `scripts/sample/sample-company.json`, section `sales`). Sign in as `sample.sales` or `sample.sales-head`,
open **Quotes**, build a PX-300 with an 11 kW motor and a stainless casing, send it and approve it as the Sales head: the order
appears under customer orders in planning.

## Not in this step

- Forecast is not counted as demand in the promised date (only real customer orders and firm planned orders).
- Option prices are not set per option: price follows cost and margin (override per line).
- Models, costs and rates are set through the API (and the sample file); there is no screen for them yet.
