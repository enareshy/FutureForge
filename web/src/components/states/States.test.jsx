import React from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { DataState, EmptyState, LoadingState, UnavailableState, unavailableReason } from "./States.jsx";

const wrap = (ui) => render(<MemoryRouter>{ui}</MemoryRouter>);
const err = (status, extra = {}) => Object.assign(new Error("x"), { status, method: "GET", ...extra });

describe("LoadingState", () => {
  it("is announced as a busy status and shows no invented progress", () => {
    render(<LoadingState what="notifications" />);
    const el = screen.getByRole("status");
    expect(el).toHaveAttribute("aria-busy", "true");
    expect(el).toHaveTextContent("Loading notifications…");
    expect(el.textContent).not.toMatch(/%/);
  });
});

describe("EmptyState", () => {
  it("renders a title, message and an action the caller supplied", async () => {
    const onClick = vi.fn();
    render(<EmptyState kind="empty" message="Add one." action={<button onClick={onClick}>Create</button>} />);
    expect(screen.getByText("Nothing here yet")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(onClick).toHaveBeenCalled();
  });

  it("uses distinct default titles per kind and announces live results", () => {
    const { rerender } = render(<EmptyState kind="no-results" live />);
    expect(screen.getByRole("status")).toHaveTextContent("No matching results");
    rerender(<EmptyState kind="no-activity" />);
    expect(screen.getByText("No activity yet")).toBeInTheDocument();
    rerender(<EmptyState kind="not-configured" />);
    expect(screen.getByText("Setup needed")).toBeInTheDocument();
  });

  it("renders no action area when none is given", () => {
    const { container } = render(<EmptyState message="m" />);
    expect(container.querySelector(".state-action")).toBeNull();
  });
});

describe("UnavailableState", () => {
  it("permission: does not say whether any records exist and is not an error", () => {
    wrap(<UnavailableState what="notifications" />);
    expect(screen.getByRole("note")).toHaveTextContent("isn’t available to your account");
    expect(document.body.textContent).not.toMatch(/no (records|notifications)|empty|0 /i);
    expect(screen.queryByRole("alert")).toBeNull();
  });
  it("edition: points to what is included", () => {
    wrap(<UnavailableState reason="edition" what="BOM" />);
    expect(screen.getByRole("link", { name: "See what's included" })).toHaveAttribute("href", "/edition");
  });
  it("classifies errors", () => {
    expect(unavailableReason(err(403))).toBe("permission");
    expect(unavailableReason(err(403, { details: { reason: "feature_not_entitled" } }))).toBe("edition");
    expect(unavailableReason(err(500))).toBeNull();
    expect(unavailableReason(null)).toBeNull();
  });
});

describe("DataState", () => {
  it("shows a loading state on first load, never an empty state", () => {
    wrap(<DataState loading hasData={false} noun="files">rows</DataState>);
    expect(screen.getByRole("status")).toHaveTextContent("Loading files…");
    expect(screen.queryByText(/no files/i)).toBeNull();
  });

  it("shows the empty collection with its action once loaded", () => {
    wrap(<DataState hasData={false} noun="files" emptyTitle="No files yet" emptyMessage="Upload one." emptyAction={<button>Upload</button>}>rows</DataState>);
    expect(screen.getByText("No files yet")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Upload" })).toBeInTheDocument();
  });

  it("shows no-results with Clear filters when filtered, and calls it", async () => {
    const clear = vi.fn();
    wrap(<DataState hasData={false} isFiltered noun="files" onClearFilters={clear}>rows</DataState>);
    expect(screen.getByRole("status")).toHaveTextContent("No files match the current filters.");
    await userEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(clear).toHaveBeenCalled();
  });

  it("a failure is an error with retry - never an empty state", async () => {
    const retry = vi.fn();
    wrap(<DataState error={err(503, { requestId: "req-1" })} hasData={false} noun="files" onRetry={retry}>rows</DataState>);
    expect(screen.queryByText(/nothing here|no files/i)).toBeNull();
    expect(document.body.textContent).toMatch(/Reference: req-1/);
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalled();
  });

  it("a 403 is 'unavailable', not an error and not empty", () => {
    wrap(<DataState error={err(403)} hasData={false} noun="notifications">rows</DataState>);
    expect(screen.getByRole("note")).toHaveTextContent("You don't have access to this");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("an entitlement refusal says the deployment is the cause", () => {
    wrap(<DataState error={err(403, { details: { reason: "feature_not_entitled" } })} hasData={false} noun="BOM">rows</DataState>);
    expect(screen.getByText("Not available in this deployment")).toBeInTheDocument();
  });

  it("keeps existing data visible, marked busy, during a refresh", () => {
    wrap(<DataState loading hasData noun="files"><ul><li>existing row</li></ul></DataState>);
    expect(screen.getByText("existing row")).toBeInTheDocument();
    expect(screen.getByText("Refreshing…")).toBeInTheDocument();
    expect(screen.getByText("existing row").closest("[aria-busy]")).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByText("Loading files…")).toBeNull();
  });

  it("keeps data and shows a compact error with retry when a refresh fails", () => {
    wrap(<DataState error={err(500)} hasData noun="files" onRetry={() => {}}><p>still here</p></DataState>);
    expect(screen.getByText("still here")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("renders children when there is data and nothing is wrong", () => {
    wrap(<DataState hasData noun="files"><p>rows</p></DataState>);
    expect(screen.getByText("rows")).toBeInTheDocument();
    expect(screen.queryByRole("status")).toBeNull();
  });
});
