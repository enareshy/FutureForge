# Missions and the sample-company panel (D12, D13)

## Missions

A light game layer. Every persona has **three daily missions**, each one a piece of work that is really waiting (a count the home screen already shows), with a verb that says what clearing it means: the buyer's "Approve today's purchase requests", receiving's "Clear the dock", the operator's "Finish the next job on time", the planner's "Resolve the open alerts". Nothing is assigned or planned for them: the mission is the work.

- **Where:** *Today's missions* on the Home screen of a persona; the screen also holds the *Team board*. One call: `GET /api/personas/missions`.
- **Data, not code:** `server/services/missions/missions.json` lists the three missions of every standard persona (the source count, the title, the screen it opens). A new persona or a different mission is a line there.
- **Points:** 1 for every item cleared (the count went down between two looks) and 5 more when a mission is cleared to zero. Points only ever grow: more work arriving takes nothing away, and nothing is a penalty.
- **Who earns:** work a department shares (the buying list) counts once for the department; work that is a person's own (their tasks, their jobs) counts for that person. Both add up on the department's line.
- **Board:** departments, today and this week. **People are not ranked by default.** `missions.individual_board` can be `office` (people outside the shop floor) or `all`; the default is `off`.
- **Settings** (customer level): `missions.enabled`, `missions.team_board`, `missions.individual_board`.
- **Storage:** `mission_days` (migration 0032): one row per mission, per scope, per day. It records only how much was cleared; it is derived from the real work.

How a count becomes progress: each look at a mission compares the count with the last one. A drop is work cleared (points); a rise is new work (no points, no loss). Points are earned when somebody looks (the person opening their Home, or the board being opened), so the board looks at every department's shared missions itself.

## The sample-company panel

For presenting the product the same way every time (`docs/WALKTHROUGH_SCRIPT.md`). **Only the sample customer** (the customers named in `planning.test_event_tenants`) **and only its administrator.**

- **Where it stands:** compares what the company holds with what the seed gave it ("At the start", or the list of what changed). The seed records its numbers as `sample.baseline.<code>` in `platform_settings`.
- **Scripted events** (each through the module's own interface, so the same events, alerts and live messages come as from real work): *New customer enquiry* (a draft quote), *Supplier confirms late* (needs a committed plan to raise the alert), *Machine down* and *back up*, *Pallet arrives*, *Truck arrives with a bad pallet* (a lot held on the dock, to be rejected).
- **What each event should raise:** the table "What each panel button should do" in `docs/WALKTHROUGH_SCRIPT.md`; the panel says the same under each button. With a committed plan, *Supplier confirms late* and *Machine down* each raise a plan alert for the planner, and *Machine back up* clears the machine's alert. A rejected bad pallet makes the return to the supplier and a non-conformance for quality (the standard Receiving persona may make both since D13, through the extra role "Receiving: returns and non-conformances"; see docs/RELEASE_NOTES.md), not a plan alert: the planning run does not yet tell a held lot from a rejected one. *New customer enquiry* and *Pallet arrives* raise none.
- **Reset to the start:** the seeder's own `--reset` runs as its own process, then the living-factory loader (people, stores, released jobs) through this server's interface, then the start is recorded again. People sign in again. Both steps run against the database and schema this server uses (not whatever the shell names), and the loader links the roster operator Anita Rao to `sample.operator`, so the shop-floor scene needs no fix by hand. The loader's work orders are made for the company's open customer orders (reference and due date), so their alerts name a customer order such as DM-000001. Every routing step of the sample needs the machine of its work centre (D13), so *Machine down* really makes jobs late and the plan watcher says so. The counts include the factory layouts (D8), so a draft saved in the Edit scene shows as a difference until the reset. The server needs `SAMPLE_PASSWORD` and `SAMPLE_ADMIN_PASSWORD` (and `SAMPLE_ADMIN_USER` if it is not `admin`) in its environment; without them the reset says so and does nothing.

Routes (under `/api/v1/advanced-planning`): `GET /sample-panel`, `POST /sample-panel/reset`, `POST /test-events/{new-enquiry,bad-pallet,supplier-late,machine-down,machine-up,pallet-arrives}`.

## What is not built

- Missions are counted from looks, not from a background job: work cleared while nobody looks is not credited.
- No badges, streaks or history screen; the board shows today and the last seven days.
- A reset needs the seeder's files on the server (a development or demonstration installation, not a production image).
