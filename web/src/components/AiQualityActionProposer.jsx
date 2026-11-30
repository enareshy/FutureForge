import React, { useMemo, useState } from "react";
import { ai } from "../aiApi.js";
import AiActionQueue from "./AiActionQueue.jsx";
import ErrorNotice from "./ErrorNotice.jsx";

export const CREATE_CORRECTIVE_ACTION = "quality.create_corrective_action";
const ISSUE_TYPES = new Set(["quality_issue", "nonconformance"]);

export const issueTarget = (issueRef) => `quality_issue:${issueRef}`;

// Quality issues the AI found around a change, each with a way to propose a corrective action for approval.
// The enterprise issue reference travels in the graph entity's properties; an issue without one cannot be targeted.
export const issueRefOf = (entity) => entity?.properties?.source_ref || entity?.source_ref || "";
export default function AiQualityActionProposer({ affected }) {
  const issues = useMemo(() => {
    const seen = new Set();
    return (affected || [])
      .map((item) => item.entity)
      .filter((e) => e && ISSUE_TYPES.has(e.entity_type) && issueRefOf(e) && !seen.has(issueRefOf(e)) && seen.add(issueRefOf(e)));
  }, [affected]);
  const [titles, setTitles] = useState({});
  const [busy, setBusy] = useState("");
  const [error, setError] = useState(null);
  const [token, setToken] = useState(0);
  const targets = useMemo(() => new Set(issues.map((e) => issueTarget(issueRefOf(e)))), [issues]);
  const matches = useMemo(() => (a) => targets.has(a.target), [targets]);

  if (!issues.length) return null;

  async function propose(entity) {
    const ref = issueRefOf(entity);
    const title = (titles[ref] ?? `Investigate and correct ${entity.name || entity.stable_key}`).trim();
    setBusy(ref);
    setError(null);
    try {
      await ai.proposeAssistantAction({
        action_type: CREATE_CORRECTIVE_ACTION,
        target: issueTarget(ref),
        summary: `Create corrective action on ${entity.name || entity.stable_key}: ${title}`,
        expected_effect: "A corrective action is opened on the quality issue.",
        arguments: { issue_ref: ref, title, action_type: "CORRECTIVE" },
      });
      setToken((n) => n + 1);
    } catch (err) {
      setError(err);
    } finally {
      setBusy("");
    }
  }

  return (
    <div className="ai-quality-actions">
      <h5>Quality issues linked to this change</h5>
      {error ? <ErrorNotice error={error} compact /> : null}
      <table className="table">
        <thead><tr><th>Issue</th><th>Corrective action title</th><th></th></tr></thead>
        <tbody>
          {issues.map((e) => (
            <tr key={issueRefOf(e)}>
              <td className="mono">{e.name || e.stable_key}</td>
              <td>
                <input
                  aria-label={`Corrective action title for ${issueRefOf(e)}`}
                  value={titles[issueRefOf(e)] ?? `Investigate and correct ${e.name || e.stable_key}`}
                  onChange={(ev) => setTitles((t) => ({ ...t, [issueRefOf(e)]: ev.target.value }))}
                />
              </td>
              <td>
                <button className="btn secondary" disabled={Boolean(busy)} onClick={() => propose(e)}>
                  Propose corrective action
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <AiActionQueue actionType={CREATE_CORRECTIVE_ACTION} matches={matches} reloadToken={token} title="Corrective action proposals" />
    </div>
  );
}
