import React, { useState } from "react";
import { Button, Page } from "../ui/index.ts";
import { iam } from "../api.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";

// Your account: change your own password while signed in. The server checks the current password, the password policy and the recent-password
// history; on success your other sessions are signed out and this one stays.

/** The obvious mistakes, caught before the server is asked. */
export function passwordProblems(form) {
  const out = [];
  if (!form.current) out.push("Type your current password.");
  if (!form.next) out.push("Type a new password.");
  else if (form.next !== form.again) out.push("The new password and its repeat are not the same.");
  else if (form.next === form.current) out.push("The new password must be different from the current one.");
  return out;
}

export default function AccountPage() {
  const blank = { current: "", next: "", again: "" };
  const [form, setForm] = useState(blank);
  const [problems, setProblems] = useState([]);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const feedback = useFeedback();
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));

  async function save(e) {
    e.preventDefault();
    const found = passwordProblems(form);
    setProblems(found);
    setError(null);
    if (found.length) return;
    setBusy(true);
    try {
      await iam.changeMyPassword({ current_password: form.current, new_password: form.next });
      setForm(blank);
      feedback.success("Password changed. Your other sessions were signed out.");
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Page title="Your account" subtitle="Change the password you sign in with.">
      <form className="flex max-w-md flex-col gap-1" aria-label="Change password" onSubmit={save}>
        <ErrorNotice error={error} ctx={{ method: "POST" }} onDismiss={() => setError(null)} />
        <label className="field">
          <span>Current password</span>
          <input type="password" autoComplete="current-password" value={form.current} onChange={(e) => set({ current: e.target.value })} />
        </label>
        <label className="field">
          <span>New password</span>
          <input type="password" autoComplete="new-password" value={form.next} onChange={(e) => set({ next: e.target.value })} />
        </label>
        <label className="field">
          <span>New password again</span>
          <input type="password" autoComplete="new-password" value={form.again} onChange={(e) => set({ again: e.target.value })} />
        </label>
        {problems.length ? (
          <ul className="sf-errors" role="alert">
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        ) : null}
        <Button type="submit" disabled={busy} className="self-start">
          Change password
        </Button>
        <p className="m-0 text-sm text-muted">Your other sessions are signed out when the password changes; this one stays signed in.</p>
      </form>
    </Page>
  );
}
