import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({ iam: { changeMyPassword: vi.fn() } }));
const success = vi.fn();
vi.mock("../feedback/FeedbackProvider.jsx", () => ({ useFeedback: () => ({ success }) }));

import { iam } from "../api.js";
import AccountPage, { passwordProblems } from "./AccountPage.jsx";

beforeEach(() => vi.clearAllMocks());

describe("Your account: change password", () => {
  it("catches the obvious mistakes first", () => {
    expect(passwordProblems({ current: "", next: "", again: "" })).toEqual(["Type your current password.", "Type a new password."]);
    expect(passwordProblems({ current: "a", next: "b", again: "c" })).toEqual(["The new password and its repeat are not the same."]);
    expect(passwordProblems({ current: "a", next: "a", again: "a" })).toEqual(["The new password must be different from the current one."]);
    expect(passwordProblems({ current: "a", next: "b", again: "b" })).toEqual([]);
  });

  it("sends the current and new password, then clears the form", async () => {
    iam.changeMyPassword.mockResolvedValue({ ok: true });
    const user = userEvent.setup();
    render(<AccountPage />);
    await user.click(screen.getByRole("button", { name: "Change password" }));
    expect(await screen.findByText("Type your current password.")).toBeInTheDocument();
    expect(iam.changeMyPassword).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText("Current password"), "Old!Pass1");
    await user.type(screen.getByLabelText("New password"), "New!Pass22");
    await user.type(screen.getByLabelText("New password again"), "New!Pass22");
    await user.click(screen.getByRole("button", { name: "Change password" }));
    await waitFor(() => expect(iam.changeMyPassword).toHaveBeenCalledWith({ current_password: "Old!Pass1", new_password: "New!Pass22" }));
    await waitFor(() => expect(success).toHaveBeenCalledWith("Password changed. Your other sessions were signed out."));
    expect(screen.getByLabelText("Current password")).toHaveValue("");
  });

  it("shows the server's answer when the current password is wrong", async () => {
    iam.changeMyPassword.mockRejectedValue(Object.assign(new Error("The current password is not right"), { status: 400 }));
    const user = userEvent.setup();
    render(<AccountPage />);
    await user.type(screen.getByLabelText("Current password"), "wrong");
    await user.type(screen.getByLabelText("New password"), "New!Pass22");
    await user.type(screen.getByLabelText("New password again"), "New!Pass22");
    await user.click(screen.getByRole("button", { name: "Change password" }));
    expect(await screen.findByText(/The current password is not right/)).toBeInTheDocument();
    expect(success).not.toHaveBeenCalled();
  });
});
