import React, { useCallback, useEffect, useState } from "react";
import { portalApi, portalToken, setPortalToken } from "./portalApi.js";

// The supplier portal: what a vendor sees. It is a separate sign-in from the staff application and shows only the vendor's own records, in vendor terms.
const TABS = [["rfqs", "Requests for quotation"], ["orders", "Purchase orders"], ["invoices", "Invoices and payments"], ["company", "Company"], ["users", "Users"]];
const money = (minor, cur) => `${(Number(minor || 0) / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${cur || ""}`.trim();
const words = (s) => String(s || "").toLowerCase().replace(/_/g, " ");

function SignIn({ onSignedIn }) {
  const params = new URLSearchParams(window.location.search);
  const invite = params.get("token") || "";
  const [form, setForm] = useState({ email: "", password: "", confirm: "", display_name: "" });
  const [error, setError] = useState("");
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  async function submit(e) {
    e.preventDefault();
    setError("");
    try {
      if (invite) {
        if (form.password !== form.confirm) throw new Error("The two passwords are not the same");
        const r = await portalApi.accept({ token: invite, password: form.password, ...(form.display_name ? { display_name: form.display_name } : {}) });
        setPortalToken(r.token);
        window.history.replaceState({}, "", "/portal");
      } else {
        const r = await portalApi.login({ email: form.email, password: form.password });
        setPortalToken(r.token);
      }
      onSignedIn();
    } catch (err) {
      setError(err.message);
    }
  }
  return (
    <form onSubmit={submit} className="panel" style={{ maxWidth: 420, margin: "3rem auto" }}>
      <h2>{invite ? "Accept your invitation" : "Supplier portal"}</h2>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {invite ? (
        <>
          <label><span>Your name</span><input value={form.display_name} onChange={set("display_name")} /></label>
          <label><span>Choose a password (10 characters or more)</span><input type="password" autoComplete="new-password" value={form.password} onChange={set("password")} /></label>
          <label><span>Repeat the password</span><input type="password" autoComplete="new-password" value={form.confirm} onChange={set("confirm")} /></label>
        </>
      ) : (
        <>
          <label><span>Email</span><input type="email" autoComplete="username" value={form.email} onChange={set("email")} /></label>
          <label><span>Password</span><input type="password" autoComplete="current-password" value={form.password} onChange={set("password")} /></label>
        </>
      )}
      <button className="btn" type="submit">{invite ? "Set password and sign in" : "Sign in"}</button>
    </form>
  );
}

function Rfqs() {
  const [list, setList] = useState([]);
  const [rfq, setRfq] = useState(null);
  const [prices, setPrices] = useState({});
  const [extra, setExtra] = useState({ currency: "INR", lead_time_days: "", notes: "" });
  const [question, setQuestion] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const load = useCallback(async () => { try { setList((await portalApi.rfqs()).items); } catch (e) { setError(e.message); } }, []);
  useEffect(() => { load(); }, [load]);
  const guard = async (fn, done) => { setError(""); setMessage(""); try { const r = await fn(); if (done) setMessage(done); return r; } catch (e) { setError(e.message); return null; } };
  const open = async (ref) => {
    const r = await guard(() => portalApi.rfq(ref));
    if (r) { setRfq(r); setPrices(Object.fromEntries((r.my_bid?.lines || []).map((l) => [l.item, String(l.unit_price)]))); if (r.my_bid) setExtra({ currency: r.my_bid.currency, lead_time_days: r.my_bid.lead_time_days ?? "", notes: r.my_bid.notes || "" }); }
  };
  async function sendBid() {
    const r = await guard(() => portalApi.bid(rfq.number, { currency: extra.currency, lead_time_days: extra.lead_time_days === "" ? undefined : Number(extra.lead_time_days), notes: extra.notes, lines: rfq.lines.map((l) => ({ item: l.item, unit_price: Number(prices[l.item]) })) }), "Your bid was received. You can change it until bidding closes.");
    if (r) { setRfq(r); load(); }
  }
  return (
    <div>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {message ? <p className="notice">{message}</p> : null}
      <table aria-label="Requests for quotation">
        <thead><tr><th>Request</th><th>Title</th><th>Bids due</th><th>Your status</th><th /></tr></thead>
        <tbody>{list.map((r) => <tr key={r.number}><td>{r.number}</td><td>{r.title}</td><td>{r.bids_due || "-"}</td><td>{words(r.my_status)}{r.open ? "" : " (closed)"}</td><td><button className="btn ghost" onClick={() => open(r.number)}>Open {r.number}</button></td></tr>)}</tbody>
      </table>
      {rfq ? (
        <div className="panel">
          <h3>{rfq.number} {rfq.title}</h3>
          <p>{rfq.scope}</p>
          {rfq.addenda.map((a) => <p key={a.addendum_no} className="notice">Addendum {a.addendum_no}: {a.text}{a.new_bids_due ? ` (new date ${a.new_bids_due})` : ""}</p>)}
          {rfq.files.length ? <p>Documents: {rfq.files.map((f) => f.title).join(", ")}</p> : null}
          <table aria-label="Items requested">
            <thead><tr><th>Item</th><th>Name</th><th>Quantity</th><th>Your unit price</th></tr></thead>
            <tbody>{rfq.lines.map((l) => <tr key={l.item}><td>{l.item}</td><td>{l.name}</td><td>{l.quantity} {l.uom}</td><td>{rfq.open ? <input aria-label={`Price for ${l.item}`} type="number" min="0" step="0.01" value={prices[l.item] ?? ""} onChange={(e) => setPrices({ ...prices, [l.item]: e.target.value })} /> : (prices[l.item] ?? "-")}</td></tr>)}</tbody>
          </table>
          {rfq.open ? (
            <>
              <label><span>Currency</span><input value={extra.currency} onChange={(e) => setExtra({ ...extra, currency: e.target.value.toUpperCase() })} /></label>
              <label><span>Lead time (days)</span><input type="number" min="0" value={extra.lead_time_days} onChange={(e) => setExtra({ ...extra, lead_time_days: e.target.value })} /></label>
              <label><span>Notes</span><input value={extra.notes} onChange={(e) => setExtra({ ...extra, notes: e.target.value })} /></label>
              <button className="btn" onClick={sendBid}>{rfq.my_bid ? "Change my bid" : "Send my bid"}</button>
              <button className="btn ghost" onClick={async () => { const r = await guard(() => portalApi.decline(rfq.number, ""), "You declined this request."); if (r) { setRfq(r); load(); } }}>Decline to bid</button>
            </>
          ) : <p>Bidding is closed.{rfq.my_bid ? ` Your bid: ${rfq.my_bid.total} ${rfq.my_bid.currency}.` : ""}</p>}
          <h4>Questions</h4>
          <ul>{rfq.questions.map((q) => <li key={q.id}>{q.mine ? "You asked" : "Answer shared with all bidders"}: {q.question}{q.answer ? ` — ${q.answer}` : " — waiting for an answer"}</li>)}</ul>
          {rfq.open ? (
            <div className="row">
              <label><span>Ask the buyer</span><input value={question} onChange={(e) => setQuestion(e.target.value)} /></label>
              <button className="btn" onClick={async () => { const r = await guard(() => portalApi.ask(rfq.number, question), "Question sent."); if (r) { setRfq(r); setQuestion(""); } }}>Send question</button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function Orders() {
  const [list, setList] = useState([]);
  const [order, setOrder] = useState(null);
  const [dates, setDates] = useState({});
  const [asn, setAsn] = useState({ asn_number: "", shipped_on: "", expected_on: "", lot: {}, qty: {} });
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const load = useCallback(async () => { try { setList((await portalApi.orders()).items); } catch (e) { setError(e.message); } }, []);
  useEffect(() => { load(); }, [load]);
  const guard = async (fn, done) => { setError(""); setMessage(""); try { const r = await fn(); if (done) setMessage(done); return r; } catch (e) { setError(e.message); return null; } };
  const open = async (ref) => { const r = await guard(() => portalApi.order(ref)); if (r) { setOrder(r); setDates(Object.fromEntries(r.lines.map((l) => [l.line_no, l.schedules.find((s) => s.received_quantity < s.quantity)?.confirmed_date || l.schedules[0]?.due_date || ""]))); } };
  const live = order && order.state !== "CANCELLED" && order.state !== "COMPLETE";
  return (
    <div>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {message ? <p className="notice">{message}</p> : null}
      <table aria-label="Purchase orders">
        <thead><tr><th>Order</th><th>Revision</th><th>Status</th><th>Total</th><th /></tr></thead>
        <tbody>{list.map((o) => <tr key={o.number}><td>{o.number}</td><td>{o.revision}</td><td>{words(o.state)}</td><td>{money(o.total_minor, o.currency)}</td><td><button className="btn ghost" onClick={() => open(o.number)}>Open {o.number}</button></td></tr>)}</tbody>
      </table>
      {order ? (
        <div className="panel">
          <h3>{order.number} — {words(order.state)}</h3>
          {order.revision_in_review ? <p className="notice">A change to this order is being reviewed by the buyer.</p> : null}
          <p>Ship to {order.ship_to || "-"}. {order.payment_terms ? `Payment ${order.payment_terms.name} (${order.payment_terms.net_days} days).` : ""}</p>
          <table aria-label="Order lines">
            <thead><tr><th>Line</th><th>Item</th><th>Quantity</th><th>Price</th><th>Due</th><th>Your date</th></tr></thead>
            <tbody>{order.lines.map((l) => <tr key={l.line_no}><td>{l.line_no}</td><td>{l.item || l.description}</td><td>{l.quantity} {l.uom} (received {l.received_quantity})</td><td>{money(l.unit_price_minor, order.currency)}</td><td>{l.schedules.map((s) => s.due_date).join(", ")}</td>
              <td>{live ? <input aria-label={`Confirmed date for line ${l.line_no}`} type="date" value={dates[l.line_no] || ""} onChange={(e) => setDates({ ...dates, [l.line_no]: e.target.value })} /> : l.schedules.map((s) => s.confirmed_date || "-").join(", ")}</td></tr>)}</tbody>
          </table>
          {live ? (
            <>
              <button className="btn" onClick={async () => { const r = await guard(() => portalApi.acknowledge(order.number, { confirmations: order.lines.filter((l) => dates[l.line_no]).map((l) => ({ line_no: l.line_no, confirmed_date: dates[l.line_no] })) }), "Order acknowledged."); if (r) { setOrder(r); load(); } }}>Acknowledge order</button>
              <h4>Shipping notice</h4>
              <div className="row">
                <label><span>Notice number</span><input value={asn.asn_number} onChange={(e) => setAsn({ ...asn, asn_number: e.target.value })} /></label>
                <label><span>Shipped on</span><input type="date" value={asn.shipped_on} onChange={(e) => setAsn({ ...asn, shipped_on: e.target.value })} /></label>
                <label><span>Expected on</span><input type="date" value={asn.expected_on} onChange={(e) => setAsn({ ...asn, expected_on: e.target.value })} /></label>
              </div>
              {order.lines.map((l) => (
                <div className="row" key={l.line_no}>
                  <label><span>Quantity shipped, line {l.line_no}</span><input type="number" min="0" value={asn.qty[l.line_no] || ""} onChange={(e) => setAsn({ ...asn, qty: { ...asn.qty, [l.line_no]: e.target.value } })} /></label>
                  <label><span>Lot, line {l.line_no}</span><input value={asn.lot[l.line_no] || ""} onChange={(e) => setAsn({ ...asn, lot: { ...asn.lot, [l.line_no]: e.target.value } })} /></label>
                </div>
              ))}
              <button className="btn" onClick={async () => {
                const lines = order.lines.filter((l) => Number(asn.qty[l.line_no]) > 0).map((l) => ({ line_no: l.line_no, quantity: Number(asn.qty[l.line_no]), lot_number: asn.lot[l.line_no] || "" }));
                const r = await guard(() => portalApi.shippingNotice(order.number, { asn_number: asn.asn_number, shipped_on: asn.shipped_on || undefined, expected_on: asn.expected_on || undefined, lines }), "Shipping notice sent.");
                if (r) setOrder(r);
              }}>Send shipping notice</button>
            </>
          ) : null}
          {order.shipping_notices.length ? <ul aria-label="Shipping notices">{order.shipping_notices.map((a) => <li key={a.id}>{a.asn_number} {a.shipped_on || ""}</li>)}</ul> : null}
        </div>
      ) : null}
    </div>
  );
}

function Invoices() {
  const [items, setItems] = useState([]);
  const [error, setError] = useState("");
  useEffect(() => { portalApi.invoices().then((r) => setItems(r.items)).catch((e) => setError(e.message)); }, []);
  return (
    <div>
      {error ? <p className="error" role="alert">{error}</p> : null}
      <table aria-label="Invoices">
        <thead><tr><th>Our number</th><th>Your number</th><th>Date</th><th>Due</th><th>Total</th><th>Status</th><th>Paid</th></tr></thead>
        <tbody>{items.map((i) => <tr key={i.number}><td>{i.number}</td><td>{i.vendor_invoice_number}</td><td>{i.invoice_date}</td><td>{i.due_date || "-"}</td><td>{money(i.total_minor, i.currency)}</td><td>{words(i.status)}</td><td>{i.paid_on ? `${i.paid_on} ${i.payment_reference}` : "-"}</td></tr>)}</tbody>
      </table>
    </div>
  );
}

function Company({ me }) {
  const [p, setP] = useState(null);
  const [edit, setEdit] = useState({});
  const [doc, setDoc] = useState({ kind: "", number: "", expires_on: "", file_reference: "" });
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const load = useCallback(async () => { try { setP(await portalApi.profile()); } catch (e) { setError(e.message); } }, []);
  useEffect(() => { load(); }, [load]);
  const guard = async (fn, done) => { setError(""); setMessage(""); try { await fn(); setMessage(done); await load(); } catch (e) { setError(e.message); } };
  if (!p) return error ? <p className="error" role="alert">{error}</p> : null;
  const fields = [["legal_name", "Legal name"], ["tax_id", "Tax number (GSTIN)"], ["pan", "PAN"], ["address", "Address"], ["email", "Email"], ["phone", "Phone"], ["country", "Country"]];
  return (
    <div>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {message ? <p className="notice">{message}</p> : null}
      <h3>{p.code} {p.name}</h3>
      <p>Changes to your details go to the buyer first; they replace the record only when approved.</p>
      {fields.map(([k, t]) => <label key={k}><span>{t}</span><input value={edit[k] ?? p[k] ?? ""} disabled={me.user.role !== "ADMIN"} onChange={(e) => setEdit({ ...edit, [k]: e.target.value })} /></label>)}
      {me.user.role === "ADMIN" ? <button className="btn" onClick={() => guard(() => portalApi.requestProfile(edit), "Your change was sent to the buyer.")}>Send details for approval</button> : null}
      <h4>Documents</h4>
      <ul>{p.documents.map((d, i) => <li key={i}>{d.kind} {d.number} {d.expires_on ? `(expires ${d.expires_on})` : ""}</li>)}</ul>
      <div className="row">
        <label><span>Document type</span><input value={doc.kind} onChange={(e) => setDoc({ ...doc, kind: e.target.value })} /></label>
        <label><span>Number</span><input value={doc.number} onChange={(e) => setDoc({ ...doc, number: e.target.value })} /></label>
        <label><span>Expires on</span><input type="date" value={doc.expires_on} onChange={(e) => setDoc({ ...doc, expires_on: e.target.value })} /></label>
        <button className="btn" onClick={() => guard(() => portalApi.requestDocument(doc), "Your document was sent to the buyer.")}>Send document for approval</button>
      </div>
      <h4>Your requests</h4>
      <table aria-label="Requests"><tbody>{p.requests.map((r) => <tr key={r.id}><td>{r.kind.toLowerCase()}</td><td>{words(r.status)}</td><td>{r.decision_note}</td><td>{r.status === "PENDING" ? <button className="btn ghost" onClick={() => guard(() => portalApi.withdraw(r.id), "Request withdrawn.")}>Withdraw {r.id}</button> : null}</td></tr>)}</tbody></table>
    </div>
  );
}

function Users() {
  const [items, setItems] = useState([]);
  const [form, setForm] = useState({ email: "", display_name: "", role: "USER" });
  const [link, setLink] = useState("");
  const [error, setError] = useState("");
  const load = useCallback(async () => { try { setItems((await portalApi.users()).items); } catch (e) { setError(e.message); } }, []);
  useEffect(() => { load(); }, [load]);
  const guard = async (fn) => { setError(""); try { const r = await fn(); if (r?.invite_path) setLink(`${window.location.origin}${r.invite_path}`); await load(); } catch (e) { setError(e.message); } };
  return (
    <div>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {link ? <p className="notice">Send this link to the person (it works once and expires): {link}</p> : null}
      <table aria-label="Users">
        <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th><th /></tr></thead>
        <tbody>{items.map((u) => <tr key={u.id}><td>{u.display_name}</td><td>{u.email}</td><td>{words(u.role)}</td><td>{words(u.status)}</td><td>
          {u.status === "INVITED" ? <button className="btn ghost" onClick={() => guard(() => portalApi.reinvite(u.id))}>New link for {u.email}</button> : null}
          {u.status === "DISABLED" ? <button className="btn ghost" onClick={() => guard(() => portalApi.setUser(u.id, "enable"))}>Enable {u.email}</button> : <button className="btn ghost" onClick={() => guard(() => portalApi.setUser(u.id, "disable"))}>Disable {u.email}</button>}
        </td></tr>)}</tbody>
      </table>
      <div className="row">
        <label><span>Email of new user</span><input value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></label>
        <label><span>Name of new user</span><input value={form.display_name} onChange={(e) => setForm({ ...form, display_name: e.target.value })} /></label>
        <label><span>Role</span><select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}><option value="USER">User</option><option value="ADMIN">Administrator</option></select></label>
        <button className="btn" onClick={() => guard(() => portalApi.inviteUser(form))}>Invite user</button>
      </div>
    </div>
  );
}

export default function PortalApp() {
  const [me, setMe] = useState(null);
  const [tab, setTab] = useState("rfqs");
  const [checked, setChecked] = useState(false);
  const refresh = useCallback(async () => {
    if (!portalToken()) { setMe(null); setChecked(true); return; }
    try { setMe(await portalApi.me()); } catch { setPortalToken(null); setMe(null); }
    setChecked(true);
  }, []);
  useEffect(() => { refresh(); }, [refresh]);
  if (!checked) return null;
  if (!me) return <SignIn onSignedIn={refresh} />;
  const tabs = TABS.filter(([k]) => k !== "users" || me.user.role === "ADMIN");
  return (
    <main style={{ maxWidth: 1100, margin: "0 auto", padding: "1rem" }}>
      <header className="row">
        <h1>{me.vendor.name} — supplier portal</h1>
        <span>{me.user.display_name}</span>
        <button className="btn ghost" onClick={async () => { try { await portalApi.logout(); } catch { /* the session may already be gone */ } setPortalToken(null); setMe(null); }}>Sign out</button>
      </header>
      <div className="tabs" role="tablist">{tabs.map(([k, t]) => <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? "btn" : "btn ghost"} onClick={() => setTab(k)}>{t}</button>)}</div>
      {tab === "rfqs" ? <Rfqs /> : null}
      {tab === "orders" ? <Orders /> : null}
      {tab === "invoices" ? <Invoices /> : null}
      {tab === "company" ? <Company me={me} /> : null}
      {tab === "users" ? <Users /> : null}
    </main>
  );
}
