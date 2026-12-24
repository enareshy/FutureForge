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
| D15 | The ten places' names, helper names and colours default to the 00b list (Echo, Ada, Atlas, Nova, Dex, Sage, Bolt, Iris, Gear, Vela; colours chosen from outside the status colours). | `places.<key>.name`, `.helper_name`, `.helper_color` |
| D15 | Which place a quest belongs to: by its module (server/services/game/places.json); a plan alert by its cause (a late supplier is the Buying gate's, a machine down the Shop floor's, else Planning); My work items without a module place go to the person's own home place. | places.json |
| D15 | AI agent approvals come from the AI service, which the browser reads (as My work does), so the quest log adds them on the client as kind "suggestion"; the server feed has the other six sources. | none |
| D15 | Reward: 1 point (missions.json per_item) for a single quest, the mission bonus (5) for a critical event, and a mission's remaining items plus the bonus for a mission. | missions.json |

## Steps

| Step | Status |
| --- | --- |
| D14 Fix links, names and the receiving route | done |
| D15 The quest log | done |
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

## D15 The quest log: done

What changed:
- Server: `GET /api/quests` (new module `server/services/quests`, TypeScript, in the existing server). One shape per item (key, kind, place, title,
  impact, due_at, severity, reward, progress, actions, source, thread_ref) from six sources read with the person's own permissions: plan alerts, My
  work (tasks and approvals), purchase requests and purchase orders waiting for the person's approval, today's missions, and unread notifications.
  Events (critical plan alerts) first, then by due time, then by reward. A source that fails is reported as "could not load", never as zero.
  `POST /api/quests/snooze` ("Not now"): hidden for that person until the next day; the business record is not touched.
- Data: migration `0034_quest_snooze.sql` (quest_snoozes, with tenant_id); every snooze writes the outbox event `GameQuestSnoozed` (new game event types,
  registered at boot like the other modules').
- Live: the existing SSE stream now also sends a bare `quest.changed` (no record data, at most one a second) when an event of a source module commits;
  the quest log reloads only itself.
- Web: `web/src/quests/QuestLog.tsx` on the ui kit: "Today's quests" with open and done counts, a row per quest (icon tile, events in the alert colour
  with "!", title, sub-line, thin progress bar, reward in gold), a side panel on a laptop and a sheet on a tablet or phone with What happened, What it
  touches, the module's own actions (decisions through the same call and dialog My work uses), Show the details and Not now. `/quests` is the full page;
  the persona home shows the log above the cards (D16 replaces the home).
- The game theme (00b rule 8): `data-theme="game"` with the given tokens, Fredoka and Inter self-hosted under `web/public/fonts` (SIL OFL, listed in
  `web/public/models/LICENSES.md`), the default for persona users; light stays a choice (the theme button switches between them). A visible focus ring
  on every control; the alert colour's text is dark so it keeps 4.5:1 contrast.
- Words: quest, event, move, place, helper, level, points, reward, Not now, Show the details in `ui/words.ts` (GAME_WORDS).
- Settings: `places.<key>.name`, `.helper_name`, `.helper_color` for the ten places.

Tests: server `game-d15-quests.test.js`: 6 passed (merge from each source, never what the person may not read, a failing source gives a marker,
critical alert first, Not now until the next day with an outbox event and the record unchanged, the HTTP route). Web `QuestLog.test.jsx`: 5 passed
(events first, an approval through the same call and dialog as My work, Not now hides and saves, quest.changed reloads, a failed source is named and
AI suggestions appear). Full web suite on the branch: 139 files, 1348 tests passed. Web build passed.
Changed test: the persona shell's theme test now finds the button by its new name ("Switch the look of the screens") and checks the game default.

## Open problems

(none yet)
