# Walkthrough script: the sample company in 25 minutes

The same story every time, on the sample company ("Sample Pumps", a small pump maker). Ten scenes, 25 minutes. Every scene says who signs in, on which device, what to click, what to say, and what to do if it does not work.

The story in one line: **a customer asks for pumps, we promise a date we can keep, a supplier and a pallet try to break it, the plan notices and fixes itself, and the managing director sees all of it on one page.** Scenes 7 to 9 show the same factory in 3D at `/factory`: drawn (Edit), running (Live) and tried before it is changed (Simulate).

The minutes in the timing column are **targets**, not measurements. Two full rehearsals (the checklist at the end) are where the real minutes come from; write them in the table.

## Before anyone arrives (15 minutes, once)

1. Start the stack: database, API, web, and the simulator on port 8090 (`docker compose --profile simulation up -d simulator`; the API needs `SIMULATOR_URL` and `SIMULATOR_TOKEN`). The API also needs `SAMPLE_PASSWORD`, `SAMPLE_ADMIN_USER` and `SAMPLE_ADMIN_PASSWORD`, or the reset button says it is not set up.
2. Sign in as `sample.admin` on the laptop, open **Sample company panel** (menu: Advanced planning, or `/sample-panel`).
3. If it says **Changed since the start**, press **Reset to the start**. It takes a few minutes (the seed, then the living-factory people, stores and released jobs). When it says **At the start**, the company is ready. Everyone signs in again after a reset.
4. Keep the factory moving: in a terminal, `SAMPLE_PASSWORD=… npm run sample:live -- --simulate` (machines post their running, idle and setup states every few seconds; leave it running; Ctrl+C after the show).
5. Warm up the 3D screens once, so nothing loads cold in front of the customer: open `/factory?mode=live` and wait for the people to walk, then `/factory?mode=simulate`.
6. Backup runs for scene 9: in Simulate, run **"As it is"** (30 days) and **"Extra shift"** (More, Add a what-if, Add a shift on the bottleneck). The panel will now say *Simulations: 0 at the start, 2 now*; that is expected and the only difference allowed before the show.
7. Sign in the other people (below) in separate browser profiles, so you switch with one click and never type a password in front of the customer.

The password of every sample user is whatever `SAMPLE_PASSWORD` was when the company was built.

| Who | User | Device | Scenes |
|---|---|---|---|
| Sales person | `sample.sales` | laptop | 1 |
| Sales head | `sample.sales-head` | tablet | 2 |
| Planner | `sample.planner` | laptop | 3, 4 |
| Planning head (owns the plan) | `sample.planning-head` | laptop | 3 |
| Receiving | `sample.receiving` | tablet | 5 |
| Operator | `sample.operator` (Anita Rao on the roster) | tablet | 6 |
| Plant administrator | `sample.admin` | laptop | 7, 8, 9 and the sample panel |
| Managing director | `sample.executive` | phone, then the TV | 10 |

## The ten scenes

| # | Scene | Who, device | Target |
|---|---|---|---|
| 1 | A customer asks for pumps: the quote | sales, laptop | 3 min |
| 2 | The quote is approved | sales head, tablet | 2 min |
| 3 | Plan preview and commit | planner then planning head, laptop | 3 min |
| 4 | A supplier is late: live alert and the fix | planner, laptop | 3 min |
| 5 | A truck arrives: receiving, with a reject | receiving, tablet | 2 min |
| 6 | The shop floor screen | operator, tablet | 2 min |
| 7 | The layout editor (`/factory`, **Edit**) | admin, laptop | 2 min |
| 8 | The living factory (`/factory`, **Live**) | admin, laptop | 3 min |
| 9 | Simulation and what-if compare (`/factory`, **Simulate**) | admin, laptop | 3 min |
| 10 | The control tower | managing director, phone then TV | 2 min |
| (AI) | Optional: ask the assistant | admin, laptop | 2 min, not in the 25 |

Total without the optional scene: 25 minutes.

### Scene 1: the quote (sales, laptop, 3 min)

- **Set-up:** in the sample panel press **New customer enquiry** (before the customer arrives, or live: "an enquiry has just arrived"). A draft quote appears for Sales.
- **Click:** sign in as `sample.sales`. Home shows **Today's missions**: "Move the quotes forward" has one more. Open **Quotes**, open the new draft.
- **Say:** "A customer asks for pumps with their choices. The price follows our cost and the target margin. The delivery date is not a guess: it comes from the plan and the capacity we really have." Change the motor option; point at the price, the margin and the promised date moving.
- **Click:** **Send quote**.
- **If it fails:** the screenshot `scene-1-quote.png`, or make a quote by hand: **New quote**, a customer, PX-300, quantity 3.

### Scene 2: approval (sales head, tablet, 2 min)

- **Click:** `sample.sales-head` on the tablet. **Quotes**, open the quote, **Approve**.
- **Say:** "Small quotes anyone in sales can approve; over the limit or under the minimum margin it needs the Sales head. Approving makes the customer order for planning, once."
- **If it fails:** a quote that does not need the Sales head can be approved on the laptop by Sales. If approval is blocked, say so: the rule is the point.

### Scene 3: plan preview and commit (planner, planning head, laptop, 3 min)

- **Click:** `sample.planner`, **Plan previews**, **New preview**. It builds in seconds. Open it: the scorecard (late orders, stock value, machine load) and what changed against the committed plan.
- **Say:** "Nothing changes until someone decides. Planners try plans; only the planning head commits."
- **Click:** switch to `sample.planning-head`, open the preview, **Commit plan**, give a reason.
- **Why this matters:** the plan watcher only guards a **committed** plan. Scenes 4 and 8 raise their alerts because of this commit.
- **If it fails:** the preview stays in "Preview"; press **Refresh**. If it never builds, the planner service is down: reset and try again.

### Scene 4: a late supplier, live alert, fix (planner, laptop, 3 min)

- **Set-up:** keep `sample.planner` open on **Plan alerts** (or Home). In the panel (another window) press **Supplier confirms late**.
- **Click:** within seconds the alert arrives. Open it: it names the customer orders and the work orders that will now be late, in plain words. Press **See the fix**: a preview the plan has already worked out.
- **Say:** "Nobody had to look. The plan watched itself, found the one break, and prepared a fix." Point at the planner's mission "Resolve the open alerts": the alert is now work on their list.
- **If it fails:** the alert needs scene 3's committed plan. Commit one, press the event again. The alert also shows after **Refresh**.

### Scene 5: receiving, with a reject (receiving, tablet, 2 min)

- **Set-up:** in the panel press **Truck arrives with a bad pallet**: a lot is booked in and held for inspection.
- **Click:** `sample.receiving`: the mission "Decide on the waiting lots" has one. Open **Dock**: the order being received, with ordered, delivered, in transit and invoiced side by side; the lot waits. Press **Reject**, type a reason (at least three letters).
- **Say:** "The lot never reaches stock. The supplier gets a return, quality gets a non-conformance, and the lot is off receiving's list." (Signed in as `sample.quality-inspector`, the mission "Work the open issues" has one more.)
- **If it fails:** use **Pallet arrives** for the good-pallet story and press **Accept**; say the reject path exists.

### Scene 6: the shop floor screen (operator, tablet, 2 min)

- **Click:** `sample.operator` (Anita Rao): Home shows **Next job** and the mission "Finish the next job on time". Open **Shop floor**, open the job; show a step and **Not done** (a step that could not be done holds the later steps and tells planning).
- **Say:** "One job, one screen, large buttons; nothing else to find."
- **If it fails:** the operator's jobs come from the living-factory data that the reset loads. Use `sample.supervisor` and **Production** to show the board instead; after the show, reset.

### Scene 7: the layout editor, `/factory` Edit (admin, laptop, 2 min)

- **Click:** `sample.admin`, menu **Factory** (it opens `/factory` in **Live**). Press the **Edit** tab. The draft opens from the published layout ("Draft · version n · saved", "No clashes").
- **Click:** in the **Library** on the left pick a machine (for example a CNC mill), tap an empty spot on the floor to place it, drag it, press **Turn** (or R). Drag it into another machine: the badge turns to "1 problem" and **Publish** is greyed out. **Undo** (Ctrl+Z). Show **Plan** (straight down) and **3D**. Press **Save**.
- **Say:** "The factory is drawn once, at true size, from a parts library, like a game level. Planning, the live view and the simulation all read this same layout, and nothing that clashes can be published." Do **not** publish: Live keeps showing the factory as it is, and the draft is what scene 9 tries.
- **If it fails:** a browser without WebGL shows the published layout flat from above, read-only: say "this is the plan view for older screens" and carry on. Screenshot `scene-7-edit.png`.

### Scene 8: the living factory, `/factory` Live (admin, laptop, 3 min)

- **Click:** the **Live** tab. People in role colours walk to their machines (blue operators, an orange forklift driver, a purple inspector, a red maintenance technician); lights and rings show each machine's state (the legend counts Running, Idle, Down, Setup); parts ride the running conveyors; racks show their stock. Click a machine: its job, queue and load. **Show**, tick **Late orders**: the order scene 4 made late glows; pick it in **Route of an order** to draw its path through the hall.
- **Click:** **Try an event**, **Machine down**: the busiest machine turns red, the legend shows Down 1, and its operator moves on to the next job whose machine is up. Within seconds the planner gets an alert that the machine's jobs will finish late. **Try an event**, **Machine back up**: it runs again and that alert clears by itself.
- **Say:** "This is the real state of the factory, drawn live; nobody typed it in. When a machine stops, the people, the plan and the planner all know at once."
- **If it fails:** no people walking means the living-factory data is missing: the reset loads it; `npm run sample:live` loads it again. No movement means `--simulate` is not running (step 4 above). Slow laptop: untick **People**. Last resort: `scene-8-live.png` and the short recording `scene-8-live.mp4`.

### Scene 9: simulation and what-if compare, `/factory` Simulate (admin, laptop, 3 min)

- **Click:** the **Simulate** tab. Name the scenario "Moved mill", 30 days, **More**, choose the layout **Your draft** (scene 7's), **Run simulation** (a few seconds). Tick **Compare** on it and on the backup run **"As it is"**: the table marks the better value in each row (units a day, orders on time, late orders, lead time, work in progress, travel per shift, the bottleneck). Tick **Compare** on **"Extra shift"** too. Tick **Watch in 3D** on two runs: they replay side by side on the layout.
- **Say:** "Before you move a machine or pay for a shift, try it on a copy. The same breakdowns happen in every run, so the comparison is fair. The bottleneck is not where people think, and the extra shift moves it." Press **Make this a plan preview** on the better run: "and the planning head decides, as in scene 3."
- **If it fails:** the page says the simulator is not running (port 8090): use the two backup runs made before the show (they stay in the list) and compare those. Screenshot `scene-9-compare.png`.

### Scene 10: the control tower (managing director, phone, then TV, 2 min)

- **Click:** `sample.executive` on the phone: Home opens the **Control tower**: on-time delivery, late orders, bottleneck, stock value, open alerts, and a red, amber or green light for every department. Tap the late order (scene 4's supplier): the supplier, the order, the new date against the first promised date, and the fix. On the big screen open `/control-tower?tv=1`. **Engineering** shows the badge "Source: FutureForge PDM" (or Teamcenter) and what a released change touches.
- **Say:** "One page for the whole flow, from the quote to the late truck, and every number opens the screen it came from."
- **If it fails:** open `/control-tower` directly; if it is slow the first time (it can take several seconds cold), press **Refresh**.

### Optional: AI (2 min, outside the 25)

Only if the AI service is running for this customer. **AI dashboard**, ask about the late orders. Skip it if the service is not up; nothing else depends on it.

## Missions, in passing

Every Home screen shows **Today's missions**: the person's three missions, each one work that is really waiting (the buyer's "Approve today's purchase requests", receiving's "Clear the dock", the operator's "Finish the next job on time", the planner's "Resolve the open alerts"). Say it once, in scene 1 or 4: "It is the work that is waiting, turned into a short list. Clearing work earns the team points; nothing is ever taken away, and nobody is ranked." The **Team board** under it shows departments, not people (a customer can choose otherwise; the shop floor is left out unless it says so).

## What each panel button should do

If a button does not do this, stop and reset before the next showing.

| Button | What you should see | Alert |
|---|---|---|
| New customer enquiry | a draft quote in Sales' list; their quotes mission has one more | none (a quote is not an order) |
| Supplier confirms late | a delivery date moves later | the planner's plan alert, with a fix, naming the supplier order (needs a committed plan) |
| Machine down | the busiest machine is red in Live; the panel lists "Machines out of service: 1" | the planner's plan alert "A machine is not available", naming the late work orders (needs a committed plan) |
| Machine back up | the machine runs again | the machine's alert clears by itself |
| Pallet arrives | a good pallet goes to a rack (the forklift in Live) | none |
| Truck arrives with a bad pallet | a lot held for inspection on the dock; receiving's "Decide on the waiting lots" has one more | after **Reject**: a return to the supplier and a non-conformance for quality; the quality inspector's "Work the open issues" has one more. No plan alert |

## Rehearsal checklist

Rehearse in this order; do not skip a stage. **Done** for this script is two full rehearsals in a row under 25 minutes with no manual database fix.

**A. Laptop browser (first)**
- [ ] Chrome or Edge, current version, hardware acceleration on (`chrome://gpu` says WebGL is hardware accelerated). Laptop on mains power and in its high-performance mode: the 3D view slows down on battery.
- [ ] Screen at 1920 × 1080 (or the projector's size), browser zoom 100 percent, notifications and updates off, the bookmark bar holds the scene pages (`/sample-panel`, Quotes, Plan previews, Plan alerts, `/factory?mode=edit`, `/factory?mode=live`, `/factory?mode=simulate`, `/control-tower`).
- [ ] One browser profile per person; every sample user signs in once and stays signed in.
- [ ] `/factory?mode=live`: the frame rate in the header stays at 30 or more with people walking. If not, untick **People** and note it.
- [ ] Reset to the start; the panel says **At the start**. Do the "Before anyone arrives" list.
- [ ] Run scenes 1 to 10 straight through with a timer. Write each scene's minutes in the table below.
- [ ] Reset and run it again. Both runs under 25 minutes, and nothing was fixed in the database by hand.

**B. Tablet**
- [ ] Sign in as sales head, receiving and operator; the buttons are large and nothing needs a keyboard apart from the reject reason.
- [ ] Scenes 2, 5 and 6 run on the tablet.

**C. Phone**
- [ ] `sample.executive` on the phone: the tower stacks in one column; the late order opens.
- [ ] The TV (or a second screen) shows `/control-tower?tv=1` in large type.

**D. Offline fallback**
- [ ] One screenshot per scene in one folder, from a good run: `scene-1-quote.png` to `scene-10-tower.png` (scene 7 `scene-7-edit.png`, scene 9 `scene-9-compare.png`).
- [ ] `scene-8-live.mp4`: 30 seconds of Live with people walking and a machine going down, for a room with no network or no WebGL.
- [ ] The control tower with the late order, for a room with no network.

**E. The hour before**
- [ ] Reset, then **At the start**.
- [ ] Simulator up (port 8090), `npm run sample:live -- --simulate` running, the backup runs made.
- [ ] The control tower and the 3D factory opened once, so nothing is cold.

### Timings

| Scene | Target | Rehearsal 1 | Rehearsal 2 |
|---|---|---|---|
| 1 Quote | 3 min | | |
| 2 Approval | 2 min | | |
| 3 Preview and commit | 3 min | | |
| 4 Late supplier | 3 min | | |
| 5 Receiving | 2 min | | |
| 6 Shop floor | 2 min | | |
| 7 Layout editor (Edit) | 2 min | | |
| 8 Living factory (Live) | 3 min | | |
| 9 Simulation and compare (Simulate) | 3 min | | |
| 10 Control tower | 2 min | | |
| **Total** | **25 min** | | |
| Database fixed by hand? | no | | |

## If something goes wrong in front of a customer

1. Say what it is in one sentence, and do not apologise for ten.
2. Use the fallback under the scene.
3. Never edit the database. If the company drifted, finish the show and **Reset to the start** afterwards.

## What is tested

`server/tests/walkthrough.test.js` runs scenes 1 to 7 through the API on the company as a reset leaves it (scene 7: the draft Edit opens, seen by the panel, then thrown away). `server/tests/missions.test.js` checks that each panel button raises the alert in the table above, and that the panel's **Reset to the start** (the seeder and the living-factory loader, as their own processes) brings every count back to what the first build gave. Scenes 8 to 10 need a browser with WebGL and the simulator; rehearse them.
