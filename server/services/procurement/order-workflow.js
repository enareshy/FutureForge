// The purchase order's workflow, handed to the platform process engine (services/change/process.js). The shipped template is what a customer
// starts with; its statuses, steps and wording are the customer's to change. Rules attach to the status kind and the step verb:
//   "submit" into a "decision" status, "approve" out of it into an "approved" status (taken by the approval stages), a "done" status;
//   "send" (dispatch to the vendor), "acknowledge" (the vendor confirms), "receive_partial" and "receive_all" (taken by receiving),
//   "close". A workflow without the receiving steps still works: receiving is recorded, the status just does not move.
import { registerKind } from "../change/process.js";

const S = (code, label, kind) => ({ code, label, kind });
const T = (code, label, verb, from, to, extra = {}) => ({ code, label, verb, from, to, guard: "update", roles: [], requires_reason: false, is_skip: false, skips: [], approval_roles: [], ...extra });

export const ORDER_TEMPLATE = {
  name: "Standard purchase order",
  statuses: [
    S("DRAFT", "Draft", "start"), S("IN_APPROVAL", "In approval", "decision"), S("RETURNED", "Returned", "working"), S("APPROVED", "Approved", "approved"),
    S("SENT", "Sent to vendor", "working"), S("ACKNOWLEDGED", "Acknowledged", "working"), S("PARTLY_RECEIVED", "Partly received", "working"), S("RECEIVED", "Received", "working"),
    S("CLOSED", "Closed", "done"), S("REJECTED", "Rejected", "closed-negative"), S("CANCELLED", "Cancelled", "closed-negative"),
  ],
  steps: [
    T("submit", "Submit for approval", "submit", "DRAFT", "IN_APPROVAL"),
    T("resubmit", "Submit again", "submit", "RETURNED", "IN_APPROVAL"),
    T("approve", "Approve", "approve", "IN_APPROVAL", "APPROVED", { guard: "board" }),
    T("reject", "Reject", "reject", "IN_APPROVAL", "REJECTED", { guard: "board", requires_reason: true }),
    T("return", "Return for changes", "return", "IN_APPROVAL", "RETURNED", { guard: "board", requires_reason: true }),
    T("withdraw", "Withdraw", "withdraw", "IN_APPROVAL", "RETURNED", { requires_reason: true }),
    T("send", "Send to vendor", "send", "APPROVED", "SENT", { guard: "execute" }),
    T("acknowledge", "Vendor acknowledged", "acknowledge", "SENT", "ACKNOWLEDGED"),
    T("receive_partial_sent", "Part received", "receive_partial", "SENT", "PARTLY_RECEIVED", { guard: "execute" }),
    T("receive_partial_ack", "Part received", "receive_partial", "ACKNOWLEDGED", "PARTLY_RECEIVED", { guard: "execute" }),
    T("receive_all_sent", "All received", "receive_all", "SENT", "RECEIVED", { guard: "execute" }),
    T("receive_all_ack", "All received", "receive_all", "ACKNOWLEDGED", "RECEIVED", { guard: "execute" }),
    T("receive_all_part", "All received", "receive_all", "PARTLY_RECEIVED", "RECEIVED", { guard: "execute" }),
    T("close", "Close", "close", "RECEIVED", "CLOSED", { guard: "execute" }),
    T("close_short", "Close short", "close", "PARTLY_RECEIVED", "CLOSED", { guard: "execute", requires_reason: true }),
    T("cancel_draft", "Cancel", "cancel", "DRAFT", "CANCELLED"),
    T("cancel_returned", "Cancel", "cancel", "RETURNED", "CANCELLED"),
    T("cancel_approved", "Cancel", "cancel", "APPROVED", "CANCELLED", { guard: "execute", requires_reason: true }),
    T("cancel_sent", "Cancel", "cancel", "SENT", "CANCELLED", { guard: "execute", requires_reason: true }),
    T("cancel_ack", "Cancel", "cancel", "ACKNOWLEDGED", "CANCELLED", { guard: "execute", requires_reason: true }),
  ],
};

function problems(def, kinds) {
  const out = [];
  const byCode = new Map(def.statuses.map((s) => [s.code, s]));
  const kindOf = (code) => byCode.get(code)?.kind;
  if (!kinds.has("approved")) out.push('a purchase order workflow needs a status of kind "approved"');
  if (!kinds.has("done")) out.push('a purchase order workflow needs a status of kind "done" (the closed order)');
  if (kinds.has("released")) out.push('only a change order workflow can have a status of kind "released"');
  if (!def.steps.some((t) => t.verb === "submit" && kindOf(t.from) !== "decision" && kindOf(t.to) === "decision")) out.push('a purchase order workflow needs a step with the verb "submit" that leads into a status of kind "decision"');
  if (!def.steps.some((t) => t.verb === "approve" && kindOf(t.from) === "decision" && kindOf(t.to) === "approved")) out.push('a purchase order workflow needs a step with the verb "approve" from a "decision" status into an "approved" status');
  return out;
}

registerKind("purchase_order", { table: "proc_orders", template: ORDER_TEMPLATE, problems, owner: "procurement" });
