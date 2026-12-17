# Walkthrough script: the sample company in 25 minutes

The same story every time, on the sample company ("Sample Pumps", a small pump maker). Ten scenes, about 25 minutes. Every scene says who signs in, on which device, what to click, what to say, and what to do if it does not work.

The numbers in the timing column are **targets to rehearse against**, not measurements. The first two full rehearsals (see the checklist at the end) are where real timings come from; write them in the table.

## Before anyone arrives (10 minutes, once)

1. Start the stack (database, API, web, the simulator on port 8090).
2. Sign in as `sample.admin` on the laptop, open **Sample company panel** (menu: Advanced planning, or `/sample-panel`).
3. If it says **Changed since the start**, press **Reset to the start**. It takes a few minutes and everyone then signs in again. When it says **At the start**, you are ready.
4. Sign in the other people (below) in separate browser profiles, so you can switch with one click and never type a password in front of the customer.

The password of every sample user is whatever `SAMPLE_PASSWORD` was when the company was built.

| Who | User | Device | Used in scene |
|---|---|---|---|
| Sales person | `sample.sales` | laptop | 1 |
| Sales head | `sample.sales-head` | tablet | 2 |
| Planner | `sample.planner` | laptop | 3, 4 |
| Planning head (owns the plan) | `sample.planning-head` | laptop | 3, 4 |
| Receiving | `sample.receiving` | tablet | 5 |
| Operator | `sample.operator` | tablet | 6 |
| Plant administrator | `sample.admin` | laptop | 7, 8, 9 and the sample panel |
| Managing director | `sample.executive` | phone | 10 |

## The ten scenes

| # | Scene | Who, device | Target |
|---|---|---|---|
| 1 | A customer asks for pumps: the quote | sales, laptop | 3 min |
| 2 | The quote is approved | sales head, tablet | 2 min |
| 3 | Plan preview and commit | planner then planning head, laptop | 3 min |
| 4 | A supplier is late: live alert and the fix | planner, laptop | 3 min |
| 5 | A truck arrives: receiving, with a reject | receiving, tablet | 3 min |
| 6 | The shop floor screen | operator, tablet | 2 min |
| 7 | The layout editor | admin, laptop | 2 min |
| 8 | The living factory | admin, laptop | 2 min |
| 9 | Simulation and what-if | admin, laptop | 3 min |
| 10 | The control tower | managing director, phone then TV | 2 min |
| (AI) | Optional: ask the assistant | admin, laptop | 2 min, not in the 25 |

Total without the optional scene: 25 minutes.

### Scene 1: the quote (sales, laptop, 3 min)

- **Set-up:** in the sample panel press **New customer enquiry** (before the customer arrives, or live: "an enquiry has just arrived"). A draft quote appears.
- **Click:** sign in as `sample.sales`. Home shows **Today's missions** (the quotes mission has one waiting). Open **Quotes**, open the new draft.
- **Say:** "A customer asks for pumps with their choices. The price follows our cost and the target margin. The delivery date is not a guess: it comes from the plan and the capacity we really have." Change the motor option; point at the price, the margin and the promised date moving.
- **Click:** **Send quote**.
- **If it fails:** use the fallback screenshot `scene-1-quote.png`, or create a quote by hand: **New quote**, customer, PX-100, quantity 3.

### Scene 2: approval (sales head, tablet, 2 min)

- **Click:** switch to `sample.sales-head` on the tablet. **Quotes**, open the quote, **Approve**.
- **Say:** "Small quotes anyone in sales can approve; over the limit or under the minimum margin it needs the Sales head. Approving creates the customer order for planning, once."
- **If it fails:** a quote that does not need the Sales head can be approved on the laptop by Sales. If approval is blocked, say so: the rule is the point.

### Scene 3: plan preview and commit (planner, planning head, laptop, 3 min)

- **Click:** `sample.planner`, **Plan previews**, **New preview**. Wait for it to build (seconds). Open it: the scorecard (late orders, stock value, machine load), what changed against the committed plan.
- **Say:** "Nothing is changed until someone decides. Planners try plans; only the planning head commits."
- **Click:** switch to `sample.planning-head`, open the preview, **Commit plan**, give a reason.
- **Why this matters for scene 4:** the plan watcher only guards a **committed** plan.
- **If it fails:** the preview stays in "Preview"; press **Refresh**. If it never builds, check that the planner service is up; reset and try again.

### Scene 4: a late supplier, live alert, fix (planner, laptop, 3 min)

- **Set-up:** keep `sample.planner` open on **Alerts** (or Home). In the panel (another window) press **Supplier confirms late**.
- **Click:** within seconds the bell shows 1. Open the alert: it names the customer orders and the work orders that will now be late, in plain words. Press **See the fix the plan worked out**: a preview already made for you.
- **Say:** "Nobody had to look. The plan watched itself, found the one break, and prepared a fix."
- **If it fails:** the alert needs scene 3's committed plan. Commit one, press the event again. The alert also shows after **Refresh**.

### Scene 5: receiving, with a reject (receiving, tablet, 3 min)

- **Set-up:** in the panel press **Truck arrives with a bad pallet** (a lot is booked in and waits for inspection).
- **Click:** `sample.receiving`, **Dock**: the orders being received. Open the order: ordered, delivered, in transit and invoiced side by side; the lot waits. Press **Reject**, type a reason (at least three letters).
- **Say:** "The lot never reaches stock. The supplier gets a return and a non-conformance. If we accept, everyone who needs the part is told at once."
- **If it fails:** use **Pallet arrives** for the good-pallet story and press **Accept** instead; say the reject path exists.

### Scene 6: the shop floor screen (operator, tablet, 2 min)

- **Click:** `sample.operator`: Home shows their machine and **Next job**. Open **Shop floor**, start the job; show a step and **Not done** (a step that could not be done holds the later steps and tells planning).
- **Say:** "One job, one screen, large buttons; nothing else to find."
- **If it fails:** the operator needs a job booked on their machine. Use `sample.supervisor` and **Production** to show the board instead.

### Scene 7: the layout editor (admin, laptop, 2 min)

- **Click:** `sample.admin`, **Plant** (3D world). Press **Build**: place or move a machine on the floor plan; save the layout.
- **Say:** "The factory is drawn once; planning, the 3D view and the simulation all read the same layout."
- **If it fails:** no WebGL gives the flat plan; say "this is the flat view for older browsers" and carry on.

### Scene 8: the living factory (admin, laptop, 2 min)

- **Set-up (once, before the day):** `npm run sample:live` loads people, stores and goods-in. For a moving factory run it with `--simulate`.
- **Click:** the 3D **Plant**: people walk to their machines, lights show machine state, a forklift moves a pallet. In the panel press **Machine down**: the machine turns red. **Machine back up** to restore.
- **Say:** "This is the real state of the factory, drawn live; no one typed it in."
- **If it fails:** use the screenshot `scene-8-living.png`; the numbers on the control tower tell the same story.

### Scene 9: simulation and what-if (admin, laptop, 3 min)

- **Click:** **Factory simulation**, **Run simulation** (30 days takes a few seconds). Open the results: output per day, the bottleneck. **More**, add one what-if (for example an extra shift on the bottleneck), run it, tick **Compare** on both, then **Watch in 3D** on two.
- **Say:** "Before spending money, try it. The bottleneck is not where people think; the extra shift moves it."
- **If it fails:** the simulator service must be up on port 8090. Without it, show a run you made during the rehearsal (they stay in the list).

### Scene 10: the control tower (managing director, phone, then TV, 2 min)

- **Click:** `sample.executive` on the phone: Home opens the **Control tower**: on-time delivery, late orders, bottleneck, stock value, open alerts, and a red, amber or green light for every department. Tap a late order (caused by scene 4's supplier): the supplier, the order, the new date against the first promised date, and the fix. Show **TV view** on the big screen. **Engineering** shows the badge "Source: FutureForge PDM" (or Teamcenter) and what a released change touches.
- **Say:** "One page for the whole flow, from the quote to the late truck, and every number opens the screen it came from."
- **If it fails:** open `/control-tower` directly; if the page is slow the first time (it can take several seconds cold), press **Refresh**.

### Optional: AI (2 min, outside the 25)

Only if the AI service is running for this customer. **AI dashboard**, ask a question about late orders. Skip it if the service is not up; nothing else depends on it.

## Missions, in passing

On every Home screen **Today's missions** shows the person's three missions (for the buyer, "Approve today's purchase requests"; for receiving, "Clear the dock"). Say it once: "It is the work that is waiting, turned into a short list. Clearing work earns the team points; nothing is ever taken away, and nobody is ranked." The **Team board** shows departments, not people.

## Rehearsal checklist

Rehearse in this order; do not skip a stage.

**A. Laptop browser (do this first)**
- [ ] Reset to the start; the panel says **At the start**.
- [ ] One browser profile per person; every sample user signs in once and stays signed in.
- [ ] Zoom 100 percent, notifications off, the bookmark bar shows the ten scene pages.
- [ ] Run scenes 1 to 10 straight through with a timer. Write each scene's time in the table below.
- [ ] Reset and run it a second time: the second run must be under 25 minutes with **no manual database fix**. Two such runs in a row is the "done" for this step.

**B. Tablet**
- [ ] Sign in as sales head, receiving and operator on the tablet; buttons are large and nothing needs a keyboard apart from the reject reason.
- [ ] Scenes 2, 5 and 6 run on the tablet.

**C. Phone**
- [ ] `sample.executive` on the phone: the tower stacks in one column; a late order opens.

**D. Offline fallback**
- [ ] A screenshot of every scene saved in one folder (`scene-1-quote.png` and so on), taken from a good run.
- [ ] A screenshot of the control tower with the late order, for a room with no network.

**E. The hour before**
- [ ] Reset, then check **At the start**.
- [ ] Simulator up (port 8090), living-factory data loaded (`npm run sample:live`).
- [ ] The first load of the control tower and of the 3D plant done once, so nothing is cold in front of the customer.

### Timings

| Scene | Target | Rehearsal 1 | Rehearsal 2 |
|---|---|---|---|
| 1 Quote | 3 min | | |
| 2 Approval | 2 min | | |
| 3 Preview and commit | 3 min | | |
| 4 Late supplier | 3 min | | |
| 5 Receiving | 3 min | | |
| 6 Shop floor | 2 min | | |
| 7 Layout editor | 2 min | | |
| 8 Living factory | 2 min | | |
| 9 Simulation | 3 min | | |
| 10 Control tower | 2 min | | |
| **Total** | **25 min** | | |

## If something goes wrong in front of a customer

1. Say what it is in one sentence and do not apologise for ten.
2. Use the fallback under the scene.
3. Never edit the database. If the company drifted, finish the show and **Reset to the start** afterwards.
