# The living factory (D9)

The plant world (D8) opens in **Live mode**: machines show their state with a light, operators walk the aisles to their machines and work at them,
a forklift stores pallets, and anyone sees at a glance what the factory is doing.

## Try it with the sample company

```
npm run sample:seed          # once (see docs/PERSONAS.md)
npm run sample:live          # people, stores, goods-in, break area, work orders  (SAMPLE_PASSWORD=...  SAMPLE_USER=sample.admin)
npm run sample:live -- --simulate   # also plays the machine simulator: STATE events every 8 seconds
```

Open **/world**. Live mode is on by default where the browser can draw 3D. In the header, the sample buttons *Machine down* and *Pallet arrives* trigger the two stories:

* **Machine down**: the machine's light turns red within 2 seconds; its operator walks on to the next job whose machine is up.
* **Pallet arrives**: a pallet appears at goods-in, the forklift driver takes it to the nearest rack.

The system setting `living.always_on_tenants` (platform administrators) keeps the sample company's people on shift outside shift hours.

## Where the behaviour comes from

Nothing is random. `GET /api/mes-core/world/living` (`server/services/mes-core/living.ts`) gives, for everyone on shift, **one task**, worked out in this order:

1. an operation of theirs is running → **work** at its machine
2. material was just issued for their next job → **fetch** it from the rack, then go to the machine
3. a job is due within `living.lookahead_minutes` and its machine is not down → go there and **be ready**
4. their first job's machine is down → the next job whose machine is up
5. nothing assigned: a forklift driver hauls a waiting pallet (receipts of the last `living.pallet_window_minutes`), anyone else idles; with nothing at all, the break area

Sources: bookings and executions (`mes_resource_bookings`, `mes_operation_executions`), material issues, stock receipts, and the shift calendar.
People are the `OPERATOR` resources of the plant; `metadata.role` is `operator`, `forklift`, `inspector` or `maintenance`.
Places come from the layout: a fixture's `metadata.layout.zone` is `storage`, `goods_in` or `break`.

Live updates use the D5 stream (`machine.state`, `stock.moved`, `operation.*`), with a 15 second refresh as a safety net.

## What is on the screen

* **Walking floor**: `@recast-navigation` builds a navigation mesh from the floor with machines, racks and fixtures as obstacles, once per layout version (kept in memory; a new published layout builds a new one). People are crowd agents.
* **People**: low-poly figures, one instanced mesh per body part (a handful of draw calls for everyone), role colours (operator blue, forklift orange, inspector purple, maintenance red), name labels only when the camera is within 28 m (at most 24), a single box beyond 40 m.
* **Clips**: idle, walk, carry, work. `web/src/world/living/animationMap.js` is the one file that maps them; see `LICENSES.md` about the Quaternius characters.
* **Machines**: a light (running green, idle grey, setup amber, down red, waiting for material blue), a turning spindle on lathes and mills, parts travelling along a running conveyor, and the D8 badge (job, queue, load %).
* **Click** a machine, a person or a rack for the side panel. A person shows name, role and current task only, with the one action of your persona (operator: start the next job; planner: open a plan preview; maintenance: report a fault).
* **Overlays**: bottleneck heat (from capacity), order flow arrows, late halos, and **traffic per area over the last hour**.

## Privacy

Positions exist only in the browser's memory to draw the next frame. The server sends tasks and per-area movement counts; it never receives or stores where a person is or has been. There is no table for it, and `server/tests/living-factory.test.js` checks that reading the living state writes nothing.

## Frame rate

The page measures itself (`window.__fps`, `window.__fpsLog`, shown in the header). `npm run world:fps` opens the world in a headless browser and logs it (needs `playwright`).
Target: 50 people and 100 machines at 30 fps on an office laptop. The figures measured so far are in the pull request; real laptop numbers are still to be taken.

## Settings

| Key | Meaning | Default |
| --- | --- | --- |
| `living.lookahead_minutes` | how soon a job counts as "next" | 60 |
| `living.issue_window_minutes` | how long after an issue the operator fetches material | 10 |
| `living.pallet_window_minutes` | how long a receipt counts as a waiting pallet | 15 |
| `living.traffic_window_minutes` | window of the per-area traffic count | 60 |
| `living.always_on_tenants` | customers whose people are always on shift (sample only) | `[]` |
