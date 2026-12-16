# Plant world (D8)

The plant in 3D, at `/world` ("Plant world" under Manufacturing). It is drawn from the factory the product already keeps (sites, halls, lines, cells, machines) and shows what is happening now.

## What you see

- Every hall, line and cell as a slab; every machine as a low-poly model from the kit, standing on a coloured plate: green running, grey idle, amber setup, red down.
- A badge over each of the 40 machines nearest the middle: state, current job, queue length, load of its work centre.
- **Bottleneck heat** (checkbox): plates and slabs turn green to red by load, from the capacity view (full red at 100%).
- **Order flow** (select an order): an arrowed line through the machines or work centres of its steps, in order.
- **Late orders**: a machine with a late order has a purple halo; the bar says how many orders are late.
- Tap a machine: the side panel shows its state, the next jobs and **one action for your role** — operator: start the next job; maintenance: report a fault (or put it back in service); anyone else: open plan previews.
- Without WebGL (or with "Flat plan") the same colours are drawn as a flat isometric SVG, so the page always works.

State comes from `GET /api/v1/mes-core/world/state` and is reloaded whenever the live stream says `machine.state` (a machine's status changed) or an operation started, finished or was blocked (D5/D7 streams).

## The kit

Nine models in `web/public/kit/*.glb`: lathe, mill, saw, weld, paint, rack, conveyor, assembly, test. `npm run kit:build` regenerates them (`scripts/build-kit.mjs`; 10–23 KB each, one mesh, one material, vertex colours). Each model is loaded the first time a machine uses it. A machine's model is the `model` in its layout, else guessed from its name ("CNC lathe" → lathe, "Band saw" → saw), else a mill.

## The quick builder

Press **Build**. Pick a machine in the kit, then click or tap the floor (or drag it from the kit onto the floor). It snaps to a 1 m grid, links itself to the work centre under it, and can be named, turned in quarters and moved by dragging. Two machines may not share a grid cell, and a machine must stay inside its work centre; the screen says why when it refuses. **Save** creates new machines as resources and updates moved ones (their other metadata is kept). Nothing changes until you save, and **Discard** drops the draft.

- **Floor plan picture…** — a PNG/JPEG/WebP of the hall is shrunk in the browser (to at most 1400 px, JPEG) and kept in `floor_plan_images` (migration 0030, at most 700 KB per hall); it becomes the ground texture.
- **Export layout / Import layout** — the layout as a JSON file (below).

### Layout JSON

```json
{ "version": 1, "unit": "m",
  "nodes":    [{ "code": "C1", "name": "Cell 1", "type": "CELL", "x": 2, "y": 2, "w": 12, "d": 8 }],
  "machines": [{ "code": "CNC-L1", "name": "CNC lathe 1", "model": "lathe", "x": 3, "y": 3, "w": 3, "d": 1.4, "h": 1.8, "r": 90, "node": "C1" }] }
```

Positions are absolute metres. Stored in the factory itself: each machine's `metadata.layout` = `{ x, y, w, d, h, r, model }` in metres from the corner of its work centre (the same store the 2D factory page uses; `r` is 0/90/180/270).

## Performance

Everything of one kind is one instanced mesh: one for all slabs, one per kit model in use, one for the plates, one for the halos, one for the ground — about 15 draw calls for the sample plant, well under 150 for hundreds of machines. The scene only draws when something changes (`frameloop="demand"`), uses a lower pixel ratio and no antialiasing on touch screens, and loads three.js as a separate chunk (`vendor-three`, only fetched on `/world`).

## Trying it with the sample company

1. Sign in as `sample.planner` (or `sample.admin`) and open Plant world.
2. As the sample administrator press **Machine down**: a machine goes red within a second and the plan alert "A machine is not available" appears; **Machine back up** reverses it.
3. Press **Build**, pick *Weld cell*, click an empty spot in a cell, name it, **Save**.

## Not done

- No OpenUSD/glTF export of the layout (JSON only).
- Frame rate on real laptops and tablets was not measured; the budget is 60 fps laptop / 30 fps tablet.
- The picture is the ground of the first hall only; it is not scaled to a drawn scale bar.
