# Control tower and engineering view (D11)

One page for management across the departments, and a view that shows engineering data (FutureForge's own PDM, or Teamcenter / 3DEXPERIENCE) feeding the same flow.
No new table, no new service: everything is read from where it already lives.

## Control tower  (`/control-tower`, API `GET /api/v1/advanced-planning/control-tower`)

Needs the planning overview permission (`iam.advanced-planning.overview`); the **Executive** persona now starts here. A department tile is shown to a person only when they may
read what it counts (else "Not shared with you"); a department of a module the customer does not use is left out.

**Headline**

| Tile | What it is | Opens |
|---|---|---|
| On-time delivery | shipments sent on or before their planned date, over the last `controltower.window_days` | Dispatch |
| Late orders | customer orders already late (their work order is past due) plus the ones the plan now says will be late (the open alerts of D5) | the list on the page |
| Bottleneck work centre | the busiest work centre over the next `controltower.look_ahead_days`, from the capacity view | Planning |
| Stock value | stock on hand at standard cost (the quote costs of D3); parts without a cost are counted and said to be left out | Stock |
| Open alerts | open plan alerts, how many critical | Alerts |

**Departments** (sales, planning, buying, receiving, shop floor, quality, dispatch): one number each, and a light. The number is the number the department's own screen lists
(`personas/cards.ts` for sales, planning, shop floor, quality, dispatch; the buying list and the dock list for buying and receiving). The light is a **word** as well as a colour:

- green: nothing has waited longer than `controltower.amber_days`;
- amber: the oldest thing has waited that long;
- red: it has waited `controltower.red_days`, or something serious exists (a critical plan alert for planning, a critical quality issue for quality).

Each department's one-line "why" says what the light is based on (for example "the oldest quote has waited 5 days"). The limits are the customer's settings (`controltower.*`), never numbers in the code.

**A late order** opens with its cause in order: what the plan watcher found ("A supplier changed a delivery date"), which supplier, which purchase order and the new date against the first promise,
the work orders behind it, and the fix preview the plan already worked out. This is the drill-down for the supplier delay of D5.

TV view: `?tv=1` (large type, reloads every minute). Phone: the tiles stack in one column. Live events (SSE) reload the page when the plan, supply or the floor change.

## Engineering view  (`/control-tower/engineering`)

Needs `iam.pdm.overview` and the planning overview. Lists parts with revision, bill of materials, and engineering change status, each with its **source**.

- The badge at the top follows the PDM module switch (`mod-pdm`, phase 1 step 7d): switched on, "Source: FutureForge PDM"; switched off, the data is read-only and the badge names the system the customer
  set in `controltower.external_system` (Teamcenter, 3DEXPERIENCE, ...).
- Parts that came in from another system say which one (and "Sample data" when the file was labelled so).
- A change opens its **impact**: the parts it names, the assemblies that use them at any level (the BOM engine's multi-level where-used), the open work orders for those parts or built from a bill that lists them,
  the open planned orders for them, and the customer orders (pegged to those planned orders, or ordering those parts). A change that is not released yet shows what it would touch.

### Importing engineering data

Teamcenter and Dassault data come in through the **existing import path**: the Standards & Exchange importer (`JSON_PART_IMPORT`, integration `pdm`), via
`POST /api/v1/advanced-planning/control-tower/engineering/import` with `{ source_system, sample?, records: [{ item_number, name, revision, status, item_type }] }` or the "Import an export file" button.
Each part is stamped with its source system; a part that already exists keeps its attributes and is updated; importing the same file twice changes nothing more. The API needs
`iam.advanced-planning.admin` (update). A sample export, labelled as sample data, is in `scripts/sample/teamcenter-sample-export.json`. A live connector follows in 2027.

## Settings

`controltower.window_days` (30), `controltower.amber_days` (1), `controltower.red_days` (3), `controltower.look_ahead_days` (14), `controltower.external_system` ("Teamcenter").

## Limits

- Numbers are company-wide for people granted the department's read permission; record-level scopes are not applied to a count.
- The importer takes JSON records (parts); revisions and bills of material come from the PDM and BOM screens or the exchange formats, not from this file.
- The impact list reads engineering changes by the part named on the change (item number, reference, id or object id).
