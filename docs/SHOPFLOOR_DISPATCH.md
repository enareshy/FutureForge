# Shop floor and dispatch with customer forms (D7)

Released work orders run step by step at a terminal (laptop, shop-floor PC, or by touch on a tablet), and dispatch prints each customer's own form.
Almost all of it reuses what MES core already had: work orders, operations, steps, the terminal and its offline queue, lot issue and genealogy,
dispatch lists, and the registry. This step adds what was missing.

## The operator's flow

`/shop-floor` ("My jobs" on the shop-floor home): the operator's operations, one per card, ready or blocked with the reason. Opening one shows
the machine and tools, the instructions, the material (the BOM's quantity is **suggested** for each item and is one tap to use), the steps, the
measurements, and Start / Pause / End. Buttons are 48 px high, with no hover and no small targets, so the same screen works on a tablet.

- **Steps.** Each step has **Done** or **Not done**. *Not done* asks for the reason (required). The step is held: the steps after it wait, and
  the operation cannot end while a mandatory step is open. Doing the step later replaces the mark. A step that is done stays done.
  The server enforces all of this; the screen only offers what makes sense.
- **Quality-check steps.** The process plan marks them (`quality_check` on the step, set when the step is authored). Such a step is completed only
  when every mandatory characteristic of the operation has a measurement in this execution; the screen shows a "Quality check" badge.
- **Offline.** *Not done* is a terminal action like the others (`STEP_NOT_DONE`): it is kept on the device and sent in order with the corrected
  time. Each action has a client id, so sending a batch twice applies it once.

### Progress tells planning, live

| Event | Told when | Topic in the browser |
| --- | --- | --- |
| `MesOperationStarted` | an operator starts an operation | `operation.started` |
| `MesOperationDone` | all of an operation's quantity is accounted for | `operation.done` |
| `MesOperationBlocked` | a step is marked not done | `operation.blocked` |

They are outbox events like every other change, addressed (`persona_ids`) to planning, supervision and anyone who sees work orders. The
production board, the planning workbench, the factory view and other operators' job lists reload when they hear one (`useFloorLive`).

A step marked not done also raises **one alert** on the D5 alert channel (the same alert centre and pop-up as a plan break): *"Work order WO-…,
OP10: step 2 was not done — <reason>"*, naming the work order and the customer orders it serves. The same step marked again is the same alert;
it clears when the step is done. The plan watcher leaves these alerts alone (their keys start with `floor|`).

## Dispatch with the customer's own form

A dispatch list already picks finished goods (serials and lots) against a customer order, goes READY, then DISPATCHED. D7 adds the **form**:

- A customer's form is a registry definition of kind **`form`** (`target: "dispatch"`) in the customer's namespace: a title, the customers it is for,
  and sections of fields. Each field either takes its value **from the list** (`source`: `list.number`, `list.customer_ref`, `list.ship_to`,
  `lines.serials`, `lines.lots`, …) or is **typed** (`source` omitted: text, long text, number, date, or a list one entry per line).
- The typed values are stored on the dispatch list by field key (`mes_dispatch_lists.form_values`). The list is one record; a form is a view of it.
- `customer-a.json` and `customer-b.json` (the registry examples) each carry their form. **Customer A:** PO number first, pallet labels, net
  weight. **Customer B:** delivery note number, serial list, test certificate. The sample company publishes both.
- The form shown is the one that names the list's customer; failing that the one marked `"default": true`; failing that a plain delivery note.
- **Missing required fields are a warning, never a block** (the form says what is still empty; shipping goes ahead).
- **Switching the customer:** on a draft list the person picks another customer and sees that customer's form on the same record immediately
  (nothing saved), and can switch the list to it with one button. Same data, different form, no code between them.
- **Printing:** "Print the form" prints only the form sheet.
- **The form designer stays admin-only:** forms are edited through the registry (`/api/v1/registry`, its own permission). Operators, planners and
  dispatchers can fill in and print a form but cannot change one. A form is validated as data when it is published (unknown sources and
  duplicate keys are refused with the reason).

API: `GET /api/mes-core/dispatch-forms`, `GET /api/mes-core/dispatch-lists/:ref/form[?customer=]`, `PUT /api/mes-core/dispatch-lists/:ref/form-values`,
`POST /api/mes-core/executions/:id/steps/:step/not-done`.

## Migration 0029

`mes_operation_steps.quality_check`, `mes_execution_steps.outcome` and `.reason`, `mes_dispatch_lists.form_values`, and the registry's allowed kinds now
include `form`.

## Try it with the sample company

1. `npm run sample:seed` (or the dev stack's seed). The shaft routing has steps and a measured characteristic; both customer forms are published.
2. Sign in as `sample.operator` on a laptop, open **My jobs**, start an operation, issue material (use the suggested quantity), do the steps; mark
   one **Not done** with a reason and watch `sample.planner` get the alert, then do it and watch it clear. Open the same page on a tablet (or narrow
   the window): same screen, large buttons.
3. Sign in as `sample.admin`, open **Dispatch**, create a list for "Customer A", pick finished goods, fill in the pallet labels and net weight, and
   print. Change the customer to "Customer B": the form changes (delivery note, serial list, test certificate) and the print follows.

## Not done in this step

- A scan button (camera barcode) is not built; the lot field accepts what a USB or Bluetooth scanner types.
- There is no pack-level object (a pallet is a form field, not a record of its own).
- No visual check on a physical tablet or phone.
