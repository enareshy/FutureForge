# Factory simulation (D10)

Test a layout or a plan before building or committing it. The server takes a snapshot of the factory (or a copy of it with what-if changes applied), sends it to the **simulator** service (Python, SimPy), and gets back an event log and KPIs. The web page plays the log in the 3D scene.

## Run it (dev)

1. Start the simulator: `docker compose --profile simulation up -d simulator`, or locally `cd ai-platform/services/simulator && PORT=8090 SIMULATOR_TOKEN=dev python -m simulator.server`.
2. Give the API `SIMULATOR_URL` (for example `http://localhost:8090`) and `SIMULATOR_TOKEN` (same value). Without them the page says the simulator is off (503).
3. Open **/factory** and choose **Simulate** (feature `advanced_planning`). Type a name and days, press **Run simulation**. **More** holds the layout (published or your draft), what-ifs and the seed.
4. With the sample company: `npm run sample:seed`, then `npm run sample:live -- --base <api>` for people and released work, and commit a plan preview so its orders are simulated too.

## What it simulates

Machines (set-up, run, breakdowns, scrap, output buffer that blocks when full), operators (skills, shifts, breaks, walking), forklifts hauling pallets to and from racks, conveyor links (capacity), racks with capacity, work orders by batch, material arrivals from open purchase-order schedules of items on open material requests. Same seed, same snapshot: same log. A what-if shares the baseline's seed, so differences come from the change.

## Which layout

The published D8 layout by default; under **More** the planner can pick their own draft instead, to try a moved or added machine before publishing it. A machine drawn on the layout without a machine record works like the others of its work centre (default breakdowns and scrap). A draft with a machine or workstation not linked to a work centre is refused in plain words, and the page says why before the run. Conveyors joined port to port on the layout become conveyor links: the free ends are matched to the nearest machine within 2.5 m, and a ride takes as long as the conveyor is (its metres over its speed).

## Orders

Released and in-progress work orders start at once. Orders of the latest committed plan (D4) that the floor has not got yet — still planned, or turned into work orders that are still drafts — start on their planned start date; those starting after the simulated days are left out.

## Travel

The server builds the D9 navmesh with Recast in Node and computes the walking/forklift distance between every pair of stations (machines, racks, docks). Moving a machine changes these distances. No path, or a machine without a work centre, refuses the run with a plain message (HTTP 422, status `Refused`).

## KPIs (each has a one-line explanation in the result)

Throughput per day, WIP, lead time per order, on-time percent and late orders, utilisation per machine and operator, queue length and waiting per station, blocked and starved time, walking distance per shift, bottleneck. The bottleneck also says whether it really holds the plant back (busy at least 60% of its time, or a queue of one job or more on average); when it does not, the page says the orders set the pace. All are computed only from the event log, so the log and the numbers cannot disagree.

## What-ifs

move machine/rack, add machine, add shift, add operator, batch size, do an order first, delay a supplier. Compare shows the baseline and up to three what-ifs, best value marked; two can be played side by side, with the D9 animated people (a ring at their feet shows what they do) and a badge per station with its state, job, queue and how busy it has been. A draft from the 3D builder ("Try in simulation") is passed as move/add changes.

## Plan preview hand-off

"Make this a plan preview" creates a D4 preview. Only **add shift** maps to a plan (shifts running +1); the other changes are listed as not part of the plan. Only the plan owner commits. Publishing a layout stays a D8 step.

## Safety

The simulator never reads or writes the database. The only write is the `plan_simulations` row (migration 0031). Settings (`simulation.*`): max days, default MTBF/MTTR, default scrap, history days, walk and forklift speed.

## Limits

30 days of the sample factory runs in about 1 s on a laptop. Replay frame rate was measured only on an Intel HD 530 laptop.
