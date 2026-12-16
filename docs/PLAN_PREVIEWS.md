# Plan previews and commit (D4)

A planning run is a **preview** of the plan. Anyone who may see planning sees the previews and their scorecards; only the **planning head** (a person in a
persona flagged `plan_owner`) turns one preview into the plan.

## What was added

| Piece | Where |
|---|---|
| Tables `plan_previews`, `plan_commits` | `server/migrations/0026_plan_previews.sql` |
| Preview, scorecard, compare, commit, inputs | `server/services/advanced-planning/previews.ts` |
| Textbook formulas (pure functions) | `server/services/advanced-planning/science.ts` |
| Routes under `/api/advanced-planning` | `router-advanced-planning.js` (`/plan-previews`, `/plan-inputs`) |
| Permission resources | `iam.advanced-planning.previews`, `iam.advanced-planning.commit` |
| Event | `PlanCommitted` (payload `event: "plan.committed"`) |
| Persona | `planning_head` (plan owner); `planner` no longer is |
| Screens | `web/src/planning/PlanPreviews.tsx`, `PlanInputs.tsx` (menu: Plan previews, Planning inputs) |
| Settings (Super Admin / customer config) | `planning.service_level_percent`, `ordering_cost`, `holding_cost_percent`, `abc_a_percent`, `abc_b_percent`, `demand_window_days` |

## How it behaves

* **A preview** is a normal planning run (`createPlanRun`) plus a scorecard: orders on time or late (an order is late when it has to start before the run's
  date), late days in total, time used per work centre (released work orders plus the preview's route minutes, against the shifts), stock value and the value of
  new orders at standard cost (`sales_item_costs`), and how many requisitions and work orders committing would create.
* **Previews do not disturb each other.** A planning run cancels the proposals of the run before it; the other previews' proposals are put back, so two previews
  can sit side by side and be compared (`GET /plan-previews/compare?ids=a,b`).
* **Commit** (`POST /plan-previews/:id/commit {reason}`): the person must belong to a persona with `plan_owner` (403 otherwise, whatever else they may do). The
  preview is claimed with one conditional update (Preview → Committed), the previously committed preview and the other open previews become Superseded
  (their proposals are cancelled), a `plan_commits` row, an audit entry and a `PlanCommitted` event are written, then each planned order is firmed and released
  through `release.js` (work orders, requisitions). Pressing twice, or twice at once, creates nothing twice: the second press answers `already_committed: true`
  and only finishes orders a first press left unreleased. An order that cannot be released (a make order without a route, Procurement not licensed) stays firm and
  is named in `skipped`; it never blocks the others.
* **Inputs** (`GET /plan-inputs`, `PUT /plan-inputs/items/:item`, `PUT /plan-inputs/work-centres/:node`): lead time, lot size and safety stock are the item's
  planning parameters; "shifts running" switches on the first n of the shifts defined for a work centre in the factory calendar. Saving returns at once with the
  new preview (`build_state: running`); the plan is worked out in the background, one build at a time per customer. Changing shifts needs the right to change
  the factory calendar, which the planning head has and the planner does not.
* **Suggested values** (shown beside the typed value, applied only when tapped, never saved by themselves):
  * order quantity = economic order quantity, √(2·D·S / H), D = yearly demand, S = `planning.ordering_cost`, H = standard cost × `planning.holding_cost_percent`;
  * safety stock = z · σ · √L (σ of weekly demand, L lead time in weeks, z from `planning.service_level_percent`);
  * reorder point = demand over the lead time + safety stock;
  * ABC class by yearly usage value (A up to `abc_a_percent`, B up to `abc_b_percent`).

  Demand is learned from customer orders within `planning.demand_window_days` either side of today.

## Try it with the sample company

1. Sign in as `sample.planner`; open **Plan previews**; press **New preview** twice (change an input between to get a different one) and tick **Compare** on two.
2. Open **Planning inputs**, tap a suggested safety stock, **Save**: a new preview appears with its scorecard.
3. Sign in as `sample.planning-head` (password as the sample seed prints), open **Plan previews**, **Commit plan**, give a reason.
   The requisitions appear under Buying and the work orders under Production. The planner sees "Only the planning head can commit".

## Known limits

* Suggestions learn from customer orders directly on an item; a purchased component's demand through the bill of materials is not yet derived.
* Utilisation counts a make order's route minutes in the period it has to start; the capacity view's own demand estimate is switched off so nothing is counted twice.
