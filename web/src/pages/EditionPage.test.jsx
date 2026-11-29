import React from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  deployment: { capabilities: vi.fn(), meta: vi.fn(), features: vi.fn() },
}));

import { deployment } from "../api.js";
import EditionPage from "./EditionPage.jsx";
import EntitlementNotice from "../components/EntitlementNotice.jsx";

const META = {
  vocabulary: {
    editions: [
      { code: "community", name: "Community", description: "Core identity and objects." },
      { code: "standard", name: "Standard", description: "Adds engineering." },
    ],
    modes: [{ code: "saas", name: "Cloud SaaS" }, { code: "local", name: "Local / On-premises" }],
  },
};
const f = (over) => ({ feature_code: "x", name: "X", category: "engineering", description: "", effective: true, reasons: [], required_edition: "Standard", notes: "SECRET OPERATOR NOTE", ...over });
const caps = (edition, catalog, mode = "saas") => ({
  edition, mode,
  profile: { support_email: "ops@example.com", notes: "internal profile notes", installation_name: "Prod-1" },
  catalog,
  summary: { total: catalog.length, effective: catalog.filter((c) => c.effective).length },
});
const CATALOG_COMMUNITY = [
  f({ feature_code: "files", name: "Document & file management", category: "core" }),
  f({ feature_code: "bom", name: "BOM engine", effective: false, reasons: ["edition_too_low"], description: "Bill-of-materials" }),
  f({ feature_code: "reporting", name: "Reporting & analytics", effective: false, reasons: ["disabled_by_operator"] }),
];
const ADMIN = { roles: [{ code: "platform.admin" }] };
const ORG_ADMIN = { roles: [{ code: "iam.admin" }] };
const renderPage = (access) => render(<MemoryRouter><EditionPage access={access} /></MemoryRouter>);

beforeEach(() => {
  deployment.meta.mockResolvedValue(META);
  deployment.capabilities.mockResolvedValue(caps("community", CATALOG_COMMUNITY));
  deployment.features.mockResolvedValue({ items: CATALOG_COMMUNITY });
});

describe("EditionPage for an ordinary user", () => {
  it("shows the edition, installation type and what is and is not included", async () => {
    renderPage({ roles: [] });
    expect(await screen.findByRole("heading", { name: "Community" })).toBeInTheDocument();
    expect(screen.getByText("Cloud SaaS")).toBeInTheDocument();
    expect(screen.getByText("1 of 3 capabilities are included.")).toBeInTheDocument();
    const bom = screen.getByText("BOM engine").closest("li");
    expect(within(bom).getByText("Not available")).toBeInTheDocument();
    expect(bom).toHaveTextContent("Your Community edition doesn't include it");
    expect(bom).toHaveTextContent("Controlled by: Edition");
    const rep = screen.getByText("Reporting & analytics").closest("li");
    expect(rep).toHaveTextContent("Turned off by your deployment administrator");
    expect(rep).toHaveTextContent("Controlled by: Deployment configuration");
    expect(rep).not.toHaveTextContent(/edition doesn't include/);
  });

  it("separates entitlement from the user's own permissions, in words", async () => {
    renderPage({ roles: [] });
    expect(await screen.findByText(/doesn't mean everyone can use it/)).toBeInTheDocument();
  });

  it("does not expose feature codes, operator notes or deployment profile details, and never calls admin APIs", async () => {
    renderPage({ roles: [] });
    await screen.findByRole("heading", { name: "Community" });
    const text = document.body.textContent;
    expect(text).not.toMatch(/SECRET OPERATOR NOTE|ops@example.com|internal profile notes|Prod-1/);
    expect(text).not.toMatch(/edition_too_low|disabled_by_operator|feature_code/);
    expect(deployment.features).not.toHaveBeenCalled();
    expect(screen.queryByRole("link", { name: /Deployment & editions/ })).toBeNull();
    expect(screen.getByText(/Organization\s+administrators can't change them/)).toBeInTheDocument();
  });

  it("filters to included or not-available capabilities", async () => {
    const user = userEvent.setup();
    renderPage({ roles: [] });
    await screen.findByText("BOM engine");
    await user.click(screen.getByRole("button", { name: "Included" }));
    expect(screen.queryByText("BOM engine")).toBeNull();
    expect(screen.getByText("Document & file management")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Not available" }));
    expect(screen.getByText("BOM engine")).toBeInTheDocument();
    expect(screen.queryByText("Document & file management")).toBeNull();
  });

  it("reflects a different edition", async () => {
    deployment.capabilities.mockResolvedValue(caps("standard", CATALOG_COMMUNITY.map((c) => ({ ...c, effective: c.feature_code !== "reporting", reasons: c.feature_code === "reporting" ? ["edition_too_low"] : [] })), "local"));
    renderPage({ roles: [] });
    expect(await screen.findByRole("heading", { name: "Standard" })).toBeInTheDocument();
    expect(screen.getByText("Local / On-premises")).toBeInTheDocument();
    expect(screen.getByText("2 of 3 capabilities are included.")).toBeInTheDocument();
  });
});

describe("EditionPage for administrators", () => {
  it("a platform administrator sees deployment-wide guidance, a management link and operator notes", async () => {
    renderPage(ADMIN);
    expect(await screen.findByText("For platform administrators")).toBeInTheDocument();
    expect(screen.getByText(/deployment-wide/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Deployment & editions" })).toHaveAttribute("href", "/deployment");
    expect(await screen.findAllByText(/Administrator note: SECRET OPERATOR NOTE/)).not.toHaveLength(0);
    expect(document.body.textContent).not.toMatch(/ops@example.com/);
  });

  it("falls back safely when the server refuses the platform administrator the settings", async () => {
    deployment.features.mockRejectedValue(Object.assign(new Error("Forbidden"), { status: 403 }));
    renderPage(ADMIN);
    expect(await screen.findByText(/can't read the deployment settings/)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Deployment & editions" })).toBeNull();
    expect(document.body.textContent).not.toMatch(/SECRET OPERATOR NOTE/);
  });

  it("an organization administrator gets no management link or notes, and no admin request", async () => {
    renderPage(ORG_ADMIN);
    await screen.findByRole("heading", { name: "Community" });
    expect(deployment.features).not.toHaveBeenCalled();
    expect(screen.queryByText("For platform administrators")).toBeNull();
    expect(screen.queryByRole("link", { name: /Deployment & editions/ })).toBeNull();
    expect(screen.getByText(/Organization\s+administrators can't change them/)).toBeInTheDocument();
  });
});

describe("EditionPage when entitlement data is unavailable", () => {
  it("says it cannot confirm, shows no guess, and can retry", async () => {
    const user = userEvent.setup();
    deployment.capabilities.mockRejectedValueOnce(Object.assign(new Error("boom"), { status: 500, requestId: "req-9" }));
    renderPage({ roles: [] });
    expect(await screen.findByText("We can't confirm what your edition includes")).toBeInTheDocument();
    expect(screen.queryByText("Included")).toBeNull();
    expect(document.body.textContent).toMatch(/Reference: req-9/);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Community" })).toBeInTheDocument();
  });
});

describe("EntitlementNotice (direct navigation to an unavailable module)", () => {
  const show = () => render(<MemoryRouter><EntitlementNotice feature="bom" /></MemoryRouter>);

  it("explains an edition restriction and states it is not about the user's permissions", async () => {
    show();
    expect(await screen.findByRole("heading", { name: "BOM engine isn't available" })).toBeInTheDocument();
    expect(screen.getByText(/Your Community edition doesn't include it/)).toBeInTheDocument();
    expect(screen.getByText(/not your own permissions/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /what's included in your edition/ })).toHaveAttribute("href", "/edition");
    expect(document.body.textContent).not.toMatch(/edition_too_low/);
  });

  it("attributes a switched-off module to the deployment, not the edition", async () => {
    deployment.capabilities.mockResolvedValue(caps("standard", [f({ feature_code: "bom", name: "BOM engine", effective: false, reasons: ["disabled_by_operator"] })]));
    show();
    expect(await screen.findByText(/Turned off by your deployment administrator/)).toBeInTheDocument();
    expect(screen.queryByText(/edition doesn't include/)).toBeNull();
  });

  it("does not claim a restriction when the ledger now says it is included", async () => {
    deployment.capabilities.mockResolvedValue(caps("standard", [f({ feature_code: "bom", name: "BOM engine" })]));
    show();
    expect(await screen.findByText(/Your deployment includes this module now/)).toBeInTheDocument();
  });

  it("does not guess a cause when the entitlement cannot be checked", async () => {
    deployment.capabilities.mockRejectedValue(Object.assign(new Error("x"), { status: 503, details: { reason: "entitlement_unverifiable" } }));
    show();
    expect(await screen.findByText("We can't confirm whether this is available")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/doesn't include it|Turned off/);
  });
});
