# Planning: variants, change effectivity, outside processing, changeovers and an optimising solver

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (native execution, chosen by the owner). Steps use checkbox syntax.

**Goal:** Close the three open items of the planning pending list, as the owner decided: (1) product variants and change effectivity in the bill of materials (serial and lot ranges are not planned: serials and lots only exist once something is produced); (2) settle the outside-processing double count; (3) an in-process optimising solver for the MES scheduler with sequence-dependent changeover times.

**Decisions (owner, 2026-12-07):** variants + change dates (not serial ranges); in-process search solver, no sidecar; changeover matrix per work centre with setup groups.

## Findings that fix the design
- **Outside processing.** A purchase line with an operation reference is the part that goes out for a work order's operation and comes back to the *next operation of that work order* (docs/PROCUREMENT_PHASE5.md). It never returns to stock and, when the item is the work order's own product, it is already inside the work order's remaining quantity. So it is not supply of the item: coverage stops counting it. (The MES material outlook keeps it: there it is the parts coming back for an operation.)
- **Change effectivity.** `bom_lines.effectivity_json` carries `change_number` and `changes`; a change order has `effective_strategy` (`DATE|IMMEDIATE|SERIAL`), `effective_context_json` and `released_at`. A line tied to a change is in force from the change's effective date (context date, else the release date); a change that is not released or has no date puts the line out of force, with a warning.
- **Variants.** `bom_lines.variant_code` names the variant a line belongs to; empty applies to all. Demand and forecast lines get an optional `variant`; planning keeps variants apart for items whose bill has variant lines.
- **Solver.** The list solver (`mes-core/planner/solvers/list.js`) places operations one at a time; `registerSolver` takes more solvers. Changeover time is added when an operation follows another of a different setup group on the same machine. The optimiser is a time-limited local search around the list solver: it tries each dispatch rule, then improves the best by reordering work orders (rule `SEQUENCE`), scoring lateness and changeover minutes.

## Tasks
### Task 1: Outside processing is not supply
Files: `server/services/advanced-planning/coverage-data.js`; tests `advanced-planning-coverage.test.js`.
- [ ] Test (RED): a purchase order line with an operation reference no longer covers demand (the line is SHORT, the reasons say so); ordinary lines still do. Implement: `loadSupply` drops `OUTSIDE_PROCESSING` entries.

### Task 2: Variants on demand, forecast and orders
Files: `schema.sql` (`ap_demand.variant`, `ap_forecast.variant` and its unique key, `ap_planned_orders.variant`; `SCHEMA_VERSION` 067), `demand.js`, `import.js`, `forecast.js`, `planning.js`, `mrp.js`, `bom.js`, `planned-orders.js`, web demand/forecast/orders pages; tests (extend) demand, import, forecast, planning-engine, mrp-engine, mrp records.
- [ ] Demand and forecast carry `variant` (text up to 40, trimmed, compared case-insensitively; empty = none), on screen, import (header `variant|configuration`) and API; the forecast key includes it.
- [ ] `loadBoms` keeps variant lines (`variant` on the entry; no more skip). The engine explodes a component line only if its variant is empty or equals the order's variant (phantom flattening: both set and different drops the line). Dependent lines inherit the parent order's variant.
- [ ] `plan()` keeps variants apart (own streams, own lot surplus; safety stock once per item) only for items the engine marks variant-sensitive (any variant line in their bill); `variant` is on the order and shown on the orders page. A demand with no variant for a sensitive item uses the generic lines and warns `variant lines of X are not used: the demand names no variant`.

### Task 3: Change effectivity, serial and lot
Files: `bom.js`; tests `advanced-planning-mrp.test.js`.
- [ ] `loadBoms` resolves `change_number`/`changes` to dates from `change_orders` (rules above), intersecting them with the line's date window; unknown or unreleased change: the line is out of force with the warning `change <n> is not in force: line <child> not used`. Serial or lot effectivity on a line: the line is planned and the parent order warns `line <child> has serial or lot effectivity, which planning does not use`.

### Task 4: Changeover times in the MES scheduler
Files: `schema.sql` (`mes_operations.setup_group`, table `mes_changeovers`), `mes-core/operations.js` (field), new `mes-core/changeovers.js`, `router-mes-core.js`, `planner/problem.js`, `planner/solvers/list.js`, web (plan operation form, a Changeovers screen); tests `mes-changeovers.test.js`, solver tests.
- [ ] Data: `mes_operations.setup_group TEXT DEFAULT ''`; `mes_changeovers(tenant_id, node_id (work centre or null for all), from_group, to_group, minutes >= 0, UNIQUE)`; API `GET/PUT/DELETE /planning/changeovers` under `iam.mes-core.planning` (read/update).
- [ ] Problem carries `setupGroup` per operation and `changeovers`; the list solver adds the changeover minutes between an operation and the previous one on the same machine (previous = the latest booking ending at or before the start that belongs to an operation with a group), forward and backward, records `changeoverMinutes` and the reason on the placement, and `kpis.changeoverMinutes`.
- [ ] Limit documented: the changeover from the placed operation to an already booked later one is not re-checked.

### Task 5: The optimising solver
Files: `planner/solvers/optimise.js`, `planner/index.js` (register `optimise`), `planner/profiles.js`/validation, `list.js` (rule `SEQUENCE` with `profile.sequence`), web auto-schedule profile (solver choice, time limit); tests `mes-optimise-solver.test.js`.
- [ ] `optimise(problem, profile)`: baseline = best of the rules (score = total lateness minutes + 60 x late orders + changeover minutes, weights in `profile.weights`); local search by swapping and moving work orders in a sequence, each candidate decoded with the list solver (rule SEQUENCE), seeded random, stopping at `time_limit_seconds` (default 5, at most 30) or 500 evaluations; returns the best proposal with `kpis.optimiser = { rule, evaluations, baseline, score }`. It never returns worse than the baseline.
- [ ] Tests: alternating setup groups end up grouped (changeover minutes fall) when lateness allows; a tight due date wins over changeovers; never worse than the best rule; a small time limit stops it; deterministic for the same problem.

### Task 6: Docs, regression, review, browser check, PR
- [ ] Docs (`ADVANCED_PLANNING.md`, `MES_PLANNING.md`, `PENDING_ITEMS.md`); AP and MES planning suites serially; the whole web suite; one fresh reviewer; one fix pass; dev stack browser check; PR, merge when CI is green.
