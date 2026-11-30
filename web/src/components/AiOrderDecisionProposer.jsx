import React, { useMemo, useState } from "react";
import { ai } from "../aiApi.js";
import AiActionQueue from "./AiActionQueue.jsx";
import ErrorNotice from "./ErrorNotice.jsx";

export const APPROVE_ORDER = "change.approve_order";
export const RELEASE_ORDER = "change.release_order";
const TYPES = new Set([APPROVE_ORDER, RELEASE_ORDER]);
const target = (orderRef) => `change_order:${orderRef}`;

// Put an approval or a release of this change order up for a decision. These are the most consequential actions the
// AI can be asked about, so: a person proposes them (the AI never raises them itself), someone else approves, and the
// enterprise re-checks the order's status and the applying user's permissions at the moment it is applied.
export default function AiOrderDecisionProposer({ orderRef, orderNumber, status, onApplied }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [token, setToken] = useState(0);
  const wanted = target(orderRef);
  const matches = useMemo(() => (a) => a.target === wanted && TYPES.has(a.action_type), [wanted]);
  const current = String(status || "").toUpperCase();

  async function propose(actionType, summary, args, effect) {
    setBusy(true);
    setError(null);
    try {
      await ai.proposeAssistantAction({
        action_type: actionType,
        target: wanted,
        summary,
        expected_effect: effect,
        arguments: { order_ref: orderRef, ...args },
      });
      setReason("");
      setToken((n) => n + 1);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="ai-order-decisions">
      <h5>Approval and release by proposal</h5>
      {current === "IN_REVIEW" ? (
        <div className="stack-row">
          <label className="field grow">
            <span>Reason for approving</span>
            <input value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          <button
            className="btn secondary"
            disabled={busy || !reason.trim()}
            onClick={() =>
              propose(
                APPROVE_ORDER,
                `Approve change order ${orderNumber}`,
                { reason: reason.trim() },
                `${orderNumber} moves from IN_REVIEW to APPROVED.`,
              )
            }
          >
            Propose approval
          </button>
        </div>
      ) : null}
      {current === "APPROVED" ? (
        <button
          className="btn secondary"
          disabled={busy}
          onClick={() =>
            propose(
              RELEASE_ORDER,
              `Release change order ${orderNumber}`,
              {},
              `${orderNumber} is released: effectivity and the frozen baseline are created.`,
            )
          }
        >
          Propose release
        </button>
      ) : null}
      {current !== "IN_REVIEW" && current !== "APPROVED" ? (
        <p className="subtle">Approval can be proposed while the order is in review, and release once it is approved.</p>
      ) : null}
      {error ? <ErrorNotice error={error} compact /> : null}
      <AiActionQueue matches={matches} reloadToken={token} onApplied={onApplied} title="Decision proposals for this order" />
    </div>
  );
}
