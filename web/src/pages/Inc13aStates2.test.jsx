import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  search: {
    global: vi.fn(), saved: vi.fn(), history: vi.fn(), exports: vi.fn(), meta: vi.fn(), suggestions: vi.fn(),
  },
}));
vi.mock("../aiApi.js", async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    streamChat: vi.fn(),
    streamAssistantMessage: vi.fn(),
    ai: {
      predictiveStats: vi.fn(), predictiveModelPerformance: vi.fn(), predictions: vi.fn(), predictionExplanation: vi.fn(),
      runPrediction: vi.fn(), markPredictionsStale: vi.fn(), recommendations: vi.fn(), recommendation: vi.fn(),
      recommendationFeedback: vi.fn(), addRecommendationFeedback: vi.fn(), generateRecommendations: vi.fn(),
      predictiveModels: vi.fn(), predictiveModelVersions: vi.fn(), predictiveFeatures: vi.fn(), predictiveFeatureValues: vi.fn(),
      predictiveFeatureStatus: vi.fn(), predictiveDatasets: vi.fn(), predictiveDatasetVersions: vi.fn(), predictionAnalytics: vi.fn(),
      predictiveSchedules: vi.fn(), upsertPredictiveSchedule: vi.fn(), updatePredictiveSchedule: vi.fn(),
      rag: vi.fn(), chat: vi.fn(), models: vi.fn(), conversations: vi.fn(), assistantCapabilities: vi.fn(),
    },
  };
});

import { search } from "../api.js";
import { ai } from "../aiApi.js";
import SearchPage from "./SearchPage.jsx";
import AiPredictiveIntelligencePage from "./AiPredictiveIntelligencePage.jsx";

const wrap = (ui) => render(<MemoryRouter>{ui}</MemoryRouter>);
const http = (status, extra = {}) => Object.assign(new Error("x"), { status, method: "GET", ...extra });
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};

describe("Search first-use state", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    search.saved.mockResolvedValue({ items: [] });
    search.history.mockResolvedValue({ items: [] });
    search.exports.mockResolvedValue({ items: [] });
    search.meta.mockResolvedValue({});
    search.suggestions.mockResolvedValue({ items: [] });
  });

  it("before any search it invites one, and is distinct from 'no results'", () => {
    wrap(<SearchPage />);
    expect(screen.getByText("Search your records")).toBeInTheDocument();
    expect(screen.queryByText("No matching records")).toBeNull();
  });

  it("while searching it says it is loading - not 'enter a query'", async () => {
    const user = userEvent.setup();
    const d = deferred();
    search.global.mockReturnValue(d.promise);
    wrap(<SearchPage />);
    await user.type(screen.getByRole("textbox", { name: /search/i }), "pump");
    await user.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByText("Loading search results…")).toBeInTheDocument();
    expect(screen.queryByText("Search your records")).toBeNull();
    d.resolve({ items: [], total: 0, page: 1, pages: 1 });
    expect(await screen.findByText("No matching records")).toBeInTheDocument();
    expect(screen.queryByText("Search your records")).toBeNull();
  });

  it("a failed search is not presented as an invitation to search or as no results", async () => {
    const user = userEvent.setup();
    search.global.mockRejectedValue(http(500));
    wrap(<SearchPage />);
    await user.type(screen.getByRole("textbox", { name: /search/i }), "pump");
    await user.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByText(/The search didn’t complete/)).toBeInTheDocument();
    expect(screen.queryByText("Search your records")).toBeNull();
    expect(screen.queryByText("No matching records")).toBeNull();
  });
});

const PRED = { id: 12, prediction_key: "pred-1", prediction_type: "defect_risk", subject_type: "product_item", subject_id: 100, risk_category: "high", score: 72.5, severity: "high", method: "rule_based", status: "active", uncertainty: { kind: "RULE_BASED_SCORE" } };
const REC = { id: 21, recommendation_key: "rec-1", title: "Reinspect lot", severity: "high", priority: "high", status: "new" };

describe("Predictive Intelligence lists", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ai.predictiveStats.mockResolvedValue({ status: "ok" });
    ai.predictiveModelPerformance.mockResolvedValue({ risk_distribution: {} });
    ai.predictions.mockResolvedValue({ items: [PRED] });
    ai.recommendations.mockResolvedValue({ items: [REC] });
    for (const k of ["predictiveModels", "predictiveFeatures", "predictiveFeatureValues", "predictiveDatasets", "predictiveSchedules"]) ai[k].mockResolvedValue({ items: [] });
  });

  async function open(tabName) {
    const user = userEvent.setup();
    wrap(<AiPredictiveIntelligencePage />);
    await user.click(await screen.findByRole("button", { name: tabName }));
    return user;
  }

  it("predictions: loading, never 'no predictions' before the answer", async () => {
    const d = deferred();
    ai.predictions.mockReturnValue(d.promise);
    await open("Predictions");
    expect(await screen.findByText("Loading predictions…")).toBeInTheDocument();
    expect(screen.queryByText("No predictions yet")).toBeNull();
    d.resolve({ items: [] });
    expect(await screen.findByText("No predictions yet")).toBeInTheDocument();
  });

  it("predictions: a failed evaluation is an error with retry, not 'none evaluated'", async () => {
    ai.predictions.mockRejectedValueOnce(http(503, { requestId: "req-pred" }));
    const user = await open("Predictions");
    await waitFor(() => expect(document.body.textContent).toMatch(/Reference: req-pred/));
    expect(screen.queryByText("No predictions yet")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("pred-1")).toBeInTheDocument();
  });

  it("predictions: a filter with no matches says so and Clear filters restores the list", async () => {
    const user = await open("Predictions");
    await screen.findByText("pred-1");
    ai.predictions.mockImplementation((params) => Promise.resolve({ items: params.risk_category ? [] : [PRED] }));
    await user.selectOptions(screen.getAllByRole("combobox").find((el) => [...el.options].some((o) => o.value === "high")), "high");
    await user.click(screen.getAllByRole("button", { name: "Filter" })[0]);
    expect(await screen.findByText("No predictions match the current filters.")).toBeInTheDocument();
    expect(screen.queryByText("No predictions yet")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(await screen.findByText("pred-1")).toBeInTheDocument();
  });

  it("recommendations: empty explains how they are produced; failure is not empty", async () => {
    ai.recommendations.mockResolvedValueOnce({ items: [] });
    const user = await open("Recommendations");
    expect(await screen.findByText("No recommendations yet")).toBeInTheDocument();
    ai.recommendations.mockRejectedValueOnce(http(500, { requestId: "req-rec" }));
    await user.click(screen.getAllByRole("button", { name: "Refresh" })[0]);
    await waitFor(() => expect(document.body.textContent).toMatch(/Reference: req-rec/));
    expect(screen.queryByText("No recommendations yet")).toBeNull();
  });

  it("recommendations: a permission refusal is 'unavailable', not empty", async () => {
    ai.recommendations.mockRejectedValue(http(403));
    await open("Recommendations");
    expect(await screen.findByText("You don't have access to this")).toBeInTheDocument();
    expect(screen.queryByText("No recommendations yet")).toBeNull();
  });
});
