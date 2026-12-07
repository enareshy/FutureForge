# planner-solver

Constraint-programming sequencing (OR-tools CP-SAT) for the MES scheduler, run beside the platform. It is optional: nothing starts it by default and the platform works the
same without it. See `docs/PLANNER_SOLVER.md` for what it does, how to switch it on and how it fails safe.

- `POST /solve` (bearer token) takes the reduced problem and returns the order of work orders; `GET /healthz`.
- `PLANNER_SOLVER_TOKEN` or `PLANNER_SOLVER_TOKEN_FILE` is required; `PLANNER_SOLVER_PORT` (8080) and `PLANNER_SOLVER_MAX_CONCURRENT` (2) are optional.
- Tests: `pip install -r requirements-dev.txt && python -m pytest`; lint: `ruff check .`
