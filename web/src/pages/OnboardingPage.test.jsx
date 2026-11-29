import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  iam: {
    onboarding: vi.fn(),
    onboardingAction: vi.fn(),
    orgs: vi.fn(),
    hierarchy: vi.fn(),
    createOrganization: vi.fn(),
  },
}));
vi.mock("../onboarding/aiFacts.js", () => ({ loadAiFacts: vi.fn() }));

import { iam } from "../api.js";
import { loadAiFacts } from "../onboarding/aiFacts.js";
import OnboardingPage from "./OnboardingPage.jsx";

const STEP_DEFS = [
  ["org_company", "server", true],
  ["org_structure", "server", false],
  ["admin_review", "ack", true],
  ["users", "server", false],
  ["modules_review", "ack", true],
  ["knowledge_source", "client", false],
  ["product_data", "client", false],
  ["quality_data", "client", false],
  ["assistant", "none", false],
  ["use_case", "none", false],
];

// A fake server that follows the real rules closely enough for the UI.
function makeServer(initial = {}) {
  const data = {
    started: Boolean(initial.started),
    completed: Boolean(initial.completed),
    dismissed: false,
    verified: { org_company: false, org_structure: false, users: false, ...(initial.verified || {}) },
    reviewed: { ...(initial.reviewed || {}) },
    skipped: { ...(initial.skipped || {}) },
  };
  const view = () => {
    const steps = STEP_DEFS.map(([id, verify, required]) => ({
      id,
      verify,
      required,
      skippable: !required,
      verified: verify === "server" ? Boolean(data.verified[id]) : null,
      reviewed: verify === "ack" && Boolean(data.reviewed[id]),
      skipped: !required && Boolean(data.skipped[id]),
      done: Boolean(data.verified[id]) || (verify === "ack" && Boolean(data.reviewed[id])),
    }));
    const remaining = steps.filter((s) => s.required && s.verify !== "client" && !s.done).map((s) => s.id);
    return {
      tenant_id: 7,
      state: {
        started_at: data.started ? "t" : null,
        completed_at: data.completed ? "t" : null,
        dismissed_at: data.dismissed ? "t" : null,
        steps: {},
      },
      facts: { top_orgs: data.verified.org_company ? 1 : 0, detail_orgs: 0, users: data.verified.users ? 2 : 1, groups: 3 },
      steps,
      required_remaining: remaining,
      can_complete: remaining.length === 0,
      completed: data.completed,
    };
  };
  iam.onboarding.mockImplementation(async () => view());
  iam.onboardingAction.mockImplementation(async (body) => {
    if (body.action === "start") data.started = true;
    if (body.action === "acknowledge") data.reviewed[body.step] = true;
    if (body.action === "skip") data.skipped[body.step] = true;
    if (body.action === "unskip") delete data.skipped[body.step];
    if (body.action === "dismiss") data.dismissed = true;
    if (body.action === "reopen") data.completed = false;
    if (body.action === "complete") data.completed = true;
    return view();
  });
  return data;
}

const tenant = { id: 7, name: "Acme Corp", code: "acme" };
const adminAccess = { roles: [{ code: "iam.admin", name: "Administrator" }] };
const me = { display_name: "Avery Chen", username: "admin", email: "admin@acme.test" };

function renderPage(props = {}) {
  return render(
    <MemoryRouter initialEntries={["/onboarding"]}>
      <Routes>
        <Route
          path="/onboarding"
          element={
            <OnboardingPage
              me={me}
              access={adminAccess}
              tenant={tenant}
              deployment={{ edition: "enterprise", features: {} }}
              {...props}
            />
          }
        />
        <Route path="/" element={<div>Dashboard home</div>} />
        <Route path="*" element={<div>Other page</div>} />
      </Routes>
    </MemoryRouter>
  );
}

const checklist = () => screen.getByRole("complementary", { name: "Setup checklist" });
const heading = () => screen.getByRole("heading", { level: 1 });
const screenHeading = (name) => screen.findByRole("heading", { level: 1, name });

beforeEach(() => {
  vi.clearAllMocks();
  loadAiFacts.mockResolvedValue({ reachable: true, mockOnly: false, sources: 0, productItems: 0, quality: 0 });
  iam.orgs.mockResolvedValue({ items: [{ id: 7, name: "Acme Corp", kind: "tenant", status: "active" }] });
  iam.hierarchy.mockResolvedValue({
    levels: [
      { code: "tenant", name: "Tenant", active: 1 },
      { code: "enterprise", name: "Enterprise", active: 1 },
      { code: "company", name: "Company", active: 1 },
      { code: "plant", name: "Plant", active: 1 },
    ],
    path: "Tenant → Enterprise → Company → Plant",
  });
});

describe("first-time onboarding", () => {
  it("opens on a welcome screen with the tagline and a Start setup action", async () => {
    makeServer();
    renderPage();
    expect(await screen.findByText("Deep PLM expertise + AI-driven innovation.")).toBeInTheDocument();
    expect(heading()).toHaveTextContent("Welcome to the Hiindsight Enterprise AI Platform");
    expect(screen.getByRole("button", { name: "Start setup" })).toBeInTheDocument();
  });

  it("records the start and moves to organization setup", async () => {
    makeServer();
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Start setup" }));
    await waitFor(() => expect(iam.onboardingAction).toHaveBeenCalledWith({ action: "start" }));
    expect(await screenHeading("Set up your organization")).toBeInTheDocument();
  });

  it("lets the administrator leave for the dashboard", async () => {
    makeServer();
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: /Not now/ }));
    await waitFor(() => expect(iam.onboardingAction).toHaveBeenCalledWith({ action: "dismiss" }));
    expect(await screen.findByText("Dashboard home")).toBeInTheDocument();
  });
});

describe("access restrictions", () => {
  it("shows non-administrators a message and calls no setup APIs", async () => {
    makeServer();
    renderPage({ access: { roles: [{ code: "user", name: "User" }] } });
    expect(await screen.findByText(/Setup is for administrators/)).toBeInTheDocument();
    expect(iam.onboarding).not.toHaveBeenCalled();
    expect(loadAiFacts).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Start setup" })).toBeNull();
  });

  it("asks for a tenant when none is selected", async () => {
    makeServer();
    renderPage({ tenant: null });
    expect(await screen.findByText(/Choose a tenant/)).toBeInTheDocument();
    expect(iam.onboarding).not.toHaveBeenCalled();
  });

  it("explains a permission failure from the server", async () => {
    iam.onboarding.mockRejectedValue(Object.assign(new Error("Forbidden"), { status: 403 }));
    renderPage();
    expect(await screen.findByRole("alert")).toHaveTextContent("You don't have permission to run setup for this tenant.");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});

describe("loading and error states", () => {
  it("shows a loading message first", () => {
    iam.onboarding.mockReturnValue(new Promise(() => {}));
    renderPage();
    expect(screen.getByRole("status")).toHaveTextContent("Loading your setup guide");
  });

  it("offers a retry when loading fails and recovers", async () => {
    iam.onboarding.mockRejectedValueOnce(new Error("network down"));
    renderPage();
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't load your setup progress. network down");
    makeServer();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Start setup" })).toBeInTheDocument();
  });

  it("shows an action error without losing the screen", async () => {
    makeServer();
    renderPage();
    await screen.findByRole("button", { name: "Start setup" });
    iam.onboardingAction.mockRejectedValueOnce(new Error("Something went wrong saving"));
    await userEvent.click(screen.getByRole("button", { name: "Start setup" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Something went wrong saving");
    expect(screen.getByRole("button", { name: "Start setup" })).toBeInTheDocument();
  });
});

describe("organization setup", () => {
  it("creates an organization with the existing API and refreshes the checklist", async () => {
    const data = makeServer({ started: true });
    iam.createOrganization.mockImplementation(async () => {
      data.verified.org_company = true;
      return { id: 9 };
    });
    renderPage();
    await screenHeading("Set up your organization");
    await userEvent.type(await screen.findByLabelText(/^Name/), "Acme Industries");
    expect(screen.getByLabelText(/^Short code/)).toHaveValue("acme-industries");
    await userEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() =>
      expect(iam.createOrganization).toHaveBeenCalledWith({
        name: "Acme Industries",
        code: "acme-industries",
        kind: "enterprise",
        parent_id: 7,
        description: "",
      })
    );
    expect(await screen.findByText("Created Acme Industries.")).toBeInTheDocument();
    await waitFor(() => expect(within(checklist()).getAllByText("Verified").length).toBeGreaterThanOrEqual(1));
  });

  it("validates required fields before calling the API", async () => {
    makeServer({ started: true });
    renderPage();
    await screenHeading("Set up your organization");
    await userEvent.click(await screen.findByRole("button", { name: "Add" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Enter a name.");
    expect(iam.createOrganization).not.toHaveBeenCalled();
  });

  it("shows the server's validation message", async () => {
    makeServer({ started: true });
    renderPage();
    await screenHeading("Set up your organization");
    iam.createOrganization.mockRejectedValue(new Error("code already exists"));
    await userEvent.type(await screen.findByLabelText(/^Name/), "Acme");
    await userEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("code already exists");
  });

  it("explains that the tenant itself cannot be changed here", async () => {
    makeServer({ started: true });
    renderPage();
    await screenHeading("Set up your organization");
    expect(await screen.findByText(/cannot be changed here/)).toBeInTheDocument();
  });
});

describe("people and modules", () => {
  it("shows the administrator profile and records a review only when confirmed", async () => {
    makeServer({ started: true, verified: { org_company: true } });
    renderPage();
    await screenHeading("People and access");
    expect(screen.getByText(/Roles: Administrator/)).toBeInTheDocument();
    expect(iam.onboardingAction).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "I have reviewed my administrator permissions" }));
    await waitFor(() => expect(iam.onboardingAction).toHaveBeenCalledWith({ action: "acknowledge", step: "admin_review" }));
    expect(await screen.findByRole("button", { name: "Reviewed" })).toBeDisabled();
  });

  it("is honest that invitations are not available and links to existing user management", async () => {
    makeServer({ started: true, verified: { org_company: true } });
    renderPage();
    await screenHeading("People and access");
    expect(screen.getByText(/Email invitations are not available yet/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Add users" })).toHaveAttribute("href", "/users");
  });

  it("groups modules, respects the edition and links only to available pages", async () => {
    makeServer({ started: true, verified: { org_company: true }, reviewed: { admin_review: true } });
    renderPage({ deployment: { edition: "standard", features: { bom: false } } });
    await screenHeading("Your modules");
    for (const title of [
      "Enterprise Knowledge and Search",
      "Product and BOM Intelligence",
      "Engineering and Digital Thread",
      "Manufacturing and Quality Intelligence",
      "AI Copilot and Agents",
      "Predictive Intelligence",
    ]) {
      expect(screen.getByRole("heading", { name: title })).toBeInTheDocument();
    }
    expect(screen.getByText("Not included")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Open Bill of materials" })).toBeNull();
    await waitFor(() =>
      expect(screen.getByRole("link", { name: "Open Knowledge sources" })).toHaveAttribute("href", "/ai/knowledge")
    );
  });

  it("says so when the AI service is unreachable instead of claiming modules are ready", async () => {
    loadAiFacts.mockResolvedValue({ reachable: false, sources: null, productItems: null, quality: null });
    makeServer({ started: true, verified: { org_company: true }, reviewed: { admin_review: true } });
    renderPage();
    expect(await screen.findByText(/did not answer, so AI modules are shown as unavailable/)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Open Knowledge sources" })).toBeNull();
  });
});

describe("checklist reflects actual state", () => {
  it("marks data-backed steps verified, review steps reviewed, and unreachable ones as unverifiable", async () => {
    loadAiFacts.mockResolvedValue({ reachable: false, sources: null, productItems: null, quality: null });
    makeServer({ started: true, verified: { org_company: true }, reviewed: { admin_review: true } });
    renderPage();
    await screen.findByRole("heading", { level: 1 });
    await waitFor(() => expect(within(checklist()).getAllByText("Can't check right now").length).toBe(3));
    expect(within(checklist()).getByText("Verified")).toBeInTheDocument();
    expect(within(checklist()).getByText("Reviewed")).toBeInTheDocument();
    expect(within(checklist()).getAllByText("Not tracked").length).toBe(2);
    expect(screen.getByRole("progressbar", { name: "Setup progress" })).toHaveAttribute("aria-valuenow", "25");
  });

  it("verifies AI steps from real counts", async () => {
    loadAiFacts.mockResolvedValue({ reachable: true, sources: 3, productItems: 0, quality: 12 });
    makeServer({ started: true, verified: { org_company: true } });
    renderPage();
    await screen.findByRole("heading", { level: 1 });
    await waitFor(() => expect(within(checklist()).getAllByText("Verified").length).toBe(3));
  });

  it("does not mark anything done because a link was opened", async () => {
    makeServer({ started: true, verified: { org_company: true }, reviewed: { admin_review: true, modules_review: true } });
    renderPage();
    await screen.findByRole("heading", { level: 1 });
    await userEvent.click(within(checklist()).getByRole("button", { name: "Open the AI Knowledge Assistant" }));
    await screenHeading("Getting data in");
    await userEvent.click(screen.getByRole("link", { name: "Open Copilot" }));
    expect(iam.onboardingAction).not.toHaveBeenCalled();
  });
});

describe("optional steps", () => {
  it("can skip and undo an optional step", async () => {
    makeServer({ started: true, verified: { org_company: true } });
    renderPage();
    await screen.findByRole("heading", { level: 1 });
    await userEvent.click(within(checklist()).getByRole("button", { name: "Add more users" }));
    await screenHeading("People and access");
    await userEvent.click(screen.getByRole("button", { name: "Skip this step" }));
    await waitFor(() => expect(iam.onboardingAction).toHaveBeenCalledWith({ action: "skip", step: "users" }));
    await userEvent.click(await screen.findByRole("button", { name: "Undo skip" }));
    await waitFor(() => expect(iam.onboardingAction).toHaveBeenCalledWith({ action: "unskip", step: "users" }));
  });

  it("offers a skip only for the optional structure step on the organization screen", async () => {
    makeServer({ started: true });
    renderPage();
    await screenHeading("Set up your organization");
    expect(await screen.findAllByRole("button", { name: "Skip this step" })).toHaveLength(1);
  });
});

describe("resume, persistence and completion", () => {
  it("resumes at the first unfinished required step after signing in again", async () => {
    makeServer({ started: true, verified: { org_company: true }, reviewed: { admin_review: true } });
    renderPage();
    expect(await screenHeading("Your modules")).toBeInTheDocument();
  });

  it("keeps Finish disabled until required steps are done", async () => {
    makeServer({ started: true, verified: { org_company: true }, reviewed: { admin_review: true } });
    renderPage();
    await screenHeading("Your modules");
    await userEvent.click(screen.getByRole("button", { name: "Finish" }));
    expect(await screen.findByRole("button", { name: "Finish setup" })).toBeDisabled();
    expect(screen.getByText("Still required")).toBeInTheDocument();
  });

  it("completes through the server and then shows the completed state", async () => {
    makeServer({ started: true, verified: { org_company: true }, reviewed: { admin_review: true, modules_review: true } });
    renderPage();
    await screen.findByRole("heading", { level: 1 });
    await userEvent.click(screen.getByRole("button", { name: "Finish" }));
    await userEvent.click(await screen.findByRole("button", { name: "Finish setup" }));
    await waitFor(() => expect(iam.onboardingAction).toHaveBeenCalledWith({ action: "complete" }));
    expect(await screen.findByText(/Setup complete/)).toBeInTheDocument();
  });

  it("shows a completion summary, recommended actions, and keeps the checklist available", async () => {
    makeServer({ started: true, completed: true, verified: { org_company: true }, reviewed: { admin_review: true, modules_review: true } });
    renderPage();
    await screenHeading("Review and finish");
    expect(screen.getByText(/Setup complete/)).toBeInTheDocument();
    expect(await screen.findByText("Recommended next")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reopen setup" })).toBeInTheDocument();
    expect(within(checklist()).getAllByRole("button").length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole("button", { name: "Go to Dashboard" }));
    expect(await screen.findByText("Dashboard home")).toBeInTheDocument();
  });
});
