import React, { useCallback, useEffect, useState } from "react";
import { procurement } from "../api.js";

// Vendor master: the list, one vendor's profile, its documents (a required document that expires lapses the vendor) and the approved vendor list.
const EMPTY_DOC = { kind: "", title: "", number: "", issued_on: "", expires_on: "", required_for_qualification: false };
const EMPTY_AVL = { item: "", status: "APPROVED", reason: "" };
const PROFILE_FIELDS = [
  ["legal_name", "Legal name"], ["country", "Country (2 letters)"], ["tax_id", "GSTIN / tax id"], ["pan", "PAN"], ["currency", "Currency"], ["incoterms", "Incoterms"],
  ["email", "E-mail"], ["phone", "Phone"], ["address", "Address"], ["finance_reference", "Finance system reference"], ["risk_review_on", "Risk review on (YYYY-MM-DD)"],
];

export default function ProcurementVendorsPage() {
  const [vendors, setVendors] = useState([]);
  const [selected, setSelected] = useState("");
  const [profile, setProfile] = useState(null);
  const [draft, setDraft] = useState({});
  const [documents, setDocuments] = useState([]);
  const [approved, setApproved] = useState([]);
  const [categories, setCategories] = useState([]);
  const [terms, setTerms] = useState([]);
  const [newVendor, setNewVendor] = useState({ code: "", name: "" });
  const [doc, setDoc] = useState(EMPTY_DOC);
  const [avl, setAvl] = useState(EMPTY_AVL);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const loadList = useCallback(async () => {
    try {
      const [v, c, t] = await Promise.all([procurement.vendors(), procurement.categories(), procurement.paymentTerms()]);
      setVendors(v.items || []);
      setCategories(c.items || []);
      setTerms(t.items || []);
    } catch (err) {
      setError(err.message);
    }
  }, []);

  const loadOne = useCallback(async (ref) => {
    if (!ref) return;
    try {
      const [p, d, a] = await Promise.all([procurement.profile(ref), procurement.documents(ref), procurement.approved(ref)]);
      setProfile(p);
      setDraft(p);
      setDocuments(d.items || []);
      setApproved(a.items || []);
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => { loadList(); }, [loadList]);
  useEffect(() => { loadOne(selected); }, [selected, loadOne]);

  async function run(action, { reloadList = false } = {}) {
    setBusy(true);
    setError("");
    try {
      await action();
      if (reloadList) await loadList();
      await loadOne(selected);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const bind = (setter) => (name) => (e) => setter((f) => ({ ...f, [name]: e.target.type === "checkbox" ? e.target.checked : e.target.value }));
  const bindDraft = bind(setDraft);

  async function create() {
    setBusy(true);
    setError("");
    try {
      const made = await procurement.createVendor(newVendor);
      setNewVendor({ code: "", name: "" });
      await loadList();
      setSelected(made.code);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const saveProfile = () =>
    run(() => {
      const body = {};
      for (const [field] of PROFILE_FIELDS) body[field] = draft[field] ?? "";
      body.risk = draft.risk ?? "";
      body.category_id = draft.category_id || null;
      body.payment_terms_id = draft.payment_terms_id || null;
      return procurement.updateProfile(selected, body);
    });

  return (
    <section>
      <h2>Vendors</h2>
      <p className="subtle">The vendor master. A vendor is usable only while it is qualified and none of its required documents has expired.</p>
      {error ? <p className="error" role="alert">{error}</p> : null}

      <div className="panel">
        <h3>New vendor</h3>
        <div className="grid">
          <label className="field"><span>Code</span><input value={newVendor.code} onChange={(e) => setNewVendor({ ...newVendor, code: e.target.value })} /></label>
          <label className="field"><span>Name</span><input value={newVendor.name} onChange={(e) => setNewVendor({ ...newVendor, name: e.target.value })} /></label>
        </div>
        <button className="btn" disabled={busy || !newVendor.code || !newVendor.name} onClick={create}>Add vendor</button>
      </div>

      <table className="table">
        <thead><tr><th>Code</th><th>Name</th><th>Status</th><th /></tr></thead>
        <tbody>
          {vendors.map((v) => (
            <tr key={v.id}>
              <td className="mono">{v.code}</td>
              <td>{v.name}</td>
              <td>{String(v.status).toLowerCase()}</td>
              <td><button className="btn ghost" onClick={() => setSelected(v.code)}>Open {v.code}</button></td>
            </tr>
          ))}
        </tbody>
      </table>

      {profile ? (
        <div className="panel" aria-label={`Vendor ${profile.code}`}>
          <h3>{profile.code}: {profile.name}</h3>
          <p>
            Status: <strong>{String(profile.status).toLowerCase()}</strong>.{" "}
            {profile.usable ? "Can be invited and awarded." : profile.holds.length ? `Cannot be used now: ${profile.holds.join("; ")}.` : "Not qualified, so it cannot be invited."}
            {profile.qualification_lapses_on ? ` Qualification lapses on ${profile.qualification_lapses_on}.` : ""}
          </p>
          <div className="grid">
            {PROFILE_FIELDS.map(([field, label]) => (
              <label className="field" key={field}><span>{label}</span><input value={draft[field] ?? ""} onChange={bindDraft(field)} /></label>
            ))}
            <label className="field">
              <span>Risk</span>
              <select value={draft.risk ?? ""} onChange={bindDraft("risk")}>
                <option value="">Not rated</option><option value="LOW">Low</option><option value="MEDIUM">Medium</option><option value="HIGH">High</option>
              </select>
            </label>
            <label className="field">
              <span>Category</span>
              <select value={draft.category_id ?? ""} onChange={bindDraft("category_id")}>
                <option value="">None</option>
                {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </label>
            <label className="field">
              <span>Payment terms</span>
              <select value={draft.payment_terms_id ?? ""} onChange={bindDraft("payment_terms_id")}>
                <option value="">None</option>
                {terms.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
            </label>
          </div>
          <button className="btn" disabled={busy} onClick={saveProfile}>Save profile</button>

          <h4>Documents</h4>
          <table className="table">
            <thead><tr><th>Kind</th><th>Title</th><th>Number</th><th>Expires</th><th>Required</th><th /></tr></thead>
            <tbody>
              {documents.map((d) => (
                <tr key={d.id}>
                  <td>{d.kind}</td><td>{d.title}</td><td className="mono">{d.number}</td>
                  <td>{d.expires_on || "No expiry"}{d.expired ? " (expired)" : ""}</td>
                  <td>{d.required_for_qualification ? "Yes" : "No"}</td>
                  <td><button className="btn ghost" disabled={busy} onClick={() => run(() => procurement.deleteDocument(selected, d.id))}>Remove {d.kind}</button></td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="grid">
            <label className="field"><span>Kind</span><input value={doc.kind} onChange={bind(setDoc)("kind")} /></label>
            <label className="field"><span>Title</span><input value={doc.title} onChange={bind(setDoc)("title")} /></label>
            <label className="field"><span>Number</span><input value={doc.number} onChange={bind(setDoc)("number")} /></label>
            <label className="field"><span>Issued (YYYY-MM-DD)</span><input value={doc.issued_on} onChange={bind(setDoc)("issued_on")} /></label>
            <label className="field"><span>Expires (YYYY-MM-DD)</span><input value={doc.expires_on} onChange={bind(setDoc)("expires_on")} /></label>
            <label className="field"><span>Required for qualification</span><input type="checkbox" checked={doc.required_for_qualification} onChange={bind(setDoc)("required_for_qualification")} /></label>
          </div>
          <button className="btn" disabled={busy || !doc.kind} onClick={() => run(async () => { await procurement.addDocument(selected, doc); setDoc(EMPTY_DOC); }, { reloadList: false })}>Add document</button>

          <h4>Approved vendor list</h4>
          <table className="table">
            <thead><tr><th>Item or category</th><th>Standing</th><th>Reason</th><th /></tr></thead>
            <tbody>
              {approved.map((a) => (
                <tr key={a.id}>
                  <td>{a.item_number || a.category_code}</td><td>{String(a.status).toLowerCase()}</td><td>{a.reason}</td>
                  <td><button className="btn ghost" disabled={busy} onClick={() => run(() => procurement.removeApproved(selected, a.id))}>Remove {a.item_number || a.category_code}</button></td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="grid">
            <label className="field"><span>Item number</span><input value={avl.item} onChange={bind(setAvl)("item")} /></label>
            <label className="field">
              <span>Standing</span>
              <select value={avl.status} onChange={bind(setAvl)("status")}>
                <option value="PREFERRED">Preferred</option><option value="APPROVED">Approved</option><option value="TRIAL">Trial</option><option value="BLOCKED">Blocked</option>
              </select>
            </label>
            <label className="field"><span>Reason (needed for a block)</span><input value={avl.reason} onChange={bind(setAvl)("reason")} /></label>
          </div>
          <button className="btn" disabled={busy || !avl.item} onClick={() => run(async () => { await procurement.setApproved(selected, avl); setAvl(EMPTY_AVL); })}>Set standing</button>
        </div>
      ) : null}
    </section>
  );
}
