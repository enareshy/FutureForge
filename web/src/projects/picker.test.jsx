import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({ projects: { list: vi.fn() } }));
import { projects } from "../api.js";
import { ProjectPicker } from "./ProjectPicker.tsx";

beforeEach(() => {
  vi.clearAllMocks();
  projects.list.mockResolvedValue({ items: [
    { id: 3, number: "PRJ-000003", name: "Riverside pumps", customer: "Riverside Water", status: "WON" },
    { id: 4, number: "PRJ-000004", name: "Valley", customer: "Valley Irrigation", status: "ENQUIRY" },
  ] });
});

describe("ProjectPicker", () => {
  it("offers the open projects and gives the chosen one's id", async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<ProjectPicker value={null} onChange={onChange} />);
    const select = await screen.findByLabelText("Project");
    await waitFor(() => expect(screen.getByRole("option", { name: "PRJ-000003 · Riverside pumps (Riverside Water)" })).toBeInTheDocument());
    expect(projects.list).toHaveBeenCalledWith("?status=ENQUIRY,QUOTED,WON,IN_PRODUCTION,DELIVERED&page_size=200");
    await user.selectOptions(select, "3");
    expect(onChange).toHaveBeenLastCalledWith(3);
    await user.selectOptions(select, "");
    expect(onChange).toHaveBeenLastCalledWith(null);
  });
  it("says when a project must be chosen, and offers no empty choice", async () => {
    render(<ProjectPicker value={null} onChange={() => {}} required />);
    await screen.findByRole("option", { name: /PRJ-000004/ });
    expect(screen.getByRole("option", { name: "Choose the project" })).toBeDisabled();
    expect(screen.getByLabelText("Project")).toBeRequired();
  });
  it("picks a project given by number (from the project page's Add)", async () => {
    const onChange = vi.fn();
    render(<ProjectPicker value={null} initialNumber="PRJ-000004" onChange={onChange} />);
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(4));
  });
});
