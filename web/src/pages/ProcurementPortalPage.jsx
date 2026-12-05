import React, { useCallback, useEffect, useState } from "react";
import { procurement } from "../api.js";

// The buyer's side of the supplier portal: who may sign in for a vendor, what vendors asked to change (profile, documents) and what they did.
// The platform does not send mail: an invitation gives a link to pass on, or a notification rule on ProcPortalInvited can send it.
const TABS = [["users", "Vendor users"], ["requests", "Change requests"], ["activity", "Activity"]];
const words = (s) => String(s || "").toLowerCase().replace(/_/g, " ");

export default function ProcurementPortalPage() {
  const [tab, setTab] = useState("users");
  const [vendor, setVendor] = useState("");
  const [users, setUsers] = useState([]);
  const [form, setForm] = useState({ email: "", display_name: "", role: "ADMIN" });
  const [link, setLink] = useState("");
  const [requests, setRequests] = useState([]);
  const [note, setNote] = useState("");
  const [activity, setActivity] = useState([]);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const loadRequests = useCallback(async () => {
    try { setRequests((await procurement.portalRequests("PENDING")).items || []); } catch (err) { setError(err.message); }
  }, []);
  useEffect(() => { if (tab === "requests") loadRequests(); }, [tab, loadRequests]);

  async function guard(fn, done = "") {
    setError("");
    setMessage("");
    try {
      const r = await fn();
      if (done) setMessage(done);
      return r;
    } catch (err) {
      setError(err.message);
      return null;
    }
  }
  const loadUsers = async () => { const r = await guard(() => procurement.portalUsers(vendor)); if (r) setUsers(r.items); };
  const loadActivity = async () => { const r = await guard(() => procurement.portalActivity(vendor)); if (r) setActivity(r.items); };
  async function invite() {
    const r = await guard(() => procurement.portalInvite(vendor, form), "");
    if (r) { setLink(`${window.location.origin}${r.invite_path}`); setForm({ email: "", display_name: "", role: "ADMIN" }); loadUsers(); }
  }
  async function act(id, action) {
    const r = await guard(() => procurement.portalUserAction(vendor, id, action));
    if (r?.invite_path) setLink(`${window.location.origin}${r.invite_path}`);
    if (r) loadUsers();
  }
  async function decide(id, decision) {
    const r = await guard(() => procurement.portalDecide(id, { decision, note }), decision === "approve" ? "Change applied." : "Change rejected.");
    if (r) { setNote(""); loadRequests(); }
  }

  return (
    <section>
      <h2>Supplier portal</h2>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {message ? <p className="notice">{message}</p> : null}
      <div className="tabs" role="tablist">
        {TABS.map(([key, label]) => <button key={key} role="tab" aria-selected={tab === key} className={tab === key ? "btn" : "btn ghost"} onClick={() => setTab(key)}>{label}</button>)}
      </div>

      {tab !== "requests" ? (
        <div className="row">
          <label><span>Vendor code</span><input value={vendor} onChange={(e) => setVendor(e.target.value.toUpperCase())} /></label>
          <button className="btn" onClick={tab === "users" ? loadUsers : loadActivity}>Show</button>
        </div>
      ) : null}

      {tab === "users" ? (
        <div className="panel">
          {link ? <p className="notice">Give this link to the person (it works once and expires in 7 days): {link}</p> : null}
          <table aria-label="Vendor users">
            <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th><th>Last sign-in</th><th /></tr></thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id}><td>{u.display_name}</td><td>{u.email}</td><td>{words(u.role)}</td><td>{words(u.status)}</td><td>{u.last_login_at || "-"}</td>
                  <td>
                    {u.status === "INVITED" ? <button className="btn ghost" onClick={() => act(u.id, "reinvite")}>New link for {u.email}</button> : null}
                    {u.status === "DISABLED" ? <button className="btn ghost" onClick={() => act(u.id, "enable")}>Enable {u.email}</button> : <button className="btn ghost" onClick={() => act(u.id, "disable")}>Disable {u.email}</button>}
                  </td></tr>
              ))}
            </tbody>
          </table>
          <div className="row">
            <label><span>Email</span><input value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></label>
            <label><span>Name</span><input value={form.display_name} onChange={(e) => setForm({ ...form, display_name: e.target.value })} /></label>
            <label><span>Role</span><select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}><option value="ADMIN">Administrator (manages their own users)</option><option value="USER">User</option></select></label>
            <button className="btn" onClick={invite}>Invite</button>
          </div>
        </div>
      ) : null}

      {tab === "requests" ? (
        <div className="panel">
          <label><span>Reason (needed to reject)</span><input value={note} onChange={(e) => setNote(e.target.value)} /></label>
          <table aria-label="Change requests">
            <thead><tr><th>Vendor</th><th>What</th><th>Asked by</th><th>Change</th><th>Problem</th><th /></tr></thead>
            <tbody>
              {requests.map((r) => (
                <tr key={r.id}><td>{r.vendor}</td><td>{words(r.kind)}</td><td>{r.requested_by}</td>
                  <td>{Object.entries(r.payload).map(([k, v]) => `${words(k)}: ${v}`).join("; ")}</td><td>{r.apply_error}</td>
                  <td><button className="btn" onClick={() => decide(r.id, "approve")}>Approve {r.id}</button><button className="btn ghost" onClick={() => decide(r.id, "reject")}>Reject {r.id}</button></td></tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {tab === "activity" ? (
        <div className="panel">
          <table aria-label="Portal activity">
            <thead><tr><th>When</th><th>Who</th><th>What</th><th>Record</th></tr></thead>
            <tbody>{activity.map((a, i) => <tr key={i}><td>{a.at}</td><td>{a.user}</td><td>{words(a.action)}</td><td>{a.record_ref}</td></tr>)}</tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}
