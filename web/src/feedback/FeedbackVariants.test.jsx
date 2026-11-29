import React from "react";
import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeedbackProvider, useFeedback } from "./FeedbackProvider.jsx";

let feedback;
function Probe() {
  feedback = useFeedback();
  return null;
}
const mount = () =>
  render(
    <FeedbackProvider>
      <Probe />
    </FeedbackProvider>
  );
const http = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

describe("variants, durations and announcements", () => {
  afterEach(() => vi.useRealTimers());

  it("renders all four variants with a title, a style class and the right live-region role", () => {
    mount();
    act(() => {
      feedback.success("Saved it");
      feedback.info("FYI body");
      feedback.warning("Careful body");
      feedback.error("Broke body");
    });
    const toasts = [...document.querySelectorAll(".toast")];
    expect(toasts.map((t) => t.className.replace("toast ", ""))).toEqual([
      "toast-success",
      "toast-info",
      "toast-warning",
      "toast-error",
    ]);
    // Only the error interrupts assistive tech; the rest are polite status updates.
    expect(screen.getAllByRole("status")).toHaveLength(3);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByText("Done")).toBeInTheDocument();
    expect(screen.getByText("For your information")).toBeInTheDocument();
    expect(screen.getByText("Heads up")).toBeInTheDocument();
    expect(screen.getByText("Something went wrong")).toBeInTheDocument();
  });

  it("keeps errors up longer than successes", () => {
    vi.useFakeTimers();
    mount();
    act(() => {
      feedback.success("ok body");
      feedback.error("bad body");
    });
    act(() => vi.advanceTimersByTime(4100));
    expect(screen.queryByText("ok body")).toBeNull();
    expect(screen.getByText("bad body")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(6000));
    expect(screen.queryByText("bad body")).toBeNull();
  });

  it("holds a toast open while hovered and restarts the countdown on leave", () => {
    vi.useFakeTimers();
    mount();
    act(() => void feedback.success("hold me"));
    const toast = screen.getByText("hold me").closest(".toast");
    act(() => void toast.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body })));
    act(() => vi.advanceTimersByTime(20000));
    expect(screen.getByText("hold me")).toBeInTheDocument();
    act(() => void toast.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })));
    act(() => vi.advanceTimersByTime(4100));
    expect(screen.queryByText("hold me")).toBeNull();
  });

  it("shows the reference and guidance for a failed write, and never leaks internals", () => {
    mount();
    act(
      () =>
        void feedback.failure(http(500, "select * from jobs where id=1 at Object.<anonymous> (/app/x.js:1:1)", { requestId: "req-42" }), {
          method: "POST",
        })
    );
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Reference: req-42");
    expect(alert).toHaveTextContent("may not have been saved");
    expect(alert).not.toHaveTextContent(/select \*|node_modules|\/app\//i);
  });

  it("suppresses an identical toast shown twice and caps simultaneous toasts", () => {
    mount();
    act(() => {
      feedback.success("same");
      feedback.success("same");
    });
    expect(screen.getAllByText("same")).toHaveLength(1);
    expect(screen.getByLabelText("2 times")).toBeInTheDocument();
    act(() => {
      for (let i = 0; i < 8; i += 1) feedback.info(`n${i}`);
    });
    expect(document.querySelectorAll(".toast").length).toBeLessThanOrEqual(4);
  });
});
