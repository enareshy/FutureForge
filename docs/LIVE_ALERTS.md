# Live updates and plan alerts (D5)

When something the committed plan depends on changes, the people affected get a pop-up within seconds, with a fix already prepared.

## How it flows

1. A change writes its domain event to `event_outbox` as always. A database trigger (`plan_live_notify`, migration 0027) sends a `NOTIFY ff_live` with the event id, tenant and type.
2. `services/advanced-planning/live.ts` listens (`LISTEN ff_live`, reconnects by itself) and serves `GET /api/live` (server-sent events). Each person gets only their own customer's events, and only those addressed to one of their personas (`persona_ids` in the payload). Events carry no data the person may not read.
3. `alerts.ts` (the plan watcher) reacts to the events named in the setting `planning.watched_events` (purchase order dates, rejected receipts, machine status, demand, stock adjustments, item parameters). After a short delay (`planning.watch_delay_ms`, so a burst makes one check) it re-checks the committed plan with the MRP engine and the scheduler. It does not hold new planning logic.
4. What the plan now fails at is compared with what it failed at when it was committed. Each new break makes ONE alert (`plan_alerts`): severity, a title in plain words, the customer orders and work orders concerned, the personas concerned, and `fix_preview_id`, a plan preview (source `alert`) worked out with the change, ready for the plan owner to commit.
5. When the plan no longer breaks (the delivery is back on time, the fix is committed) the alert clears and `alert.cleared` is sent.

What counts as a break: items the MRP finds short, deliveries that now arrive after the day the plan needs them, and released work orders the scheduler finds late.

## On the screen

- A toast at the top of every screen (large buttons for touch): **See the fix** opens the fix preview, **Later** hides it.
- The bell shows how many alerts are open; the **Plan alerts** page lists them. Only people who may read plan previews see the bell. The plan owner commits from the preview.
- In code: `useLive(topic, handler)` in `web/src/live/useLive.ts` (one shared connection).

## Test events (sample company only)

`POST /api/advanced-planning/test-events/supplier-late` ("Supplier confirms late" in the alert centre) moves one purchase order delivery later through the normal acknowledgement, so the real path runs. It needs the administrator permission and works only for customers named in the system setting `planning.test_event_tenants` (the sample seed names `sample-pumps`). It picks the delivery the plan actually depends on, and `days` (default `planning.test_delay_days`) can be negative to put it back.

## Settings

`planning.watched_events`, `planning.watch_delay_ms`, `planning.test_event_tenants` (system only), `planning.test_delay_days`.

## Tests

`server/tests/plan-alerts.test.js` (one alert naming the customer orders and work orders; only the personas concerned; no other customer's events; alerts clear), `web/src/live/live.test.jsx`.
