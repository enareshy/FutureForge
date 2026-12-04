import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({ change: { workflow: vi.fn(), saveWorkflow: vi.fn(), publishWorkflow: vi.fn() } }));

import { change } from "../api.js";
import ChangeWorkflowDesigner from "./ChangeWorkflowDesigner.jsx";

const PUBLISHED = {
  id: 1,
  version: 1,
  name: "Standard change request",
  statuses: [{ code: "DRAFT", label: "Draft", kind: "start" }, { code: "OK", label: "Ok", kind: "approved" }, { code: "DONE", label: "Done", kind: "done" }],
  steps: [{ code: "submit", label: "Submit", verb: "submit", from_status: "DRAFT", to_status: "OK", guard: "update", roles: [], requires_reason: false, is_skip: false, skips: [], approval_roles: [] }],
};

beforeEach(() => {
  vi.clearAllMocks();
  change.workflow.mockResolvedValue({ published: PUBLISHED, draft: null, versions: [], template: { name: "Standard", statuses: PUBLISHED.statuses, steps: [{ code: "submit", label: "Submit", verb: "submit", from: "DRAFT", to: "OK", guard: "update", roles: [], approval_roles: [], requires_reason: false, is_skip: false, skips: [] }] } });
});

describe("change workflow designer", () => {
  it("shows the published workflow and saves the customer's edits as a draft, listing every problem", async () => {
    change.saveWorkflow.mockResolvedValue({ workflow: {}, problems: ["status DONE cannot be reached from the start"] });
    const user = userEvent.setup();
    render(<ChangeWorkflowDesigner />);
    expect(await screen.findByDisplayValue("Draft")).toBeInTheDocument();
    await user.clear(screen.getByLabelText("Status label 1"));
    await user.type(screen.getByLabelText("Status label 1"), "Intake");
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    await waitFor(() => expect(change.saveWorkflow).toHaveBeenCalled());
    const [kind, body] = change.saveWorkflow.mock.calls[0];
    expect(kind).toBe("request");
    expect(body.statuses[0]).toEqual({ code: "DRAFT", label: "Intake", kind: "start" });
    expect(body.steps[0]).toMatchObject({ code: "submit", from: "DRAFT", to: "OK", roles: [], approval_roles: [] });
    expect(await screen.findByText("status DONE cannot be reached from the start")).toBeInTheDocument();
  });

  it("does not publish while the draft has problems", async () => {
    change.saveWorkflow.mockResolvedValue({ workflow: {}, problems: ["add at least one status"] });
    const user = userEvent.setup();
    render(<ChangeWorkflowDesigner />);
    await screen.findByDisplayValue("Draft");
    await user.click(screen.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText("Fix the problems below before publishing.")).toBeInTheDocument();
    expect(change.publishWorkflow).not.toHaveBeenCalled();
  });

  it("publishes a valid draft and says what happens to records in flight", async () => {
    change.saveWorkflow.mockResolvedValue({ workflow: {}, problems: [] });
    change.publishWorkflow.mockResolvedValue({ version: 2 });
    const onPublished = vi.fn();
    const user = userEvent.setup();
    render(<ChangeWorkflowDesigner onPublished={onPublished} />);
    await screen.findByDisplayValue("Draft");
    await user.click(screen.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText(/Version 2 is published.*already in flight keep their version/)).toBeInTheDocument();
    expect(onPublished).toHaveBeenCalled();
  });

  it("lets a step be a skip that names the steps it skips and who must approve it", async () => {
    change.saveWorkflow.mockResolvedValue({ workflow: {}, problems: [] });
    const user = userEvent.setup();
    render(<ChangeWorkflowDesigner />);
    await screen.findByDisplayValue("Draft");
    await user.click(screen.getByLabelText("Step skip 1"));
    await user.type(screen.getByLabelText("Step skips 1"), "submit");
    await user.type(screen.getByLabelText("Step approvers 1"), "quality.manager, plant.head");
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    await waitFor(() => expect(change.saveWorkflow).toHaveBeenCalled());
    expect(change.saveWorkflow.mock.calls[0][1].steps[0]).toMatchObject({ is_skip: true, skips: ["submit"], approval_roles: ["quality.manager", "plant.head"] });
  });
});
