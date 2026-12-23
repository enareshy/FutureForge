import React, { useCallback, useEffect, useState } from "react";
import { procurement } from "../api.js";
import { parseContractLines } from "../procurement/contractCsv.js";
import { Button, SavedViews } from "../ui/index.ts";

// Contracts (price agreements with validity, quantity breaks and limits) and the catalogue of what executed, valid agreements offer.
// Sending to the ERP and confirming with its reference are the same steps as for an award's agreement.
const TABS = [["contracts", "Contracts"], ["expiring", "Ending soon"], ["catalogue", "Catalogue"]];
const EXAMPLE = "PS-A, 10, 5, 1000, 100:9;500:8";
const price = (n) => Number(n).toLocaleString(undefined, { maximumFractionDigits: 6 });

export default function ProcurementContractsPage() {
  const [tab, setTab] = useState("contracts");
  const [items, setItems] = useState([]);
  const [detail, setDetail] = useState(null);
  const [vendors, setVendors] = useState([]);
  const [form, setForm] = useState(null);
  const [lookup, setLookup] = useState({ item: "", quantity: "1", result: null });
  const [importText, setImportText] = useState("");
  const [erp, setErp] = useState("");
  const [reason, setReason] = useState("");
  const [search, setSearch] = useState({ q: "", quantity: "" });
  const [problems, setProblems] = useState([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      if (tab === "catalogue") {
        const qs = new URLSearchParams();
        if (search.q) qs.set("q", search.q);
        if (search.quantity) qs.set("quantity", search.quantity);
        setItems((await procurement.catalogue(qs.toString() ? `?${qs}` : "")).items || []);
      } else {
        setItems((await procurement.contracts(tab === "expiring" ? "?expiring_within=60" : "")).items || []);
      }
    } catch (err) {
      setError(err.message);
    }
  }, [tab, search]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { procurement.vendors("?status=QUALIFIED").then((r) => setVendors(r.items || [])).catch(() => {}); }, []);

  const open = async (ref) => {
    setForm(null);
    try {
      setDetail(await procurement.contract(ref));
      setLookup({ item: "", quantity: "1", result: null });
    } catch (err) {
      setError(err.message);
    }
  };

  async function run(action, after) {
    setBusy(true);
    setError("");
    setProblems([]);
    try {
      const result = await action();
      await load();
      await after?.(result);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const field = (name) => (e) => setForm((f) => ({ ...f, [name]: e.target.value }));

  function save() {
    const parsed = parseContractLines(form.lines);
    if (parsed.problems.length) return setProblems(parsed.problems);
    if (!parsed.rows.length) return setProblems(["Add at least one line."]);
    const body = { vendor: form.vendor, title: form.title, valid_from: form.valid_from, valid_to: form.valid_to, currency: form.currency, terms: form.terms, lines: parsed.rows };
    return run(() => (form.ref ? procurement.updateContract(form.ref, body) : procurement.createContract(body)), (made) => { setForm(null); setDetail(made); });
  }

  function importRows() {
    const parsed = parseContractLines(importText);
    if (parsed.problems.length) return setProblems(parsed.problems);
    if (!parsed.rows.length) return setProblems(["Paste at least one line."]);
    return run(() => procurement.importContractLines(detail.number, parsed.rows), (made) => { setDetail(made); setImportText(""); });
  }

  const action = (name, body = {}) => run(() => procurement.agreementAction(detail.number, name, body), () => open(detail.number));

  return (
    <section>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="m-0 text-2xl font-semibold">Contracts and catalogue</h1>
          <p className="m-0 mt-1 text-sm text-muted">Agreed prices with vendors for a period, and the catalogue people order from.</p>
        </div>
        <Button onClick={() => { setDetail(null); setForm({ vendor: "", title: "", valid_from: new Date().toISOString().slice(0, 10), valid_to: "", currency: "INR", terms: "", lines: "" }); }}>New contract</Button>
      </div>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {problems.length ? <ul className="error" aria-label="Problems">{problems.map((p) => <li key={p}>{p}</li>)}</ul> : null}

      <div className="mb-4"><SavedViews label="Contract views" views={TABS.map(([key, label]) => ({ key, label }))} value={tab} onChange={(key) => { setTab(key); setDetail(null); setItems([]); }} /></div>

      {tab === "catalogue" ? (
        <div className="panel">
          <div className="grid">
            <label className="field"><span>Search the catalogue</span><input value={search.q} onChange={(e) => setSearch({ ...search, q: e.target.value })} /></label>
            <label className="field"><span>Price for a quantity</span><input type="number" value={search.quantity} onChange={(e) => setSearch({ ...search, quantity: e.target.value })} /></label>
          </div>
          <table>
            <thead><tr><th>Item</th><th>Vendor</th><th>Price</th><th>Breaks</th><th>Limits</th><th>Valid to</th><th>Contract</th></tr></thead>
            <tbody>
              {items.map((c) => (
                <tr key={`${c.agreement}-${c.item_number}`}>
                  <td>{c.item_number} {c.item_name}</td><td>{c.vendor}</td><td>{price(c.unit_price)} {c.currency}</td>
                  <td>{(c.breaks || []).map((b) => `${b.from_quantity}+ at ${price(b.unit_price)}`).join(", ")}</td>
                  <td>{[c.min_quantity != null ? `min ${c.min_quantity}` : "", c.max_quantity != null ? `max ${c.max_quantity}` : ""].filter(Boolean).join(", ")}</td><td>{c.valid_to || ""}</td><td>{c.agreement}</td>
                </tr>
              ))}
              {!items.length ? <tr><td colSpan="7">Nothing is offered yet. Executed contracts that are in date appear here.</td></tr> : null}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="panel">
          <table>
            <thead><tr><th>Number</th><th>Title</th><th>Vendor</th><th>Valid</th><th>Status</th><th>Ends in</th></tr></thead>
            <tbody>
              {items.map((c) => (
                <tr key={c.id}>
                  <td><button className="link" onClick={() => open(c.number)}>{c.number}</button></td><td>{c.title}</td><td>{c.vendor.code}</td><td>{c.valid_from} to {c.valid_to}</td><td>{c.status}</td>
                  <td>{c.expired ? "expired" : c.days_left == null ? "" : `${c.days_left} days`}</td>
                </tr>
              ))}
              {!items.length ? <tr><td colSpan="6">No contracts here.</td></tr> : null}
            </tbody>
          </table>
        </div>
      )}

      {form ? (
        <div className="panel">
          <h3>{form.ref ? `Edit ${form.ref}` : "New contract"}</h3>
          <div className="grid">
            <label className="field">
              <span>Vendor</span>
              <select value={form.vendor} onChange={field("vendor")} disabled={Boolean(form.ref)}>
                <option value="">Choose</option>
                {vendors.map((v) => <option key={v.code} value={v.code}>{v.code} {v.name}</option>)}
              </select>
            </label>
            <label className="field"><span>Title</span><input value={form.title} onChange={field("title")} /></label>
            <label className="field"><span>Valid from</span><input type="date" value={form.valid_from} onChange={field("valid_from")} /></label>
            <label className="field"><span>Valid to</span><input type="date" value={form.valid_to} onChange={field("valid_to")} /></label>
            <label className="field"><span>Currency</span><input value={form.currency} onChange={field("currency")} /></label>
            <label className="field"><span>Terms</span><input value={form.terms} onChange={field("terms")} /></label>
          </div>
          <label className="field">
            <span>Lines (item, unit price, minimum, maximum, breaks)</span>
            <textarea rows="5" placeholder={EXAMPLE} value={form.lines} onChange={field("lines")} />
          </label>
          <p className="subtle">One line per item, for example <span className="mono">{EXAMPLE}</span>: unit price 10, order at least 5 and at most 1000, 9 from 100 and 8 from 500. Leave cells empty to leave them out.</p>
          <button className="btn" disabled={busy || !form.vendor || !form.title || !form.valid_to} onClick={save}>Save contract</button>
          <button className="btn ghost" onClick={() => setForm(null)}>Cancel</button>
        </div>
      ) : null}

      {detail && !form ? (
        <div className="panel" aria-label={`Contract ${detail.number}`}>
          <h3>{detail.number}: {detail.title}</h3>
          <p>
            <strong>{detail.status}</strong> · {detail.vendor.code} {detail.vendor.name} · {detail.currency} · valid {detail.valid_from} to {detail.valid_to}
            {detail.expired ? " · EXPIRED" : detail.days_left != null && detail.days_left <= 60 ? ` · ends in ${detail.days_left} days` : ""}
            {detail.erp_reference ? ` · ERP ${detail.erp_reference}` : ""}
          </p>
          {detail.terms ? <p className="muted">{detail.terms}</p> : null}
          <table aria-label="Contract lines">
            <thead><tr><th>Item</th><th>Unit price</th><th>Breaks</th><th>Minimum</th><th>Maximum</th></tr></thead>
            <tbody>
              {detail.lines.map((l) => (
                <tr key={l.id}>
                  <td>{l.item_number}</td><td>{price(l.unit_price)}</td><td>{l.breaks.map((b) => `${b.from_quantity}+ at ${price(b.unit_price)}`).join(", ")}</td><td>{l.min_quantity ?? ""}</td><td>{l.quantity ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <h4>Price check</h4>
          <div className="grid">
            <label className="field"><span>Item to price</span><input value={lookup.item} onChange={(e) => setLookup({ ...lookup, item: e.target.value })} /></label>
            <label className="field"><span>Quantity</span><input type="number" value={lookup.quantity} onChange={(e) => setLookup({ ...lookup, quantity: e.target.value })} /></label>
          </div>
          <button className="btn ghost" disabled={busy || !lookup.item} onClick={() => run(async () => setLookup({ ...lookup, result: await procurement.agreementPrice(detail.number, lookup.item, lookup.quantity) }))}>Price this quantity</button>
          {lookup.result ? (
            <p aria-label="Price result">
              {lookup.result.quantity} {lookup.result.uom} at {price(lookup.result.unit_price)} {lookup.result.currency} = {price(lookup.result.amount)}
              {lookup.result.break_from ? ` (break from ${lookup.result.break_from})` : ""}{lookup.result.warnings.length ? `. ${lookup.result.warnings.join("; ")}` : ""}
            </p>
          ) : null}

          {detail.status === "DRAFT" ? (
            <div>
              <h4>Load lines from a file</h4>
              <label className="field"><span>Paste lines (item, unit price, minimum, maximum, breaks)</span><textarea rows="4" value={importText} onChange={(e) => setImportText(e.target.value)} /></label>
              <button className="btn ghost" disabled={busy || !importText} onClick={importRows}>Load lines</button>
              <button className="btn ghost" onClick={() => setForm({ ref: detail.number, vendor: detail.vendor.code, title: detail.title, valid_from: detail.valid_from, valid_to: detail.valid_to, currency: detail.currency, terms: detail.terms || "", lines: detail.lines.map((l) => [l.item_number, l.unit_price, l.min_quantity ?? "", l.quantity ?? "", l.breaks.map((b) => `${b.from_quantity}:${b.unit_price}`).join(";")].join(", ")).join("\n") })}>Edit contract</button>
              <button className="btn" disabled={busy} onClick={() => action("send")}>Send to the ERP</button>
            </div>
          ) : null}
          {detail.status === "SENT" ? (
            <div className="grid">
              <label className="field"><span>ERP reference</span><input value={erp} onChange={(e) => setErp(e.target.value)} /></label>
              <button className="btn" disabled={busy || !erp} onClick={() => action("confirm", { erp_reference: erp })}>Confirm executed</button>
            </div>
          ) : null}
          {["DRAFT", "SENT"].includes(detail.status) ? (
            <div className="grid">
              <label className="field"><span>Reason for cancelling</span><input value={reason} onChange={(e) => setReason(e.target.value)} /></label>
              <button className="btn ghost" disabled={busy || !reason} onClick={() => action("cancel", { reason })}>Cancel contract</button>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
