# Scenario runs

Scripts that drive the ten business scenarios in the scenario workbook
(`FutureForge-scenario-test-scripts.xlsx`) through the API, signed in as the
sample company's people, the way the screens do. Each step is recorded as
Pass, Fail, Blocked (something outside the step stops it) or Not run (only a
browser can check it).

They change data, so run them only against a demo or throwaway database with
the sample company loaded, never a real one.

## Run

1. Start the API on a demo database (default `http://127.0.0.1:3002`; set
   `SCENARIO_API` for another address).
2. `scripts/scenarios/run.sh` resets the sample company and runs S1 to S10 in
   order; `scripts/scenarios/run.sh s4 s7` runs only those. Later scenarios use
   what earlier ones made, so after a reset run them in order from S1.
3. Results go to `scripts/scenarios/results/` (not committed):
   `results-S<n>.json` per scenario and `out-s<n>.txt` with each step's line.

## Write results into the workbook

```
python -I scripts/scenarios/write-results.py <copy of the workbook>.xlsx scripts/scenarios/results
```

It fills Result (column I) and Notes (column J) for S2 to S10, and replaces the
step texts (columns C, F, G) that the 29 Dec 2026 run showed were wrong for the
product; those corrections are the `FIX` table at the top of the script.
Write into a copy: the script saves over the file it is given.

## Files

| File | What it is |
|---|---|
| `lib.mjs` | Sign-in, API calls, and the step recorder |
| `s1.mjs` … `s10.mjs` | One scenario each, step numbers as in the workbook |
| `run.sh` | Reset the sample company, then run scenarios |
| `write-results.py` | Put a run's results into the workbook (needs `openpyxl`) |
