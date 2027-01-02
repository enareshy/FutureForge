"""Write the scripted S1-S11 results (and the browser run's, browser-results.json) into the results workbook and correct the step texts the runs showed were wrong.

Usage: python write-results.py <workbook> <results folder>
Result goes in column I and Last run (L), the note in column J (prefixed with the run); corrected texts replace columns C (sign in as), F (what to do) and G (expected).
A step the scripted run could not pass takes the browser run's result when there is one.
"""
import json
import sys
from pathlib import Path

import openpyxl

BOOK, FOLDER = Path(sys.argv[1]), Path(sys.argv[2])
SHEETS = {
    "S1": "S1 New variant", "S2": "S2 Repeat order", "S3": "S3 Late supplier", "S4": "S4 Quality", "S5": "S5 Engineering change", "S6": "S6 Breakdown",
    "S7": "S7 Supplier to pay", "S8": "S8 Management review", "S9": "S9 Platform set-up", "S10": "S10 Factory view day", "S11": "S11 Project to margin",
}
RUN = "Scripted run 31 Dec 2026"
BROWSER = json.loads(Path(__file__).with_name("browser-results.json").read_text(encoding="utf-8"))


def merged(key, folder):
    """The latest scripted results of a scenario, with the browser run's for the steps the scripted run did not pass: {step: {result, note, run}}."""
    src = Path(folder) / f"results-{key}.json"
    out = {str(r["step"]): {**r, "run": RUN} for r in json.loads(src.read_text(encoding="utf-8"))} if src.exists() else {}
    for r in BROWSER["steps"].get(key, []):
        step = str(r["step"])
        if out.get(step, {}).get("result") != "Pass":
            out[step] = {**r, "run": BROWSER["run"]}
    return out


# step -> {column letter: new text}. Only what the run showed was wrong in the step itself (not product bugs, which were fixed).
FIX = {
    # S1 is prepared for manual runs only (prepare-manual.py); its scripted results were written separately
    "S1": {
        "1": {"F": "Press New quote. Customer: TST-NK3 Water Utility. The first line starts empty: choose Model PX-300, quantity 3. Choose Motor 11 kW, Seal Mechanical, Casing Stainless. Press Save.",
              "G": "Quote number Q-000xx in Draft. Until a product is chosen the line says 'Choose a product to see its price and delivery date'. Price each, margin and total in USD fill in; a delivery date fills in and 'What sets this date' names what drives it."},
        "3": {"F": "Press Add a line (it starts empty), choose PX-100, quantity 1, and open its Motor list. Then press Remove line on that line.",
              "G": "11 kW is not in PX-100's Motor list (rule: 11 kW only on PX-300). Remove line is a clear button; removing the line brings the total back."},
        "5": {"F": "On the same quote, open the PX-300 line's details and type a Price each about 5% below the suggested price, so the margin falls below the minimum of 22%. Press Save. Then clear Price each again and Save.",
              "G": "With the lower price the quote shows 'Needs the Sales head' with the minimum-margin reason, and sales sees no Approve button. After clearing the price the suggested price is back."},
        "6": {"G": "'The quote is sent.' Status Sent; lines can no longer be changed. Sales (who made the quote) sees no Approve button: another person approves it, unless self-approval is switched on in the sales settings (it is off)."},
        "7": {"F": "Open the quote. Tick 'Open a project from this quote', then press Approve. Press it again quickly (double click).",
              "G": "The quote opens with its prices at once (no endless Loading). 'Approved. The project and its customer orders are created.' One customer order DM-0000xx is made, a project is linked to the quote, and the Approve button disappears."},
        "8": {"G": "The customer order carries the quote's own notes (empty if the quote had none), not text the system wrote."},
        "9": {"F": "New requirement: title 'TST-NK3 PX-300 with stainless casing, mechanical seal, 11 kW, wall bracket', priority High, source Customer, Project = the project from step 7. Save. New rule 'Flow at least 50 m3/h'. Press Check all requirements."},
        "15": {"F": "New BOM: BOM number MBOM-TST-NK3-BRK-01, Type Manufacturing (not Engineering: plans use a manufacturing bill), for TST-NK3-BRK-01. Add line PLATE-MS x 1, Add line BOLT-M12 x 4. Press Check.",
               "G": "The BOM is listed under Manufacturing. The check passes (or lists what to fix); Total quantities shows 1 plate and 4 bolts."},
        "18": {"F": "New plan 'TST-NK3 bracket': Item it makes TST-NK3-BRK-01; 'Manufacturing bill (BOM)' picks MBOM-TST-NK3-BRK-01 by itself (choose it if not). Add an operation SAW (setup 10, run 2 min per unit) with 2 steps for the operator; Add an operation MC (setup 20, run 4) with a dimension to measure 'Hole spacing 120 mm, 119.8 to 120.2'. Release."},
        "19": {"F": "Allocations tab > Allocate a requirement: Requirement = the one from step 9, Relationship = Allocated to, Target type = Item, Target = PX-300; Allocate. Do the same for TST-NK3-BRK-01. Then the Impact & synchronization tab: What changed = Item, Which one = PX-300, press Analyze impact. Back on Allocations, press Check on a line.",
               "G": "Both allocations are listed as Active; the impact lists the step 9 requirement as touched by PX-300."},
        "21": {"F": "Search TST-NK3-BRK-01 (a new item shows with default values, marked as not set yet). Set Lead time 2 days, Lot size 1, Safety stock 0. Save.",
               "G": "The bracket is found by the search; after Save its values are kept and a new preview starts building."},
        "24": {"F": "Press New preview and read its scorecard. Press New preview a second time. Tick Compare on both previews, then press Compare the two side by side.",
               "G": "Each preview is built in seconds: on time, late, late days, new requisitions, new work orders, stock value, load per work centre; the comparison shows the two side by side with the differences."},
        "26": {"F": "Rules for: Purchase orders. Rule name 'TST-NK3 orders over 10,000', Amount from 10000, Approver roles persona.purchasing_approver (a role code, not a user). Press Add rule. Then Purchase order value to try: 12000, press Show who would approve. (Requisitions already have a rule in the sample company.)",
               "G": "The rule is listed for purchase orders; the result names persona.purchasing_approver and the rule used."},
    },
    "S2": {
        "18": {"F": "New requisition, From a shortage: pick a shortage from the Buying list (a shortage of a part made in house asks for the work order it is for).",
               "G": "Lines are filled from the shortage (item, quantity, need-by)."},
        "20": {"G": "A proposal for BOLT-M12 appears when what is available (on hand plus open requisitions and orders) is below 350; open requisitions count as available, so an earlier one can cover it."},
    },
    "S4": {
        "1": {"G": "Two lots wait at the dock for a decision (the Service workshop's gasket lot WS-GASKET-1 waits there from the start: it is for step 20)."},
        "20": {"F": "Look for the Service workshop's gasket lot WS-GASKET-1 (its own order for spare gaskets) and try to decide it. The inspector works for Production only.",
               "G": "It is not on the inspector's list, and deciding it is refused (not found); receiving does see it."},
        "8": {"C": "sample.quality-manager (plan); sample.admin (limits)",
              "F": "As the quality manager add the plan for PLATE-MS: sample 5 per lot. As sample.admin save the customer-wide limits: over-delivery 5%."},
        "11": {"F": "Start the shaft job first (supervisor: release and schedule it). Tick each step. For D1 bearing seat type 25.01 on part 1."},
        "14": {"F": "After pressing End on the operation, raise a non-conformance: 'TST-NK3 scratch on shaft'."},
        "18": {"C": "sample.quality-inspector, sample.supervisor and sample.quality-manager",
               "F": "The inspector resolves the issue (disposition Return to vendor); the supervisor, owner of the action, starts and implements it; the quality manager tries to close the issue, verifies and closes the action, then closes the issue.",
               "G": "The issue cannot close while its action is open; after the action closes it can. Whoever implements an action cannot verify it, and whoever resolves an issue cannot close it."},
        "21": {"F": "Look up the accepted-with-deviation lot; Trace forward and back. Split 5 off the lot into the location it is in. (A serial number is only for a serial-tracked part: PLATE-MS is by lot.)"},
    },
    "S5": {
        "1": {"F": "New baseline 'TST-NK3 BL before seal change' for item PX-200; Create baseline; Release. Press Check everything."},
        "2": {"F": "New change request 'TST-NK3 change seal on PX-200', priority High, reason 'packed gland leaks'. Create request. Find affected assemblies for SEAL-PACK (the parts themselves go on the change order, step 4)."},
        "3": {"C": "sample.product-engineer (submit); sample.quality-manager (change board)",
              "F": "Submit the request. The change board (the quality manager) starts screening and approves it: whoever asked for a change cannot decide it."},
        "4": {"F": "New change order for the request; Takes effect: by date, on the 1st of next month. Create order. Add affected items PX-200 (new revision) and SEAL-PACK (obsolete)."},
        "8": {"F": "New class 'TST-NK3 bearings' in a classification (make 'Parts' first if there is none) with characteristic bore (mm), allowed values D25 = 25 mm and D40 = 40 mm (value codes start with a letter). Set it Active."},
        "9": {"F": "Assign BRG-6205 to the class with bore D25 (25 mm); Validate."},
        "11": {"F": "Create test case 'TST-NK3 pressure test PX-200' with 2 steps; link the requirement; send for review; approve."},
        "15": {"F": "In folder TST-NK3 upload 'TST-NK3 seal change.pdf'. Check out; upload the file again as its new version (keep it checked out for step 16)."},
        "16": {"F": "While the engineer has it checked out, try to change it. Then the engineer checks it in."},
        "18": {"F": "Share the file with sample.operator (view details and content). Then sign in as sample.sales and try to open it."},
    },
    "S6": {
        "2": {"F": "Machine down for the paint booth PAINT-1 (the one machine of its centre, so its work cannot move elsewhere)."},
        "6": {"F": "Log a request For: a machine in the factory, Machine PAINT-1, 'TST-NK3 booth fan failed', priority 2.",
              "G": "A service request with a number, status Open, for PAINT-1 Paint booth."},
        "7": {"F": "Plan; Start service; record the work done (a repair: 'fan bearing replaced'); Complete.",
              "G": "Status moves through each step (completing needs the work recorded); the history is kept."},
        "15": {"C": "sample.maintenance",
               "G": "The use cases are added and an assessment runs. Predictions are about engineering records: products, changes, operations and MBOM revisions."},
        "16": {"C": "sample.maintenance",
               "F": "Run a prediction on the S5 change (engineering change risk); explain it."},
    },
    "S7": {
        "7": {"G": "The invitation shows in the mail log or, with no mail set up, the invite says why and gives the link to pass on; the lists load."},
        "5": {"C": "sample.purchasing-approver (qualify); sample.buyer (approved items)",
              "F": "The purchasing approver qualifies the vendor. The buyer sets BRG-6308 to Approved for it."},
        "6": {"C": "sample.purchasing-approver and sample.buyer",
              "F": "The approver disqualifies the vendor; the buyer tries to make an order to it; the approver puts it back to Candidate and qualifies it again (Reinstate); the buyer orders."},
        "8": {"F": "New sourcing event 'TST-NK3 bearings RFP' with a scope of work; set the date bids are due; Add vendor SealTec and TST-NK3 Bearings; Issue RFP."},
        "11": {"F": "New contract with Steelco for BAR-EN8, price breaks at 100 and 500; Save contract; Send; Confirm executed with the ERP reference."},
        "19": {"F": "Receive 40 of the SealTec order (after it is sent) and let quality accept the lot. Look at Received, not invoiced."},
        "20": {"F": "Enter invoice INV-TST-NK3-002 for half of the received line at the order price; Match; Hand off to finance."},
        "21": {"F": "Enter invoice INV-TST-NK3-003 for the other half with price +10%; Match; Put on hold; Add comment 'TST-NK3 price dispute'; Hand off to finance.",
               "G": "The difference shows under Match differences. Hand-off is not refused: finance receives it with the warnings 'On hold' and 'The three-way match found differences'."},
        "9": {"F": "Record bid for each vendor (e.g. 180 and 165 per piece); Close bidding; give each bid its technical review (acceptable) and commercial review; Recommend the lower total with the reason."},
    },
    "S8": {
        "3": {"F": "Create report 'TST-NK3 open orders by vendor' (entity Purchase order, Open = yes, grouped by Vendor); Run; CSV."},
        "4": {"F": "Create dashboard; Create KPI 'late PO lines' (entity Purchase order delivery line, Late = yes, count); Evaluate."},
        "5": {"F": "Create schedule for the report made in step 3: weekly, Monday 08:00."},
    },
    "S9": {
        "9": {"C": "sample.admin (policy); the new user (change)",
              "F": "Read the policy. As the new user, open Your account (click your name in the menu) and change the password to 'abc', then to a valid one.",
              "G": "'abc' is refused with the policy's words; after the valid change the new password works and the old one does not."},
        "14": {"F": "New node 'TST-NK3 plant' under the company (Sample Pumps Ltd); Create child: 'TST-NK3 department' (a department is the lowest level and has no children); Deactivate the plant; Activate."},
        # the browser run of 31 Dec 2026
        "15": {"F": "Scope Organization, organization 'Main plant (plant)' (the sample has no site); set manufacturing_quality.readiness_pass_threshold to 85; Save; check Production (department) still shows 80; then Use inherited and Save.",
               "G": "85 applies at Main plant only; after Use inherited the value from above (80) applies again."},
        "16": {"E": "Configuration > Custom properties (/properties)",
               "F": "Kind of record Part / item; Add a property: label 'TST-NK3 colour', code tst_nk3_colour, type list, options red, blue."},
        "17": {"F": "Open item TST-NK3-BRK-01, tab Properties: set TST-NK3 colour = blue; Save properties. Look for 'green' in the choices.",
               "G": "The field shows on the item's Properties tab; blue is saved; green is not offered (and is refused if sent)."},
        "20": {"F": "Create template: code tst_nk3_approval, name 'TST-NK3 approval' (the sample has no template to copy); Open designer (Start, Review, End); Validate; Save draft.",
               "G": "Valid; the template is listed as a Draft."},
        "21": {"F": "Open each; on Numbering service > Generate, preview object type REQUIREMENT twice (items are numbered by hand, there is no item scheme).",
               "G": "Each loads; both previews show the same next number (nothing is used)."},
        "30": {"F": "New tenant 'TST-NK3 Co' (code tst-nk3-co); Create tenant; Enter; on its page Save overrides (e.g. controltower.amber_days 2); then Users > New user 'tst.nk3.admin' in TST-NK3 Co and give it IAM Administrator. If TST-NK3 Co is there from an earlier run, Enter it (a tenant cannot be deleted)."},
    },
    "S10": {
        "16": {"C": "sample.supervisor, then sample.operator",
               "E": "Production > Assign jobs (/assign-jobs), then Home: My machine and Next job",
               "F": "As the supervisor, Assign jobs: pick Anita Rao for a job not started (after S1 her first jobs are done). As the operator, read My machine and Next job; open it.",
               "G": "The job is on the operator's list: My machine names the machine, Next job the job, with large buttons and its steps."},
        "12": {"E": "Home in the Factory view: Today's missions",
               "F": "Press the 'Chase late deliveries' mission: open the late order, tab Vendor & receiving, enter a new confirmed date, Record acknowledgement; back to Home."},
        "17": {"E": "Phone (390 px): the menu at the top",
               "F": "On the phone the menu is at the top of the page (there is no bottom bar since one shell serves both views); press Classic view in it.",
               "G": "Classic is offered and usable on the phone."},
        "19": {"F": "Open the Control room; find a page by its name with Go to... (Ctrl K): 'vendors'.",
               "G": "Set-up pages grouped; Go to opens Vendors."},
        "22": {"F": "Receive a crate at the dock (count, lot, put away); open Me. Then, as sample.purchasing-approver, approve a purchase request and open Me.",
               "G": "The dock's reward shows under Last rewards as a team reward; the approver's own points and level grow with the decision; nobody else sees a person's level."},
    },
}


def main():
    wb = openpyxl.load_workbook(BOOK)
    for key, title in SHEETS.items():
        if title not in wb.sheetnames:
            continue  # a workbook made before the scenario was added
        ws = wb[title]
        results = merged(key, FOLDER)
        for row in range(8, ws.max_row + 1):
            step = ws.cell(row, 1).value
            if step is None:
                continue
            step = str(step).strip()
            for col, text in FIX.get(key, {}).get(step, {}).items():
                ws[f"{col}{row}"] = text
            r = results.get(step)
            if not r:
                continue
            ws.cell(row, 9).value = r["result"]
            ws.cell(row, 10).value = f"{r['run']}: {r['note']}"
            # Known issue today (H) says what is still open, from this run: nothing where the step passed
            ws.cell(row, 8).value = None if r["result"] == "Pass" else f"{r['result']} in the {r['run']}: {r['note']}"
            if str(ws.cell(7, 12).value or "").strip() == "Last run":
                ws.cell(row, 12).value = r["result"]
    wb.save(BOOK)
    print("written", ", ".join(SHEETS))


if __name__ == "__main__":
    main()
