# Projects: every contract as the thing the work hangs on

Status: design, for approval. 30 December 2026.

## Why

The first customers are make-to-order and contract shops: every piece of work starts with a customer contract. Today FutureForge has no record
for that contract. A quote becomes a customer order, planning makes work orders and purchases from it, but nothing ties the requirements, the
products designed for the customer, the work, the purchases and the costs back to one contract. Nobody can open "the Riverside Water contract"
and see everything done for it, or what it cost against what it was sold for.

A **project** is that contract. Sales opens it first; everything made for the contract is attached to it; opening it shows a graph of all its
linked records and project-level reports (cost, margin, progress).

## Goals

1. A project record (customer, contract number, dates, value, project manager, team, status) that sales creates before quoting.
2. Every project-owned record carries its project, enforced by the database: no project-owned record without one.
3. Shared things (stock, purchases, supplier invoices) are not owned by a project but show, per project, the share the project used.
4. A project page with a node graph of everything linked, and reports: contract value, planned and actual cost (material, labour, other direct
   costs), margin, progress.
5. Products: owned by the project that made them, linked (not copied) by projects that use them unchanged, copied when a project needs a change.
6. Corrections to a shared product reach every project that uses it as an alert; nothing in those projects changes by itself.

## Non-goals

- Billing the customer (customer invoices, milestones, revenue). Supplier invoices only; contract value comes from the won quotes and orders.
- Project-level access control (confidential projects, teams that limit who sees what). Everyone who works in an area sees every project.
- Reserving or keeping stock per project. Stock and purchases stay shared.
- Project scheduling (Gantt, tasks, resource levelling). Progress comes from the project's work orders, orders and dispatches.

## Anti-goals (would make it a failure even if it works)

- A buyer or planner blocked from their daily work because they must pick a project for shared things (stock counts, a purchase for several jobs).
- Costs that don't add up: invoice shares across projects (plus what is still in stock) must equal the invoice line, to the cent.
- A design fix silently changing another project's work orders.
- Two projects' production merged into one work order, so its cost can't be split.

## Decisions taken with the user

| Question | Decision |
|---|---|
| Shared or owned | Stock and purchases are shared; everything else is project-driven. |
| A product used by several projects | Owned by the project that made it, linked by others while unchanged; a project that needs it different copies it into itself, so the original and other projects are not affected. |
| Supplier invoices | Linked to several projects; each project's share is shown. |
| Basis of a share | Actual usage (consumption) at the invoice price; the planned share is shown until the material is used. |
| Where a project starts | Project first: quotes are made inside it. Shortcut: approving a quote made outside any project offers to create the project from it. |
| Project cost | Material, labour, other direct costs, against the contract value. |
| A correction to a shared product | Applies to every project using it; each gets an alert; nothing is updated automatically (people update by hand). |
| Visibility | Everyone sees every project. A project has a project manager and a team, who get its alerts. |
| The split | Below ("What belongs to a project"), approved as proposed. |
| How records are attached | A project column on each project-owned table (approach A below). |

## Approaches considered

- **A. A project column on each project-owned table, plus a link table for products used by other projects (chosen).** The database enforces
  "attached to a project" (a foreign key, not null where the record is always project-owned); lists filter on the column; the graph reads the
  columns. Costs more change: one migration, about ten tables, their services and create screens.
- **B. One general link table (project, record type, id, owns/uses).** No existing table changes, but nothing stops a record having two projects
  or none, every list needs a join, and copies or deletions leave dangling links. Rejected: "everything must be attached" would not hold.
- **C. Derive the project from existing links only (order → work order → consumption).** Least code, but requirements and products have no such
  link, and the answer is ambiguous when a record serves two orders. Rejected.

## What belongs to a project

| Kind | Records | How the project is set |
|---|---|---|
| Always on a project | quotes (`sales_quotes`), customer orders (`ap_demand`), requirements (`requirements`), project products (`pdm_items` made for the project; their BOMs and process plans follow the item), work orders (`mes_work_orders`) and what hangs on them (operations, executions, consumptions, lots and serials made, shop-floor quality issues, dispatch lists), project expenses (new) | chosen on create (screens ask, defaulting to the project you came from); copied from the parent record where there is one (a work order from the customer order it is pegged to; a lot from its work order) |
| Shared, linked through use | stock, requisitions, purchase orders, receipts, supplier invoices | not stored on them: their project shares are computed (below) |
| Never on a project | maintenance of the factory's own machines, stock counts and corrections, vendor set-up and qualification, users and settings, the factory layout | — |
| Optional project | quality issues raised at receiving; service requests on units in the field (the project that delivered the unit, when known) | nullable column |

Standard parts (bought parts, raw material, make-to-stock sub-assemblies) are items with **no project**: they are the shared catalogue, as stock
is. A project-owned item is a product designed for a contract. An item made before projects existed has no project until someone assigns one.

Records made before this change keep working: for "always on a project" tables the column is added nullable, existing rows are assigned where
the link is clear (a work order pegged to a customer order that gets a project), and the rest show "no project" until assigned. New records must
have one. (Builder: enforce "required on create" in the services; a NOT NULL constraint can follow once a customer's data is clean.)

## The project record

`projects`: tenant, organization (department, as every record), number (`PRJ-000001`, from the numbering service), name, customer, contract
number, start date, due date, status, project manager (a user), team (users, `project_members`), notes, created by/at.

Status: `ENQUIRY` → `QUOTED` → `WON` → `IN_PRODUCTION` → `DELIVERED` → `CLOSED`; `LOST` and `CANCELLED` from any open state. Moves are mostly
automatic (first quote sent → QUOTED; a quote won → WON; first work order released → IN_PRODUCTION; all orders delivered → DELIVERED);
CLOSED, LOST and CANCELLED are by hand. A closed project takes no new project-owned records; costs that arrive after closing (a late supplier
invoice) are still shared to it and shown as "after close".

Contract value: the sum of its won quotes (or, for orders without a quote, the customer orders' value). Shown planned (open quotes) and won.

## Products used by several projects

- `pdm_items.project_id`: the owning project (null for standard catalogue items).
- `project_products (project_id, item_id, since, by)`: "this project uses this product unchanged". Added when a quote or customer order in the
  project names a product owned by another project, or by hand ("Use an existing product").
- **Copy for this project**: on a product page, copies the item, its released BOM and its process plan into the current project as a new item
  (new number, suggested `<item>-<project number>`), at a new first revision. The original and the projects using it are untouched. If PDM has a
  copy action, it is extended; otherwise this is new.
- **A correction** (a change order released on a product used by other projects): every project that owns or uses it gets an alert in its
  manager's and team's inbox ("PX-200 changes from 1 Feb: 2 of your open work orders and 1 quote use it"). Nothing in those projects changes by
  itself; the existing "plan follows the released bill" behaviour stays, and the alert says which of the project's work orders will pick it up.

## Production per project

Work orders are project-owned, so planning must not merge two projects' make orders into one work order. MRP already pegs every planned order to
the root demands it serves (`pegging_json`). The rule:

- A planned **make** order is split per project: one planned order per project from its pegging (lot-size rules apply within a project). A make
  order pegged to forecast or safety stock only has no project (it makes stock).
- A planned **buy** order stays merged (purchases are shared); its pegging becomes the purchase's **planned project allocation**.
- Committing a planned make order creates the work order with that project. A work order with no project makes stock; its cost reaches projects
  through consumption, like a purchase.

## Cost

All costs in the tenant's currency, before tax (tax is not a project cost), worked out when asked (no stored totals), so they are always current.

- **Material, actual.** For each consumption on a project's work orders: quantity × unit cost of the lot consumed. A purchased lot's unit cost is
  its supplier invoice line price (consumption.lot → `mes_purchase_receipts.lot_id` → `order_line_id` → `proc_invoice_lines.order_line_id`);
  until invoiced, the order line price (marked "not invoiced yet"); a lot from a work order with no project, that work order's own cost per unit;
  anything else, the item's standard cost (marked).
- **Material, planned.** What the project's open work orders still need (their BOM quantities not yet consumed), at the planned allocation's order
  price, else standard cost.
- **An invoice's shares.** For each supplier invoice line: per project, the quantity its work orders consumed from the lots received on that order
  line × the invoice price; plus "still in stock" and "used without a project" (stock work orders, scrap), so the shares add up to the line. Until
  material is used, the planned allocation is shown beside it as "planned".
- **Labour.** Each operation execution's run minutes × the work centre's hourly rate (`sales_centre_rates`, the rate the quotes use). Planned: the
  routing's minutes for the open quantity × the same rate.
- **Other direct costs.** `project_expenses`: date, kind (subcontracting, freight, travel, commissioning, other), description, amount, supplier,
  optional link to a supplier invoice or an attached receipt file, entered by the project manager or finance. Planned: expenses marked planned.
- **Margin.** Contract value − (material + labour + other), planned and actual.

## The project page

```
 PRJ-000012  Riverside Water — 6 x PX-300 high-flow          WON → IN PRODUCTION     PM: A. Rao
 Customer Riverside Water · contract RW-2027-04 · due 14 Mar 2027
 ┌ value 33 200 ┐ ┌ cost actual 18 950 / planned 24 100 ┐ ┌ margin 27% planned, 43% so far ┐ ┌ 4 of 6 made · 1 late ┐
 [ Graph ] [ Cost and margin ] [ Progress ] [ Records ] [ Alerts ] [ Team ]

 Graph: columns by stage, the project on the left
  Project ─ Requirements ─ Quotes/Orders ─ Products/BOMs/Plans ─ Work orders ─ Purchases ─ Invoices/Expenses ─ Dispatch
  (a node per record; shared nodes drawn dashed with the project's share on the edge; click a node to open it; filter by stage)
```

- **Graph**: built on the digital thread: a `project` node type with edges `project.owns`, `project.uses` (products), `project.serves`
  (work orders, through their orders), `project.buys-from` (purchase order lines and invoices, through consumption or planned allocation, with
  the share). The page draws the graph in columns by stage (my call: a small SVG layout in the app, no new graph library; the digital thread page
  today lists nodes but draws no graph). Large projects collapse each column to a count you can open.
- **Cost and margin**: the table above by material / labour / other, planned and actual, with a drill-down to each invoice share, execution and
  expense. Export to CSV.
- **Progress**: orders by status, work orders done / in progress / late, shortages that hold the project, dispatches.
- **Records**: every project-owned record by kind, with links; "Add" for requirements, expenses, products ("Use an existing product" / "Copy for
  this project").
- **Alerts**: the project's open alerts (late supplier, machine down hitting its work orders, a product correction).

## Everywhere else

- **Create screens** for project-owned records ask for the project (a picker of open projects; filled in when you start from a project).
  Planning, work-order release and dispatch take it from the parent record.
- **Lists** of project-owned records gain a Project column and filter; shared lists (purchase orders, invoices, stock) gain a "for projects"
  column showing the projects with a share.
- **Supplier invoice page**: a Projects panel with each project's share (actual and planned) and "still in stock".
- **Reporting**: entities `project` (status, customer, value, planned and actual cost by kind, margin, dates, manager) and `project_cost_line`
  (project, kind, source record, quantity, amount, planned/actual), read with project read access.
- **Search**: projects are searchable by number, name, customer, contract number.
- **Digital thread and AI sync**: the project node and its edges; the AI snapshot carries the project's number, customer and status (no costs, no
  people, as other allowlists).
- **Alerts and inbox**: project alerts go to the project manager and team (the existing notification inbox).
- **Menu**: Projects in the Sales office (factory view) and under Sales (classic view); the project page links from quotes, orders, work orders.
- **Rights**: a new resource `iam.projects` (read for everyone with a persona; create/update for sales, sales head, planning head; close for sales
  head and executive) and `iam.projects.expenses` (create for project managers and finance). As a new extra role per persona (persona roles are
  installation-wide: a new key with `since` = the next version, never an edit of an existing role).

## Sample company and test scripts

- The sample company gets three projects: two contracts with their existing quotes, orders and work orders assigned, and one enquiry. PX-100,
  PX-200 and PX-300 are owned by the first contract and used by the others; bought parts stay catalogue items.
- The scenario workbook gets an S11 "A contract from enquiry to margin" and S1/S2 steps start from a project; the scripts and `ready.mjs` follow.

## Constraints

- PostgreSQL only, through the numbered migrations; the migration-schema test lists every new object by name.
- New server code uses the asynchronous database layer (`db-async.js`); no new synchronous calls (a CI check counts them).
- Department rules and record shares apply to projects as to every record (`organization_id`, `guardRecord`, `listFilter`).
- Every write is audited and publishes an event, as the other modules do.
- Persona grants: new extra-role keys only.

## Left to the builder

- Exact table and column names beyond those named; indexes.
- How the "Copy for this project" reuses PDM/BOM/plan copy code.
- The graph's layout details and when columns collapse.
- The order of delivery. A sensible order: projects table, page and rights → attachments on quotes/orders/work orders → cost (material, labour,
  expenses) and invoice shares → products used / copied and correction alerts → planning split per project → graph → reporting, search, thread,
  sample data and scenario scripts.
