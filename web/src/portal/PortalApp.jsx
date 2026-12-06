import React, { useCallback, useEffect, useState } from "react";
import { portalApi, portalToken, setPortalToken } from "./portalApi.js";

// The supplier portal: what a vendor sees. It is a separate sign-in from the staff application and shows only the vendor's own records, in vendor terms.
const TABS = [["rfqs", "Requests for quotation"], ["orders", "Purchase orders"], ["invoices", "Invoices and payments"], ["catalogue", "Price list"], ["company", "Company"], ["users", "Users"], ["security", "Security"]];
import { formatMoney } from "../procurement/currency.js";

const money = formatMoney;
const words = (s) => String(s || "").toLowerCase().replace(/_/g, " ");

function SignIn({ onSignedIn }) {
  const params = new URLSearchParams(window.location.search);
  const invite = params.get("token") || "";
  const [form, setForm] = useState({ email: "", password: "", confirm: "", display_name: "", code: "" });
  const [needCode, setNeedCode] = useState(false);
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
        const r = await portalApi.login({ email: form.email, password: form.password, ...(needCode && form.code ? { code: form.code } : {}) });
        setPortalToken(r.token);
      }
      onSignedIn();
    } catch (err) {
      if (err.details?.two_factor_required) setNeedCode(true);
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
          {needCode ? <label><span>Verification code (or a recovery code)</span><input autoComplete="one-time-code" value={form.code} onChange={set("code")} /></label> : null}
        </>
      )}
      <button className="btn" type="submit">{invite ? "Set password and sign in" : "Sign in"}</button>
    </form>
  );
}

/** Choose a file; it is sent at once and its reference is handed on to the form it belongs to. */
function FilePicker({ label, purpose, onUploaded }) {
  const [state, setState] = useState({ name: "", error: "" });
  async function pick(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    setState({ name: "", error: "" });
    try {
      const sent = await portalApi.upload(file, purpose);
      setState({ name: sent.name, error: "" });
      onUploaded(sent);
    } catch (err) {
      setState({ name: "", error: err.message });
    }
  }
  return (
    <label>
      <span>{label}</span>
      <input type="file" onChange={pick} />
      {state.name ? <span className="notice"> Sent: {state.name}</span> : null}
      {state.error ? <span className="error" role="alert"> {state.error}</span> : null}
    </label>
  );
}

function Rfqs() {
  const [list, setList] = useState([]);
  const [rfq, setRfq] = useState(null);
  const [prices, setPrices] = useState({});
  const [extra, setExtra] = useState({ currency: "INR", lead_time_days: "", notes: "" });
  const [question, setQuestion] = useState("");
  const [attachments, setAttachments] = useState([]);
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
    const r = await guard(() => portalApi.bid(rfq.number, { currency: extra.currency, lead_time_days: extra.lead_time_days === "" ? undefined : Number(extra.lead_time_days), notes: extra.notes, lines: rfq.lines.map((l) => ({ item: l.item, unit_price: Number(prices[l.item]) })), ...(attachments.length ? { attachments: attachments.map((a) => a.reference) } : {}) }), "Your bid was received. You can change it until bidding closes.");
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
              <FilePicker label="Attach a file to your bid" purpose="BID" onUploaded={(f) => setAttachments((a) => [...a, f])} />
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
  const [asn, setAsn] = useState({ asn_number: "", shipped_on: "", expected_on: "", lot: {}, qty: {}, file: null });
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const load = useCallback(async () => { try { setList((await portalApi.orders()).items); } catch (e) { setError(e.message); } }, []);
  useEffect(() => { load(); }, [load]);
  const guard = async (fn, done) => { setError(""); setMessage(""); try { const r = await fn(); if (done) setMessage(done); return r; } catch (e) { setError(e.message); return null; } };
  const open = async (ref) => { const r = await guard(() => portalApi.order(ref)); if (r) { setOrder(r); setDates(Object.fromEntries(r.lines.map((l) => [l.line_no, l.schedules.find((s) => s.received_quantity < s.quantity)?.confirmed_date || l.schedules[0]?.due_date || ""]))); } };
  const live = order && !["CANCELLED", "COMPLETE", "DELIVERED"].includes(order.state); // nothing left to acknowledge or ship once it is delivered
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
          <p>{[order.ship_to ? `Ship to ${order.ship_to}.` : "", order.payment_terms ? `Payment ${order.payment_terms.name} (${order.payment_terms.net_days} days).` : ""].filter(Boolean).join(" ")}</p>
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
              <FilePicker label="Attach a shipping document (packing list, certificate)" purpose="SHIPPING" onUploaded={(f) => setAsn((a) => ({ ...a, file: f }))} />
              <button className="btn" onClick={async () => {
                const lines = order.lines.filter((l) => Number(asn.qty[l.line_no]) > 0).map((l) => ({ line_no: l.line_no, quantity: Number(asn.qty[l.line_no]), lot_number: asn.lot[l.line_no] || "" }));
                const r = await guard(() => portalApi.shippingNotice(order.number, { asn_number: asn.asn_number, shipped_on: asn.shipped_on || undefined, expected_on: asn.expected_on || undefined, ...(asn.file ? { file: asn.file.id } : {}), lines }), "Shipping notice sent.");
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
  const [form, setForm] = useState(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const load = useCallback(() => portalApi.invoices().then((r) => setItems(r.items)).catch((e) => setError(e.message)), []);
  useEffect(() => { load(); }, [load]);
  const empty = () => ({ vendor_invoice_number: "", invoice_date: "", due_date: "", stated_total: "", file: null, lines: [{ order: "", line: "1", quantity: "", price: "" }] });
  const field = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const row = (i, k) => (e) => setForm((f) => ({ ...f, lines: f.lines.map((l, n) => (n === i ? { ...l, [k]: e.target.value } : l)) }));
  async function send() {
    setError("");
    setMessage("");
    try {
      const made = await portalApi.enterInvoice({
        vendor_invoice_number: form.vendor_invoice_number, ...(form.invoice_date ? { invoice_date: form.invoice_date } : {}), ...(form.due_date ? { due_date: form.due_date } : {}),
        ...(form.stated_total ? { stated_total: Number(form.stated_total) } : {}), ...(form.file ? { file: form.file.id } : {}),
        lines: form.lines.map((l) => ({ order: l.order, line: Number(l.line), quantity: Number(l.quantity), ...(l.price ? { unit_price: Number(l.price) } : {}) })),
      });
      setMessage(`Invoice ${made.number} was received${made.status === "UNDER_REVIEW" ? " and is under review by the buyer" : ""}.`);
      setForm(null);
      load();
    } catch (e) {
      setError(e.message);
    }
  }
  return (
    <div>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {message ? <p className="notice">{message}</p> : null}
      <p><button className="btn" onClick={() => setForm(empty())}>Enter an invoice</button></p>
      {form ? (
        <div className="panel">
          <div className="row">
            <label><span>Your invoice number</span><input value={form.vendor_invoice_number} onChange={field("vendor_invoice_number")} /></label>
            <label><span>Invoice date</span><input type="date" value={form.invoice_date} onChange={field("invoice_date")} /></label>
            <label><span>Due date</span><input type="date" value={form.due_date} onChange={field("due_date")} /></label>
            <label><span>Total on your invoice</span><input type="number" step="any" value={form.stated_total} onChange={field("stated_total")} /></label>
          </div>
          {form.lines.map((l, i) => (
            <div className="row" key={i}>
              <label><span>Order {i + 1}</span><input value={l.order} onChange={row(i, "order")} /></label>
              <label><span>Line {i + 1}</span><input type="number" min="1" value={l.line} onChange={row(i, "line")} /></label>
              <label><span>Quantity {i + 1}</span><input type="number" min="0" step="any" value={l.quantity} onChange={row(i, "quantity")} /></label>
              <label><span>Unit price {i + 1} (if different from the order)</span><input type="number" min="0" step="any" value={l.price} onChange={row(i, "price")} /></label>
            </div>
          ))}
          <button className="btn ghost" onClick={() => setForm((f) => ({ ...f, lines: [...f.lines, { order: "", line: "1", quantity: "", price: "" }] }))}>Add a line</button>
          <FilePicker label="A copy of the invoice" purpose="INVOICE" onUploaded={(f) => setForm((x) => ({ ...x, file: f }))} />
          <button className="btn" onClick={send}>Send the invoice</button>
        </div>
      ) : null}
      <table aria-label="Invoices">
        <thead><tr><th>Our number</th><th>Your number</th><th>Date</th><th>Due</th><th>Total</th><th>Status</th><th>Paid</th></tr></thead>
        <tbody>{items.map((i) => <tr key={i.number}><td>{i.number}</td><td>{i.vendor_invoice_number}</td><td>{i.invoice_date}</td><td>{i.due_date || "-"}</td><td>{money(i.total_minor, i.currency)}</td><td>{words(i.status)}</td><td>{i.paid_on ? `${i.paid_on} ${i.payment_reference}` : "-"}</td></tr>)}</tbody>
      </table>
    </div>
  );
}

function Security({ me, onChanged }) {
  const [setup, setSetup] = useState(null);
  const [code, setCode] = useState("");
  const [codes, setCodes] = useState(null);
  const [off, setOff] = useState({ password: "", code: "" });
  const [error, setError] = useState("");
  const guard = async (fn) => { setError(""); try { return await fn(); } catch (e) { setError(e.message); return null; } };
  return (
    <div>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {me.two_factor_required_by_customer && !me.user.two_factor ? <p className="notice">Your customer requires two-factor sign-in. Set it up to continue.</p> : null}
      <h3>Two-factor sign-in</h3>
      {codes ? (
        <div className="panel">
          <p>Two-factor sign-in is on. Keep these recovery codes somewhere safe; each works once and they are not shown again.</p>
          <ul aria-label="Recovery codes">{codes.map((c) => <li key={c} className="mono">{c}</li>)}</ul>
          <button className="btn" onClick={() => { setCodes(null); onChanged(); }}>I have saved them</button>
        </div>
      ) : me.user.two_factor ? (
        <div className="panel">
          <p>Two-factor sign-in is on for your account.</p>
          {me.two_factor_required_by_customer ? <p>Your customer requires it, so it cannot be turned off.</p> : (
            <div className="row">
              <label><span>Your password</span><input type="password" autoComplete="current-password" value={off.password} onChange={(e) => setOff({ ...off, password: e.target.value })} /></label>
              <label><span>A current code</span><input value={off.code} onChange={(e) => setOff({ ...off, code: e.target.value })} /></label>
              <button className="btn ghost" onClick={async () => { if (await guard(() => portalApi.disableTwoFactor(off))) { setOff({ password: "", code: "" }); onChanged(); } }}>Turn two-factor off</button>
            </div>
          )}
        </div>
      ) : setup ? (
        <div className="panel">
          <p>Add this key to an authenticator app (or open the link on your phone), then type the six-digit code it shows.</p>
          <p>Key: <span className="mono">{setup.secret}</span></p>
          <p className="muted">{setup.otpauth_uri}</p>
          <label><span>Code from the app</span><input value={code} onChange={(e) => setCode(e.target.value)} /></label>
          <button className="btn" onClick={async () => { const r = await guard(() => portalApi.confirmTwoFactor(code)); if (r) { setCodes(r.recovery_codes); setSetup(null); setCode(""); } }}>Turn two-factor on</button>
        </div>
      ) : (
        <button className="btn" onClick={async () => { const r = await guard(() => portalApi.startTwoFactor()); if (r) setSetup(r); }}>Set up two-factor sign-in</button>
      )}
    </div>
  );
}

function Company({ me }) {
  const [p, setP] = useState(null);
  const [edit, setEdit] = useState({});
  const [doc, setDoc] = useState({ kind: "", number: "", expires_on: "", file: null });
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
        <FilePicker label="The document file" purpose="DOCUMENT" onUploaded={(f) => setDoc((d) => ({ ...d, file: f }))} />
        <button className="btn" onClick={() => guard(() => portalApi.requestDocument({ kind: doc.kind, number: doc.number, expires_on: doc.expires_on, ...(doc.file ? { file: doc.file.id } : {}) }), "Your document was sent to the buyer.")}>Send document for approval</button>
      </div>
      <h4>Your requests</h4>
      <table aria-label="Requests"><tbody>{p.requests.map((r) => <tr key={r.id}><td>{r.kind.toLowerCase()}</td><td>{words(r.status)}</td><td>{r.decision_note}</td><td>{r.status === "PENDING" ? <button className="btn ghost" onClick={() => guard(() => portalApi.withdraw(r.id), "Request withdrawn.")}>Withdraw {r.id}</button> : null}</td></tr>)}</tbody></table>
    </div>
  );
}

/** The vendor's own list prices. A change is a request; it shows below as waiting until the buyer decides. */
function Catalogue({ me }) {
  const blank = { item: "", unit_price: "", currency: "INR", vendor_part_number: "", lead_time_days: "", min_order_quantity: "", valid_to: "" };
  const [data, setData] = useState({ items: [], requests: [] });
  const [form, setForm] = useState(blank);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const load = useCallback(async () => { try { setData(await portalApi.catalogue()); } catch (e) { setError(e.message); } }, []);
  useEffect(() => { load(); }, [load]);
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const ask = async (body, done) => {
    setError(""); setMessage("");
    try { await portalApi.requestCatalogue(body); setMessage(done); setForm(blank); await load(); } catch (e) { setError(e.message); }
  };
  const entry = () => Object.fromEntries(Object.entries(form).filter(([, v]) => v !== ""));
  const admin = me.user.role === "ADMIN";
  return (
    <div>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {message ? <p className="notice">{message}</p> : null}
      <p className="muted">These are the prices you list for your customer. Each change is sent to your customer to approve; nothing changes until they do.</p>
      <h3>Your prices</h3>
      {!data.items.length ? <p className="muted">No prices listed yet.</p> : null}
      <table aria-label="Price list">
        <thead><tr><th>Item</th><th>Your part number</th><th>Price</th><th>Unit</th><th>Minimum</th><th>Lead time</th><th>Valid until</th><th /></tr></thead>
        <tbody>{data.items.map((p) => <tr key={p.item}><td>{p.item}</td><td>{p.vendor_part_number || "-"}</td><td>{p.unit_price} {p.currency}</td><td>{p.uom}</td><td>{p.min_order_quantity ?? "-"}</td><td>{p.lead_time_days == null ? "-" : `${p.lead_time_days} days`}</td><td>{p.valid_to || "-"}</td>
          <td>{admin ? <button className="btn ghost" onClick={() => ask({ action: "REMOVE", item: p.item }, `Removal of ${p.item} sent for approval.`)}>Remove {p.item}</button> : null}</td></tr>)}</tbody>
      </table>
      {data.requests.length ? (
        <>
        <h3 style={{ marginTop: 24 }}>Changes waiting for your customer</h3>
        <table aria-label="Price requests">
          <thead><tr><th>Item</th><th>Change</th><th>Status</th><th>Note</th></tr></thead>
          <tbody>{data.requests.map((r) => <tr key={r.id}><td>{r.payload.item}</td><td>{r.payload.action === "REMOVE" ? "remove" : `${r.payload.unit_price} ${r.payload.currency}`}</td><td>{words(r.status)}</td><td>{r.decision_note || r.apply_error}</td></tr>)}</tbody>
        </table>
        </>
      ) : null}
      {admin ? (
        <div className="row" style={{ marginTop: 24 }}>
          <label><span>Item number</span><input value={form.item} onChange={set("item")} /></label>
          <label><span>Price</span><input value={form.unit_price} onChange={set("unit_price")} inputMode="decimal" /></label>
          <label><span>Currency</span><input value={form.currency} onChange={(e) => setForm((f) => ({ ...f, currency: e.target.value.toUpperCase() }))} /></label>
          <label><span>Your part number</span><input value={form.vendor_part_number} onChange={set("vendor_part_number")} /></label>
          <label><span>Lead time (days)</span><input value={form.lead_time_days} onChange={set("lead_time_days")} inputMode="numeric" /></label>
          <label><span>Valid until</span><input type="date" value={form.valid_to} onChange={set("valid_to")} /></label>
          <button className="btn" onClick={() => ask(entry(), "Price sent for approval.")}>Send price for approval</button>
        </div>
      ) : <p className="muted">Only a portal administrator of your company can change the price list.</p>}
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
          {u.status === "ACTIVE" ? <button className="btn ghost" onClick={() => guard(() => portalApi.reinvite(u.id))}>Password reset link for {u.email}</button> : null}
          {u.two_factor ? <button className="btn ghost" onClick={() => guard(() => portalApi.resetTwoFactor(u.id))}>Reset two-factor for {u.email}</button> : null}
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
  const locked = me.two_factor_required_by_customer && !me.user.two_factor; // until it is set up, only the Security tab is open
  const tabs = TABS.filter(([k]) => (k !== "users" || me.user.role === "ADMIN") && (!locked || k === "security"));
  const shown = locked ? "security" : tab;
  return (
    <main style={{ maxWidth: 1100, margin: "0 auto", padding: "1rem" }}>
      <header className="row">
        <h1>{me.vendor.name} — supplier portal</h1>
        <span>{me.user.display_name}</span>
        <button className="btn ghost" onClick={async () => { try { await portalApi.logout(); } catch { /* the session may already be gone */ } setPortalToken(null); setMe(null); }}>Sign out</button>
      </header>
      <div className="tabs" role="tablist">{tabs.map(([k, t]) => <button key={k} role="tab" aria-selected={shown === k} className={shown === k ? "btn" : "btn ghost"} onClick={() => setTab(k)}>{t}</button>)}</div>
      {shown === "rfqs" ? <Rfqs /> : null}
      {shown === "orders" ? <Orders /> : null}
      {shown === "invoices" ? <Invoices /> : null}
      {shown === "catalogue" ? <Catalogue me={me} /> : null}
      {shown === "company" ? <Company me={me} /> : null}
      {shown === "users" ? <Users /> : null}
      {shown === "security" ? <Security me={me} onChanged={refresh} /> : null}
    </main>
  );
}
