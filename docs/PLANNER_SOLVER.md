# The planner solver (constraint-programming scheduling beside the platform)

An optional service that finds better schedules than the in-process optimiser by solving the sequencing problem with Google OR-tools CP-SAT. Nothing starts it by default; without it the platform works as before and a profile that asks for it falls back to the optimiser.

## What it does
The MES scheduler (docs/MES_PLANNING.md) places operations with a rule-based solver; the in-process optimiser improves that by local search. The constraint solver is a third choice (profile option `solver: "cpsat"`): the platform sends a **reduced problem** (the operations to place with their durations, eligible machines, precedence, release times, due dates and setup groups, what is already booked on each machine, and the changeover matrix) and gets back the **order of work orders**. The platform then places that order with its own exact scheduler, so calendars, bookings, needs, locked operations and the department rules are all still enforced exactly, and keeps the better of that schedule and the optimiser's (scored by lateness, late orders and changeover time). The run reports `kpis.cpsat` (`used`, scores, the solver's status, objective and bound, seconds) and, when it was not used, why.

The model is a simplification on purpose: durations are stretched by the work centre's calendar, an operation uses its first machine need, and changeovers are modelled per machine with a circuit when a machine has up to 60 candidate operations (more: no-overlap only). It is meant to find a good *order*; the exact placement is the platform's.

## Failing safe
Not configured, unreachable, slow (timeout = the time limit + 20 s, or `PLANNER_SOLVER_TIMEOUT_MS`), an error status, an invalid answer, no sequence, or more than 3,000 operations: the run is not lost; the optimiser's schedule is returned with the reason in `kpis.cpsat.reason`. The service refuses requests without the bearer token, limits bodies to 25 MB and allows two solves at once (`PLANNER_SOLVER_MAX_CONCURRENT`).

## Switching it on
- **Docker Compose:** put `PLANNER_SOLVER_TOKEN=<random>` and `PLANNER_SOLVER_URL=http://planner-solver:8080` in `deploy/compose/.env`, start with the `planning-solver` profile (`docker compose --profile planning-solver up -d --build`). The API and worker read both values. Choose "Constraint solver" as the solver in a scheduling profile (Planning settings), with its time limit.
- **Kubernetes:** add `components: [../../components/planner-solver]` to an overlay, create the Secret `planner-solver-token` (key `token`) in the namespace, build and push `futureforge/planner-solver`. The component adds the Deployment, Service, a NetworkPolicy that lets only the API and worker in, and the two environment variables on the API and worker.
- **Air-gapped / on-premises:** the image has no outside dependency at run time; build it where the internet is available and carry it in like the others.

## What it sees
The reduced problem names work order numbers, operation ids, setup groups, machine ids and minutes: no item descriptions, customers, prices or people. It runs inside the installation's network and the token is the only credential.

## Tests
`ai-platform/services/planner-solver`: pytest (the model: grouping against changeovers, lateness first, parallel machines, precedence, booked time, no-machine operations, the work centre's own matrix; the server: token, bad input, health). Node: `server/tests/mes-cpsat-solver.test.js` with a stub service (success, not better, 500/401/invalid/infeasible/timeout/unreachable, kept operations). CI runs the Python job, the image build, Trivy and SBOM, and pip-audit.
