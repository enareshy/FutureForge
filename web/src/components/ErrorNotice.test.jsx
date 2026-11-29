import React from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import ErrorNotice, { FieldError, InsufficientEvidenceNotice } from "./ErrorNotice.jsx";

const http = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

describe("ErrorNotice", () => {
  it("says what happened, what to do, and shows the reference", () => {
    render(<ErrorNotice error={http(500, "x", { requestId: "req-1", method: "GET" })} />);
    const notice = screen.getByRole("alert");
    expect(notice).toHaveTextContent("Something went wrong");
    expect(notice).toHaveTextContent("We hit a problem on our side.");
    expect(notice).toHaveTextContent(/contact your administrator/);
    expect(notice).toHaveTextContent("Reference: req-1");
  });

  it("copies the reference for support", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<ErrorNotice error={http(500, "x", { requestId: "req-1" })} />);
    await userEvent.click(screen.getByRole("button", { name: "Copy reference" }));
    expect(writeText).toHaveBeenCalledWith("req-1");
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("keeps technical detail behind a disclosure and out of the main text", () => {
    render(<ErrorNotice error={http(403, "Forbidden", { code: "forbidden", requestId: "r", details: { resource: "iam.users", action: "delete" } })} />);
    const details = screen.getByText("Technical details").closest("details");
    expect(details).not.toHaveAttribute("open");
    expect(details).toHaveTextContent("Code: forbidden");
    expect(details).toHaveTextContent("Permission: iam.users:delete");
  });

  it("offers a retry only for a transient failure of a read, and only when a retry is supplied", async () => {
    const onRetry = vi.fn();
    const { rerender } = render(<ErrorNotice error={http(503, "x", { method: "GET" })} onRetry={onRetry} />);
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(<ErrorNotice error={http(503, "x", { method: "GET" })} />);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();

    // A failed write is never offered for blind repetition.
    rerender(<ErrorNotice error={http(500, "x", { method: "POST" })} onRetry={onRetry} />);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    rerender(<ErrorNotice error={http(403, "Forbidden", { method: "GET" })} onRetry={onRetry} />);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("tells the user whether their change was saved", () => {
    const { rerender } = render(<ErrorNotice error={http(400, "Missing required fields: name", { method: "POST" })} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Nothing was saved.");
    rerender(<ErrorNotice error={http(500, "x", { method: "POST" })} />);
    expect(screen.getByRole("alert")).toHaveTextContent("We can't confirm whether your change was saved.");
  });

  it("uses a calm status role for warnings and renders nothing for a cancel", () => {
    const { rerender, container } = render(<ErrorNotice error={http(503, "x", { method: "GET" })} />);
    expect(screen.getByRole("status")).toBeInTheDocument();
    rerender(<ErrorNotice error={Object.assign(new Error("c"), { code: "aborted", status: 0 })} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("can be dismissed", async () => {
    const onDismiss = vi.fn();
    render(<ErrorNotice error={http(404, "Group not found")} onDismiss={onDismiss} />);
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalled();
  });

  it("renders nothing without an error", () => {
    const { container } = render(<ErrorNotice error={null} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("InsufficientEvidenceNotice", () => {
  it("is information, not an alert, and says it is not a system error", () => {
    render(<InsufficientEvidenceNotice confidence={0.1234} />);
    expect(screen.queryByRole("alert")).toBeNull();
    const note = screen.getByRole("note");
    expect(note).toHaveTextContent("Insufficient evidence to answer");
    expect(note).toHaveTextContent("not a system error");
    expect(note).toHaveTextContent("no sources are cited");
    expect(note).toHaveTextContent("Closest match found: 0.12");
    expect(note).toHaveTextContent("not a probability");
    expect(note).not.toHaveTextContent("%");
  });
});

describe("FieldError", () => {
  it("renders next to a field and renders nothing when there is no error", () => {
    const { rerender, container } = render(<FieldError id="e" message="This field is required." />);
    expect(screen.getByRole("alert")).toHaveTextContent("This field is required.");
    expect(container.querySelector("#e")).not.toBeNull();
    rerender(<FieldError id="e" message="" />);
    expect(container).toBeEmptyDOMElement();
  });
});
