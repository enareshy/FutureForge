import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

vi.mock("../aiApi.js", async (importActual) => {
  const actual = await importActual();
  return { ...actual, ai: { capabilities: vi.fn(), usage: vi.fn() } };
});

import { AiApiError, ai } from "../aiApi.js";
import AiDashboardPage from "./AiDashboardPage.jsx";

function renderPage() {
  return render(
    <MemoryRouter>
      <AiDashboardPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("AiDashboardPage when the AI service has a problem", () => {
  it("explains that the service is unavailable, what to do and the reference to quote", async () => {
    ai.capabilities.mockRejectedValue(new AiApiError(503, "service_unavailable", "x", "req-down"));
    ai.usage.mockRejectedValue(new AiApiError(503, "service_unavailable", "x", "req-down"));
    renderPage();
    const notice = await screen.findByRole("status");
    expect(notice).toHaveTextContent("The AI service isn't available");
    expect(notice).toHaveTextContent("Try again in a few minutes");
    expect(notice).toHaveTextContent("contact your administrator");
    expect(notice).toHaveTextContent("Reference: req-down");
    // The machine code is available to support, but only inside the collapsed technical details.
    const details = notice.querySelector("details");
    expect(details).not.toHaveAttribute("open");
    expect(details).toHaveTextContent("Code: service_unavailable");
    expect(notice.querySelector(".error-notice-main > p")).not.toHaveTextContent("service_unavailable");
  });

  it("treats a bare gateway failure (no AI response at all) as the service being down", async () => {
    ai.capabilities.mockRejectedValue(new AiApiError(502, "http_error", "Request failed (502)"));
    ai.usage.mockRejectedValue(new AiApiError(502, "http_error", "Request failed (502)"));
    renderPage();
    expect(await screen.findByText("The AI service isn't available")).toBeInTheDocument();
  });

  it("tells the user a missing permission is for an administrator to fix", async () => {
    ai.capabilities.mockRejectedValue(new AiApiError(403, "forbidden", "Forbidden", "req-403"));
    ai.usage.mockRejectedValue(new AiApiError(403, "forbidden", "Forbidden", "req-403"));
    renderPage();
    const notice = await screen.findByRole("alert");
    expect(notice).toHaveTextContent("You don't have permission to do this.");
    expect(notice).toHaveTextContent("Ask your administrator");
  });
});
