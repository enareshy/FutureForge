# Personas and the sample company (D1)

## Personas

A **persona** is a kind of person in a customer's company: Buyer, Planner, Operator. It gives each person two things:
**their access** and **their home screen**.

- A persona is backed by a group (`persona.<customer id>.<code>`), and its roles are bound to that group. The existing access
  control is unchanged: adding a person to a persona adds them to the group, removing them takes the access away again.
- Every customer, new or existing, gets the standard personas below **once**, as a starting set. After that the customer owns them:
  rename, copy, change what they can do, delete. A persona that is deleted does not come back (`persona_setup` records that the
  starting set was applied).
- Where the standard set is applied: when a customer is created, the first time a customer's administrator opens the personas,
  and at server start for customers that have not got it yet.
- The standard roles are global roles named `persona.<code>`, created once by the first customer to need them. A persona's access
  is only ever the roles bound to it; editing a persona's roles changes that persona alone.
- A person who is in several personas has all their access; their home is the persona with the lowest order.
- `plan_owner` marks the persona whose people own the plan (the planning head by default; the planner prepares and compares previews). Read it with `isPlanOwner(db, tenantId, userId)`
  (server) or `GET /api/personas/me` (screen); D4 uses it.

### The standard set

The set is data (`server/services/personas/standard.json`, the home screens in `homes.json`), not code. It is a proposal: change
the file and new customers get the change; customers that already have the set keep theirs.

| Persona | What they do | Starts on | Plan owner |
|---|---|---|---|
| Executive (`executive`) | Sees how the company is doing: plan, buying, production, quality. | `/control-tower` |  |
| Product engineer (`product_engineer`) | Designs products, BOMs and options; raises engineering changes. | `/pdm` |  |
| Planner (`planner`) | Prepares the plan: demand, planned orders, previews and alerts. May not commit. | `/planning/workbench` | no |
| Planning head (`planning_head`) | Owns the plan: commits a preview, including the fix an alert prepared. | `/planning/workbench` | yes |
| Buyer (`buyer`) | Buys materials: requests, orders, suppliers and their prices. | `/procurement` |  |
| Purchasing approver (`purchasing_approver`) | Approves purchase requests, orders and new suppliers. | `/procurement` |  |
| Receiving clerk (`receiving`) | Receives deliveries at the dock and sends them to inspection or stock; a lot it rejects gets its return to the supplier and its non-conformance (the extra role "Receiving: returns and non-conformances", which a customer may remove). | `/procurement/receiving` |  |
| Storekeeper (`storekeeper`) | Keeps the stores: stock, locations, moves and material requests. | `/stock` |  |
| Production supervisor (`supervisor`) | Runs the shop floor: work orders, dispatching work to machines, quality book. | `/production` |  |
| Machine operator (`operator`) | Works at a machine: starts and finishes jobs, reports output and problems. | `/shop-floor` |  |
| Quality inspector (`quality_inspector`) | Inspects parts and records results. | `/manufacturing-quality` |  |
| Quality manager (`quality_manager`) | Owns quality: sign-off, issues, corrective actions. | `/manufacturing-quality` |  |
| Dispatcher (`dispatcher`) | Ships finished goods to customers. | `/dispatch` |  |
| Sales coordinator (`sales`) | Quotes pumps to customers, takes customer orders and promises delivery dates. | `/planning/demand` |  |
| Sales head (`sales_head`) | Approves quotes over the value limit or below the lowest margin, and sets up models, options and costs (D3). | `/planning/demand` |  |
| Maintenance technician (`maintenance`) | Keeps machines running: service requests and downtime. | `/service` |  |
| Accounts payable (`finance`) | Matches supplier invoices to orders and receipts. | `/procurement/invoices` |  |

Every persona also has the common access to its own tasks, notifications and search.

### Screen

*Settings → People & roles* (`/personas`): the personas, the people under each, and **Add person** as the main button (pick someone
who is already there, or create a new person). Under **More**: rename, what they do, home screen, plan owner, what they can do,
copy, delete. After signing in, a person who arrives at the front page is taken to their persona's home screen (once per sign-in).

### API (`/api/personas`, also `/api/v1/personas`; permission resource `iam.personas`)

| Call | |
|---|---|
| `GET /me` | the signed-in person's persona, home and plan-owner flag (everyone may read their own) |
| `GET /`, `GET /:id` | list (applies the standard set if the customer has not got it), one persona |
| `POST /` | create `{ code, name, description?, home_key?, plan_owner?, scope?, role_ids? }` |
| `POST /:id/copy` | copy `{ code, name }` (same access and home; never the plan owner) |
| `PUT /:id` | rename and change home, plan owner, scope, order (the code never changes) |
| `PUT /:id/roles` | replace what the persona can do `{ role_ids }` |
| `DELETE /:id` | refused while people are in it |
| `GET /:id/people`, `POST /:id/people`, `DELETE /:id/people/:userId` | add `{ user_id }` or `{ new_user }`, remove |
| `GET /homes`, `GET /roles`, `GET /people/unassigned` | the choices the screen offers |

`/api/workspace` also returns `home` (`persona`, `home_key`, `home_path`, `plan_owner`). Every change writes a domain event
(`PersonaCreated`, `PersonaUpdated`, `PersonaRolesChanged`, `PersonaDeleted`, `PersonAdded`, `PersonRemoved`) and the usual audit
entries. Tables (migration `0024_personas.sql`): `personas`, `persona_roles`, `persona_setup`, all with `tenant_id` and the tenant wall.

## The sample company

`npm run sample:seed` loads **Sample Pumps**, a small pump manufacturer, into its own customer for development, tests and
presentations. `npm run sample:seed -- --reset` removes that customer (and only it) and loads it again.

Settings (environment):

| | |
|---|---|
| `SAMPLE_PASSWORD` | the password of every sample user (required) |
| `SAMPLE_ADMIN_USER`, `SAMPLE_ADMIN_PASSWORD` | a platform administrator, used to build the company (required) |
| `PGHOST`, `PGDATABASE` ... | the database to load into |

What is loaded, all through the modules' own interfaces (so their rules apply): 3 pump models (PX-100, PX-200, PX-300) with
manufacturing BOMs three levels deep (34 items), routings over 8 work centres (saw, CNC lathe 1 and 2, machining centre, weld,
paint, assembly, test; every step needs the machine of its work centre, so a machine that goes down makes its waiting jobs late) with two shifts, 4 suppliers (lead times 5 to 30 days), opening stock for part of the materials, 6 open
purchase orders with delivery schedules (2 shipped and in transit, 1 late), 5 open customer orders, and the options and rules
(motor 5.5 / 7.5 / 11 kW with 11 kW only on the PX-300; mechanical or packed seal; cast-iron or stainless casing with stainless
needing a mechanical seal). One sample user per persona (`sample.<persona>`) lands on their own home; `sample.admin`
administers the company.

What the company is lives in `scripts/sample/sample-company.json`; `seed-sample-company.ts` only knows how to load such a file.
Running it again changes nothing. Planning reads one variant per customer-order line, so the motor lines of the pumps carry the
variant and the alternative seal and casing are optional lines.

Time: the load itself takes about 35 to 45 seconds on a laptop; starting the application adds its own start-up time (the
command reports both).

`--reset` removes every row of the sample customer (by tenant, and by foreign key for tables without one). The audit trail is
append-only, so what it recorded about the sample customer stays.

## D2 — The simple shell

People with a persona see a calm app: a short menu and a front page of cards. People without a persona keep the full menu.

- **Data, not code.** `server/services/personas/shell.json` holds, per `home_key`, at most 7 menu entries and at most 5 cards (limits are in the same file). Card counters live in `cards.ts`; `GET /api/v1/personas/shell` returns the person's menu, cards (only those they may read and the customer's modules allow), "My missions", "Alerts" and the customer's look.
- **All apps.** A person who may open the full menu gets an "All apps" button; "Simple menu" returns. The old pages are unchanged.
- **Customer look.** Settings `ui.brand_name`, `ui.logo_url`, `ui.accent_color` (edit in the scoped-config screen).
- **Design system.** `web/src/ui` (Tailwind v4, Radix, shadcn-style components, light/dark from `--ui-*` variables, plain-words glossary in `words.ts`). Old pages keep their own styles (layer `legacy`).
- **Layouts.** Laptop (≥1100 px): sidebar. Tablet (640–1099): rail with large touch targets. Phone (<640): bottom tab bar, four tabs plus More.
- **Tests.** `server/tests/personas-shell.test.js`, `web/src/ui/PersonaShell.test.jsx`, `web/src/App.simple-shell.test.jsx`.
