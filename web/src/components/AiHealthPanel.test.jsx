import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../aiApi.js", async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    ai: {
      syncStatus: vi.fn(),
      assistantActions: vi.fn(),
      approveAssistantAction: vi.fn(),
      rejectAssistantAction: vi.fn(),
      executeAssistantAction: vi.fn(),
    },
  };
});

import { AiApiError, ai } from "../aiApi.js";
import AiHealthPanel, { formatAge, syncTone } from "./AiHealthPanel.jsx";

const STATUS = { counts: { projected: 40, skipped: 8 }, pending: 0, failed: 0, oldest_pending_seconds: null, failed_reasons: [] };
const action = (over = {}) => ({
  id: 1, action_type: "change.add_affected_item", status: "proposed", summary: "Add DEMO-PUMP to ECO-1",
  requested_by_name: "ai-assistant", ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  ai.syncStatus.mockResolvedValue(STATUS);
  ai.assistantActions.mockResolvedValue({ items: [] });
});

describe("formatAge / syncTone", () => {
  it("formats waiting times for people", () => {
    expect(formatAge(null)).toBe("nothing waiting");
    expect(formatAge(12.4)).toBe("12 s");
    expect(formatAge(600)).toBe("10 min");
    expect(formatAge(7200)).toBe("2.0 h");
  });

  it("is red for failures or a stalled backlog, amber while catching up, green otherwise", () => {
    expect(syncTone(null)).toBeUndefined();
    expect(syncTone({ ...STATUS })).toBe("ok");
    expect(syncTone({ ...STATUS, pending: 3, oldest_pending_seconds: 20 })).toBe("warn");
    expect(syncTone({ ...STATUS, pending: 3, oldest_pending_seconds: 900 })).toBe("danger");
    expect(syncTone({ ...STATUS, failed: 1 })).toBe("danger");
  });
});

describe("AiHealthPanel", () => {
  it("reports a healthy sync", async () => {
    render(<AiHealthPanel />);
    expect(await screen.findByText("up to date")).toBeInTheDocument();
    expect(screen.getByText(/40 applied, 8 skipped/)).toBeInTheDocument();
    expect(screen.getByText("Oldest waiting event: nothing waiting")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("warns that the projector may be stopped and lists why rows failed", async () => {
    ai.syncStatus.mockResolvedValue({
      ...STATUS, pending: 4, failed: 2, oldest_pending_seconds: 1200,
      failed_reasons: [{ reason: "schema mismatch", count: 2 }],
    });
    render(<AiHealthPanel />);
    expect(await screen.findByText("needs attention")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(/projector may be stopped/);
    expect(screen.getByText("schema mismatch")).toBeInTheDocument();
    expect(screen.getByText("Oldest waiting event: 20 min")).toBeInTheDocument();
  });

  it("shows an unavailable AI service as an error with a retry", async () => {
    ai.syncStatus.mockRejectedValueOnce(new AiApiError(503, "unavailable", "down"));
    render(<AiHealthPanel />);
    expect(await screen.findByText("The AI service isn't available")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("up to date")).toBeInTheDocument();
  });

  it("collects every proposal that needs a person, marks the AI-raised ones, and hides finished ones", async () => {
    ai.assistantActions.mockResolvedValue({
      items: [
        action({ id: 1 }),
        action({ id: 2, action_type: "quality.create_corrective_action", summary: "Open CA", requested_by_name: "alice" }),
        action({ id: 3, status: "failed", error_class: "ConflictError", summary: "Broken one" }),
        action({ id: 4, status: "executed", summary: "Done already" }),
        action({ id: 5, status: "rejected", summary: "Rejected already" }),
      ],
    });
    render(<AiHealthPanel />);
    expect(await screen.findByText("Add DEMO-PUMP to ECO-1")).toBeInTheDocument();
    expect(screen.getByText("Open CA")).toBeInTheDocument();
    expect(screen.getByText("Broken one")).toBeInTheDocument();
    expect(screen.getByText("failed (ConflictError)")).toBeInTheDocument();
    expect(screen.queryByText("Done already")).not.toBeInTheDocument();
    expect(screen.queryByText("Rejected already")).not.toBeInTheDocument();
    expect(screen.getAllByText(/raised by AI/)).toHaveLength(2);
  });
});
