# Projects

A **project** is a customer contract. Sales opens it first (the enquiry), quotes are made inside it, and everything made
for the contract carries it: requirements, the products designed for it (with their bills and process plans), customer
orders, work orders and what hangs on them, quality issues raised on the shop floor, dispatch lists and the project's
own expenses. Stock, purchases and supplier invoices are shared: their project shares come from use. Design:
`docs/superpowers/specs/2026-12-30-projects-design.md`; plan: `docs/superpowers/plans/2026-12-30-projects.md`.

## The record

`projects` (migration 0039): number `PRJ-000001` per customer, name, customer, contract number, start and due date,
project manager, team (`project_members`), notes, status.

| Status | How it is reached |
|---|---|
| Enquiry | opened |
| Quoted | its first quote is sent |
| Won | a quote is approved (or the project is opened from an approved quote: `approve { create_project: true }`) |
| In production | a work order of it is released |
| Delivered | its delivered dispatch lists cover, per item, its customer orders |
| Closed, Lost, Cancelled | by hand (`POST /api/v1/projects/:ref/close`, `/lost`, `/cancel`; lost and cancelled need a reason) |

A closed, lost or cancelled project takes no new record (409). Everyone with a persona reads every project; the manager
and team get its alerts.

## Records and their project

| Record | Project |
|---|---|
| quote, customer order, work order, requirement | chosen on create (`project_id` or `project`); required when the customer's setting `projects.required` is on |
| customer order made by approving a quote | the quote's |
| work order released from planning | the project of the customer orders it is pegged to; a planned order pegged to two projects is released as one work order per project |
| product (PDM item) | optional: a product designed for a contract; a catalogue part has none |
| quality issue | from its work order on the shop floor; optional at receiving |
| dispatch list | given, or the one project of its goods' work orders |
| service request | optional (the project that delivered the unit) |

Lists filter with `?project=<id | number | none>`.

## Products of several projects

The project that made a product owns it. A project whose quote or order names it uses it unchanged
(`project_products`). "Copy for a project" (`POST /api/v1/projects/:ref/products/copy { item }`) copies the item, its
process plan and the bill that plan builds (with operations, steps, resources, material lines and measured
characteristics) into the project at a first revision; the original is untouched. A released change order on a product
alerts the manager and team of every project that owns or uses it; nothing in those projects changes by itself.

## Cost and margin

`GET /api/v1/projects/:ref/cost` (and `cost.csv`), worked out on read, before tax:

- **Material**: each consumption on the project's work orders at the lot's cost: supplier invoice price, else order
  price, else the cost per unit of the stock work order that made it, else the standard cost.
- **Labour**: each ended execution's minutes at its work centre's hourly rate (the rate quotes use).
- **Other**: project expenses (`/expenses`; finance, the planning head or the project's manager record them).
- **Planned**: the cost expected at completion (routing material at the planned order price or standard cost, planned
  operation minutes, all expenses), never below actual.
- **Contract value**: won (approved and won quotes) and open (draft and sent quotes); margin = value − cost.

A supplier invoice shows each project's share per line: what its work orders used of the lots received on the line,
at the invoice price, plus what is still in stock and what was used without a project; the parts add up to the line.
Until the goods are used, the planned share (from planning's allocations, `project_allocations`) shows.

## The project list
`/projects`: views by status and Mine, a search, a customer filter (`?customer=`: that customer exactly, capitals
ignored; the choice is `GET /customers`, the customers that have projects, with how many each), and a team member filter (`?person=<user id>`: the projects that person
manages or is on; the choice is `GET /team-members`, the people on any project). Each row shows the manager and team.

## The project page

`/projects/:ref` (Sales office; Sales in the classic menu): status, value, cost, margin and progress, and tabs: the
**graph** (`/graph`: a column per stage, shared records dashed with the project's share, records a person may not open
counted, not shown), cost and margin, progress (`/progress`), records (with Add for each kind), expenses, alerts
(`/alerts`: open plan alerts on its orders, corrections to its products) and team. On the team tab, those who may
change a project (sales, the sales head, the planning head) choose its manager and team, also on the new project form, from the customer's active people
(`GET /people?q=`, names only; then `PATCH` for the manager and `PUT /members` for the team); others, and everyone on a
closed, lost or cancelled project, see the team read-only. The digital thread starts from a project too (`project.owns`,
`project.uses`).

## Reporting, search, AI

Reporting entities `project` and `project_cost_line`; search type `project` (number, name, customer, contract
number); the AI snapshot (`projects/snapshot.js`) carries the project's identity and status, never its cost or people.
