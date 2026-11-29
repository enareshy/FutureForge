import React, { useState } from "react";
import { iam, setToken } from "../api.js";
import { devLoginDefaults } from "../loginDefaults.js";

// Maps a failed sign-in to a message a customer can act on. The server's
// credential errors are deliberately generic, so this never says whether the
// username or the password was wrong.
export function describeLoginError(err) {
  if (err?.status === 401) return "Incorrect username or password.";
  if (err?.status === 429) return "Too many sign-in attempts. Wait a minute and try again.";
  if (err?.status === 403) return err.message || "This account cannot sign in. Contact your administrator.";
  if (err?.status >= 500) return "The service had a problem. Try again, or contact your administrator.";
  if (err?.code === "network_error" || err instanceof TypeError) return "Cannot reach the server. Check your connection and try again.";
  return err?.message || "Sign-in failed. Try again.";
}

export default function LoginForm({ onLogin }) {
  const [initial] = useState(devLoginDefaults);
  const [username, setUsername] = useState(initial.username);
  const [password, setPassword] = useState(initial.password);
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [mfaToken, setMfaToken] = useState("");
  const [mfaCode, setMfaCode] = useState("");
  const [resetOpen, setResetOpen] = useState(false);
  const [resetId, setResetId] = useState("");
  const [resetMsg, setResetMsg] = useState("");

  async function submit(e) {
    e.preventDefault();
    if (mfaToken) {
      if (!mfaCode.trim()) {
        setError("Enter the code from your authenticator app.");
        return;
      }
    } else if (!username.trim() || !password) {
      setError(
        !username.trim() && !password
          ? "Enter your username and password."
          : !username.trim()
            ? "Enter your username."
            : "Enter your password."
      );
      return;
    }
    setBusy(true);
    setError("");
    try {
      if (mfaToken) {
        const res = await iam.mfaChallenge({ mfaToken, code: mfaCode.trim() });
        setToken(res.token);
        onLogin(res.user);
        return;
      }
      const res = await iam.login(username.trim(), password);
      if (res.mfaRequired) {
        setMfaToken(res.mfaToken);
        return;
      }
      setToken(res.token);
      onLogin(res.user);
    } catch (err) {
      setError(describeLoginError(err));
    } finally {
      setBusy(false);
    }
  }

  async function requestReset(e) {
    e.preventDefault();
    setResetMsg("");
    try {
      await iam.requestPasswordReset({ username: resetId || username });
      setResetMsg("If the account exists, a reset token was issued. Ask an operator to complete it, or use /api/authentication/password-reset/complete.");
    } catch (err) {
      setResetMsg(err.message);
    }
  }

  return (
    <div className="login-wrap">
      <form className="login-card" onSubmit={submit} noValidate>
        <div className="brand">Helix Identity Fabric</div>
        <h1>IAM Console</h1>
        <p className="sub">Central authentication for the enterprise platform.</p>
        {mfaToken ? (
          <label className="field">
            <span>Authenticator code</span>
            <input
              value={mfaCode}
              onChange={(e) => setMfaCode(e.target.value)}
              autoComplete="one-time-code"
              inputMode="numeric"
              autoFocus
              aria-invalid={error ? "true" : undefined}
            />
          </label>
        ) : (
          <>
            <label className="field">
              <span>Username</span>
              <input
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                autoFocus
                aria-invalid={error ? "true" : undefined}
              />
            </label>
            <label className="field">
              <span>Password</span>
              <input
                type={showPassword ? "text" : "password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                aria-invalid={error ? "true" : undefined}
              />
            </label>
            <label className="inline" style={{ gap: 8, marginBottom: 14, fontSize: 13 }}>
              <input
                type="checkbox"
                checked={showPassword}
                onChange={(e) => setShowPassword(e.target.checked)}
              />
              <span>Show password</span>
            </label>
          </>
        )}
        {error ? <div className="error" role="alert">{error}</div> : null}
        <button className="btn" disabled={busy}>{busy ? "Signing in…" : mfaToken ? "Verify" : "Sign in"}</button>
        {!mfaToken ? (
          <button type="button" className="btn ghost" style={{ marginTop: 10 }} onClick={() => setResetOpen(!resetOpen)}>Forgot password</button>
        ) : null}
        {resetOpen ? (
          <div style={{ marginTop: 16 }}>
            <label className="field">
              <span>Username or email</span>
              <input value={resetId} onChange={(e) => setResetId(e.target.value)} />
            </label>
            <button type="button" className="btn secondary" onClick={requestReset}>Request reset</button>
            {resetMsg ? <p className="sub" role="status">{resetMsg}</p> : null}
          </div>
        ) : null}
      </form>
    </div>
  );
}
