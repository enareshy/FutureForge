// The requisition's workflow, handed to the platform process engine (services/change/process.js). The shipped template is what a
// customer starts with and can change: its own statuses, steps and wording. The product's rules attach to the status KIND and to the
// step VERB, not to the names the customer chose. A requisition workflow must keep:
//   a "submit" step leading into a status of kind "decision";
//   an "approve" step from a decision status into a status of kind "approved" (taken by the approval stages, never directly);
//   a status of kind "done" (reached when the approved requisition is converted into sourcing or an order).
import { registerKind } from "../change/process.js";

const S = (code, label, kind) => ({ code, label, kind });
const T = (code, label, verb, from, to, extra = {}) => ({ code, label, verb, from, to, guard: "update", roles: [], requires_reason: false, is_skip: false, skips: [], approval_roles: [], ...extra });

export const REQUISITION_TEMPLATE = {
  name: "Standard purchase requisition",
  statuses: [S("DRAFT", "Draft", "start"), S("IN_APPROVAL", "In approval", "decision"), S("RETURNED", "Returned", "working"), S("APPROVED", "Approved", "approved"), S("REJECTED", "Rejected", "closed-negative"), S("CANCELLED", "Cancelled", "closed-negative"), S("CONVERTED", "Sourced or ordered", "done")],
  steps: [
    T("submit", "Submit for approval", "submit", "DRAFT", "IN_APPROVAL"),
    T("resubmit", "Submit again", "submit", "RETURNED", "IN_APPROVAL"),
    T("approve", "Approve", "approve", "IN_APPROVAL", "APPROVED", { guard: "board" }),
    T("reject", "Reject", "reject", "IN_APPROVAL", "REJECTED", { guard: "board", requires_reason: true }),
    T("return", "Return for changes", "return", "IN_APPROVAL", "RETURNED", { guard: "board", requires_reason: true }),
    T("withdraw", "Withdraw", "withdraw", "IN_APPROVAL", "RETURNED", { requires_reason: true }),
    T("cancel_draft", "Cancel", "cancel", "DRAFT", "CANCELLED"),
    T("cancel_returned", "Cancel", "cancel", "RETURNED", "CANCELLED"),
    T("cancel_approved", "Cancel", "cancel", "APPROVED", "CANCELLED", { guard: "execute", requires_reason: true }),
    T("convert", "Mark as sourced or ordered", "convert", "APPROVED", "CONVERTED", { guard: "execute" }),
  ],
};

function problems(def, kinds) {
  const out = [];
  const byCode = new Map(def.statuses.map((s) => [s.code, s]));
  if (!kinds.has("approved")) out.push('a requisition workflow needs a status of kind "approved"');
  if (!kinds.has("done")) out.push('a requisition workflow needs a status of kind "done" (reached when the requisition is converted)');
  if (kinds.has("released")) out.push('only a change order workflow can have a status of kind "released"');
  const kindOf = (code) => byCode.get(code)?.kind;
  if (!def.steps.some((t) => t.verb === "submit" && kindOf(t.from) !== "decision" && kindOf(t.to) === "decision")) out.push('a requisition workflow needs a step with the verb "submit" that leads into a status of kind "decision"');
  if (!def.steps.some((t) => t.verb === "approve" && kindOf(t.from) === "decision" && kindOf(t.to) === "approved")) out.push('a requisition workflow needs a step with the verb "approve" from a "decision" status into an "approved" status');
  return out;
}

registerKind("requisition", { table: "proc_requisitions", template: REQUISITION_TEMPLATE, problems, owner: "procurement" });
