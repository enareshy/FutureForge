import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  requirements: {
    meta: vi.fn(), health: vi.fn(), configuration: vi.fn(), types: vi.fn(), list: vi.fn(), baselines: vi.fn(), validationRules: vi.fn(),
    revisions: vi.fn(), history: vi.fn(), validateRequirement: vi.fn(), transition: vi.fn(), revise: vi.fn(), setVerification: vi.fn(),
    createRelationship: vi.fn(), hierarchy: vi.fn(), create: vi.fn(), createBaseline: vi.fn(), releaseBaseline: vi.fn(), compareBaseline: vi.fn(),
    createValidationRule: vi.fn(), deleteValidationRule: vi.fn(), runValidation: vi.fn(), setConfiguration: vi.fn(), seed: vi.fn(),
  },
  projects: { list: vi.fn().mockResolvedValue({ items: [{ id: 3, number: "PRJ-000003", name: "Riverside pumps", customer: "Riverside Water", status: "WON" }] }) },
}));
vi.mock("../components/RecordSharingPanel.jsx", () => ({ default: () => null }));

import { projects, requirements } from "../api.js";
import RequirementsPage from "./RequirementsPage.jsx";

const req = (over = {}) => ({ id: 1, requirement_ref: "r-1", requirement_number: "REQ-1", title: "Pump delivers 40 l/min", requirement_type: "functional_requirement", priority: "HIGH", criticality: "MEDIUM", revision: "A", status: "DRAFT", description: "At 2 bar", ...over });

beforeEach(() => {
  projects.list.mockResolvedValue({ items: [{ id: 3, number: "PRJ-000003", name: "Riverside pumps", customer: "Riverside Water", status: "WON" }] });
  vi.clearAllMocks();
  requirements.meta.mockResolvedValue({ vocabulary: { status_transitions: { DRAFT: ["IN_REVIEW"] } } });
  requirements.health.mockResolvedValue({ counts: { requirements: 2, baselines: 1, relationships: 0, validation_rules: 1 } });
  requirements.configuration.mockResolvedValue({ numbering_prefix: "REQ" });
  requirements.types.mockResolvedValue({ items: [{ code: "functional_requirement", name: "Functional requirement" }] });
  requirements.list.mockResolvedValue({ items: [req(), req({ id: 2, requirement_ref: "r-2", requirement_number: "REQ-2", title: "Old idea", status: "OBSOLETE" })] });
  requirements.baselines.mockResolvedValue({ items: [{ id: 5, baseline_ref: "b-5", baseline_number: "BL-1", name: "First", status: "DRAFT", member_count: 1 }] });
  requirements.validationRules.mockResolvedValue({ items: [{ id: 9, code: "TITLE", name: "Has a title", rule_type: "REQUIRED", target_attribute: "title", severity: "ERROR", status: "ACTIVE" }] });
  requirements.revisions.mockResolvedValue({ items: [{ id: 1, revision: "A", revision_status: "WORKING", change_reason: "First", created_at: "2026-01-02T10:00" }] });
  requirements.history.mockResolvedValue({ items: [{ id: 1, action: "CREATED", status: "DRAFT", created_at: "2026-01-02T10:00" }] });
  requirements.validateRequirement.mockResolvedValue({ valid: false, error_count: 1, violations: [{ severity: "ERROR", message: "Needs an owner", rule_code: "OWNER" }] });
  requirements.transition.mockResolvedValue({});
  requirements.create.mockResolvedValue({ requirement_ref: "r-1" });
});

const renderAt = (url = "/requirements") => render(<MemoryRouter initialEntries={[url]}><RequirementsPage /></MemoryRouter>);

describe("RequirementsPage", () => {
  it("lists open requirements first, with totals, and can show closed ones", async () => {
    const user = userEvent.setup();
    renderAt();
    const table = await screen.findByRole("table", { name: "Requirements" });
    expect(within(table).getByText("Pump delivers 40 l/min")).toBeInTheDocument();
    expect(within(table).queryByText("Old idea")).toBeNull();
    expect(within(screen.getByRole("list", { name: "Totals" })).getByText("2")).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText("Show"), "all");
    expect(within(table).getByText("Old idea")).toBeInTheDocument();
    await user.type(screen.getByLabelText("Search requirements"), "pump");
    expect(within(table).queryByText("Old idea")).toBeNull();
  });

  it("opens a requirement on its own page with its life cycle, rule checks and next step", async () => {
    const user = userEvent.setup();
    renderAt();
    await user.click(await screen.findByRole("button", { name: "Open REQ-1" }));
    const page = await screen.findByRole("region", { name: "Requirement REQ-1" });
    expect(within(page).getByRole("list", { name: "Life cycle" })).toBeInTheDocument();
    expect(await within(page).findByText(/Needs an owner/)).toBeInTheDocument();
    await user.click(within(within(page).getByRole("group", { name: "Requirement status" })).getByRole("button", { name: "In review" }));
    await waitFor(() => expect(requirements.transition).toHaveBeenCalledWith("r-1", "IN_REVIEW"));
    expect(await screen.findByText("REQ-1 is now in review.")).toBeInTheDocument();
  });

  it("a new requirement is written in its project", async () => {
    const user = userEvent.setup();
    renderAt();
    await screen.findByRole("table", { name: "Requirements" });
    await user.click(screen.getByRole("button", { name: "New requirement" }));
    const form = screen.getByRole("region", { name: "New requirement" });
    await user.type(within(form).getByLabelText("Title"), "No leak at 10 bar");
    await within(form).findByRole("option", { name: /PRJ-000003/ });
    await user.selectOptions(within(form).getByLabelText("Project"), "3");
    await user.click(within(form).getByRole("button", { name: "Create requirement" }));
    await waitFor(() => expect(requirements.create).toHaveBeenCalledWith(expect.objectContaining({ title: "No leak at 10 bar", project_id: 3 })));
  });

  it("writes a new requirement in the side panel and opens it", async () => {
    const user = userEvent.setup();
    renderAt();
    await screen.findByRole("table", { name: "Requirements" });
    await user.click(screen.getByRole("button", { name: "New requirement" }));
    const form = screen.getByRole("region", { name: "New requirement" });
    expect(within(form).getByRole("button", { name: "Create requirement" })).toBeDisabled();
    await user.type(within(form).getByLabelText("Title"), "Runs quietly");
    await user.click(within(form).getByRole("button", { name: "Create requirement" }));
    await waitFor(() => expect(requirements.create).toHaveBeenCalledWith(expect.objectContaining({ title: "Runs quietly", requirement_type: "functional_requirement" })));
    expect(await screen.findByRole("region", { name: "Requirement REQ-1" })).toBeInTheDocument();
  });

  it("keeps example data under Settings, not in front of the list", async () => {
    const user = userEvent.setup();
    requirements.seed.mockResolvedValue({});
    renderAt();
    await screen.findByRole("table", { name: "Requirements" });
    expect(screen.queryByRole("button", { name: "Add example requirements" })).toBeNull();
    await user.click(screen.getByRole("tab", { name: "Settings" }));
    await user.click(screen.getByRole("button", { name: "Add example requirements" }));
    await waitFor(() => expect(requirements.seed).toHaveBeenCalled());
  });

  it("checks every requirement against the rules", async () => {
    const user = userEvent.setup();
    requirements.runValidation.mockResolvedValue({ evaluated: 2, rule_count: 1, total_violations: 1, results: [{ requirement_id: 1, requirement_number: "REQ-1", violations: [{ rule_code: "TITLE" }] }] });
    renderAt("/requirements?view=rules");
    await screen.findByRole("table", { name: "Rules" });
    await user.click(screen.getByRole("button", { name: "Check all requirements" }));
    const results = await screen.findByRole("region", { name: "Check results" });
    expect(within(results).getByText(/1 problems/)).toBeInTheDocument();
  });
});
