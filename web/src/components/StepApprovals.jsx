import React, { useCallback, useEffect, useState } from "react";
import { change } from "../api.js";

// Steps waiting for a second person. The person who asked sees their own request; someone holding one of the step's approval roles
// can approve it (and the record moves) or refuse it with a reason. Renders nothing when nothing is waiting.
export default function StepApprovals({ version = 0, onDecided }) {
  const [items, setItems] = useState([]);
  const [error, setError] = useState("");
  const [refusing, setRefusing] = useState(null);
  const [reason, setReason] = useState("");

  const load = useCallback(async () => {
    try {
      setItems((await change.approvals()).items || []);
    } catch {
      setItems([]);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load, version]);

  async function decide(item, decision, why) {
    setError("");
    try {
      await change.decideApproval(item.id, { decision, reason: why });
      setRefusing(null);
      setReason("");
      await load();
      onDecided?.();
    } catch (err) {
      setError(err.message);
    }
  }

  if (!items.length) return null;
  return (
    <div className="panel">
      <h3>Waiting for approval ({items.length})</h3>
      {error ? <p className="error" role="alert">{error}</p> : null}
      <table className="table">
        <thead><tr><th>Record</th><th>Step</th><th>Reason given</th><th></th></tr></thead>
        <tbody>
          {items.map((item) => (
            <tr key={item.id}>
              <td className="mono">{item.record_ref}</td>
              <td>{item.step_label} → {item.to_status}</td>
              <td>{item.reason}</td>
              <td>
                {item.can_decide ? (
                  refusing === item.id ? (
                    <>
                      <input aria-label="Reason for refusing" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why it is refused" />
                      <button className="btn ghost" disabled={reason.trim().length < 3} onClick={() => decide(item, "rejected", reason)}>Refuse</button>
                      <button className="btn ghost" onClick={() => setRefusing(null)}>Cancel</button>
                    </>
                  ) : (
                    <>
                      <button className="btn" onClick={() => decide(item, "approved", "")}>Approve</button>
                      <button className="btn ghost" onClick={() => setRefusing(item.id)}>Refuse</button>
                    </>
                  )
                ) : (
                  <span className="subtle">Waiting for {item.approval_roles.join(" or ")}</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
