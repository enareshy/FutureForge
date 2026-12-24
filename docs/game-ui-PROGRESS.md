# Game-first UI, D14 to D23: progress

Branch: `feat/game-ui-d14-d23`, created from `origin/main` at 7d13355 (D13). Instructions: `docs/UNATTENDED-D14-to-D23.md`.
Built in a separate worktree (`../FutureForge-game`) so the open UI restyle pull request (#192, branch `feat/ui-restyle`) is not touched.

If the session restarts: read this file, then carry on from the first step not marked done.

## How the work is tested

- After each step: the tests the step names, plus every existing test file the step's changes touch (web: vitest; server: node --test against the
  local test PostgreSQL `futureforge-test-pg` on 127.0.0.1:55432, database `helix_test_game`), and a production build of the web app.
- Default decision: the full server suite (376 files; CI runs it as 12 shards, the slowest about 39 minutes) is too long to run ten times on this
  laptop, so it runs once over the finished branch at the end, and the full web suite runs at the end of each step where time allows. The results
  are recorded under each step and in the final summary.

## Default decisions (each one a tenant setting, listed as it is built)

| Step | Decision | Setting |
| --- | --- | --- |
| D14 | A persona whose home is not "home" lands on its home_path after sign-in (once, only from the front page). | homes.json + the persona's home_key |

## Steps

| Step | Status |
| --- | --- |
| D14 Fix links, names and the receiving route | done |
| D15 The quest log | not started |
| D16 The factory as home, with ten places | not started |
| D17 Helpers | not started |
| D18 Event quests | not started |
| D19 The order road | not started |
| D20 Dock challenge, job missions, quick decisions | not started |
| D21 Levels, rewards, team scores | not started |
| D22 Control room, one menu, older screens | not started |
| D23 First five AI helper suggestions | not started |

## D14 Fix links, names and the receiving route: done

What changed:
- Cards open what they promise, with the number the screen lists: "Late deliveries" opens `/procurement/orders?filter=late` and counts the orders that
  list shows (it counted delivery lines before); "Open purchase orders" opens `?filter=open`; "Purchase requests open" opens
  `/procurement/requisitions?filter=open` (a new "Open" tab with the same statuses the card counts); "Deliveries due this week" opens the Dock's
  `?due=week` list and counts it; "Parts waiting for inspection" opens the Dock's `?show=inspect` list (every pending lot) and counts it.
- One receiving screen: the receiving home is `/procurement/dock`; the Dock has a "Show the details" section linking to the full receiving page's
  returns, receipts outside the limits, all lots to inspect, and plans and limits (`/procurement/receiving?tab=...`, the page keeps its address).
- One alert number: the home summary, the Alerts card, the floating badge and the phone bar all show open plan alerts plus unread notifications, and all
  open `/planning/alerts`, which now lists both (plan alerts, then unread notifications with "Mark as read").
- "My missions" opens `/my-work` and counts what My work lists as open (`/workflows` keeps working).
- The full menu shows the customer's brand (name, logo) instead of "Helix IAM", falling back to "FutureForge".
- The sample company panel left the Advanced planning menu; it is in the administration section only in the sample company (the server's own
  test-events check). Its route stays.
- Phone: the alert count is a badge on the bottom bar's Alerts entry and the floating button is not shown; laptop and tablet keep the floating button.
- A persona whose home is not "home" lands on its home_path after sign-in (once, only from the front page).

Tests: server `game-d14-links.test.js` (6) and `personas-shell.test.js` (7): 13 passed; `missions.test.js` and `walkthrough.test.js` (the cards
feed the missions): 17 passed. Web: App shell, PersonaShell, live alerts, Dock and the three procurement pages: 66 passed. Web build passed.
Changed tests: the procurement page tests now render inside a router (the pages read `?filter=` and `?tab=`); the App shell test's persona now has
the workspace home (a persona with another home now lands on it, which has its own new test).

## Open problems

(none yet)
