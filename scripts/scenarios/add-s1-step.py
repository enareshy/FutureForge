"""Add step 6a (a rejected quote goes back to whoever made it) to S1, between 6 (Send quote) and 7 (Approve), in one or more scenario workbooks.

Usage: python scripts/scenarios/add-s1-step.py <scripts workbook>.xlsx [<results workbook>.xlsx]
Steps 7 onwards keep their numbers, so earlier results and notes still match. The row is styled like step 6's; the Result list, its colours
and the filter grow by one row, and the Read me summary counts S1's steps again. Running it again only rewrites the row. Each workbook is saved in place: keep a copy.
"""
import re
import sys
from copy import copy
from pathlib import Path

import openpyxl
from openpyxl.formatting.formatting import ConditionalFormattingList
from openpyxl.utils import get_column_letter

TITLE = "S1 New variant"
STEP = "6a"
ROW = [
    STEP,
    "Quote",
    "sample.sales-head, then sample.sales",
    "Both",
    "Sales office / Sales > Quotes, open the quote; then the inbox (bell)",
    "As sample.sales-head open the quote, press Reject and give the reason 'Raise the price a little'; look at the Sales menu, the Rejected tab in Quotes and the Sales office. Open the quote and press Send a reminder with the note 'The customer called again'; press it again. "
    "Then as sample.sales open Quotes > Sent back to me, then open the inbox message 'Quote Q-000xx for TST-NK3 Water Utility was sent back to you' and open the quote from it. "
    "In the Factory view look at the Sales office; in the Classic view open My work. Then change Notes to 'Price checked', write 'Customer confirmed the price' in 'Note for sample.sales-head (optional)' and press Send quote. As sample.sales-head look at the inbox and open the quote.",
    "For sample.sales-head the Sales menu, the Rejected tab and the Sales office card show '1 quote sent back, waiting for changes', the row saying '· with sample.sales'. The reminder goes ('Reminder sent to sample.sales.'; the quote says 'Reminded 1 time'); a second one is not offered until the time shown. "
    "The quote is Rejected and goes back to sample.sales: the Sales menu shows 1 beside Sales and Quotes, the Sent back to me tab shows 1 and lists it, its row saying 'Rejected by sample.sales-head: Raise the price a little'; "
    "the inbox messages (sent back, then the reminder with the note) open the quote; the Sales office needs a look and its card says '1 quote sent back to you'; My work lists 'Change and send again: quote Q-000xx'. The quote shows "
    "'sample.sales-head sent this quote back: Raise the price a little' and can be changed again; Approve is still not offered to sales. "
    "After Send quote it is Sent again ('The quote is sent again to sample.sales-head.'); the quote and its row say 'sample.sales sent this again: “Customer confirmed the price”. It was sent back for: Raise the price a little.'; sample.sales-head has 'Quote Q-000xx for TST-NK3 Water Utility is back with changes' with the note, read once they approve in step 7; the message on the quote is gone and neither the menu, the tab nor the Sales office shows a number (for sample.sales-head too); it has left My work and the message is marked read.",
]


def add(book: Path):
    wb = openpyxl.load_workbook(book)
    ws = wb[TITLE]
    rows = {str(ws.cell(r, 1).value).strip(): r for r in range(8, ws.max_row + 1) if ws.cell(r, 1).value is not None}
    if STEP in rows:
        row = rows[STEP]
    else:
        after = rows["6"]
        row = after + 1
        last = ws.max_row
        heights = {r: ws.row_dimensions[r].height for r in range(row, last + 1)}
        ws.insert_rows(row)
        for r, h in heights.items():
            ws.row_dimensions[r + 1].height = h
        for c in range(1, ws.max_column + 1):
            a, b = ws.cell(after, c), ws.cell(row, c)
            if a.has_style:
                b.font, b.fill, b.border, b.alignment, b.number_format = copy(a.font), copy(a.fill), copy(a.border), copy(a.alignment), a.number_format
        ws.row_dimensions[row].height = 105
        end = ws.max_row
        # the Result list, its colours and the filter reach the new last row
        for dv in ws.data_validations.dataValidation:
            dv.sqref = openpyxl.worksheet.cell_range.MultiCellRange(f"I8:I{end}")
        old = ws.conditional_formatting
        ws.conditional_formatting = ConditionalFormattingList()
        for cf in old:
            for rule in cf.rules:
                ws.conditional_formatting.add(f"I8:I{end}", rule)
        if ws.auto_filter.ref:
            ws.auto_filter.ref = f"A7:{get_column_letter(ws.max_column)}{end}"
    for c, value in enumerate(ROW, start=1):
        ws.cell(row, c).value = value
    for c in range(len(ROW) + 1, ws.max_column + 1):
        ws.cell(row, c).value = None
    # the Read me summary: S1's number of steps and the rows its counts look at
    if "Read me" in wb.sheetnames:
        me, end = wb["Read me"], ws.max_row
        steps = sum(1 for r in range(8, end + 1) if ws.cell(r, 1).value is not None)
        for r in range(1, me.max_row + 1):
            if me.cell(r, 1).value == TITLE:
                me.cell(r, 3).value = steps
                for c in range(4, me.max_column + 1):
                    v = me.cell(r, c).value
                    if isinstance(v, str) and v.startswith("=COUNTIF("):
                        me.cell(r, c).value = re.sub(r"!I8:I\d+", f"!I8:I{end}", v)
    wb.save(book)
    print(f"{book.name}: step {STEP} at row {row}")


if __name__ == "__main__":
    for arg in sys.argv[1:]:
        add(Path(arg))
