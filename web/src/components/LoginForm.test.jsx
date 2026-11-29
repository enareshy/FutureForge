import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  iam: {
    login: vi.fn(),
    mfaChallenge: vi.fn(),
    requestPasswordReset: vi.fn(),
  },
  setToken: vi.fn(),
}));

import { iam, setToken } from "../api.js";
import { devLoginDefaults } from "../loginDefaults.js";
import LoginForm, { describeLoginError } from "./LoginForm.jsx";

const usernameInput = () => screen.getByLabelText("Username");
const passwordInput = () => screen.getByLabelText("Password");

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("LoginForm defaults", () => {
  it("renders empty username and password fields", () => {
    render(<LoginForm onLogin={() => {}} />);
    expect(usernameInput()).toHaveValue("");
    expect(passwordInput()).toHaveValue("");
  });

  it("does not display any default administrator credentials", () => {
    const { container } = render(<LoginForm onLogin={() => {}} />);
    const html = container.innerHTML;
    expect(html).not.toContain("HelixAdmin");
    expect(html).not.toContain("HelixUser");
    expect(screen.queryByDisplayValue("admin")).toBeNull();
  });

  it("focuses the username field first", () => {
    render(<LoginForm onLogin={() => {}} />);
    expect(usernameInput()).toHaveFocus();
  });
});

describe("LoginForm validation", () => {
  it("asks for both fields without calling the API", async () => {
    render(<LoginForm onLogin={() => {}} />);
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Enter your username and password.");
    expect(iam.login).not.toHaveBeenCalled();
  });

  it("asks for the password when only the username is entered", async () => {
    render(<LoginForm onLogin={() => {}} />);
    await userEvent.type(usernameInput(), "j.patel");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Enter your password.");
    expect(iam.login).not.toHaveBeenCalled();
  });
});

describe("LoginForm sign-in", () => {
  it("signs in with valid credentials, stores the token and notifies the app", async () => {
    iam.login.mockResolvedValue({ token: "tok-1", user: { id: 7, username: "j.patel" } });
    const onLogin = vi.fn();
    render(<LoginForm onLogin={onLogin} />);
    await userEvent.type(usernameInput(), "  j.patel ");
    await userEvent.type(passwordInput(), "secret-pass");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(onLogin).toHaveBeenCalledWith({ id: 7, username: "j.patel" }));
    expect(iam.login).toHaveBeenCalledWith("j.patel", "secret-pass");
    expect(setToken).toHaveBeenCalledWith("tok-1");
  });

  it("shows an understandable message for wrong credentials", async () => {
    const err = new Error("Invalid credentials");
    err.status = 401;
    iam.login.mockRejectedValue(err);
    const onLogin = vi.fn();
    render(<LoginForm onLogin={onLogin} />);
    await userEvent.type(usernameInput(), "j.patel");
    await userEvent.type(passwordInput(), "wrong");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Incorrect username or password.");
    expect(onLogin).not.toHaveBeenCalled();
    expect(setToken).not.toHaveBeenCalled();
  });

  it("moves to the authenticator step when MFA is required, then completes sign-in", async () => {
    iam.login.mockResolvedValue({ mfaRequired: true, mfaToken: "mfa-1" });
    iam.mfaChallenge.mockResolvedValue({ token: "tok-2", user: { id: 1 } });
    const onLogin = vi.fn();
    render(<LoginForm onLogin={onLogin} />);
    await userEvent.type(usernameInput(), "admin");
    await userEvent.type(passwordInput(), "pw");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    const code = await screen.findByLabelText("Authenticator code");
    await userEvent.type(code, "123456");
    await userEvent.click(screen.getByRole("button", { name: "Verify" }));
    await waitFor(() => expect(onLogin).toHaveBeenCalledWith({ id: 1 }));
    expect(iam.mfaChallenge).toHaveBeenCalledWith({ mfaToken: "mfa-1", code: "123456" });
    expect(setToken).toHaveBeenCalledWith("tok-2");
  });
});

describe("LoginForm password visibility", () => {
  it("hides the password by default and toggles it", async () => {
    render(<LoginForm onLogin={() => {}} />);
    expect(passwordInput()).toHaveAttribute("type", "password");
    const toggle = screen.getByLabelText("Show password");
    await userEvent.click(toggle);
    expect(passwordInput()).toHaveAttribute("type", "text");
    await userEvent.click(toggle);
    expect(passwordInput()).toHaveAttribute("type", "password");
  });
});

describe("describeLoginError", () => {
  it.each([
    [{ status: 401, message: "x" }, "Incorrect username or password."],
    [{ status: 429, message: "x" }, "Too many sign-in attempts. Wait a minute and try again."],
    [{ status: 403, message: "Account is not active" }, "Account is not active"],
    [{ status: 503, message: "x" }, "The service had a problem. Try again, or contact your administrator."],
  ])("maps %j", (err, expected) => {
    expect(describeLoginError(err)).toBe(expected);
  });

  it("explains a network failure", () => {
    expect(describeLoginError(new TypeError("Failed to fetch"))).toMatch(/Cannot reach the server/);
  });
});

describe("development-only prefill", () => {
  it("is empty when no dev variables are set", () => {
    vi.stubEnv("VITE_DEV_LOGIN_USERNAME", "");
    vi.stubEnv("VITE_DEV_LOGIN_PASSWORD", "");
    expect(devLoginDefaults()).toEqual({ username: "", password: "" });
  });

  it("applies explicit dev variables in a development build only", () => {
    vi.stubEnv("VITE_DEV_LOGIN_USERNAME", "dev-user");
    vi.stubEnv("VITE_DEV_LOGIN_PASSWORD", "dev-pass");
    vi.stubEnv("DEV", true);
    expect(devLoginDefaults()).toEqual({ username: "dev-user", password: "dev-pass" });
    vi.stubEnv("DEV", false);
    expect(devLoginDefaults()).toEqual({ username: "", password: "" });
  });

  it("prefills the form only through that explicit configuration", () => {
    vi.stubEnv("VITE_DEV_LOGIN_USERNAME", "dev-user");
    vi.stubEnv("DEV", true);
    render(<LoginForm onLogin={() => {}} />);
    expect(usernameInput()).toHaveValue("dev-user");
    expect(passwordInput()).toHaveValue("");
  });
});
