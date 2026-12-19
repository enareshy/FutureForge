# Factory layout editor (D8)

Anyone with the **layout role** draws the real factory in 3D, like a simple game level editor: drag machines, workstations, conveyors, storage, aisles, walls,
doors and columns from a parts library onto the floor; move, turn and snap them; link machines and stations to work centres; publish the layout for the
site. The published layout is what the living factory (D9, **Live**) and the simulation (D10, **Simulate**) stand on.

## Where

`/factory` — one screen, three modes (tabs): **Edit**, **Live**, **Simulate**. The 3D code is its own chunk, loaded only there. With several sites a site
picker shows in the header. Without WebGL the published layout is shown from above in 2D (SVG), read-only. `/world` and `/simulation` open the matching mode.
The factory tree, resources, KPIs and availability moved to **Factory structure** (`/factory/structure`).

## Edit, in plain words

- **One main action: Save.** Publish sits next to it and is refused while anything clashes (it says why).
- **Library** (left): search, categories, a picture and the true size of every part. Drag a part onto the floor, or tap it and tap the floor (tablets).
- **Move**: drag a part by its body, or with the arrows and the square on the floor; it snaps to the grid (0.5 m by default; Alt places freely). Arrow keys
  nudge it a grid step.
- **Turn**: the arc on the floor, the Turn button or **R** — 90° steps, 15° with Shift.
- **Conveyors** snap end to end through their ports (an *in* meets an *out*, turned so the material keeps going the same way); yellow chevrons show which way
  they carry; free ends show as a green (in) or orange (out) dot.
- **Several at once**: Shift-click, or Shift-drag (or Box select) a box. Then align (left, centre, right, back, middle, front) or space them evenly.
- **Undo / redo** (Ctrl+Z / Ctrl+Y; a whole drag is one step), **duplicate** (Ctrl+D), **delete** (Del).
- **Clashes** show at once with a red outline and footprint: two solid things on the same floor, something standing in an aisle or walkway, something off the
  floor, a conveyor link whose ends no longer meet. The panel lists them; picking one selects it.
- **Link** each machine or station to a work centre (a line or cell): pick it, or create one on the spot (it goes into the site's first area). An *Unlinked*
  badge floats over it until it is. Storage links to a stock location.
- **More** (per part): position, turn, size, the machine record (otherwise the work centre's machine is used), ports and the part's properties (cycle time,
  places, conveyor speed …).
- **More** (toolbar): floor size and grid; a **floor-plan picture** under the layout, scaled by **measuring one wall** you know the length of; **import /
  export** a layout as JSON (sizes in m, cm or mm; work centres and machines travel by code); throw the draft away.
- **Camera**: orbit, pan and zoom with mouse or trackpad (zoom goes to the cursor); **Plan** looks straight down, **3D** looks at the whole hall, **Fit**
  (F) frames the selection.

## Live and Simulate

- **Live**: the published layout with every machine's state as a coloured ring and stack light (green running, amber idle, red down; violet setup, blue
  waiting for material, grey: no machine record), short labels with name and job (only where they have room on screen), the people on shift walking the aisles
  (D9), and the side panel with one action for your role. A site with no published layout is drawn from the places on its factory records, with a note.
- **Simulate**: the D10 page; the replay is drawn in the same scene, on the layout that was simulated.

## Rules (the server checks them on every save and publish)

`shared/layout/geometry.ts` holds them and both sides run the same file: the server (save, publish) and the editor (the red outlines while you work).

- **Save** needs a layout that makes sense: units in metres, known parts of the right type, numbers that are numbers, sizes within limits, unique keys, ports the
  part has, and links to work centres (lines or cells), machines and stock locations **of this customer**. Every reason is returned (422, `details.errors`).
  The version the editor started from must still be the latest (409 otherwise). Clashes do not stop a save: a draft is work in progress.
- **Publish** also needs no clash (409, `details.issues`). Unlinked machines are a warning, not a refusal.
- One **published** layout per site and one **draft** per site (unique indexes). Editing a published layout starts a draft copy (version + 1); publishing it
  archives the old one. Every save is a new version, kept whole in `factory_layout_versions`.

## Data (migration 0033)

| Table | What |
| --- | --- |
| `factory_layouts` | per site: name, version, status (draft, published, archived), grid, units (m), floor size, based on, who and when (created, saved, published); `organization_id` for access |
| `layout_objects` | what stands on the floor: key, type, library part, name, centre x, y (and z), turn, size, linked work centre / machine / stock location, port links, properties |
| `factory_layout_versions` | a copy of every saved version |
| `layout_library_items` | a customer's own parts: key (`custom_…`), label, category, type, size, ports, defaults, the GLB (≤ 5 MB) |

Coordinates: metres on the floor plan, x to the right and y down the plan (three.js z); an object stands at its centre and is turned r degrees.

## API (`/api/v1/mes-core`)

| Route | Who |
| --- | --- |
| `GET /layouts/sites` — sites with their published and draft layout | anyone who may see the plant |
| `GET /layouts/library`, `GET /layouts/library/:key/model` | anyone who may see the plant |
| `GET /layouts/site/:ref/published`, `GET /layouts/plan[?site=]` (the published layout in the box form D9 and D10 read) | anyone who may see the plant |
| `GET /layouts/:id`, `GET /layouts/:id/versions` | a published layout: anyone who may see the plant; a draft: the layout role |
| `POST /layouts/site/:ref/draft` (open or make the draft), `PUT /layouts/:id` (save), `POST /layouts/:id/publish`, `DELETE /layouts/:id` (discard a draft) | layout role (`iam.mes-core.layout`) |
| `POST /layouts/library` (GLB body, metadata in the query), `DELETE /layouts/library/:key` | MES administrator (`iam.mes-core.admin`) |

Every save, publish and library change is an outbox event (`MesFactoryLayoutSaved`, `MesFactoryLayoutPublished`, `MesLayoutLibraryChanged`) and an audit
entry. The layout role is granted to the *planner* and *planning head* personas of new customers; an existing customer's administrator grants
`iam.mes-core.layout` to the roles that should draw.

## Parts library

`shared/layout/library.json`: 7 machines (lathe, CNC mill, saw, press, weld cell, paint booth, test bench), 3 workstations (assembly, packing, inspection),
3 conveyors (straight, curve, junction), storage (rack, pallet place, buffer area, goods-in and goods-out dock), people areas (aisle, walkway, break area),
and wall, door, column. Each part has a true size in metres, one or more models placed inside it, its ports, its link (work centre or storage), its zone
(storage, goods in/out, break — what D9 and D10 look for) and default properties. A part may be stretched (conveyors, aisles, walls): its models stretch with it
and its ports stay at its ends.

Models: Kenney's CC0 Factory Kit (with the Conveyor Kit), Furniture Kit and Mini Characters, built by `npm run models:build -- --from <unzipped packs>`
(texture embedded, animations dropped, meshopt compression; 25 models, 615 KB). Every file and its source is in `web/public/models/LICENSES.md`.
A customer's administrator adds its own GLB from the library panel (*Add your own model…*): glTF 2.0 binary, everything in the one file, no Draco, ≤ 5 MB.

## Looks and speed

- Lit hall: an environment of soft light panels (made in the scene, nothing downloaded) for reflections, one sun with soft shadows on the floor, ACES filmic
  tone mapping, sRGB output; a polished-concrete floor with saw-cut joints; painted aisle lines, walkways and hatched docks; the grid only in Edit.
- On a laptop: ambient occlusion (N8AO, half resolution) and a glow on the status lights. On a touch tablet or phone, or a weak computer, they are off, and a
  running view (Live, Simulate) that falls below 50 fps turns them off by itself. `localStorage["ff.3d.quality"] = "high" | "low"` forces one.
- Every model is one instanced mesh (plus its shadow), paint is three meshes: the 58-part sample layout draws in about 50 calls in Edit and 70–90 in Live;
  measured on an office laptop (Intel HD 530, 1440 × 900): Live steady at 60 fps, Edit renders only when something changes. `window.__factoryStats` has the
  draw calls of the last frame; `npm run world:fps` logs the frame rate.

## Sample company

`npm run sample:seed` publishes the sample layout (`scripts/sample/sample-company.json`, `layout`): 60 × 40 m hall, 12 machines and stations linked to the
eight work centres, two conveyor lines (one with a curve), four racks, two pallet places, goods-in and goods-out docks, a main aisle, a cross aisle, two dock
lanes, a walkway, a break area, the back wall with a door, and columns. Only the sample customer gets it.

## What is not built

- OpenUSD export (2027).
- The walkable area of D9 and D10 is still the whole floor minus what stands on it; aisles and walkways are sent along (`walkable` in `/layouts/plan`) but not
  yet used to keep people and forklifts in them.
- The old plant world's bottleneck heat and order-flow line are not in Live yet.
- A draft cannot yet be simulated before it is published (the simulation runs on the published layout).
- Forklifts are still a placeholder (no CC0 model in the packs used).
