# simulator

SimPy discrete-event simulation of a factory behind a small HTTP API. See `docs/FACTORY_SIMULATION.md`.

- `POST /runs` -> 202 `{id}`; `GET /runs/{id}` progress/result; `DELETE /runs/{id}` cancel; `POST /simulate` synchronous; `GET /healthz`.
- Bearer token from `SIMULATOR_TOKEN` or `SIMULATOR_TOKEN_FILE`. `SIMULATOR_MAX_CONCURRENT`, `PORT` (default 8080).
- A snapshot the engine cannot run (machine without a work centre, no walking path) answers 422 with plain-word `messages`.
- Tests: `pip install -r requirements-dev.txt && ruff check . && python -m pytest`.
