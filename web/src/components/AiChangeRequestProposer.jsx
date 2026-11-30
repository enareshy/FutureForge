import React, { useState } from "react";
import { ai } from "../aiApi.js";
import AiActionQueue from "./AiActionQueue.jsx";
import ErrorNotice from "./ErrorNotice.jsx";

export const CREATE_REQUEST = "change.create_request";
const CATEGORIES = ["DESIGN", "PROCESS", "DOCUMENTATION", "SUPPLIER", "QUALITY", "OTHER"];
const PRIORITIES = ["LOW", "NORMAL", "HIGH", "URGENT"];
const EMPTY = { title: "", description: "", category: "OTHER", priority: "NORMAL", reason: "" };

// Propose a change request for approval instead of creating it directly. Useful when the person raising it should
// not, or cannot, create it themselves: someone with the right permission approves and applies it.
export default function AiChangeRequestProposer({ onApplied }) {
  const [form, setForm] = useState(EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [token, setToken] = useState(0);
  const set = (name) => (e) => setForm((f) => ({ ...f, [name]: e.target.value }));

  async function propose() {
    setBusy(true);
    setError(null);
    try {
      await ai.proposeAssistantAction({
        action_type: CREATE_REQUEST,
        target: "change_requests",
        summary: `Create change request: ${form.title.trim()}`,
        expected_effect: "A draft change request is created in Change Management.",
        arguments: { ...form, title: form.title.trim() },
      });
      setForm(EMPTY);
      setToken((n) => n + 1);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="panel">
      <h3>Propose a change request for approval</h3>
      <p className="subtle">Nothing is created until someone approves the proposal and applies it.</p>
      <div className="grid">
        <label className="field grow"><span>Title</span><input value={form.title} onChange={set("title")} /></label>
        <label className="field"><span>Category</span>
          <select value={form.category} onChange={set("category")}>{CATEGORIES.map((c) => <option key={c}>{c}</option>)}</select>
        </label>
        <label className="field"><span>Priority</span>
          <select value={form.priority} onChange={set("priority")}>{PRIORITIES.map((p) => <option key={p}>{p}</option>)}</select>
        </label>
        <label className="field grow"><span>Description</span><input value={form.description} onChange={set("description")} /></label>
        <label className="field grow"><span>Reason</span><input value={form.reason} onChange={set("reason")} /></label>
      </div>
      <button className="btn secondary" disabled={busy || !form.title.trim()} onClick={propose}>Propose</button>
      {error ? <ErrorNotice error={error} compact /> : null}
      <AiActionQueue actionType={CREATE_REQUEST} reloadToken={token} onApplied={onApplied} title="Change request proposals" />
    </div>
  );
}
