import React, { useCallback, useEffect, useState } from "react";
import { procurement } from "../api.js";
import { SavedViews } from "../ui/index.ts";

// The buyer's side of the supplier portal: who may sign in for a vendor, what vendors asked to change (profile, documents) and what they did.
// The platform does not send mail: an invitation gives a link to pass on, or a notification rule on ProcPortalInvited can send it.
const TABS = [["users", "Vendor users"], ["requests", "Change requests"], ["files", "Vendor files"], ["prices", "Vendor prices"], ["edi", "EDI"], ["activity", "Activity"], ["mail", "Mail log"], ["settings", "Settings"]];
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
  const [files, setFiles] = useState([]);
  const [mail, setMail] = useState([]);
  const [settings, setSettings] = useState(null);
  const [prices, setPrices] = useState([]);
  const [partners, setPartners] = useState([]);
  const [documents, setDocuments] = useState([]);
  const [ediForm, setEdiForm] = useState({ format: "X12", our_id: "", their_id: "" });
  const [shownKey, setShownKey] = useState("");
  const [opened, setOpened] = useState(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const loadRequests = useCallback(async () => {
    try { setRequests((await procurement.portalRequests("PENDING")).items || []); } catch (err) { setError(err.message); }
  }, []);
  useEffect(() => { if (tab === "requests") loadRequests(); }, [tab, loadRequests]);
  useEffect(() => {
    if (tab === "mail") procurement.portalMail().then((r) => setMail(r.items || [])).catch((err) => setError(err.message));
    if (tab === "edi") { procurement.ediPartners().then((r) => setPartners(r.items || [])).catch((err) => setError(err.message)); procurement.ediDocuments("").then((r) => setDocuments(r.items || [])).catch((err) => setError(err.message)); }
    if (tab === "settings") procurement.portalSettings().then(setSettings).catch((err) => setError(err.message));
  }, [tab]);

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
  const loadFiles = async () => { const r = await guard(() => procurement.portalVendorFiles(vendor)); if (r) setFiles(r.items); };
  async function download(file) {
    const r = await guard(() => procurement.portalFileDownload(file.id));
    if (!r) return;
    const url = URL.createObjectURL(r.blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = file.name;
    link.click();
    URL.revokeObjectURL(url);
  }
  const loadPrices = async () => { const r = await guard(() => procurement.catalogueVendorLists(vendor)); if (r) setPrices(r.items); };
  const refreshEdi = async () => {
    const [p, d] = await Promise.all([procurement.ediPartners(), procurement.ediDocuments("")]).catch((err) => { setError(err.message); return []; });
    if (p) setPartners(p.items || []);
    if (d) setDocuments(d.items || []);
  };
  async function saveEdi() {
    const r = await guard(() => procurement.ediSave(vendor, ediForm), "EDI partner saved.");
    if (r) { setShownKey(r.key || ""); refreshEdi(); }
  }
  async function newKey() {
    const r = await guard(() => procurement.ediRotateKey(vendor), "New key made; the old one no longer works.");
    if (r) { setShownKey(r.key || ""); refreshEdi(); }
  }
  async function openDocument(id) { const r = await guard(() => procurement.ediDocument(id)); if (r) setOpened(r); }
  async function saveSettings() {
    const r = await guard(() => procurement.updatePortalSettings(settings), "Settings saved.");
    if (r) setSettings(r);
  }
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
      <div className="mb-4">
        <h1 className="m-0 text-2xl font-semibold">Supplier portal</h1>
        <p className="m-0 mt-1 text-sm text-muted">What vendors can see and send you: their users, change requests, files, prices and EDI.</p>
      </div>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {message ? <p className="notice">{message}</p> : null}
      <div className="mb-4"><SavedViews label="Views" views={TABS.map(([key, label]) => ({ key, label }))} value={tab} onChange={(key) => setTab(key)} /></div>

      {["users", "files", "activity", "prices", "edi"].includes(tab) ? (
        <div className="row">
          <label><span>Vendor code</span><input value={vendor} onChange={(e) => setVendor(e.target.value.toUpperCase())} /></label>
          <button className="btn" onClick={tab === "users" ? loadUsers : tab === "files" ? loadFiles : tab === "prices" ? loadPrices : tab === "edi" ? refreshEdi : loadActivity}>Show</button>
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
                    {u.status === "ACTIVE" ? <button className="btn ghost" onClick={() => act(u.id, "reinvite")}>Password reset link for {u.email}</button> : null}
                    {u.two_factor ? <button className="btn ghost" onClick={() => act(u.id, "reset-two-factor")}>Reset two-factor for {u.email}</button> : null}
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

      {tab === "files" ? (
        <div className="panel">
          <table aria-label="Vendor files">
            <thead><tr><th>File</th><th>Purpose</th><th>Size</th><th>Sent by</th><th>When</th><th /></tr></thead>
            <tbody>{files.map((f) => <tr key={f.id}><td>{f.name}</td><td>{words(f.purpose)}</td><td>{f.size_bytes} bytes</td><td>{f.uploaded_by}</td><td>{f.created_at}</td><td><button className="btn ghost" onClick={() => download(f)}>Download {f.name}</button></td></tr>)}</tbody>
          </table>
        </div>
      ) : null}

      {tab === "prices" ? (
        <div className="panel">
          <p className="muted">List prices the vendors keep themselves. A vendor asks in the portal and the change appears under Change requests; a contract price still wins over a list price. Leave the vendor code empty to see every vendor.</p>
          <table aria-label="Vendor prices">
            <thead><tr><th>Vendor</th><th>Item</th><th>Their part number</th><th>Price</th><th>Unit</th><th>Minimum</th><th>Lead time</th><th>Valid until</th></tr></thead>
            <tbody>{prices.map((p) => <tr key={`${p.vendor}-${p.item}`}><td>{p.vendor}</td><td>{p.item}</td><td>{p.vendor_part_number || "-"}</td><td>{p.unit_price} {p.currency}</td><td>{p.uom}</td><td>{p.min_order_quantity ?? "-"}</td><td>{p.lead_time_days == null ? "-" : `${p.lead_time_days} days`}</td><td>{p.valid_to || "-"}</td></tr>)}</tbody>
          </table>
        </div>
      ) : null}

      {tab === "edi" ? (
        <div className="panel">
          <p className="muted">Exchange orders, acknowledgements, shipping notices and invoices with a vendor's own system, as X12 or JSON. The vendor's system calls <code>/api/v1/edi</code> with the key; the key is shown once.</p>
          {shownKey ? <p className="notice">Key for the vendor's system (shown only now): <code>{shownKey}</code></p> : null}
          <div className="row">
            <label><span>Format</span><select value={ediForm.format} onChange={(e) => setEdiForm({ ...ediForm, format: e.target.value })}><option value="X12">X12 (850, 855, 856, 810, 997)</option><option value="JSON">JSON</option></select></label>
            <label><span>Our id</span><input value={ediForm.our_id} onChange={(e) => setEdiForm({ ...ediForm, our_id: e.target.value })} /></label>
            <label><span>Their id</span><input value={ediForm.their_id} onChange={(e) => setEdiForm({ ...ediForm, their_id: e.target.value })} /></label>
            <button className="btn" onClick={saveEdi}>Save EDI partner</button>
            <button className="btn ghost" onClick={newKey}>Make a new key</button>
          </div>
          <table aria-label="EDI partners">
            <thead><tr><th>Vendor</th><th>Format</th><th>Our id</th><th>Their id</th><th>Status</th><th>Key</th><th>Last used</th></tr></thead>
            <tbody>{partners.map((p) => <tr key={p.vendor}><td>{p.vendor}</td><td>{p.format}</td><td>{p.our_id || "-"}</td><td>{p.their_id || "-"}</td><td>{words(p.status)}</td><td>{p.key_prefix}</td><td>{p.last_used_at || "never"}</td></tr>)}</tbody>
          </table>
          <table aria-label="EDI documents">
            <thead><tr><th>When</th><th>Vendor</th><th>Direction</th><th>Type</th><th>Record</th><th>Status</th><th>Problem</th><th /></tr></thead>
            <tbody>{documents.map((d) => <tr key={d.id}><td>{d.created_at}</td><td>{d.vendor}</td><td>{d.direction === "OUT" ? "to vendor" : "from vendor"}</td><td>{d.type}</td><td>{d.record || "-"}</td><td>{words(d.status)}</td><td>{d.error}</td><td><button className="btn ghost" onClick={() => openDocument(d.id)}>Open {d.id}</button></td></tr>)}</tbody>
          </table>
          {opened ? <pre aria-label="EDI document">{opened.content}</pre> : null}
        </div>
      ) : null}

      {tab === "mail" ? (
        <div className="panel">
          <p className="muted">Messages to vendors are queued through the delivery service; the status is what that service reports.</p>
          <table aria-label="Mail log">
            <thead><tr><th>Queued</th><th>To</th><th>Subject</th><th>Kind</th><th>Status</th></tr></thead>
            <tbody>{mail.map((m) => <tr key={m.id}><td>{m.queued_at}</td><td>{m.to}</td><td>{m.subject}</td><td>{words(m.kind)}</td><td>{words(m.status)}</td></tr>)}</tbody>
          </table>
        </div>
      ) : null}

      {tab === "settings" && settings ? (
        <div className="panel">
          <label><span>Portal address (the link in messages)</span><input value={settings.portal_base_url} onChange={(e) => setSettings({ ...settings, portal_base_url: e.target.value })} /></label>
          <label><span>Send mail to vendors (invitations, orders, reminders, requests for quotation)</span><input type="checkbox" checked={settings.vendor_mail} onChange={(e) => setSettings({ ...settings, vendor_mail: e.target.checked })} /></label>
          <label><span>Require two-factor sign-in for vendor users</span><input type="checkbox" checked={settings.require_two_factor} onChange={(e) => setSettings({ ...settings, require_two_factor: e.target.checked })} /></label>
          <button className="btn" onClick={saveSettings}>Save settings</button>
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
