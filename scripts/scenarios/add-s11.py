"""Add scenario S11 (a contract from enquiry to margin) to the scenario workbook, laid out like the other scenario sheets.

Usage: python scripts/scenarios/add-s11.py <scripts workbook>.xlsx
The sheet is made from S2's layout (header rows and column widths), its steps written below; the Read me summary gets an S11 row and the
total moves down one. Running it again replaces the S11 sheet. The workbook is saved in place: keep a copy.
"""
import sys
from copy import copy
from pathlib import Path

import openpyxl

BOOK = Path(sys.argv[1])
TITLE = "S11 Project to margin"
P = "Sales office (Factory) / Sales > Projects (Classic), /projects"
STEPS = [
    ("Open the project", "sample.sales", "Both", P, "New project: name 'TST-NK3 Lakeside pumps', customer 'TST-NK3 Lakeside Utilities', contract number TST-NK3-LK-1, due in 60 days. Open project.", "A project PRJ-… with status Enquiry; it is in the list."),
    ("Quote in the project", "sample.sales", "Classic", "Sales office / Sales > Quotes, /quotes/new?project=…", "On the project page press Records > Add quote. The project and its customer are filled in. Add PX-300 x 2 (11 kW, mechanical seal, stainless). Save, then Send quote.", "The quote is for the project's customer; the project moves to Quoted."),
    ("Win it", "sample.sales-head", "Classic", "/quotes/…", "Approve the quote.", "Its customer orders are the project's; the project moves to Won."),
    ("Its requirement", "sample.product-engineer", "Classic", "Engineering lab / Requirements, /requirements?project=…", "New requirement 'TST-NK3 Lakeside: 40 m head at 30 l/s' in the project.", "The requirement shows the project; it is on the project's Records."),
    ("Copy a product for it", "sample.product-engineer", "Classic", "Engineering lab / PDM, /pdm", "Open SHF-100; Copy for a project: the TST-NK3 project; Copy it. On the project page look at the products.", "SHF-100-PRJ-… is made with its plan; SHF-100 itself is unchanged. The project also uses PX-300 (owned by the Northern Water Board contract) unchanged."),
    ("Make it", "sample.planner then sample.planning-head", "Classic", "Planning tower / Planning > Planned orders", "Run planning; release the planned make order for the project's PX-300 orders.", "The work order is the project's; the project moves to In production."),
    ("Buy for it", "sample.planning-head", "Classic", "Planning > Planned orders", "Release a planned buy order for one of the project's parts.", "One requisition (purchases are shared); the project's planned share is kept with it."),
    ("Another cost", "sample.finance", "Classic", P + " > Expenses", "Add expense: Freight, 'TST-NK3 delivery to Lakeside', 420, supplier Haulers.", "It is listed and counts in Other direct costs."),
    ("Cost and margin", "sample.planner", "Both", P + " > Cost and margin", "Read the tiles and the Cost and margin tab; Download CSV.", "Contract value, cost so far and planned, margin; the CSV has a line per cost."),
    ("The graph", "sample.admin", "Both", P + " > Graph", "Look at the graph; click the work order.", "Columns Project, Requirements, Quotes and orders, Products, Production, Costs; shared records are dashed; a click opens the record."),
    ("Progress and alerts", "sample.planner", "Both", P + " > Progress, Alerts", "Read the Progress and Alerts tabs.", "Work orders done, in progress and late; open alerts on the project's orders."),
    ("Report on projects", "sample.planning-head", "Classic", "Planning tower / Analytics > Reporting", "New report on Project: columns number, status, contract value, cost so far, margin planned. Run.", "The TST-NK3 project is a row with its value and cost."),
    ("Find it", "sample.sales", "Both", "Search", "Search for TST-NK3-LK-1.", "The project is found by its contract number."),
    ("Close it", "sample.sales-head", "Both", P, "Close project with reason 'TST-NK3 delivered and paid'. Then as sample.sales try a new quote in it.", "Closed; a new quote in a closed project is refused."),
]


def main():
    wb = openpyxl.load_workbook(BOOK)
    if TITLE in wb.sheetnames:
        del wb[TITLE]
    src = wb["S2 Repeat order"]
    ws = wb.create_sheet(TITLE, index=wb.sheetnames.index("S10 Factory view day") + 1)
    for col, dim in src.column_dimensions.items():
        ws.column_dimensions[col].width = dim.width
    for r in range(1, 8):
        for c in range(1, src.max_column + 1):
            a, b = src.cell(r, c), ws.cell(r, c)
            b.value = a.value
            if a.has_style:
                b.font, b.fill, b.border, b.alignment = copy(a.font), copy(a.fill), copy(a.border), copy(a.alignment)
    ws["A1"] = "S11  A contract from enquiry to margin: one project from the first quote to its cost and margin"
    ws["B2"] = "Riverside-style contract for TST-NK3 Lakeside Utilities: sales opens the project and quotes in it, wins it; engineering adds its requirement and copies a product for it; planning makes its work and shares purchases; finance records a cost; the project page shows cost, margin, the graph and progress; reporting and search find it; the sales head closes it."
    ws["B3"] = "Reset the sample company first. The sample has three projects already (Northern Water Board, Hillside Farms, Valley Irrigation enquiry)."
    ws["B4"] = "Open project (1) > Quote and win (2-3) > Requirement and product copy (4-5) > Make and buy (6-7) > Expense (8) > Cost, graph, progress (9-11) > Report and search (12-13) > Close (14)"
    ws["B5"] = "Sales, Sales head, Engineering, Planning, Finance, Admin"
    sample = [src.cell(8, c) for c in range(1, src.max_column + 1)]
    for i, (stage, who, view, screen, do, expect) in enumerate(STEPS, start=1):
        row = 7 + i
        for c, value in enumerate([i, stage, who, view, screen, do, expect, None, None, None, None, None], start=1):
            cell = ws.cell(row, c)
            cell.value = value
            if c <= len(sample) and sample[c - 1].has_style:
                s = sample[c - 1]
                cell.font, cell.border, cell.alignment = copy(s.font), copy(s.border), copy(s.alignment)
    me = wb["Read me"]
    me["A25"], me["B25"], me["C25"] = TITLE, "A contract from enquiry to margin", len(STEPS)
    for col, word in zip("DEFGH", ["Pass", "Fail", "Blocked", "Skipped", "Not run"]):
        me[f"{col}25"] = f"=COUNTIF('{TITLE}'!I8:I{7 + len(STEPS)},\"{word}\")"
    me["I25"] = "sample.sales, sample.sales-head, sample.product-engineer, sample.planner, sample.planning-head, sample.finance, sample.admin"
    me["A26"], me["B26"] = None, "Total"
    for col in "CDEFGH":
        me[f"{col}26"] = f"=SUM({col}15:{col}25)"
    wb.save(BOOK)
    print(f"added {TITLE}: {len(STEPS)} steps")


if __name__ == "__main__":
    main()
