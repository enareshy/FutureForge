# The living factory (D9)

The factory page (`/factory`, D8) has a **Live** mode: machines show their state with a light, operators walk the aisles to their machines and work at them,
a forklift stores pallets, and anyone sees at a glance what the factory is doing.

## Try it with the sample company

```
npm run sample:seed          # once (see docs/PERSONAS.md)
npm run sample:live          # people, stores, goods-in, break area, work orders  (SAMPLE_PASSWORD=...  SAMPLE_USER=sample.admin)
npm run sample:live -- --simulate   # also plays the machine simulator: STATE events every 8 seconds
```

Open **/factory** and choose **Live** (it opens there when the site has a published layout). People walk the published layout (docs/FACTORY_LAYOUT.md); a site with none yet is drawn from the places on its factory records. In the sample company, **Try an event** offers *Machine down* and *Pallet arrives*, which trigger the two stories (*Machine down* changes a machine record: sign in as the sample administrator or a maintenance person; other roles are told they may not):

* **Machine down**: the machine's ring and light turn red within 2 seconds (measured: under a second); its operator moves on to the next job whose machine is up, or waits when there is none.
* **Pallet arrives**: a pallet (a lot of its own, when the item is lot-tracked) is booked in at goods-in; the forklift drives it to the nearest rack and stores it.

The system setting `living.always_on_tenants` keeps the sample company's people on shift outside shift hours; the sample seed sets it (it is system-only, so no screen does).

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

* **Walking floor**: `@recast-navigation` builds a navigation mesh from the floor, aisles and walkways, with every solid thing (machines, stations, conveyors, racks, walls, doors, columns) as an obstacle; painted areas and docks are floor. It is built once per layout version, in the browser and on the server: publishing a layout builds it and checks that every machine and station has a way on foot to its nearest rack (`server/services/mes-core/walkways.ts`; the editor shows the stations that have none). People are crowd agents, so they avoid each other and obstacles.
* **People**: rigged Quaternius characters (CC0) animated with the Quaternius Universal Animation Library: idle, walk, work at a station, push for carrying; maintenance kneels to fix, an inspector looks with a torch (`animationMap.js` is the one file to change for better clips). They wear coveralls in their role's colour (operator blue, forklift orange, inspector purple, maintenance red) and stand on a ring of that colour. The nearest people (28 on a laptop, 14 on a tablet or phone) are animated characters; anyone beyond 40 m, or past that number, is a simple capsule; only characters on screen are animated. Names show within 28 m, at a fixed readable size, only where they have room on screen.
* **Forklift**: a simple model (body, mast, the pallet it carries).
* **Machines**: a ring and a stack light in the state's colour (green running, amber idle, red down, violet setup, blue waiting for material, grey: no machine record), a label with the job, the queue and the load (from capacity.js), and parts travelling as small boxes along a running conveyor line (a line runs while a running machine stands next to any of its pieces). The Kenney machine models have no separate moving parts, so there is no turning spindle.
* **Click** a machine, a person or a rack: the camera glides to it and the side panel shows its jobs, its stock (racks, pallet places, docks: what is stored at the linked stock location, and what the forklift brought) or the person's name, role and current task, with the one action of your persona (operator: start the next job; planner: open a plan preview; maintenance: report a fault).
* **Show** (overlays): busy and idle machines (the rings coloured by load from capacity.js), late orders (a purple halo), traffic per area over the last hour (a tinted pad under each work centre, with the count), and the route of one order (an arrowed line through its operations, numbered).

## Privacy

Positions exist only in the browser's memory to draw the next frame. The server sends tasks and per-area movement counts; it never receives or stores where a person is or has been. There is no table for it, and `server/tests/living-factory.test.js` checks that reading the living state writes nothing.

## Frame rate

The page measures itself (`window.__fps`, `window.__fpsLog`, shown in the header). `npm run world:fps -- --url <web> --site <id>` opens Live in Chrome on the graphics chip and logs the frame rate, the draw calls and the quality the view settled on (needs `playwright` or `playwright-core`; `--software` measures without a graphics chip). On a development server, `--stress 50x100` (or `/factory?mode=live&stress=50x100`) copies the crowd and the machines up to 50 people and 100 machines.

Target: 50 people and 100 machines at 30 fps on an office laptop. Measured on an Intel HD Graphics 530 laptop at 1366 × 768: the sample (7 people, 12 machines) 60 fps; 50 people and 100 machines 57–60 fps, 74 draw calls (machines are instanced, so more machines cost no more draw calls). A running view that falls below 50 fps drops ambient occlusion and glow by itself.

## Settings

| Key | Meaning | Default |
| --- | --- | --- |
| `living.lookahead_minutes` | how soon a job counts as "next" | 60 |
| `living.issue_window_minutes` | how long after an issue the operator fetches material | 10 |
| `living.pallet_window_minutes` | how long a receipt counts as a waiting pallet | 15 |
| `living.traffic_window_minutes` | window of the per-area traffic count | 60 |
| `living.always_on_tenants` | customers whose people are always on shift (sample only) | `[]` |
