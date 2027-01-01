# Scenario runs

Scripts that drive the eleven business scenarios in the scenario workbook
(`FutureForge-scenario-test-scripts.xlsx`) through the API, signed in as the
sample company's people, the way the screens do. Each step is recorded as
Pass, Fail, Blocked (something outside the step stops it) or Not run (only a
browser can check it).

They change data, so run them only against a demo or throwaway database with
the sample company loaded, never a real one.

## Run

1. Start the API on a demo database (default `http://127.0.0.1:3002`; set
   `SCENARIO_API` for another address).
2. `scripts/scenarios/run.sh` resets the sample company and runs S1 to S11 in
   order; `scripts/scenarios/run.sh s4 s7` runs only those. Later scenarios use
   what earlier ones made, so after a reset run them in order from S1.
3. Results go to `scripts/scenarios/results/` (not committed):
   `results-S<n>.json` per scenario and `out-s<n>.txt` with each step's line.

## Ready for a manual run

After a reset, `node scripts/scenarios/ready.mjs` signs every sample person in and checks the data each
scenario starts from (it changes nothing). Every line must say OK.

`python scripts/scenarios/prepare-manual.py <scripts workbook> <results workbook> scripts/scenarios/results`
puts the corrected step texts into the workbook testers follow, sets Known issue from the latest scripted run
(cleared where the step passed) and empties Result and Notes. It saves over the workbook: keep a copy.

## Write results into the workbook

```
python scripts/scenarios/write-results.py <copy of the workbook>.xlsx scripts/scenarios/results
```

The workbook scripts need `openpyxl` (`pip install openpyxl`). Run them with plain `python`: `python -I` leaves out the
user site-packages, where `pip install --user` puts `openpyxl`.

It fills Result (column I), Notes (column J), Last run (L) and Known issue (H) for S1 to S11 (the browser run, `browser-results.json`, where the scripted run could not pass a step), and replaces the
step texts (columns C, F, G) that the 29 Dec 2026 run showed were wrong for the
product; those corrections are the `FIX` table at the top of the script.
Write into a copy: the script saves over the file it is given.

S11 (a project from enquiry to margin) came after the workbook was written.
`python scripts/scenarios/add-s11.py <scripts workbook>` adds its sheet and its
line on the Read me sheet; running it again replaces them. It saves in place.

S1 step 6a (the Sales head rejects, the quote goes back to sales, who change it and send it again) came later too:
`python scripts/scenarios/add-s1-step.py <scripts workbook> <results workbook>` puts the row between 6 and 7 in both (steps 7 on keep
their numbers) and counts S1's steps again on the Read me sheet; running it again only rewrites the row. It saves in place.

## Files

| File | What it is |
|---|---|
| `lib.mjs` | Sign-in, API calls, and the step recorder |
| `s1.mjs` … `s11.mjs` | One scenario each, step numbers as in the workbook |
| `run.sh` | Reset the sample company, then run scenarios |
| `write-results.py` | Put a run's results into the workbook (needs `openpyxl`) |
| `ready.mjs` | Check a reset sample company is ready for a manual run |
| `prepare-manual.py` | Make the workbook ready for testers from the latest run |
| `add-s11.py` | Add the S11 project sheet to a workbook written before it |
| `add-s1-step.py` | Add S1 step 6a (a rejected quote goes back to whoever made it) to workbooks written before it |
| `browser-results.json` | The browser run: the steps a script cannot check (screens, phone, keyboard); the workbook scripts use them where the scripted run did not pass a step |
