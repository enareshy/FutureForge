"""Make the scenario workbook ready for a manual run, from the latest scripted run.

Usage: python scripts/scenarios/prepare-manual.py <scripts workbook>.xlsx <results workbook>.xlsx scripts/scenarios/results

For every step of S1-S10:
  - the step texts (C sign in as, F what to do, G expected) are taken from the results workbook, where the scripted runs corrected them,
    then the corrections in write-results.py (FIX) are applied, so both workbooks say the same;
  - Known issue today (H) is set from the latest run: cleared where the step passed, else what the run found (amber);
  - Result (I) and Notes (J) are emptied for the tester.
The Read me sheet gets the run date, the address, the test files and the readiness check. The workbook is saved in place: keep a copy.
"""
import importlib.util
import json
import sys
from pathlib import Path

import openpyxl
from openpyxl.styles import PatternFill

BOOK, RESULTS_BOOK, FOLDER = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
spec = importlib.util.spec_from_file_location("write_results", Path(__file__).with_name("write-results.py"))
writer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(writer)
FIX, RUN = writer.FIX, writer.RUN.replace("Scripted run ", "")

SHEETS = {"S1": "S1 New variant", **writer.SHEETS}
AMBER = PatternFill(fill_type="solid", fgColor="FFFCE4D6")
NONE = PatternFill(fill_type=None)


def latest(key):
    # the scripted run, with the browser run's results for the steps it could not pass (write-results.py)
    return writer.merged(key, FOLDER)


def main():
    wb = openpyxl.load_workbook(BOOK)
    corrected = openpyxl.load_workbook(RESULTS_BOOK)
    summary = []
    for key, title in SHEETS.items():
        if title not in wb.sheetnames:
            continue  # add-s11.py adds S11 to the workbook
        ws, src = wb[title], (corrected[title] if title in corrected.sheetnames else wb[title])
        results = latest(key)
        counts = {}
        for row in range(8, ws.max_row + 1):
            step = ws.cell(row, 1).value
            if step is None:
                continue
            step = str(step).strip()
            if str(src.cell(row, 1).value).strip() == step:
                for col in (3, 6, 7):
                    ws.cell(row, col).value = src.cell(row, col).value
            for col, text in FIX.get(key, {}).get(step, {}).items():
                ws[f"{col}{row}"] = text
            r = results.get(step)
            if r:
                counts[r["result"]] = counts.get(r["result"], 0) + 1
                issue = ws.cell(row, 8)
                if r["result"] == "Pass":
                    issue.value, issue.fill = None, NONE
                else:
                    issue.value, issue.fill = f"{r['result']} in the {r['run']}: {r['note']}", AMBER
                if str(ws.cell(7, 12).value or "").strip() == "Last run":
                    ws.cell(row, 12).value = r["result"]
            ws.cell(row, 9).value = None
            ws.cell(row, 10).value = None
        summary.append(f"{key} {counts}")

    me = wb["Read me"]
    me["A2"] = f"Version 2, {RUN}. One sheet per scenario. Each sheet is complete on its own: follow it top to bottom, write Pass, Fail, Blocked or Skipped in the Result column and anything you saw in Notes."
    me["B4"] = "http://192.168.29.59:5174 from another computer on the same network, or http://127.0.0.1:5174 on the demo computer (branch fix/test-round-1, game-first UI and the two views)."
    me["B8"] = f"Amber cells: what did not pass in the scripted or browser run of {RUN} (the simulator, the AI service and checks only a browser can do). Do the step anyway and record what you see; if a step is blocked by an earlier failure, write Blocked."
    extra = [
        ("Before testing", "Reset the sample company (step 'Before any scenario'), then run: node scripts/scenarios/ready.mjs. It signs everyone in and checks the data each scenario starts from; every line must say OK."),
        ("Test files", "C:\\Users\\NARESH\\Documents\\Claude\\Projects\\FutureForge-test-files: TST-NK3-demand.csv (S2 steps 2-3), TST-NK3 seal change.pdf and TST-NK3 work instruction.pdf (S5), TST-NK3 vendor certificate.pdf (S7). For another suffix rename the files and the names inside the CSV."),
        ("Departments", "Sample Pumps Ltd > Main plant > Production and Service workshop. Everyone works in Production except sample.maintenance (Service workshop). The quality inspector works for Production only: the Service workshop's gasket lot WS-GASKET-1 is S4 step 20's."),
        ("Open decisions", "Steps that fail on a product decision, not a bug: S9 24 (items are not in Import & export), S9 31 (an administrator for one tenant only cannot open Getting started; at Global scope IAM Administrator includes platform administrator, so a customer's administrator can manage every tenant), S10 16 (no screen books an operator onto a job), S10 18 (no phone bottom bar since the single shell), S10 32 (the Control room is for administrators now). The AI steps (S8 12-17) need the AI service, which is not on the demo."),
        ("Order", "Run S1 first: its steps 24-25 commit the plan S2, S3, S6 and S10 use. S9 step 9 changes the new user's password and S9 step 14 adds TST-NK3 organizations; reset before a second run."),
    ]
    labels = [label for label, _ in extra]
    have = [r for r in range(1, me.max_row + 1) if me.cell(r, 1).value in labels]
    row = have[0] if have else me.max_row + 2  # a second preparation writes the same rows again
    for label, text in extra:
        me.cell(row, 1).value, me.cell(row, 2).value = label, text
        row += 1
    wb.save(BOOK)
    print("prepared:", "; ".join(summary))


if __name__ == "__main__":
    main()
