import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import {
  ActionStatus,
  AiFeedback,
  EvidenceSummary,
  ExecutionTransparency,
  PredictionExplanation,
  RecommendationRationale,
  SourceList,
} from "./AiTrust.jsx";
import {
  actionStatusInfo,
  describePredictionScore,
  evidenceState,
  retrievalScoreNote,
  stepProgress,
  warningText,
} from "./trust.js";

const wrap = (ui) => render(<MemoryRouter>{ui}</MemoryRouter>);
const src = (over = {}) => ({ rank: 1, source_id: 1, source_code: "SRC-1", document_id: 7, chunk_id: 2, chunk_index: 0, score: 0.9123, snippet: "the excerpt", ...over });

describe("evidence state", () => {
  it("is cited only when the service reported a valid citation check", () => {
    expect(evidenceState({ citation_status: "valid", sources: [src()] }).kind).toBe("cited");
  });
  it("does not claim the references were checked when the service did not say so", () => {
    expect(evidenceState({ sources: [src()] }).kind).toBe("sources_unchecked");
  });
  it("flags failed citation checks", () => {
    expect(evidenceState({ citation_status: "missing", sources: [src()] }).kind).toBe("citation_issue");
    expect(evidenceState({ answer_status: "citation_warning", sources: [src()] }).kind).toBe("citation_issue");
  });
  it("recognises insufficient evidence and ungrounded answers", () => {
    expect(evidenceState({ insufficient_evidence: true }).kind).toBe("insufficient");
    expect(evidenceState({ citation_status: "not_required", citations_required: false }).kind).toBe("not_grounded");
    expect(evidenceState({}).kind).toBe("unknown");
  });
});

describe("EvidenceSummary", () => {
  it("labels the answer as AI-generated and describes the sources without overclaiming", () => {
    wrap(<EvidenceSummary response={{ citation_status: "valid", sources: [src(), src({ rank: 2, chunk_id: 3 })], confidence: 0.87, warnings: [] }} />);
    expect(screen.getByText(/AI-generated · generated from retrieved sources/)).toBeInTheDocument();
    expect(screen.getByText(/Based on 2 sources you can access/)).toBeInTheDocument();
    expect(screen.getByText(/Check the source text/)).toBeInTheDocument();
    // Retrieval score is labelled for what it is, never as a probability or percentage.
    expect(screen.getByText(/Best source match 0.87/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/87\s*%/);
  });

  it("says plainly when an answer has no citations", () => {
    wrap(<EvidenceSummary response={{ citation_status: "missing", answer_status: "citation_warning", warnings: ["no_citation_markers"], sources: [src()] }} />);
    expect(screen.getByText(/did not pass the automatic check/)).toBeInTheDocument();
    expect(screen.getByText(/doesn't point to any of its sources/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/no_citation_markers/);
  });

  it("explains insufficient evidence as not a system error, with no sources", () => {
    wrap(<EvidenceSummary response={{ insufficient_evidence: true, warnings: ["insufficient_authorized_evidence"] }} />);
    expect(screen.getByText(/not a system error/)).toBeInTheDocument();
    expect(screen.getByText(/AI-generated · no answer generated/)).toBeInTheDocument();
  });

  it("describes an ungrounded chat answer honestly", () => {
    wrap(<EvidenceSummary response={{ citation_status: "not_required", citations_required: false }} />);
    expect(screen.getByText(/not drawn from your documents and has no sources/)).toBeInTheDocument();
  });

  it("never prints raw or unknown warning codes", () => {
    expect(warningText(["totally_new_code"])).toEqual(["A quality check flagged this answer."]);
    expect(warningText(["mock_provider_output_is_not_real_analysis"])[0]).toMatch(/placeholder/);
  });

  it("flags a test model", () => {
    wrap(<EvidenceSummary response={{ citation_status: "valid", sources: [src()], is_mock: true }} />);
    expect(screen.getByText(/test model/)).toBeInTheDocument();
  });

  it("returns no score note for a missing or non-numeric value", () => {
    expect(retrievalScoreNote(null)).toBeNull();
    expect(retrievalScoreNote("abc")).toBeNull();
  });
});

describe("SourceList", () => {
  it("lists only returned sources, linking those with ids to the access-checked knowledge page", () => {
    wrap(<SourceList sources={[src({ page: 4, section: "Intro" })]} />);
    const link = screen.getByRole("link", { name: /SRC-1 · document 7/ });
    expect(link).toHaveAttribute("href", "/ai/knowledge?source=1&document=7");
    expect(screen.getByText(/page 4 · Intro · match 0.91/)).toBeInTheDocument();
    expect(screen.getByText("the excerpt")).toBeInTheDocument();
    expect(screen.getByText(/does not by itself prove/)).toBeInTheDocument();
  });

  it("does not invent pages, titles or links when metadata is missing", () => {
    wrap(<SourceList sources={[{ rank: 1, source_code: "SRC-9", chunk_id: 5 }]} />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText(/SRC-9 · details unavailable/)).toBeInTheDocument();
    expect(screen.getByText("passage not identified")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/page \d/);
  });

  it("renders nothing for an answer with no sources", () => {
    const { container } = wrap(<SourceList sources={[]} />);
    expect(container.querySelector("section")).toBeNull();
  });
});

describe("prediction scores", () => {
  it("explains a rule-based score as points, not a probability, and says no confidence is reported", () => {
    const d = describePredictionScore({ score: 42, uncertainty: { kind: "RULE_BASED_SCORE" }, confidence: null });
    expect(d.scoreLabel).toBe("42 out of 100");
    expect(d.scoreHelp).toMatch(/not a probability/);
    expect(d.confidenceLabel).toBeNull();
    expect(d.confidenceHelp).toMatch(/does not report a confidence/);
  });

  it("explains statistical confidence as interval narrowness", () => {
    const d = describePredictionScore({ score: 12.5, confidence: 0.8, uncertainty: { kind: "STATISTICAL_ESTIMATE" } });
    expect(d.confidenceLabel).toBe("0.8");
    expect(d.confidenceHelp).toMatch(/narrower statistical interval/);
    expect(d.confidenceHelp).toMatch(/not the chance/);
  });

  it("does not interpret an unknown method's numbers", () => {
    const d = describePredictionScore({ score: 0.7, confidence: 0.9, uncertainty: {} });
    expect(d.scoreHelp).toMatch(/doesn't describe its scale/);
    expect(d.confidenceHelp).toMatch(/not shown as a probability/);
  });

  it("shows not-evaluated predictions without a score", () => {
    const d = describePredictionScore({ score: null, uncertainty: { kind: "NOT_EVALUATED" } });
    expect(d.notEvaluated).toBe(true);
    expect(d.scoreLabel).toBeNull();
  });
});

describe("PredictionExplanation", () => {
  const rule = {
    score: 42, confidence: null, uncertainty: { kind: "RULE_BASED_SCORE" }, stale: false,
    contributing_factors: [{ factor: "open_issues", value: 3, contribution: 18 }],
    evidence: [{ source_type: "quality_inspection", source_id: 9, label: "INS-9" }],
    limitations: ["Only the last 30 days were considered."],
    observation_window: { days: 30 },
  };

  it("shows factors, evidence, limits and the correlation caveat", () => {
    render(<PredictionExplanation prediction={rule} />);
    expect(screen.getByText("42 out of 100")).toBeInTheDocument();
    expect(screen.getByText("open issues")).toBeInTheDocument();
    expect(screen.getByText(/quality inspection: INS-9 \(#9\)/)).toBeInTheDocument();
    expect(screen.getByText("Only the last 30 days were considered.")).toBeInTheDocument();
    expect(screen.getByText(/not what caused a problem/)).toBeInTheDocument();
    expect(screen.getByText(/not a guaranteed outcome/)).toBeInTheDocument();
    expect(screen.getByText("Not provided")).toBeInTheDocument();
  });

  it("says so when no factors, evidence or limitations were supplied", () => {
    render(<PredictionExplanation prediction={{ score: 10, uncertainty: { kind: "RULE_BASED_SCORE" } }} />);
    expect(screen.getByText(/did not list the factors/)).toBeInTheDocument();
    expect(screen.getByText(/No supporting records were attached/)).toBeInTheDocument();
    expect(screen.getByText(/doesn't mean there are none/)).toBeInTheDocument();
  });

  it("flags a stale prediction and a not-evaluated one", () => {
    const { rerender } = render(<PredictionExplanation prediction={{ ...rule, stale: true }} />);
    expect(screen.getByText(/out of date/)).toBeInTheDocument();
    rerender(<PredictionExplanation prediction={{ score: null, uncertainty: { kind: "NOT_EVALUATED" } }} />);
    expect(screen.getByText(/wasn't enough data to evaluate/)).toBeInTheDocument();
    expect(screen.queryByText(/out of 100/)).toBeNull();
  });
});

describe("RecommendationRationale", () => {
  it("shows rationale and action but frames it as a suggestion that changes nothing", () => {
    render(<RecommendationRationale recommendation={{ rationale: "Defect rate rose.", suggested_action: "Inspect line 2", evidence: [] }} />);
    expect(screen.getByText("Defect rate rose.")).toBeInTheDocument();
    expect(screen.getByText(/Inspect line 2/)).toBeInTheDocument();
    expect(screen.getByText(/does not change anything by itself/)).toBeInTheDocument();
    expect(screen.getByText(/No supporting records/)).toBeInTheDocument();
  });
  it("admits when no rationale was recorded", () => {
    render(<RecommendationRationale recommendation={{ evidence: [] }} />);
    expect(screen.getByText("No rationale was recorded.")).toBeInTheDocument();
  });
});

describe("actions and approvals", () => {
  it("never presents a proposed or approved action as done", () => {
    expect(actionStatusInfo("proposed").text).toMatch(/Nothing has been done/);
    expect(actionStatusInfo("approved").text).toMatch(/has not been executed/);
    expect(actionStatusInfo("executed").title).toBe("Executed");
    expect(actionStatusInfo("weird").title).toBe("Status unknown");
    const { rerender } = render(<ActionStatus status="proposed" />);
    expect(screen.queryByText("Executed.")).toBeNull();
    rerender(<ActionStatus status="executed" />);
    expect(screen.getByText("Executed.")).toBeInTheDocument();
  });
});

describe("ExecutionTransparency", () => {
  const base = { id: 1, status: "waiting_approval", agent_version_id: 4, steps: [
    { id: 1, step_key: "lookup", status: "succeeded", attempts: 1 },
    { id: 2, step_key: "update_record", status: "waiting_approval", attempts: 0 },
  ], invocations: [{ id: 1, tool_code: "search.read", status: "succeeded", outcome_certainty: "certain", arguments_summary: { q: "SECRET-ARG" }, result_summary: { r: "SECRET-RESULT" } }],
  input: { prompt: "HIDDEN-INPUT" } };

  it("shows progress, the paused approval step as not run, and tools used", () => {
    render(<ExecutionTransparency execution={base} />);
    expect(screen.getByText(/Paused, waiting for a human approval/)).toBeInTheDocument();
    expect(screen.getByText(/1 of 2 steps done, 1 not finished/)).toBeInTheDocument();
    expect(screen.getByText(/Agent version 4/)).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("update_record can run. That step has not run yet.");
    expect(screen.getByText(/search.read: Done/)).toBeInTheDocument();
  });

  it("never shows tool arguments, results or the run input", () => {
    render(<ExecutionTransparency execution={base} />);
    expect(document.body.textContent).not.toMatch(/SECRET-ARG|SECRET-RESULT|HIDDEN-INPUT/);
  });

  it("gives recovery guidance for failures and flags uncertain tool outcomes", () => {
    render(
      <ExecutionTransparency
        execution={{ id: 2, status: "failed", steps: [{ id: 5, step_key: "write", status: "failed", attempts: 3, error_class: "Timeout" }], invocations: [{ id: 9, tool_code: "erp.write", status: "failed", outcome_certainty: "uncertain" }] }}
      />
    );
    expect(screen.getByText(/use Retry failed/)).toBeInTheDocument();
    expect(screen.getByText(/Step write failed \(Timeout\) after 3 attempts/)).toBeInTheDocument();
    expect(screen.getByText(/outcome uncertain/)).toBeInTheDocument();
    expect(screen.getByText(/Agent version not reported/)).toBeInTheDocument();
  });

  it("is honest when no tools or steps were recorded", () => {
    render(<ExecutionTransparency execution={{ id: 3, status: "succeeded", steps: [], invocations: [] }} />);
    expect(screen.getByText(/No steps were recorded\./)).toBeInTheDocument();
    expect(screen.getByText("No tool calls were recorded for this run.")).toBeInTheDocument();
    expect(stepProgress([]).total).toBe(0);
  });
});

describe("AiFeedback", () => {
  it("sends a helpful rating in one click", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue();
    render(<AiFeedback onSubmit={onSubmit} />);
    await user.click(screen.getByRole("button", { name: "Helpful" }));
    expect(onSubmit).toHaveBeenCalledWith({ rating: 1, category: "helpful" });
    expect(await screen.findByText(/feedback was recorded/)).toBeInTheDocument();
  });

  it("reports a problem with an existing API category and optional comment", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue();
    render(<AiFeedback onSubmit={onSubmit} />);
    await user.click(screen.getByRole("button", { name: "Report a problem" }));
    await user.selectOptions(screen.getByLabelText("What was wrong?"), "poor_citations");
    await user.type(screen.getByLabelText("Details (optional)"), "wrong doc");
    expect(screen.getByText(/don't include passwords/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Send feedback" }));
    expect(onSubmit).toHaveBeenCalledWith({ rating: -1, category: "poor_citations", comment: "wrong doc" });
  });

  it("omits the comment when blank and offers only categories the API accepts", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue();
    render(<AiFeedback onSubmit={onSubmit} />);
    await user.click(screen.getByRole("button", { name: "Report a problem" }));
    const values = within(screen.getByLabelText("What was wrong?")).getAllByRole("option").map((o) => o.value);
    expect(values.every((v) => ["incorrect", "missing_information", "poor_citations", "other", "not_helpful", "helpful"].includes(v))).toBe(true);
    await user.click(screen.getByRole("button", { name: "Send feedback" }));
    expect(onSubmit).toHaveBeenCalledWith({ rating: -1, category: "incorrect", comment: undefined });
  });

  it("shows a failure with its reference, keeps the form open and allows another attempt", async () => {
    const user = userEvent.setup();
    const err = Object.assign(new Error("x"), { status: 500, requestId: "req-fb", method: "POST" });
    const onSubmit = vi.fn().mockRejectedValueOnce(err).mockResolvedValueOnce();
    render(<AiFeedback onSubmit={onSubmit} />);
    await user.click(screen.getByRole("button", { name: "Report a problem" }));
    await user.type(screen.getByLabelText("Details (optional)"), "draft text");
    await user.click(screen.getByRole("button", { name: "Send feedback" }));
    expect(await screen.findByText(/Reference/)).toHaveTextContent("req-fb");
    expect(screen.getByLabelText("Details (optional)")).toHaveValue("draft text");
    expect(screen.queryByText(/feedback was recorded/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Send feedback" }));
    await waitFor(() => expect(screen.getByText(/feedback was recorded/)).toBeInTheDocument());
    expect(onSubmit).toHaveBeenCalledTimes(2);
  });

  it("is already acknowledged for an answer that was rated before", () => {
    render(<AiFeedback onSubmit={vi.fn()} rated={1} />);
    expect(screen.getByText(/feedback was recorded/)).toBeInTheDocument();
  });

  it("prevents duplicate sends while one is in flight", async () => {
    const user = userEvent.setup();
    let release;
    const onSubmit = vi.fn(() => new Promise((r) => (release = r)));
    render(<AiFeedback onSubmit={onSubmit} />);
    await user.click(screen.getByRole("button", { name: "Helpful" }));
    expect(screen.getByRole("button", { name: "Helpful" })).toBeDisabled();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    release();
  });
});
