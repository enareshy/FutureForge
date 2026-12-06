import React from "react";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({ procurement: { setupStatus: vi.fn() } }));

import { procurement } from "../api.js";
import ProcurementSetupPage from "./ProcurementSetupPage.jsx";

beforeEach(() => {
  procurement.setupStatus.mockResolvedValue({
    ready: false, required_done: 1, required_total: 2,
    items: [
      { key: "po-rules", group: "Approvals", label: "Purchase order approval rules", done: false, required: true, detail: "No rule: a purchase order cannot be approved.", link: "/procurement/approval-setup" },
      { key: "terms", group: "Master data", label: "Payment terms", done: true, required: true, detail: "2 term(s)", link: "/procurement/settings" },
      { key: "mail", group: "Vendor portal", label: "E-mail delivery", done: false, required: false, detail: "No mail provider", link: "/delivery/admin" },
    ],
  });
});

describe("ProcurementSetupPage", () => {
  it("shows what is done and what is missing, each with a link to the screen that fixes it", async () => {
    render(<MemoryRouter><ProcurementSetupPage /></MemoryRouter>);
    expect(await screen.findByText(/1 of 2 required items are set up/)).toBeInTheDocument();
    expect(screen.getByText("No rule: a purchase order cannot be approved.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Set up Purchase order approval rules" })).toHaveAttribute("href", "/procurement/approval-setup");
    expect(screen.getByRole("link", { name: "Review Payment terms" })).toHaveAttribute("href", "/procurement/settings");
    expect(screen.getByRole("link", { name: "Set up E-mail delivery" })).toHaveAttribute("href", "/delivery/admin");
    expect(screen.getByText("Optional")).toBeInTheDocument();
  });
});
