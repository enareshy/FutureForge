import React from "react";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeedbackProvider, useFeedback } from "./FeedbackProvider.jsx";

let feedback;
function Probe() {
  feedback = useFeedback();
  return null;
}

function mount(props) {
  return render(
    <FeedbackProvider {...props}>
      <Probe />
    </FeedbackProvider>
  );
}

const http = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

describe("success and information", () => {
  it("shows a success confirmation that dismisses itself", () => {
    vi.useFakeTimers();
    mount();
    act(() => void feedback.success("The account is locked.", { title: "Done" }));
    expect(screen.getByRole("status")).toHaveTextContent("Done");
    expect(screen.getByRole("status")).toHaveTextContent("The account is locked.");
    act(() => vi.advanceTimersByTime(4100));
    expect(screen.queryByText("The account is locked.")).toBeNull();
    vi.useRealTimers();
  });

  it("can be dismissed by hand", async () => {
    mount();
    act(() => void feedback.success("Saved"));
    await userEvent.click(screen.getByRole("button", { name: "Dismiss notification" }));
    expect(screen.queryByText("Saved")).toBeNull();
  });
});

describe("failures", () => {
  it("describes an error in plain language, with the reference, as an alert", () => {
    mount();
    act(() => void feedback.failure(http(500, "internal_error", { requestId: "req-9", method: "POST" })));
    const toast = screen.getByRole("alert");
    expect(toast).toHaveTextContent("Something went wrong");
    expect(toast).toHaveTextContent("We hit a problem on our side.");
    expect(toast).toHaveTextContent("We can't confirm whether it was saved.");
    expect(toast).toHaveTextContent("Reference: req-9");
    expect(toast).not.toHaveTextContent("internal_error");
  });

  it("says plainly when nothing was saved", () => {
    mount();
    act(() => void feedback.failure(http(403, "Forbidden", { method: "DELETE" })));
    expect(screen.getByRole("alert")).toHaveTextContent("Nothing was saved.");
  });

  it("does not report a cancellation", () => {
    mount();
    act(() => void feedback.failure(Object.assign(new Error("c"), { name: "AiApiError", code: "aborted", status: 0 })));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("announces a transient problem as a status, not an alarm", () => {
    mount();
    act(() => void feedback.failure(http(503, "x", { method: "GET" })));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Temporarily unavailable");
  });
});

describe("duplicate prevention", () => {
  it("shows one notification, with a count, when the same failure happens repeatedly", () => {
    mount();
    for (let i = 0; i < 5; i += 1) act(() => void feedback.failure(http(503, "x", { method: "GET" })));
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(screen.getByLabelText("5 times")).toBeInTheDocument();
  });

  it("keeps different failures separate", () => {
    mount();
    act(() => void feedback.failure(http(503, "x", { method: "GET" })));
    act(() => void feedback.failure(http(403, "Forbidden")));
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("restarts the dismiss timer when the same failure recurs", () => {
    vi.useFakeTimers();
    mount();
    act(() => void feedback.warning("Slow response", { key: "slow" }));
    act(() => vi.advanceTimersByTime(8000));
    act(() => void feedback.warning("Slow response", { key: "slow" }));
    act(() => vi.advanceTimersByTime(8000));
    expect(screen.getByText("Slow response")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1500));
    expect(screen.queryByText("Slow response")).toBeNull();
    vi.useRealTimers();
  });

  it("never stacks more than a handful of notifications", () => {
    mount();
    for (let i = 0; i < 9; i += 1) act(() => void feedback.info(`Message ${i}`));
    expect(screen.getAllByRole("status").length).toBeLessThanOrEqual(4);
    expect(screen.getByText("Message 8")).toBeInTheDocument();
    expect(screen.queryByText("Message 0")).toBeNull();
  });
});

describe("partial success", () => {
  it("reports a mixed outcome as neither success nor failure", () => {
    mount();
    act(() => void feedback.partial({ done: 8, failed: 2, message: "Retry the failed files." }));
    const toast = screen.getByRole("status");
    expect(toast).toHaveTextContent("Partly done");
    expect(toast).toHaveTextContent("8 succeeded, 2 failed. Retry the failed files.");
  });
});

describe("without a provider", () => {
  it("is a harmless no-op, so isolated components and tests keep working", () => {
    let outside;
    function Outside() {
      outside = useFeedback();
      return <p>ok</p>;
    }
    render(<Outside />);
    expect(() => {
      outside.success("x");
      outside.failure(new Error("x"));
      outside.partial({ done: 1, failed: 1 });
      outside.dismiss(1);
    }).not.toThrow();
    expect(screen.getByText("ok")).toBeInTheDocument();
  });
});

afterEach(() => {
  vi.useRealTimers();
});
beforeEach(() => {
  feedback = undefined;
});
