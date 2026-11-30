import React, { useCallback, useEffect, useState } from "react";
import { ai } from "../aiApi.js";
import ErrorNotice from "./ErrorNotice.jsx";

// Proposals of one kind, with the approve / reject / apply steps. Nothing is written to the enterprise until a
// person applies an approved proposal, and then it runs with that person's own permissions.
//
//   <AiActionQueue actionType="change.create_request" matches={(a) => true} onApplied={refresh} reloadToken={n} />

export default function AiActionQueue({ actionType, statuses, matches, onApplied, reloadToken, title = "AI proposals" }) {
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
  const reject = (a) => act(`r:${a.id}`, () => ai.rejectAssistantAction(a.id, { reason: reason.trim() }));
  const apply = (a) =>
    act(`e:${a.id}`, async () => {
      await ai.executeAssistantAction(a.id);
      if (onApplied) await onApplied(a);
    });

  if (!items.length && !error) return null;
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
