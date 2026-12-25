import React, { useCallback, useEffect, useState } from "react";
import { procurement } from "../api.js";

// Procurement settings of the customer: order mode, what the plant sees, currency, categories, payment terms and tax codes (India GST first).
export default function ProcurementSettingsPage() {
  const [settings, setSettings] = useState(null);
  const [categories, setCategories] = useState([]);
  const [terms, setTerms] = useState([]);
  const [tax, setTax] = useState([]);
  const [cat, setCat] = useState({ code: "", name: "" });
  const [term, setTerm] = useState({ code: "", name: "", net_days: 30 });
  const [profile, setProfile] = useState({ code: "", name: "" });
  const [taxCode, setTaxCode] = useState({ profile: "", code: "", name: "", rate_percent: 18, split: "CGST_SGST", hsn_sac: "" });
  const [roles, setRoles] = useState({ first_approver: "", second_approver: "" });
  const [applied, setApplied] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [s, c, t, x] = await Promise.all([procurement.settings(), procurement.categories(), procurement.paymentTerms(), procurement.taxProfiles()]);
      setSettings(s);
      setCategories(c.items || []);
      setTerms(t.items || []);
      setTax(x.items || []);
    } catch (err) {
      setError(err.message);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  async function run(action) {
    setBusy(true);
    setError("");
    try {
      await action();
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }
  const [numbers, setNumbers] = useState(null);
  useEffect(() => { procurement.numbering().then((r) => setNumbers(r.items)).catch(() => setNumbers(null)); }, []);
  const saveNumbers = () => run(async () => { const r = await procurement.updateNumbering(numbers.map(({ key, prefix, digits }) => ({ key, prefix, digits: Number(digits) }))); setNumbers(r.items); });
  const field = (setter) => (name) => (e) => setter((f) => ({ ...f, [name]: e.target.value }));

  if (!settings) return <section><h2>Procurement settings</h2>{error ? <p className="error" role="alert">{error}</p> : <p>Loading...</p>}</section>;

  return (
    <section>
      <h1 className="m-0 mb-4 text-2xl font-semibold">Procurement settings</h1>
      {error ? <p className="error" role="alert">{error}</p> : null}

      <div className="panel">
        <h3>Orders and invoices</h3>
        <div className="grid">
          <label className="field">
            <span>Who issues purchase orders</span>
            <select value={settings.order_mode} onChange={(e) => run(() => procurement.updateSettings({ order_mode: e.target.value }))}>
              <option value="PLATFORM">This platform issues them</option>
              <option value="ERP">The ERP issues them, this platform receives them</option>
            </select>
          </label>
          <label className="field">
            <span>The plant sees invoice amounts</span>
            <input type="checkbox" checked={settings.site_sees_amounts} onChange={(e) => run(() => procurement.updateSettings({ site_sees_amounts: e.target.checked }))} />
          </label>
          <label className="field"><span>Default currency</span><input defaultValue={settings.default_currency} onBlur={(e) => e.target.value !== settings.default_currency && run(() => procurement.updateSettings({ default_currency: e.target.value }))} /></label>
        </div>
      </div>

      <div className="panel">
        <h3>Categories</h3>
        <ul>{categories.map((c) => <li key={c.id}><span className="mono">{c.code}</span> {c.name}</li>)}</ul>
        <div className="grid">
          <label className="field"><span>Category code</span><input value={cat.code} onChange={field(setCat)("code")} /></label>
          <label className="field"><span>Category name</span><input value={cat.name} onChange={field(setCat)("name")} /></label>
        </div>
        <button className="btn" disabled={busy || !cat.code || !cat.name} onClick={() => run(async () => { await procurement.createCategory(cat); setCat({ code: "", name: "" }); })}>Add category</button>
      </div>

      <div className="panel">
        <h3>Payment terms</h3>
        <ul>{terms.map((t) => <li key={t.id}><span className="mono">{t.code}</span> {t.name} ({t.net_days} days)</li>)}</ul>
        <div className="grid">
          <label className="field"><span>Terms code</span><input value={term.code} onChange={field(setTerm)("code")} /></label>
          <label className="field"><span>Terms name</span><input value={term.name} onChange={field(setTerm)("name")} /></label>
          <label className="field"><span>Days to pay</span><input type="number" value={term.net_days} onChange={field(setTerm)("net_days")} /></label>
        </div>
        <button className="btn" disabled={busy || !term.code || !term.name} onClick={() => run(async () => { await procurement.createPaymentTerms({ ...term, net_days: Number(term.net_days) }); setTerm({ code: "", name: "", net_days: 30 }); })}>Add terms</button>
      </div>

      <div className="panel">
        <h3>Tax profiles and codes</h3>
        {tax.map((p) => (
          <div key={p.id}>
            <strong>{p.name}</strong> <span className="mono">({p.code}, {p.country})</span>
            <ul>{p.codes.map((c) => <li key={c.id}><span className="mono">{c.code}</span> {c.name}: {c.rate_percent}% ({String(c.split).replace("_", " / ")}){c.hsn_sac ? `, HSN/SAC ${c.hsn_sac}` : ""}</li>)}</ul>
          </div>
        ))}
        <div className="grid">
          <label className="field"><span>Profile code</span><input value={profile.code} onChange={field(setProfile)("code")} /></label>
          <label className="field"><span>Profile name</span><input value={profile.name} onChange={field(setProfile)("name")} /></label>
        </div>
        <button className="btn" disabled={busy || !profile.code || !profile.name} onClick={() => run(async () => { await procurement.createTaxProfile(profile); setProfile({ code: "", name: "" }); })}>Add tax profile</button>
        {tax.length ? (
          <div className="grid">
            <label className="field">
              <span>Tax profile</span>
              <select value={taxCode.profile} onChange={field(setTaxCode)("profile")}>
                <option value="">Choose</option>
                {tax.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
            <label className="field"><span>Tax code</span><input value={taxCode.code} onChange={field(setTaxCode)("code")} /></label>
            <label className="field"><span>Tax name</span><input value={taxCode.name} onChange={field(setTaxCode)("name")} /></label>
            <label className="field"><span>Rate %</span><input type="number" value={taxCode.rate_percent} onChange={field(setTaxCode)("rate_percent")} /></label>
            <label className="field">
              <span>Split</span>
              <select value={taxCode.split} onChange={field(setTaxCode)("split")}>
                <option value="SINGLE">Single tax</option><option value="CGST_SGST">CGST + SGST (same state)</option><option value="IGST">IGST (other state)</option>
              </select>
            </label>
            <label className="field"><span>HSN / SAC</span><input value={taxCode.hsn_sac} onChange={field(setTaxCode)("hsn_sac")} /></label>
          </div>
        ) : null}
        {tax.length ? (
          <button className="btn" disabled={busy || !taxCode.profile || !taxCode.code || !taxCode.name} onClick={() => run(async () => { await procurement.createTaxCode(taxCode.profile, { ...taxCode, rate_percent: Number(taxCode.rate_percent) }); setTaxCode({ ...taxCode, code: "", name: "", hsn_sac: "" }); })}>Add tax code</button>
        ) : null}
      </div>
      {numbers ? (
        <div className="panel">
          <h3>Document numbers</h3>
          <p className="muted">Choose how your requisitions, orders and invoices are numbered. A change applies to new documents; numbers already issued stay as they are.</p>
          <table aria-label="Document numbers">
            <thead><tr><th>Document</th><th>Prefix</th><th>Digits</th><th>Example</th></tr></thead>
            <tbody>
              {numbers.map((n, i) => (
                <tr key={n.key}>
                  <td>{n.label}</td>
                  <td><input aria-label={`${n.label} prefix`} value={n.prefix} onChange={(e) => setNumbers(numbers.map((x, j) => (j === i ? { ...x, prefix: e.target.value.toUpperCase() } : x)))} /></td>
                  <td><input aria-label={`${n.label} digits`} type="number" min="3" max="10" value={n.digits} onChange={(e) => setNumbers(numbers.map((x, j) => (j === i ? { ...x, digits: e.target.value } : x)))} /></td>
                  <td>{`${n.prefix}-${"1".padStart(Number(n.digits) || 6, "0")}`}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <button className="btn" disabled={busy} onClick={saveNumbers}>Save document numbers</button>
        </div>
      ) : null}
      <div className="panel">
        <h3>Starter template</h3>
        <p>The generic template adds payment terms (net 30, 45, 60 and 2% in 10 days), purchase categories, and a two-band approval path for requisitions and orders. It only adds what is missing; edit everything afterwards.</p>
        <div className="grid">
          <label className="field"><span>First approver role</span><input value={roles.first_approver} onChange={(e) => setRoles({ ...roles, first_approver: e.target.value })} /></label>
          <label className="field"><span>Second approver role</span><input value={roles.second_approver} onChange={(e) => setRoles({ ...roles, second_approver: e.target.value })} /></label>
        </div>
        <button className="btn" disabled={busy} onClick={() => run(async () => {
          const r = await procurement.applyTemplate("GENERIC", roles.first_approver ? { roles: { first_approver: roles.first_approver, ...(roles.second_approver ? { second_approver: roles.second_approver } : {}) } } : {});
          setApplied(`Added ${r.created.payment_terms.length} payment terms, ${r.created.categories.length} categories and ${r.created.approval_rules.length} approval rules.${r.notes.length ? ` ${r.notes.join(" ")}` : ""}`);
        })}>Apply the generic template</button>
        {applied ? <p className="notice">{applied}</p> : null}
      </div>
    </section>
  );
}
