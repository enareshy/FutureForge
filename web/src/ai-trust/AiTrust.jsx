import React, { useId, useState } from "react";
import { Link } from "react-router-dom";
import ErrorNotice from "../components/ErrorNotice.jsx";
import {
  EVIDENCE_TEXT,
  FEEDBACK_CATEGORIES,
  actionStatusInfo,
  answerOrigin,
  approvalStatusText,
  describePredictionScore,
  evidenceRows,
  evidenceState,
  executionStatusText,
  recoveryGuidance,
  retrievalScoreNote,
  stepProgress,
  stepStatusText,
  warningText,
} from "./trust.js";

// Reusable AI trust indicators. Each one shows only what the response actually contains; when a
// piece of information isn't provided it says so. None of them decide access: sources are listed
// only if the AI service returned them for this user, and their links open pages that authorize again.

/** Marks content that was written by a model. */
export function AiGeneratedLabel({ origin = "generated", mock = false }) {
  return (
    <span className="ai-label" title="Written by an AI model. Check important details.">
      AI-generated · {origin}
      {mock ? " · test model" : ""}
    </span>
  );
}

/** What the answer is based on, in words, plus any warnings. No colour-coded "confidence". */
export function EvidenceSummary({ response, mock }) {
  const state = evidenceState(response);
  const warnings = warningText(response?.warnings);
  const note = retrievalScoreNote(response?.confidence);
  const tone = state.kind === "cited" ? "info" : state.kind === "unknown" ? "info" : "caution";
  return (
    <div className="ai-evidence">
      <div className="ai-evidence-head">
        <AiGeneratedLabel origin={answerOrigin(state)} mock={mock ?? response?.is_mock} />
      </div>
      <p className={`ai-evidence-text ai-${tone}`}>
        {EVIDENCE_TEXT[state.kind](state.count)}
      </p>
      {warnings.length ? (
        <ul className="ai-warnings">
          {warnings.map((w) => <li key={w}>{w}</li>)}
        </ul>
      ) : null}
      {note && state.kind !== "not_grounded" ? (
        <p className="muted ai-score-note" title={note.help}>
          {note.label}. <span>{note.help}</span>
        </p>
      ) : null}
    </div>
  );
}

/**
 * The sources the service returned for this answer. Nothing is added: no titles, pages or
 * documents are shown unless they came back. A source without ids is listed without a link.
 */
export function SourceList({ sources }) {
  if (!sources?.length) return null;
  return (
    <section className="ai-sources" aria-label="Sources">
      <h4>Sources ({sources.length})</h4>
      <p className="muted">
        These are the documents you can access that were given to the AI. A source being listed does not by itself
        prove that every statement in the answer is supported by it.
      </p>
      <ol className="result-list">
        {sources.map((c) => {
          const linkable = c.source_id != null && c.document_id != null;
          return (
            <li className="result-card" key={`${c.chunk_id ?? "x"}-${c.rank}`} value={c.rank}>
              <div className="result-main">
                <div className="result-title">
                  [{c.rank}]{" "}
                  {linkable ? (
                    <Link to={`/ai/knowledge?source=${c.source_id}&document=${c.document_id}`}>
                      {c.source_code || "Source"} · document {c.document_id}
                    </Link>
                  ) : (
                    <span>{c.source_code || "Source"} · details unavailable</span>
                  )}
                </div>
                <div className="result-sub">
                  {c.chunk_index != null ? `passage ${c.chunk_index}` : "passage not identified"}
                  {c.page != null ? ` · page ${c.page}` : ""}
                  {c.section ? ` · ${c.section}` : ""}
                  {c.score != null ? ` · match ${Number(c.score).toFixed(2)}` : ""}
                </div>
                {c.snippet ? <blockquote className="ai-snippet">{c.snippet}</blockquote> : null}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/** Prediction detail: what the numbers mean, the factors and evidence, and what is not known. */
export function PredictionExplanation({ prediction }) {
  if (!prediction) return null;
  const d = describePredictionScore(prediction);
  const factors = prediction.contributing_factors || [];
  const evidence = evidenceRows(prediction.evidence);
  const limitations = prediction.limitations || [];
  const freshness = prediction.data_freshness || {};
  const window = prediction.observation_window || {};
  return (
    <section className="ai-prediction" aria-label="How to read this prediction">
      <h4>How to read this</h4>
      {d.notEvaluated ? (
        <p className="ai-caution">{d.scoreHelp}</p>
      ) : (
        <dl className="ai-defs">
          <dt>Score</dt>
          <dd>
            <b>{d.scoreLabel ?? "Not provided"}</b>
            {d.scoreHelp ? <div className="muted">{d.scoreHelp}</div> : null}
          </dd>
          <dt>Confidence</dt>
          <dd>
            <b>{d.confidenceLabel ?? "Not provided"}</b>
            <div className="muted">{d.confidenceHelp}</div>
          </dd>
        </dl>
      )}
      {prediction.stale ? <p className="ai-caution">This prediction is out of date; the underlying data has changed since it was made.</p> : null}
      {(window.days || freshness.latest_data_at || freshness.latest) ? (
        <p className="muted">
          {window.days ? `Looked at the last ${window.days} days. ` : ""}
          {freshness.latest_data_at || freshness.latest ? `Most recent data: ${freshness.latest_data_at || freshness.latest}.` : ""}
        </p>
      ) : null}

      <h5>What it was based on</h5>
      {factors.length ? (
        <table>
          <thead><tr><th>Factor</th><th>Value</th><th>Points contributed</th></tr></thead>
          <tbody>
            {factors.map((f, i) => (
              <tr key={`${f.factor}-${i}`}>
                <td>{String(f.factor || "").replace(/_/g, " ")}</td>
                <td>{f.value ?? "-"}</td>
                <td>{f.contribution ?? "not given"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="muted">The service did not list the factors behind this prediction.</p>
      )}
      {evidence.length ? (
        <ul className="detail-list">
          {evidence.map((e) => (
            <li key={e.key}>{e.type}{e.label ? `: ${e.label}` : ""}{e.id != null ? ` (#${e.id})` : ""}</li>
          ))}
        </ul>
      ) : (
        <p className="muted">No supporting records were attached.</p>
      )}

      <h5>Limits</h5>
      {limitations.length ? (
        <ul className="detail-list">{limitations.map((l, i) => <li key={i}>{l}</li>)}</ul>
      ) : (
        <p className="muted">No limitations were recorded. That doesn't mean there are none.</p>
      )}
      <p className="muted">
        Factors show what the method counted. They indicate association with the score, not what caused a problem, and a
        prediction is not a guaranteed outcome.
      </p>
    </section>
  );
}

/** Why a recommendation was made, and the fact that it is only a suggestion. */
export function RecommendationRationale({ recommendation }) {
  if (!recommendation) return null;
  const evidence = evidenceRows(recommendation.evidence);
  return (
    <section className="ai-recommendation" aria-label="Why this is recommended">
      <h4>Why this is suggested</h4>
      {recommendation.rationale ? <p>{recommendation.rationale}</p> : <p className="muted">No rationale was recorded.</p>}
      {recommendation.suggested_action ? <p><b>Suggested action:</b> {recommendation.suggested_action}</p> : null}
      {evidence.length ? (
        <ul className="detail-list">
          {evidence.map((e) => <li key={e.key}>{e.type}{e.label ? `: ${e.label}` : ""}</li>)}
        </ul>
      ) : (
        <p className="muted">No supporting records were attached.</p>
      )}
      <p className="muted">
        This is a suggestion for a person to review. Accepting it records your decision; it does not change anything by itself.
      </p>
    </section>
  );
}

/** Where a proposed/approved/executed action stands. Only "Executed" means it happened. */
export function ActionStatus({ status }) {
  const info = actionStatusInfo(status);
  return (
    <p className={`ai-action-status ai-action-${info.tone}`}>
      <b>{info.title}.</b> {info.text}
    </p>
  );
}

/** A pending/decided approval, worded so a request is never mistaken for a completed action. */
export function ApprovalStatus({ status }) {
  return <span className="ai-approval-status">{approvalStatusText(status)}</span>;
}

/**
 * What an agent run did, from the execution record: status in words, steps done vs remaining, the
 * tools it invoked and their outcome, what is waiting for a human, and how to recover from a failure.
 * Tool arguments, results and the run's input are deliberately not shown here.
 */
export function ExecutionTransparency({ execution }) {
  if (!execution) return null;
  const steps = execution.steps || [];
  const progress = stepProgress(steps);
  const invocations = execution.invocations || [];
  const waiting = steps.filter((s) => /waiting.*approval/.test(s.status || ""));
  const guidance = recoveryGuidance(execution);
  return (
    <section className="ai-execution" aria-label="What this run did">
      <p>
        <b>{executionStatusText(execution.status)}.</b>{" "}
        {progress.total
          ? `${progress.done} of ${progress.total} step${progress.total === 1 ? "" : "s"} done${progress.remaining ? `, ${progress.remaining} not finished` : ""}.`
          : "No steps were recorded."}
        {execution.agent_version_id != null ? ` Agent version ${execution.agent_version_id}.` : " Agent version not reported."}
      </p>
      {waiting.length ? (
        <p className="ai-caution" role="status">
          Waiting for a human approval before {waiting.map((s) => s.step_key).join(", ")} can run. That step has <b>not</b> run yet.
        </p>
      ) : null}
      {guidance ? <p className="muted">{guidance}</p> : null}
      {invocations.length ? (
        <>
          <h5>Tools used</h5>
          <ul className="detail-list">
            {invocations.map((inv) => (
              <li key={inv.id}>
                {inv.tool_code}: {stepStatusText(inv.status)}
                {inv.outcome_certainty && inv.outcome_certainty !== "certain" ? " (outcome uncertain - check the target before retrying)" : ""}
                {inv.error_class ? ` - ${inv.error_class}` : ""}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="muted">No tool calls were recorded for this run.</p>
      )}
      {steps.some((s) => s.status === "failed") ? (
        <ul className="detail-list">
          {steps.filter((s) => s.status === "failed").map((s) => (
            <li key={s.id}>Step {s.step_key} failed{s.error_class ? ` (${s.error_class})` : ""} after {s.attempts} attempt{s.attempts === 1 ? "" : "s"}.</li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/**
 * One consistent way to give feedback on an AI answer. Calls `onSubmit({ rating, category, comment })`,
 * which should use the existing feedback API. A failure is shown here and the form stays open.
 * The note asks people not to include confidential details; nothing else is collected.
 */
export function AiFeedback({ onSubmit, disabled = false, rated = null, categories = FEEDBACK_CATEGORIES }) {
  const uid = useId();
  const [open, setOpen] = useState(false);
  const [category, setCategory] = useState(categories[0].value);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [sent, setSent] = useState(rated != null);

  async function send(payload) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(payload);
      setSent(true);
      setOpen(false);
      setComment("");
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  if (sent) return <p className="muted ai-feedback-thanks" role="status">Thanks - your feedback was recorded.</p>;

  return (
    <div className="ai-feedback">
      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
        <button type="button" className="btn ghost" disabled={disabled || busy} onClick={() => send({ rating: 1, category: "helpful" })}>
          Helpful
        </button>
        <button type="button" className="btn ghost" disabled={disabled || busy} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          Report a problem
        </button>
      </div>
      {open ? (
        <form
          className="stack ai-feedback-form"
          onSubmit={(e) => {
            e.preventDefault();
            send({ rating: -1, category, comment: comment.trim() || undefined });
          }}
        >
          <label htmlFor={`${uid}-cat`}>What was wrong?</label>
          <select id={`${uid}-cat`} value={category} onChange={(e) => setCategory(e.target.value)}>
            {categories.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
          </select>
          <label htmlFor={`${uid}-note`}>Details (optional)</label>
          <textarea id={`${uid}-note`} rows={3} maxLength={2000} value={comment} onChange={(e) => setComment(e.target.value)} />
          <p className="muted">Please don't include passwords or confidential details.</p>
          <div className="row" style={{ gap: 8 }}>
            <button className="btn" type="submit" disabled={busy}>{busy ? "Sending…" : "Send feedback"}</button>
            <button className="btn ghost" type="button" disabled={busy} onClick={() => setOpen(false)}>Cancel</button>
          </div>
        </form>
      ) : null}
      {error ? <ErrorNotice error={error} ctx={{ method: "POST" }} compact /> : null}
    </div>
  );
}
