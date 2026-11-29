// Customer wording for what the existing AI services actually report.
//
// Rules this file keeps:
//  * Only data the services return is described. A missing field is "not provided", never a guess.
//  * No number is turned into a percentage or a probability. The services' own definitions are
//    stated instead (see the notes below).
//  * Citation checks are described as structural (the marker points at a retrieved source); the
//    services do not verify that a source supports a given sentence, so this never claims that.

// ── Warning codes the AI service can attach to an answer ────────────────────────────────────────
const WARNING_TEXT = {
  insufficient_authorized_evidence: "There wasn't enough accessible evidence to answer.",
  no_citations_available: "No sources were available to cite.",
  no_citation_markers: "The answer doesn't point to any of its sources, so you can't tell which source supports which statement.",
  invalid_citation_references: "The answer refers to a source number that doesn't exist.",
  malformed_citation_markers: "Some source references in the answer are malformed.",
  duplicate_citation_references: "Some source references were repeated unexpectedly.",
  unmatched_citation_evidence: "A cited source doesn't match the evidence that was retrieved.",
  invalid_citation_metadata: "Some source details are incomplete.",
  missing_extraction_citation: "An extracted value has no source.",
  invalid_extraction_citation: "An extracted value points to an invalid source.",
  invalid_extraction_output: "The extracted values couldn't be read reliably.",
  mock_provider_output_is_not_real_analysis: "This was produced by a placeholder (test) model, not a real analysis.",
  generation_cancelled: "Generation was stopped before it finished, so the answer may be incomplete.",
  generation_failed: "The answer couldn't be completed.",
  streaming_unsupported: "Live streaming isn't available for this request.",
};

const GENERIC_WARNING = "A quality check flagged this answer.";

/** Friendly text for each warning code; unknown codes get a generic line (never the raw code). */
export function warningText(codes = []) {
  const seen = new Set();
  const out = [];
  for (const code of codes || []) {
    const text = WARNING_TEXT[code] || GENERIC_WARNING;
    if (!seen.has(text)) {
      seen.add(text);
      out.push(text);
    }
  }
  return out;
}

/**
 * What the evidence for one answer amounts to.
 *   cited          sources were retrieved and the answer's references checked out structurally
 *   sources_unchecked  sources were returned but the service did not report a reference check
 *   citation_issue sources exist but the references failed a check (or none are used)
 *   insufficient   the service said it had no sufficient accessible evidence
 *   not_grounded   the answer isn't drawn from documents at all (plain chat)
 *   unknown        the service didn't say
 */
export function evidenceState({ insufficient_evidence, answer_status, citation_status, citations_required, sources } = {}) {
  const count = Array.isArray(sources) ? sources.length : 0;
  if (insufficient_evidence || answer_status === "insufficient_evidence") return { kind: "insufficient", count: 0 };
  if (answer_status === "error" || answer_status === "cancelled") return { kind: "unknown", count };
  if (citation_status === "missing" || citation_status === "invalid" || answer_status === "citation_warning") {
    return { kind: "citation_issue", count };
  }
  if (citation_status === "valid" && count > 0) return { kind: "cited", count };
  if (citations_required === false || citation_status === "not_required") return { kind: "not_grounded", count };
  // Sources came back but the service did not say its reference check passed: do not imply it did.
  if (count > 0) return { kind: "sources_unchecked", count };
  return { kind: "unknown", count };
}

export const EVIDENCE_TEXT = {
  cited: (n) => `Based on ${n} source${n === 1 ? "" : "s"} you can access. The references in the answer point at those sources. Check the source text for the statements that matter to you.`,
  citation_issue: () => "Sources were found, but the answer's references to them did not pass the automatic check. Treat the answer as unverified and check the sources yourself.",
  sources_unchecked: (n) => `${n} source${n === 1 ? " was" : "s were"} found for this answer, but the service didn't report whether the answer's references to them were checked. Check the source text yourself.`,
  insufficient: () => "No answer was given because the documents you can access don't contain enough to support one. This is not a system error.",
  not_grounded: () => "This answer is not drawn from your documents and has no sources.",
  unknown: () => "The service didn't report what this answer is based on.",
};

/** Generated vs retrieved: only what we can tell from the response. */
export function answerOrigin(state) {
  if (["cited", "citation_issue", "sources_unchecked"].includes(state.kind)) return "generated from retrieved sources";
  if (state.kind === "not_grounded") return "generated, not from your documents";
  if (state.kind === "insufficient") return "no answer generated";
  return "generated";
}

/**
 * The knowledge assistant's `confidence` is the best retrieval match score among the sources found
 * (rounded, as returned). It says how closely the best source matched the question - it is not
 * the probability that the answer is right.
 */
export function retrievalScoreNote(value) {
  const n = Number(value);
  if (value == null || !Number.isFinite(n)) return null;
  return {
    label: `Best source match ${n.toFixed(2)}`,
    help: "How closely the best-matching source matched your question. It is not the probability that the answer is correct.",
  };
}

// ── Predictions ────────────────────────────────────────────────────────────────────────────────
/**
 * Describe a prediction's score and confidence the way the predictive service defines them.
 *   RULE_BASED_SCORE      0-100 points from fixed rules over the data found; no confidence is given.
 *   STATISTICAL_ESTIMATE  an observed rate (0-100) from inspected units; `confidence` = 1 - width of
 *                         the 95% interval, so it reflects how much data there was.
 *   NOT_EVALUATED         not enough data; no score.
 * Anything else: say what we have and that the basis isn't described.
 */
export function describePredictionScore(prediction = {}) {
  const kind = prediction.uncertainty?.kind || "";
  const hasScore = prediction.score != null;
  const hasConfidence = prediction.confidence != null;
  const out = { kind, scoreLabel: null, scoreHelp: "", confidenceLabel: null, confidenceHelp: "", notEvaluated: false };

  if (kind === "NOT_EVALUATED" || (!hasScore && prediction.risk_category === "insufficient_data")) {
    out.notEvaluated = true;
    out.scoreHelp = "There wasn't enough data to evaluate this, so no score is shown.";
    return out;
  }
  if (hasScore) {
    out.scoreLabel = `${prediction.score} out of 100`;
    if (kind === "RULE_BASED_SCORE") {
      out.scoreHelp = "A rule-based indicator: points added for each risk signal the rules found. It ranks relative concern. It is not a probability that anything will happen.";
    } else if (kind === "STATISTICAL_ESTIMATE") {
      out.scoreHelp = "The rate observed in the inspected units, scaled to 100. It describes the past window, not a guaranteed future outcome.";
    } else {
      out.scoreHelp = "A score from the prediction method. The service doesn't describe its scale, so don't read it as a probability.";
    }
  }
  if (hasConfidence) {
    out.confidenceLabel = String(prediction.confidence);
    out.confidenceHelp = kind === "STATISTICAL_ESTIMATE"
      ? "Higher when the estimate rests on more data (a narrower statistical interval). It is not the chance that the prediction is right."
      : "A figure reported by the service. Its basis isn't described, so it is not shown as a probability.";
  } else {
    out.confidenceHelp = "This method does not report a confidence value.";
  }
  return out;
}

/** Evidence entries for a prediction/recommendation, reduced to safe, displayable fields. */
export function evidenceRows(evidence = []) {
  return (Array.isArray(evidence) ? evidence : []).map((e, index) => ({
    key: `${e.source_type || "evidence"}-${e.source_id ?? index}`,
    type: String(e.source_type || "record").replace(/_/g, " "),
    label: e.label ?? null,
    id: e.source_id ?? null,
  }));
}

// ── Copilot actions and agent approvals ───────────────────────────────────────────────────────
// A proposed or approved action has NOT happened. Only "executed" means it did.
const ACTION_STATUS = {
  proposed: { tone: "pending", title: "Proposed", text: "Waiting for a person to approve it. Nothing has been done." },
  approved: { tone: "pending", title: "Approved, not yet run", text: "It has been approved but has not been executed." },
  rejected: { tone: "stopped", title: "Rejected", text: "It was rejected and will not run." },
  expired: { tone: "stopped", title: "Expired", text: "It expired before anyone decided. It did not run." },
  executed: { tone: "done", title: "Executed", text: "It was carried out." },
  failed: { tone: "failed", title: "Failed", text: "It was started but did not complete. Check the target before trying again." },
};
export function actionStatusInfo(status) {
  return ACTION_STATUS[status] || { tone: "unknown", title: "Status unknown", text: "The service didn't report whether this ran." };
}

const EXECUTION_STATUS = {
  queued: "Waiting to start",
  running: "Running",
  waiting_approval: "Paused, waiting for a human approval",
  waiting_for_approval: "Paused, waiting for a human approval",
  succeeded: "Completed",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
  cancel_requested: "Cancelling",
  timed_out: "Timed out",
};
export function executionStatusText(status) {
  return EXECUTION_STATUS[status] || String(status || "unknown").replace(/_/g, " ");
}

const STEP_STATUS = {
  pending: "Not started",
  queued: "Not started",
  running: "Running",
  succeeded: "Done",
  completed: "Done",
  failed: "Failed",
  skipped: "Skipped",
  waiting_approval: "Waiting for approval",
  waiting_for_approval: "Waiting for approval",
  cancelled: "Cancelled",
};
export function stepStatusText(status) {
  return STEP_STATUS[status] || String(status || "unknown").replace(/_/g, " ");
}

/** Done vs remaining steps, from the step list the service returned. */
export function stepProgress(steps = []) {
  const list = Array.isArray(steps) ? steps : [];
  const done = list.filter((s) => ["succeeded", "completed", "skipped"].includes(s.status)).length;
  return { done, total: list.length, remaining: list.length - done };
}

const APPROVAL_STATUS = {
  pending: "Waiting for a decision. The step has not run.",
  approved: "Approved. This releases the paused step; the run continues under the same limits.",
  rejected: "Rejected. The step will not run.",
  expired: "Expired without a decision. The step did not run.",
  cancelled: "Cancelled.",
};
export function approvalStatusText(status) {
  return APPROVAL_STATUS[status] || "Status not reported.";
}

/** Recovery guidance for a failed execution/step, from what the service reports. */
export function recoveryGuidance(execution = {}) {
  if (execution.status === "failed" || execution.status === "timed_out") {
    const failedSteps = (execution.steps || []).filter((s) => s.status === "failed");
    return failedSteps.length
      ? "Some steps failed. Review the failed steps, then use Retry failed. Steps that already succeeded are not repeated."
      : "The run did not finish. You can start it again, or ask an administrator to check the run's audit trail.";
  }
  if (execution.status === "waiting_approval" || execution.status === "waiting_for_approval") {
    return "This run is paused until a person decides on the pending approval. Nothing further happens until then.";
  }
  return "";
}

// ── Feedback ─────────────────────────────────────────────────────────────────────────────────
// The categories the existing assistant feedback API accepts. Nothing else is sent.
export const FEEDBACK_CATEGORIES = [
  { value: "incorrect", label: "Incorrect answer" },
  { value: "missing_information", label: "Missing information" },
  { value: "poor_citations", label: "Missing or irrelevant sources" },
  { value: "other", label: "Something else (e.g. unsupported conclusion)" },
  { value: "not_helpful", label: "Not helpful" },
];
