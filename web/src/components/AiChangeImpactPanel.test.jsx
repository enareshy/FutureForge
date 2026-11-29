import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../aiApi.js", async (importActual) => {
  const actual = await importActual();
  return { ...actual, ai: { graphSearch: vi.fn(), graphChangeImpact: vi.fn() } };
});

import { AiApiError, ai } from "../aiApi.js";
import AiChangeImpactPanel from "./AiChangeImpactPanel.jsx";

const ORDER = { id: 11, entity_type: "engineering_change", stable_key: "ECO-000001", properties: { status: "APPROVED" } };
const entity = (id, type, key, name = key) => ({ id, entity_type: type, stable_key: key, name });
const IMPACT = {
  change: ORDER,
  direct_count: 2,
  indirect_count: 1,
  truncated: false,
  inferred: false,
  affected: [
    { entity: entity(21, "part", "HOUSING"), impact: "direct", confidence: 1, depth: 1, relationships: [{ relationship_type: "affects" }] },
    { entity: entity(22, "part", "BRACKET"), impact: "direct", confidence: 0.8, depth: 1, relationships: [{ relationship_type: "affects" }] },
    { entity: entity(23, "quality_issue", "NCR-1", "Cracked housing"), impact: "indirect", confidence: 0.5, depth: 2, relationships: [{ relationship_type: "affects" }, { relationship_type: "quality_affects" }] },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("AiChangeImpactPanel", () => {
  it("does not call the AI service until asked", () => {
    render(<AiChangeImpactPanel orderNumber="ECO-000001" status="APPROVED" />);
    expect(ai.graphSearch).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Analyse impact with AI" })).toBeInTheDocument();
  });

  it("finds the order by number, fetches its impact and groups the result by type", async () => {
    ai.graphSearch.mockResolvedValue({ items: [entity(99, "engineering_change", "ECO-000010"), ORDER] });
    ai.graphChangeImpact.mockResolvedValue(IMPACT);
    render(<AiChangeImpactPanel orderNumber="eco-000001" status="APPROVED" />);
    await userEvent.click(screen.getByRole("button", { name: "Analyse impact with AI" }));

    expect(await screen.findByText("Parts (2)")).toBeInTheDocument();
    expect(screen.getByText("Quality issues (1)")).toBeInTheDocument();
    expect(screen.getByText("HOUSING")).toBeInTheDocument();
    expect(screen.getByText("Cracked housing")).toBeInTheDocument();
    expect(screen.getByText("affects → quality_affects")).toBeInTheDocument();
    expect(screen.getByText("indirect (2 steps)")).toBeInTheDocument();
    expect(ai.graphSearch).toHaveBeenCalledWith({ q: "eco-000001", entity_types: "engineering_change", limit: 10 });
    expect(ai.graphChangeImpact).toHaveBeenCalledWith(11, { max_depth: 3 });
    expect(screen.queryByText(/still shows this order as/)).not.toBeInTheDocument();
  });

  it("says so when the order has not reached the AI platform (a near match is not the order)", async () => {
    ai.graphSearch.mockResolvedValue({ items: [entity(99, "engineering_change", "ECO-0000011")] });
    render(<AiChangeImpactPanel orderNumber="ECO-000001" status="DRAFT" />);
    await userEvent.click(screen.getByRole("button", { name: "Analyse impact with AI" }));
    expect(await screen.findByText(/has not reached the AI platform yet/)).toBeInTheDocument();
    expect(ai.graphChangeImpact).not.toHaveBeenCalled();
  });

  it("explains an empty impact instead of showing nothing", async () => {
    ai.graphSearch.mockResolvedValue({ items: [ORDER] });
    ai.graphChangeImpact.mockResolvedValue({ ...IMPACT, affected: [], direct_count: 0, indirect_count: 0 });
    render(<AiChangeImpactPanel orderNumber="ECO-000001" status="APPROVED" />);
    await userEvent.click(screen.getByRole("button", { name: "Analyse impact with AI" }));
    expect(await screen.findByText(/Nothing is linked to this change/)).toBeInTheDocument();
  });

  it("flags an AI copy that is behind the enterprise status, and a truncated result", async () => {
    ai.graphSearch.mockResolvedValue({ items: [ORDER] });
    ai.graphChangeImpact.mockResolvedValue({ ...IMPACT, truncated: true });
    render(<AiChangeImpactPanel orderNumber="ECO-000001" status="RELEASED" />);
    await userEvent.click(screen.getByRole("button", { name: "Analyse impact with AI" }));
    expect(await screen.findByText(/still shows this order as/)).toBeInTheDocument();
    expect(screen.getByText(/cut off at the platform limit/)).toBeInTheDocument();
  });

  it("shows a failure with retry and recovers", async () => {
    ai.graphSearch.mockRejectedValueOnce(new AiApiError(503, "unavailable", "AI service unavailable"));
    ai.graphSearch.mockResolvedValue({ items: [ORDER] });
    ai.graphChangeImpact.mockResolvedValue(IMPACT);
    render(<AiChangeImpactPanel orderNumber="ECO-000001" status="APPROVED" />);
    await userEvent.click(screen.getByRole("button", { name: "Analyse impact with AI" }));
    expect(await screen.findByText("The AI service isn't available")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Analyse impact with AI" }));
    expect(await screen.findByText("Parts (2)")).toBeInTheDocument();
    expect(screen.queryByText("The AI service isn't available")).not.toBeInTheDocument();
  });

  it("drops the previous answer when another order is selected", async () => {
    ai.graphSearch.mockResolvedValue({ items: [ORDER] });
    ai.graphChangeImpact.mockResolvedValue(IMPACT);
    const { rerender } = render(<AiChangeImpactPanel orderNumber="ECO-000001" status="APPROVED" />);
    await userEvent.click(screen.getByRole("button", { name: "Analyse impact with AI" }));
    await screen.findByText("Parts (2)");
    rerender(<AiChangeImpactPanel orderNumber="ECO-000002" status="DRAFT" />);
    await waitFor(() => expect(screen.queryByText("Parts (2)")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Analyse impact with AI" })).toBeInTheDocument();
  });
});
