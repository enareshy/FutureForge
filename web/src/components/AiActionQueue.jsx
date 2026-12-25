import React, { useCallback, useEffect, useState } from "react";
import { ai } from "../aiApi.js";
import ErrorNotice from "./ErrorNotice.jsx";
import { HelperCard } from "../game/HelperCard.tsx";

// Proposals of one kind, each said by its department's helper (D17: the same helper card everywhere a suggestion appears). Nothing is written to the
// enterprise until a person says yes: Yes approves (when it is still waiting) and applies, with that person's own permissions, exactly the two calls this
// queue always made. Turning a proposal down still needs a reason.
//
//   <AiActionQueue actionType="change.create_request" matches={(a) => true} onApplied={refresh} reloadToken={n} />

// variant "table": the AI administrators' own view (the AI health panel), unchanged: Approve, Reject and Apply as separate steps with the status.
export default function AiActionQueue({ actionType, statuses, matches, onApplied, reloadToken, title = "AI proposals", me = null, variant = "helpers" }) {
  const [items, setItems] = useState([]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState(null);
  const [reason, setReason] = useState("");

  const load = useCallback(async () => {
    const page = await ai.assistantActions({ limit: 100 });
    setItems(
      (page?.items || []).filter(
        (a) => (!actionType || a.action_type === actionType) && (!statuses || statuses.includes(a.status)) && (!matches || matches(a)),
      ),
    );
  }, [actionType, statuses, matches]);

  useEffect(() => {
    load().catch(setError);
  }, [load, reloadToken]);

  async function act(key, work) {
    setBusy(key);
    setError(null);
    try {
      await work();
      await load();
    } catch (err) {
      setError(err);
    } finally {
      setBusy("");
    }
  }
  const approve = (a) => act(`a:${a.id}`, () => ai.approveAssistantAction(a.id, { reason: reason.trim() || undefined }));
  const apply = (a) =>
    act(`e:${a.id}`, async () => {
      await ai.executeAssistantAction(a.id);
      if (onApplied) await onApplied(a);
    });

  async function reject(a) {
    setBusy(`r:${a.id}`);
    setError(null);
    try {
      await ai.rejectAssistantAction(a.id, { reason: reason.trim() });
      await load();
    } catch (err) {
      setError(err);
    } finally {
      setBusy("");
    }
  }

  if (!items.length && !error) return null;
  if (variant === "table") {
  return (
    <div className="ai-action-queue">
      <h5>{title}</h5>
      {error ? <ErrorNotice error={error} compact /> : null}
      {items.length ? (
        <>
          <label className="field">
            <span>Reason (needed to reject, optional to approve)</span>
            <input value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          <table className="table">
            <thead><tr><th>Proposal</th><th>Status</th><th>Proposed by</th><th></th></tr></thead>
            <tbody>
              {items.map((a) => (
                <tr key={a.id}>
                  <td>{a.summary}{a.requested_by_name === "ai-assistant" ? <span className="badge"> raised by AI</span> : null}</td>
                  <td className="mono">{a.status}{a.status === "failed" && a.error_class ? ` (${a.error_class})` : ""}</td>
                  <td>{a.requested_by_name || "-"}</td>
                  <td>
                    {a.status === "proposed" ? (
                      <>
                        <button className="btn secondary" disabled={Boolean(busy)} onClick={() => approve(a)}>Approve</button>{" "}
                        <button className="btn ghost" disabled={Boolean(busy) || !reason.trim()} onClick={() => reject(a)}>Reject</button>
                      </>
                    ) : null}
                    {a.status === "approved" ? (
                      <button className="btn" disabled={Boolean(busy)} onClick={() => apply(a)}>Apply</button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}
    </div>
  );
  }
  return (
    <div className="ai-action-queue flex flex-col gap-3">
      <h5>{title}</h5>
      {error ? <ErrorNotice error={error} compact /> : null}
      {items.length ? (
        <>
          <label className="field">
            <span>Reason (needed to reject)</span>
            <input value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          {items.map((a) => (
            <div key={a.id} className="flex flex-col gap-2" data-proposal={a.id}>
              <HelperCard
                suggestion={a}
                me={me}
                compact
                onDone={async () => {
                  await load().catch(setError);
                  if (onApplied) await onApplied(a);
                }}
              />
              {a.status === "proposed" ? (
                <div className="flex justify-end">
                  <button className="btn ghost" disabled={Boolean(busy) || !reason.trim()} onClick={() => reject(a)}>Reject</button>
                </div>
              ) : null}
            </div>
          ))}
        </>
      ) : null}
    </div>
  );
}
