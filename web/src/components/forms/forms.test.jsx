import React, { useState } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Form, FormField, FormActions, FormSection, useFormSubmit, requiredErrors, dateOrderError } from "./index.js";

// A small form wired the way pages wire it.
function Harness({ onSubmit = async () => {}, disabled = false, readOnly = false }) {
  const [v, setV] = useState({ name: "", from: "", to: "", kind: "a", other: "" });
  const f = useFormSubmit({
    validate: () => ({
      ...requiredErrors(v, { name: "Name" }),
      // conditional: "other" is required only when kind is "other"
      ...(v.kind === "other" && !v.other.trim() ? { other: "Describe the other kind." } : {}),
      to: dateOrderError(v.from, v.to),
    }),
    onSubmit: () => onSubmit(v),
    fieldMap: { server_name: "name" },
  });
  const set = (k) => (e) => {
    setV({ ...v, [k]: e.target.value });
    f.clearFieldError(k);
  };
  return (
    <Form
      aria-label="demo"
      onSubmit={f.handleSubmit}
      submitting={f.submitting}
      disabled={disabled}
      fieldErrors={f.fieldErrors}
      formError={f.formError}
      focusSignal={f.focusSignal}
      labels={{ name: "Name", other: "Other", to: "To" }}
    >
      <FormSection title="Basics" description="Core details">
        <FormField name="name" label="Name" required hint="Shown in lists" error={f.fieldErrors.name} readOnly={readOnly}>
          <input value={v.name} onChange={set("name")} />
        </FormField>
        <FormField name="note" label="Note" optionalLabel>
          <textarea />
        </FormField>
      </FormSection>
      <FormField name="kind" label="Kind" readOnly={readOnly}>
        <select value={v.kind} onChange={set("kind")}>
          <option value="a">A</option>
          <option value="other">Other</option>
        </select>
      </FormField>
      {v.kind === "other" ? (
        <FormField name="other" label="Other" required error={f.fieldErrors.other}>
          <input value={v.other} onChange={set("other")} />
        </FormField>
      ) : null}
      <FormField name="from" label="From" optionalLabel>
        <input type="date" value={v.from} onChange={set("from")} />
      </FormField>
      <FormField name="to" label="To" optionalLabel error={f.fieldErrors.to}>
        <input type="date" value={v.to} onChange={set("to")} />
      </FormField>
      <FormField name="agree" label="I agree" layout="inline">
        <input type="checkbox" />
      </FormField>
      <FormActions submitLabel="Save" busyLabel="Saving…" submitting={f.submitting} onCancel={() => {}} />
    </Form>
  );
}

describe("FormField", () => {
  it("associates label, hint and required state with the control", () => {
    render(<Harness />);
    const input = screen.getByLabelText(/^Name/);
    expect(input).toBeRequired();
    expect(input).toHaveAttribute("aria-required", "true");
    expect(screen.getByText("(required)")).toBeInTheDocument();
    expect(screen.getAllByText("(optional)").length).toBeGreaterThan(0);
    expect(input).toHaveAccessibleDescription("Shown in lists");
  });

  it("shows an inline error tied to the control via aria-describedby", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: "Save" }));
    const input = screen.getByLabelText(/^Name/);
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAccessibleDescription(/Shown in lists/);
    expect(input).toHaveAccessibleDescription(/Name is required\./);
  });

  it("supports render-function controls and inline checkbox layout", () => {
    render(
      <FormField name="x" label="Custom" error="bad">
        {(p) => <div role="textbox" tabIndex={0} aria-label="custom-control" {...p} />}
      </FormField>
    );
    expect(screen.getByRole("textbox", { name: "custom-control" })).toHaveAttribute("aria-invalid", "true");
    render(
      <FormField name="c" label="Check me" layout="inline">
        <input type="checkbox" />
      </FormField>
    );
    expect(screen.getByLabelText("Check me")).toHaveAttribute("type", "checkbox");
  });
});

describe("validation and error summary", () => {
  it("blocks submit on client errors, lists them in a focused summary and does not call the server", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<Harness onSubmit={onSubmit} />);
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(onSubmit).not.toHaveBeenCalled();
    const summary = screen.getByText(/There is 1 problem/).closest("div");
    expect(summary).toHaveAttribute("role", "alert");
    await waitFor(() => expect(summary).toHaveFocus());
  });

  it("summary link moves focus to the field", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await user.click(screen.getByRole("link", { name: "Name" }));
    expect(screen.getByLabelText(/^Name/)).toHaveFocus();
  });

  it("clears a field error as the user edits without stealing focus", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await user.click(screen.getByLabelText(/^Name/));
    await user.keyboard("A");
    expect(screen.queryByText("Name is required.")).not.toBeInTheDocument();
    expect(screen.getByLabelText(/^Name/)).toHaveFocus();
  });

  it("applies conditional validation only when the condition holds", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue();
    render(<Harness onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText(/^Name/), "x");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(onSubmit).toHaveBeenCalledTimes(1);

    await user.selectOptions(screen.getByLabelText("Kind"), "other");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(screen.getAllByText("Describe the other kind.").length).toBeGreaterThan(0);
  });

  it("applies cross-field validation", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<Harness onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText(/^Name/), "x");
    await user.type(screen.getByLabelText(/^From/), "2025-05-02");
    await user.type(screen.getByLabelText(/^To/), "2025-05-01");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getAllByText("End date must not be before the start date.").length).toBeGreaterThan(0);
  });

  it("maps server validation errors onto fields and shows the form-level notice", async () => {
    const user = userEvent.setup();
    const err = Object.assign(new Error("Request validation failed"), {
      status: 422,
      method: "POST",
      details: { errors: [{ loc: ["body", "server_name"], msg: "Value error, Name already exists" }] },
    });
    render(<Harness onSubmit={vi.fn().mockRejectedValue(err)} />);
    await user.type(screen.getByLabelText(/^Name/), "dup");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findAllByText("Name already exists.")).not.toHaveLength(0);
    expect(screen.getByLabelText(/^Name/)).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText("Check your input")).toBeInTheDocument();
  });

  it("shows a form-level error for non-field failures", async () => {
    const user = userEvent.setup();
    const err = Object.assign(new Error("boom"), { status: 500, method: "POST" });
    render(<Harness onSubmit={vi.fn().mockRejectedValue(err)} />);
    await user.type(screen.getByLabelText(/^Name/), "x");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Something went wrong")).toBeInTheDocument();
    expect(screen.queryByText(/There (is|are)/)).not.toBeInTheDocument();
  });
});

describe("submission state", () => {
  it("disables and relabels the button while saving and prevents duplicate submits", async () => {
    const user = userEvent.setup();
    let release;
    const onSubmit = vi.fn(() => new Promise((res) => (release = res)));
    render(<Harness onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText(/^Name/), "x");
    await user.click(screen.getByRole("button", { name: "Save" }));
    const busy = screen.getByRole("button", { name: "Saving…" });
    expect(busy).toBeDisabled();
    expect(screen.getByRole("form", { name: "demo" })).toHaveAttribute("aria-busy", "true");
    // Enter key in a field re-submits the form: must be ignored while in flight.
    await user.type(screen.getByLabelText(/^Name/), "{Enter}");
    await user.click(busy);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    release();
    await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeEnabled());
  });

  it("can submit with the Enter key", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue();
    render(<Harness onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText(/^Name/), "x{Enter}");
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});

describe("disabled and read-only", () => {
  it("disables every control when the form is disabled", () => {
    render(<Harness disabled />);
    expect(screen.getByLabelText(/^Name/)).toBeDisabled();
    expect(screen.getByLabelText("Kind")).toBeDisabled();
  });

  it("uses readOnly for text inputs and disables selects", () => {
    render(<Harness readOnly />);
    expect(screen.getByLabelText(/^Name/)).toHaveAttribute("readonly");
    expect(screen.getByLabelText("Kind")).toBeDisabled();
  });

  it("cancel is a non-submitting button reachable by keyboard", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<Harness onSubmit={onSubmit} />);
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveAttribute("type", "button");
    await user.click(cancel);
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("validators", () => {
  it("flags blanks and misordered dates", () => {
    expect(requiredErrors({ a: " ", b: "x" }, { a: "A", b: "B" })).toEqual({ a: "A is required." });
    expect(dateOrderError("2025-01-02", "2025-01-01")).toBeTruthy();
    expect(dateOrderError("2025-01-01", "")).toBeUndefined();
  });
});
