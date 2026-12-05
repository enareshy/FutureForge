# Procurement phase 2: requisitions and the approval matrix

Built after the owner's answers of 2026-12-05 (rule combination chosen by the customer; budget warns only; manual, service and shortage-driven requisitions now; several currencies).
Follows `docs/PROCUREMENT_DESIGN.md` sections 3 to 5, with one deliberate change, below.

## The change from the design
The design had the matrix pick "which published workflow applies". The process engine allows one published workflow per kind of record per customer, so the matrix instead picks **the approval stages**
(who approves, in order); the customer's workflow owns the statuses, steps and wording. A customer who wants a different path for large purchases gets it as extra stages, not as a different set of statuses.
This keeps one published workflow per kind, and a requisition still keeps the workflow version it started on.

## Platform process engine
`server/services/change/process.js` keeps its place and its change-management behaviour. It gained a registry (`registerKind`), per-record hooks for history, events and the self-decision message, a list of
verbs the requester may still take (`requesterVerbs`: withdraw), and a filter so each module's inbox shows only its own kinds. The workflow tables (`change_workflows`, `_statuses`, `_steps`,
`change_step_approvals`) lost their record-kind CHECK lists and accept any registered kind. Names were not changed (a rename would touch every change record for no gain).

## Rules
| Rule | Where |
|---|---|
| Nobody decides a requisition they requested; they may withdraw it | engine `requesterVerbs`, `decideStage` |
| Nobody decides two stages of one submission | `decideStage` |
| Approve, reject, return only through the stages; a reason for reject and return | `beforeMove`, `decideStage` |
| Submit needs a line, a rate for every foreign currency and a matching rule | `submitChecks` |
| Budget, need-by, price, vendor status, expired document, approved-list block: warnings | `computeWarnings` |
| A requisition is editable only in a status of kind start or working | `updateRequisition` |
| A deputy acts with the roles of the approver who named them, for the dates given; the stage records "on behalf of" | `roleHolders`, `proc_requisition_stages.on_behalf_of` |

## Matrix modes (`proc_settings.approval_rule_match`)
`PRIORITY` first matching rule by priority (default); `SPECIFIC` most conditions wins, tie to priority; `ALL` every matching rule in priority order, a role asked once. Amount bands include the lower limit and
exclude the upper one, in the customer's default currency. The "Try a value" panel and `POST /approval-rules/test` show the outcome without creating anything.

## Money
Integer minor units plus a three-letter currency. All currencies are treated as having two decimals (a later change can add the exponent per currency). The requisition total is in the default currency, with
`rates_json` holding the rate and its effective date used for each foreign currency, so a figure never moves after the fact.

## Not in this phase
Reorder-point and change-driven requisitions (kinds reserved, refused by the API until built), orders and everything after them, budgets by period other than the calendar year.
