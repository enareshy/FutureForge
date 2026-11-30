import React, { useEffect, useRef, useState } from "react";
import { ai } from "../aiApi.js";
import ErrorNotice from "./ErrorNotice.jsx";
import AiChangeProposals from "./AiChangeProposals.jsx";
import AiQualityActionProposer from "./AiQualityActionProposer.jsx";

// "What does this change touch?" for one change order, answered by the AI platform's knowledge graph.
//
// The enterprise forwards change orders, their affected items and the quality records around them to the
// AI platform (see docs/AI_SYNC_DESIGN.md). This panel looks the order up there by its order number and asks
// for its impact. It never writes, and it is loaded on demand so a deployment without the AI platform (or
// with sync switched off) is not hit on every page view.

const IMPACT_DEPTH = 3;

const TYPE_LABELS = {
  part: "Parts",
  product: "Products",
  assembly: "Assemblies",
  ebom: "Engineering BOMs",
  mbom: "Manufacturing BOMs",
  bom_line: "BOM lines",
  quality_issue: "Quality issues",
  nonconformance: "Nonconformances",
  document: "Documents",
};

function labelFor(entityType) {
  return TYPE_LABELS[entityType] || String(entityType || "other").replace(/_/g, " ");
}

function sameKey(a, b) {
  return String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();
}

function groupByType(affected) {
  const groups = new Map();
  for (const item of affected) {
    const type = item.entity?.entity_type || "other";
    if (!groups.has(type)) groups.set(type, []);
    groups.get(type).push(item);
  }
  return [...groups.entries()]
    .map(([type, items]) => ({
      type,
      items: [...items].sort((x, y) => x.depth - y.depth || String(x.entity?.stable_key).localeCompare(String(y.entity?.stable_key))),
    }))
    .sort((x, y) => y.items.length - x.items.length || x.type.localeCompare(y.type));
}

function viaText(item) {
  const rels = (item.relationships || []).map((rel) => rel.relationship_type).filter(Boolean);
  return rels.length ? rels.join(" → ") : "-";
}

export default function AiChangeImpactPanel({ orderNumber, orderRef, status, affectedItems, onApplied }) {
  // phase: idle | loading | ready | not_synced
  const [phase, setPhase] = useState("idle");
  const [error, setError] = useState(null);
  const [result, setResult] = useState(null);
  const latest = useRef(0);

  // A different order means a different answer: drop the previous one.
  useEffect(() => {
    latest.current += 1;
    setPhase("idle");
    setError(null);
    setResult(null);
  }, [orderNumber]);

  async function load() {
    const ticket = ++latest.current;
    setPhase("loading");
    setError(null);
    try {
      const found = await ai.graphSearch({ q: orderNumber, entity_types: "engineering_change", limit: 10 });
      if (ticket !== latest.current) return;
      const entity = (found?.items || []).find((item) => sameKey(item.stable_key, orderNumber));
      if (!entity) {
        setResult(null);
        setPhase("not_synced");
        return;
      }
      const impact = await ai.graphChangeImpact(entity.id, { max_depth: IMPACT_DEPTH });
      if (ticket !== latest.current) return;
      setResult(impact);
      setPhase("ready");
    } catch (err) {
      if (ticket !== latest.current) return;
      setError(err);
      setPhase("idle");
    }
  }

  const affected = result?.affected || [];
  const groups = groupByType(affected);
  const aiStatus = String(result?.change?.properties?.status || "").toUpperCase();
  const behind = phase === "ready" && status && aiStatus && aiStatus !== String(status).toUpperCase();

  return (
    <section className="ai-change-impact" aria-label="AI change impact">
      <h4>AI impact analysis</h4>
      <p className="subtle">
        What this change touches in the AI platform's knowledge graph: affected parts and BOMs, and quality issues on them.
      </p>
      <div className="stack-row">
        <button className="btn secondary" disabled={phase === "loading"} onClick={load}>
          {phase === "loading" ? "Analysing…" : result || phase === "not_synced" ? "Refresh AI impact" : "Analyse impact with AI"}
        </button>
      </div>

      {error ? <ErrorNotice error={error} onRetry={load} compact /> : null}

      {phase === "not_synced" ? (
        <p className="subtle" role="status">
          {orderNumber} has not reached the AI platform yet. Either sync is not switched on for this tenant, or the
          change order has not been forwarded. Run <span className="mono">npm run ai-sync -- drift</span> to see what is
          still waiting.
        </p>
      ) : null}

      {phase === "ready" ? (
        <>
          {behind ? (
            <p className="subtle" role="status">
              The AI platform still shows this order as <span className="mono">{aiStatus}</span> (it is{" "}
              <span className="mono">{String(status).toUpperCase()}</span> here); its copy catches up as events are processed.
            </p>
          ) : null}
          <p>
            <strong>{result.direct_count ?? 0}</strong> directly affected, <strong>{result.indirect_count ?? 0}</strong>{" "}
            indirectly (up to {IMPACT_DEPTH} steps).
            {result.inferred ? " Includes inferred links." : ""}
          </p>
          {result.truncated ? (
            <p className="subtle" role="status">The result was cut off at the platform limit; narrow the change to see the rest.</p>
          ) : null}
          {affected.length === 0 ? (
            <p className="subtle" role="status">
              Nothing is linked to this change in the AI platform. Affected items that could not be matched to a PDM item
              are not synced, so add them as PDM items for them to appear here.
            </p>
          ) : (
            groups.map((group) => (
              <div key={group.type}>
                <h5>{labelFor(group.type)} ({group.items.length})</h5>
                <table className="table">
                  <thead><tr><th>Key</th><th>Name</th><th>Reach</th><th>Via</th><th>Confidence</th></tr></thead>
                  <tbody>
                    {group.items.map((item) => (
                      <tr key={item.entity.id}>
                        <td className="mono">{item.entity.stable_key}</td>
                        <td>{item.entity.name && item.entity.name !== item.entity.stable_key ? item.entity.name : "-"}</td>
                        <td>{item.impact}{item.depth > 1 ? ` (${item.depth} steps)` : ""}</td>
                        <td className="mono">{viaText(item)}</td>
                        <td className="mono">{Math.round((item.confidence ?? 1) * 100)}%</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ))
          )}
          <AiQualityActionProposer affected={result.affected || []} />
          {orderRef ? (
            <AiChangeProposals
              orderRef={orderRef}
              orderEditable={["DRAFT", "IN_REVIEW"].includes(String(status).toUpperCase())}
              affected={result.affected || []}
              affectedItems={affectedItems}
              onApplied={onApplied}
            />
          ) : null}
        </>
      ) : null}
    </section>
  );
}
