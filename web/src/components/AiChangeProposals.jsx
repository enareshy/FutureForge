import React, { useCallback, useEffect, useState } from "react";
import { ai } from "../aiApi.js";
import ErrorNotice from "./ErrorNotice.jsx";

// Closing the loop for one change order: the AI suggests assemblies that use an affected part but are not on
// the order yet; a person proposes, someone approves, and the enterprise applies the change as the person who
// executes it. Nothing is written until an approved proposal is executed, and the enterprise has the last word.

export const ACTION_TYPE = "change.add_affected_item";
const PART_TYPES = new Set(["part", "assembly", "product", "component"]);
const MAX_PARTS_CHECKED = 10;
const OPEN = new Set(["proposed", "approved"]);

const lower = (value) => String(value || "").trim().toLowerCase();

export function targetFor(orderRef) {
  return `change_order:${orderRef}`;
}

// Assemblies that consume a directly affected part, minus anything already on the order or already proposed.
export async function findSuggestions({ affected, affectedItems, proposals, graphWhereUsed }) {
  const known = new Set((affectedItems || []).map((item) => lower(item.object_id)));
  for (const proposal of proposals || []) {
    if (OPEN.has(proposal.status)) known.add(lower(proposal.arguments?.object_id));
  }
  const direct = (affected || []).filter((item) => item.depth === 1 && PART_TYPES.has(item.entity?.entity_type));
  for (const item of direct) known.add(lower(item.entity.properties?.item_key || item.entity.stable_key));

  const settled = await Promise.allSettled(
    direct.slice(0, MAX_PARTS_CHECKED).map((item) => graphWhereUsed(item.entity.id, { max_depth: 1 })),
  );
  const found = new Map();
  settled.forEach((outcome, index) => {
    if (outcome.status !== "fulfilled") return;
    const via = direct[index].entity;
    for (const used of outcome.value?.used_by || []) {
      const entity = used.entity;
      const itemKey = entity?.properties?.item_key; // the enterprise needs the real item number, not the graph key
      if (!itemKey || !PART_TYPES.has(entity.entity_type) || known.has(lower(itemKey))) continue;
      if (!found.has(lower(itemKey))) {
        found.set(lower(itemKey), {
          itemKey,
          name: entity.name || "",
          reason: `uses ${via.properties?.item_key || via.stable_key}, which this change affects`,
        });
      }
    }
  });
  return [...found.values()];
}

export default function AiChangeProposals({ orderRef, orderEditable, affected, affectedItems, onApplied }) {
  const [proposals, setProposals] = useState([]);
  const [suggestions, setSuggestions] = useState([]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState(null);
  const [reason, setReason] = useState("");

  const loadProposals = useCallback(async () => {
    const page = await ai.assistantActions({ limit: 100 });
    const mine = (page?.items || []).filter((a) => a.action_type === ACTION_TYPE && a.target === targetFor(orderRef));
    setProposals(mine);
    return mine;
  }, [orderRef]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const mine = await loadProposals();
        const found = await findSuggestions({
          affected,
          affectedItems,
          proposals: mine,
          graphWhereUsed: ai.graphWhereUsed,
        });
        if (!cancelled) setSuggestions(found);
      } catch (err) {
        if (!cancelled) setError(err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [orderRef, affected, affectedItems, loadProposals]);

  async function act(key, work) {
    setBusy(key);
    setError(null);
    try {
      await work();
      await loadProposals();
    } catch (err) {
      setError(err);
    } finally {
      setBusy("");
    }
  }

  const propose = (s) =>
    act(`p:${s.itemKey}`, async () => {
      await ai.proposeAssistantAction({
        action_type: ACTION_TYPE,
        target: targetFor(orderRef),
        summary: `Add ${s.itemKey} to this change order as an affected item`,
        expected_effect: `${s.itemKey} is listed as an affected item (new revision) on the change order.`,
        arguments: {
          order_ref: orderRef,
          object_type: "pdm_item",
          object_id: s.itemKey,
          disposition: "NEW_REVISION",
          notes: `Suggested by AI: ${s.reason}`,
        },
      });
      setSuggestions((current) => current.filter((x) => x.itemKey !== s.itemKey));
    });
  const approve = (a) => act(`a:${a.id}`, () => ai.approveAssistantAction(a.id, { reason: reason.trim() || undefined }));
  const reject = (a) => act(`r:${a.id}`, () => ai.rejectAssistantAction(a.id, { reason: reason.trim() }));
  const execute = (a) =>
    act(`e:${a.id}`, async () => {
      await ai.executeAssistantAction(a.id);
      if (onApplied) await onApplied();
    });

  if (!suggestions.length && !proposals.length && !error) return null;

  return (
    <div className="ai-change-proposals">
      <h5>Suggested changes</h5>
      <p className="subtle">
        The AI never changes the order itself. A proposal needs approval, and it is applied with the permissions of
        whoever executes it.
      </p>
      {error ? <ErrorNotice error={error} compact /> : null}

      {suggestions.length ? (
        <table className="table">
          <thead><tr><th>Item</th><th>Why</th><th></th></tr></thead>
          <tbody>
            {suggestions.map((s) => (
              <tr key={s.itemKey}>
                <td className="mono">{s.itemKey}{s.name ? ` — ${s.name}` : ""}</td>
                <td>{s.reason}</td>
                <td>
                  <button className="btn secondary" disabled={Boolean(busy) || !orderEditable} onClick={() => propose(s)}>
                    Propose adding
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {suggestions.length && !orderEditable ? (
        <p className="subtle" role="status">This order can no longer take affected items, so nothing can be proposed.</p>
      ) : null}

      {proposals.length ? (
        <>
          <label className="field">
            <span>Reason (needed to reject, optional to approve)</span>
            <input value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          <table className="table">
            <thead><tr><th>Proposal</th><th>Status</th><th>Proposed by</th><th></th></tr></thead>
            <tbody>
              {proposals.map((a) => (
                <tr key={a.id}>
                  <td>{a.summary}</td>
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
                      <button className="btn" disabled={Boolean(busy)} onClick={() => execute(a)}>Apply to change order</button>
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
