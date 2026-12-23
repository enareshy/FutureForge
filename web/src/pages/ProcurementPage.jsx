import React, { useCallback, useEffect, useState } from "react";
import { mes, procurementLicensed } from "../api.js";
import SourcingExtrasPanel from "../components/SourcingExtrasPanel.jsx";
import ErrorNotice from "../components/ErrorNotice.jsx";
import { DataState } from "../components/states/States.jsx";
import DataTable from "../components/DataTable.jsx";
import { Badge, Breadcrumbs, Button, Drawer, Input, Page, RecordHeader, SavedViews, Section, Select, Steps } from "../ui/index.ts";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import { AGREEMENT_LABEL, EVENT_LABEL, VENDOR_LABEL, buildBidBody, buildEventBody, buildRecommendBody, buildTechnicalBody, buildVendorBody, listQuery, money, stepsOf, unreviewed } from "../procurement/model.js";

// Procurement: vendors and their qualification, sourcing events (scope of work, bidders, bids, technical and commercial review, a recommendation, an approval)
// and the purchase agreements that come out of them, handed to the ERP and confirmed back. The server holds every rule; this page walks through the steps
// and shows the server's answer plainly.

function useAsync(loader, key) {
  const [state, setState] = useState({ status: "loading", data: null, error: null });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, status: "loading" }));
    Promise.resolve()
      .then(loader)
      .then((data) => live && setState({ status: "ready", data, error: null }))
      .catch((error) => live && setState({ status: "error", data: null, error }));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, nonce]);
  return { ...state, reload: useCallback(() => setNonce((n) => n + 1), []) };
}

function useWrite(onDone) {
  const feedback = useFeedback();
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn, message) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fn();
      feedback.success(message);
      await onDone?.(res);
      return res;
    } catch (e) {
      setError(e);
      return null;
    } finally {
      setBusy(false);
    }
  };
  return { run, error, busy, clear: () => setError(null) };
}

const Errors = ({ list }) =>
  list?.length ? (
    <ul className="sf-errors" role="alert">
      {list.map((e) => (
        <li key={e}>{e}</li>
      ))}
    </ul>
  ) : null;

const Field = ({ label, children, grow }) => (
  <label className={`field ${grow ? "grow" : ""}`}>
    <span>{label}</span>
    {children}
  </label>
);

// ── Vendors ─────────────────────────────────────────────────────────────────

function Vendors() {
  const [filters, setFilters] = useState({ status: "", q: "" });
  const query = listQuery(filters);
  const list = useAsync(() => mes.vendors(query), query);
  const [form, setForm] = useState({ code: "", name: "", contact: "" });
  const [problems, setProblems] = useState([]);
  const [reason, setReason] = useState("");
  const w = useWrite(list.reload);
  const items = list.data?.items || [];
  const change = (vendor, status) => w.run(() => mes.setVendorStatus(vendor.code, { status, ...(reason.trim() ? { reason: reason.trim() } : {}) }), `${vendor.code} is now ${VENDOR_LABEL[status].toLowerCase()}.`);
  return (
    <div>
      <section className="sk-form" aria-label="New vendor">
        <h4>Add a vendor</h4>
        <ErrorNotice error={w.error} ctx={{ method: "POST" }} onDismiss={w.clear} />
        <div className="row">
          <Field label="Code">
            <input value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} />
          </Field>
          <Field label="Name">
            <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </Field>
          <Field label="Contact" grow>
            <input value={form.contact} onChange={(e) => setForm({ ...form, contact: e.target.value })} />
          </Field>
          <button
            type="button"
            className="btn secondary"
            disabled={w.busy}
            onClick={async () => {
              const built = buildVendorBody(form);
              setProblems(built.errors || []);
              if (built.errors) return;
              if (await w.run(() => mes.createVendor(built.body), "Vendor added.")) setForm({ code: "", name: "", contact: "" });
            }}
          >
            Add vendor
          </button>
        </div>
        <Errors list={problems} />
      </section>
      <div className="row">
        <Field label="Status">
          <select value={filters.status} onChange={(e) => setFilters({ ...filters, status: e.target.value })}>
            <option value="">All</option>
            {Object.entries(VENDOR_LABEL).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Search vendors">
          <input value={filters.q} onChange={(e) => setFilters({ ...filters, q: e.target.value })} />
        </Field>
        <Field label="Reason for a suspension or disqualification" grow>
          <input value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
      </div>
      <DataState loading={list.status === "loading"} error={list.error} hasData={items.length > 0} isFiltered={Boolean(query)} noun="vendors" emptyTitle="No vendors yet" emptyMessage="Add a vendor above; a vendor must be qualified before it can bid.">
        <table aria-label="Vendors">
          <thead>
            <tr><th>Code</th><th>Name</th><th>Status</th><th>Contact</th><th>Change</th></tr>
          </thead>
          <tbody>
            {items.map((v) => (
              <tr key={v.id}>
                <td>{v.code}</td>
                <td>{v.name}</td>
                <td>{VENDOR_LABEL[v.status]}{v.status_reason ? <span className="muted"> ({v.status_reason})</span> : null}</td>
                <td>{v.contact}</td>
                <td>
                  {Object.keys(VENDOR_LABEL)
                    .filter((s) => s !== v.status)
                    .map((s) => (
                      <button key={s} type="button" className="btn ghost" disabled={w.busy} aria-label={`${VENDOR_LABEL[s]} ${v.code}`} onClick={() => change(v, s)}>
                        {VENDOR_LABEL[s]}
                      </button>
                    ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </DataState>
    </div>
  );
}

const EVENT_TONE = { DRAFT: "neutral", RFP_ISSUED: "info", UNDER_REVIEW: "attention", RECOMMENDED: "attention", APPROVED: "good", AWARDED: "good", CANCELLED: "neutral" };
const EVENT_PATH = ["DRAFT", "RFP_ISSUED", "UNDER_REVIEW", "RECOMMENDED", "APPROVED", "AWARDED"];
const AGREEMENT_TONE = { DRAFT: "neutral", SENT: "info", EXECUTED: "good", CANCELLED: "neutral" };
const pathSteps = (path, labels, status) => {
  const at = path.indexOf(status);
  return path.map((s, i) => ({ label: labels[s], state: at < 0 ? "todo" : i < at || (i === at && i === path.length - 1) ? "done" : i === at ? "current" : "todo" }));
};
const toolbarBox = "h-10 text-sm";

// ── Sourcing ────────────────────────────────────────────────────────────────

function BidForm({ event, onDone }) {
  const [form, setForm] = useState({ vendor: "", prices: "", currency: "INR", lead_time_days: "", notes: "" });
  const [problems, setProblems] = useState([]);
  const w = useWrite(onDone);
  const bidders = event.bidders.filter((b) => b.status !== "DECLINED");
  return (
    <section className="sk-form" aria-label="Record a bid">
      <h4>Record a bid</h4>
      <ErrorNotice error={w.error} ctx={{ method: "POST" }} onDismiss={w.clear} />
      <div className="row">
        <Field label="Vendor that bid">
          <select value={form.vendor} onChange={(e) => setForm({ ...form, vendor: e.target.value })}>
            <option value="">Choose…</option>
            {bidders.map((b) => (
              <option key={b.code} value={b.code}>
                {b.code} {b.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Currency">
          <input value={form.currency} onChange={(e) => setForm({ ...form, currency: e.target.value })} />
        </Field>
        <Field label="Lead time (days)">
          <input inputMode="numeric" value={form.lead_time_days} onChange={(e) => setForm({ ...form, lead_time_days: e.target.value })} />
        </Field>
      </div>
      <div className="row">
        <label className="field grow">
          <span>Unit prices, one per line: {event.lines.map((l) => `${l.item_number}=price`).join(", ")}</span>
          <textarea rows={Math.max(2, event.lines.length)} value={form.prices} onChange={(e) => setForm({ ...form, prices: e.target.value })} />
        </label>
        <button
          type="button"
          className="btn secondary"
          disabled={w.busy}
          onClick={async () => {
            const built = buildBidBody(form, event.lines);
            setProblems(built.errors || []);
            if (built.errors) return;
            if (await w.run(() => mes.sourcingStep(event.number, "bids", built.body), "Bid recorded.")) setForm({ ...form, prices: "", notes: "" });
          }}
        >
          Record bid
        </button>
      </div>
      <Errors list={problems} />
    </section>
  );
}

function ReviewRow({ event, bid, onDone }) {
  const [tech, setTech] = useState({ acceptable: bid.technical.acceptable ?? undefined, score: bid.technical.score ?? "", note: bid.technical.note || "" });
  const [commercial, setCommercial] = useState(bid.commercial.note || "");
  const [problems, setProblems] = useState([]);
  const w = useWrite(onDone);
  return (
    <tr>
      <td>
        {bid.vendor.code} {bid.vendor.name}
        <div className="muted">
          {money(bid.total, bid.currency)}
          {bid.lead_time_days != null ? ` · ${bid.lead_time_days} days` : ""}
          {bid.commercial.rank ? ` · price rank ${bid.commercial.rank}` : ""}
        </div>
      </td>
      <td>
        <ErrorNotice error={w.error} ctx={{ method: "POST" }} onDismiss={w.clear} />
        <Errors list={problems} />
        <div className="row" role="group" aria-label={`Technical review of ${bid.vendor.code}`}>
          <Field label={`Acceptable (${bid.vendor.code})`}>
            <select value={tech.acceptable === undefined ? "" : String(tech.acceptable)} onChange={(e) => setTech({ ...tech, acceptable: e.target.value === "" ? undefined : e.target.value === "true" })}>
              <option value="">Not decided</option>
              <option value="true">Yes</option>
              <option value="false">No</option>
            </select>
          </Field>
          <Field label={`Score (${bid.vendor.code})`}>
            <input inputMode="decimal" value={tech.score} onChange={(e) => setTech({ ...tech, score: e.target.value })} />
          </Field>
          <Field label={`Technical note (${bid.vendor.code})`} grow>
            <input value={tech.note} onChange={(e) => setTech({ ...tech, note: e.target.value })} />
          </Field>
          <button
            type="button"
            className="btn secondary"
            disabled={w.busy}
            aria-label={`Save technical review of ${bid.vendor.code}`}
            onClick={async () => {
              const built = buildTechnicalBody(bid.vendor.code, tech);
              setProblems(built.errors || []);
              if (!built.errors) await w.run(() => mes.sourcingStep(event.number, "technical-review", built.body), "Technical review saved.");
            }}
          >
            Save technical
          </button>
        </div>
        <div className="row" role="group" aria-label={`Commercial review of ${bid.vendor.code}`}>
          <Field label={`Commercial note (${bid.vendor.code})`} grow>
            <input value={commercial} onChange={(e) => setCommercial(e.target.value)} />
          </Field>
          <button type="button" className="btn secondary" disabled={w.busy} aria-label={`Mark commercial review of ${bid.vendor.code} done`} onClick={() => w.run(() => mes.sourcingStep(event.number, "commercial-review", { vendor: bid.vendor.code, note: commercial.trim() }), "Commercial review saved.")}>
            {bid.commercial.reviewed ? "Commercial reviewed" : "Mark commercial reviewed"}
          </button>
        </div>
      </td>
    </tr>
  );
}

function Comparison({ number, version }) {
  const { status, data, error } = useAsync(() => mes.sourcingComparison(number), `${number}:${version}`);
  if (status === "loading" && !data) return <p role="status" className="muted">Loading the comparison…</p>;
  if (error && !data) return <ErrorNotice error={error} ctx={{ method: "GET" }} />;
  if (!data) return null;
  return (
    <section aria-label="Bid comparison">
      <h4>Bids side by side</h4>
      {data.mixed_currencies ? <p className="muted">The bids are in different currencies; prices are marked lowest only among bids in the same currency.</p> : null}
      <table aria-label="Prices by item">
        <thead>
          <tr>
            <th>Item</th>
            {data.vendors.map((v) => (
              <th key={v.vendor}>{v.vendor}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.items.map((i) => (
            <tr key={i.line_id}>
              <td>{i.item_number} x{i.quantity}</td>
              {i.prices.map((p) => (
                <td key={p.vendor}>{p.unit_price == null ? "" : <span className={p.lowest ? "ok" : undefined}>{p.unit_price}{p.lowest ? " (lowest)" : ""}</span>}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <table aria-label="Totals by vendor">
        <thead>
          <tr><th>Vendor</th><th>Total</th><th>Over the cheapest</th><th>Lead time</th><th>Technical</th><th>Commercial</th></tr>
        </thead>
        <tbody>
          {data.vendors.map((v) => (
            <tr key={v.vendor}>
              <td>{v.vendor} {v.name}</td>
              <td>{money(v.total, v.currency)}</td>
              <td>{v.over_cheapest_percent ? `+${v.over_cheapest_percent}%` : "cheapest"}</td>
              <td>{v.lead_time_days == null ? "" : `${v.lead_time_days} days`}</td>
              <td>{v.technical.acceptable === null ? "not reviewed" : v.technical.acceptable ? "acceptable" : "not acceptable"}</td>
              <td>{v.commercial.reviewed ? "reviewed" : "not reviewed"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {data.bidders_without_bid.length ? <p className="muted">No bid from: {data.bidders_without_bid.map((b) => `${b.vendor} (${b.status.toLowerCase().replace("_", " ")})`).join(", ")}</p> : null}
    </section>
  );
}

function Receipts({ agreement, onDone }) {
  const { status, data, error, reload } = useAsync(() => mes.agreementReceipts(agreement.number), `${agreement.number}`);
  const [form, setForm] = useState({ item: "", lot_number: "", quantity: "", location: "" });
  const [problems, setProblems] = useState([]);
  const w = useWrite(async () => {
    reload();
    onDone?.();
  });
  if (status === "loading" && !data) return <p role="status" className="muted">Loading receipts…</p>;
  if (error && !data) return <ErrorNotice error={error} ctx={{ method: "GET" }} />;
  if (!data) return null;
  return (
    <section aria-label="Goods received">
      <h4>Goods received: {data.receipt_status.toLowerCase()}</h4>
      <table aria-label="Received against the agreement">
        <thead>
          <tr><th>Item</th><th>Ordered</th><th>Received</th><th>Still to arrive</th></tr>
        </thead>
        <tbody>
          {data.items.map((i) => (
            <tr key={i.item_number}>
              <td>{i.item_number}</td>
              <td>{i.ordered} {i.uom}</td>
              <td>{i.received}</td>
              <td>{i.open}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {data.receipts.length ? (
        <ul aria-label="Receipts">
          {data.receipts.map((r) => (
            <li key={r.id}>
              {r.item_number} lot {r.lot_number}: {r.quantity} {r.uom}
              {r.note ? ` (${r.note})` : ""}
            </li>
          ))}
        </ul>
      ) : null}
      {data.receipt_status !== "COMPLETE" ? (
        <div className="row" role="group" aria-label="Receive goods">
          <Field label="Item received">
            <input value={form.item} onChange={(e) => setForm({ ...form, item: e.target.value })} />
          </Field>
          <Field label="Lot number">
            <input value={form.lot_number} onChange={(e) => setForm({ ...form, lot_number: e.target.value })} />
          </Field>
          <Field label="Quantity received">
            <input inputMode="decimal" value={form.quantity} onChange={(e) => setForm({ ...form, quantity: e.target.value })} />
          </Field>
          <Field label="Stock location (optional)">
            <input value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} />
          </Field>
          <button
            type="button"
            className="btn secondary"
            disabled={w.busy}
            onClick={async () => {
              const errors = [];
              if (!form.item.trim()) errors.push("Say which item arrived.");
              if (!form.lot_number.trim()) errors.push("Give the lot number on the delivery.");
              if (!(Number(form.quantity) > 0)) errors.push("Quantity received must be above 0.");
              setProblems(errors);
              if (errors.length) return;
              const body = { item: form.item.trim(), lot_number: form.lot_number.trim(), quantity: Number(form.quantity), ...(form.location.trim() ? { location: form.location.trim() } : {}) };
              if (await w.run(() => mes.agreementStep(agreement.number, "receipts", body), "Goods received.")) setForm({ item: "", lot_number: "", quantity: "", location: "" });
            }}
          >
            Receive
          </button>
        </div>
      ) : null}
      <ErrorNotice error={w.error} ctx={{ method: "POST" }} onDismiss={w.clear} />
      <Errors list={problems} />
    </section>
  );
}

function SourcingDetail({ number, onChanged, onBack }) {
  const { status, data, error, reload } = useAsync(() => mes.sourcingEvent(number), number);
  const vendors = useAsync(() => mes.vendors("?status=QUALIFIED"), 0);
  const [due, setDue] = useState("");
  const [extend, setExtend] = useState({ bids_due: "", reason: "" });
  const [invite, setInvite] = useState("");
  const [rec, setRec] = useState({ vendor: "", recommendation: "" });
  const [text, setText] = useState({ reason: "", note: "", terms: "" });
  const [problems, setProblems] = useState([]);
  const done = async () => {
    reload();
    onChanged?.();
  };
  const w = useWrite(done);
  const crumbs = <Breadcrumbs items={[{ label: "Procurement" }, { label: "Sourcing", onClick: onBack }, { label: number }]} />;
  if (status === "loading" && !data) return <div className="flex flex-col gap-4">{crumbs}<p role="status" className="text-muted">Loading…</p></div>;
  if (error && !data) return <div className="flex flex-col gap-4">{crumbs}<ErrorNotice error={error} ctx={{ method: "GET" }} onRetry={reload} /></div>;
  const e = data;
  const can = stepsOf(e.status);
  const act = (path, body, message) => w.run(() => mes.sourcingStep(e.number, path, body), message);
  const open = unreviewed(e.bids);
  const available = (vendors.data?.items || []).filter((v) => !e.bidders.some((b) => b.code === v.code));
  return (
    <section className="sv-detail flex flex-col gap-4" aria-label={`Sourcing ${e.number}`}>
      {crumbs}
      <RecordHeader
        title={e.title || e.number}
        status={<Badge tone={EVENT_TONE[e.status]}>{EVENT_LABEL[e.status]}</Badge>}
        meta={[e.number, e.work_order ? `for ${e.work_order}` : null, e.bids_due ? `bids due ${new Date(e.bids_due).toLocaleDateString()}` : null].filter(Boolean).join(" · ")}
      >
        {e.status !== "CANCELLED" ? <Steps label="Progress" steps={pathSteps(EVENT_PATH, EVENT_LABEL, e.status)} /> : null}
        {e.scope ? <p className="m-0 text-sm text-muted">{e.scope}</p> : null}
      </RecordHeader>
      <ErrorNotice error={w.error} ctx={{ method: "POST" }} onDismiss={w.clear} />
      <Errors list={problems} />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <Section title="What to buy">
      <table aria-label="Items to buy">
        <thead>
          <tr><th>Item</th><th>Quantity</th></tr>
        </thead>
        <tbody>
          {e.lines.map((l) => (
            <tr key={l.id}>
              <td>{l.item_number}</td>
              <td>{l.quantity} {l.uom}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </Section>
      <Section title="Bidders">
      <ul aria-label="Bidders" className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
        {e.bidders.map((b) => (
          <li key={b.id}>
            <span className="font-semibold">{b.name || b.code}</span> <span className="muted">{b.code} · {b.status.toLowerCase().replace("_", " ")}</span>{" "}
            {can.bidders ? (
              <button type="button" className="link" disabled={w.busy} aria-label={`Remove ${b.code}`} onClick={() => w.run(() => mes.removeBidder(e.number, b.code), "Bidder removed.")}>
                remove
              </button>
            ) : null}
          </li>
        ))}
        {!e.bidders.length ? <li className="muted">No bidders yet.</li> : null}
      </ul>
      </Section>
      </div>
      {can.bidders ? (
        <div className="row" role="group" aria-label="Prepare the RFP">
          <Field label="Invite a qualified vendor">
            <select value={invite} onChange={(ev) => setInvite(ev.target.value)}>
              <option value="">Choose…</option>
              {available.map((v) => (
                <option key={v.code} value={v.code}>
                  {v.code} {v.name}
                </option>
              ))}
            </select>
          </Field>
          <button type="button" className="btn secondary" disabled={w.busy || !invite} onClick={async () => (await act("bidders", { vendor: invite }, "Vendor invited.")) && setInvite("")}>
            Invite
          </button>
          <Field label="Bids due">
            <input type="datetime-local" value={due} onChange={(ev) => setDue(ev.target.value)} />
          </Field>
          <button
            type="button"
            className="btn secondary"
            disabled={w.busy}
            onClick={() => {
              if (!due) return setProblems(["Choose when bids are due."]);
              setProblems([]);
              w.run(() => mes.updateSourcing(e.number, { bids_due: new Date(due).toISOString() }), "Due date saved.");
            }}
          >
            Save due date
          </button>
          <button type="button" className="btn" disabled={w.busy} onClick={() => act("issue", {}, "RFP issued.")}>
            Issue RFP
          </button>
        </div>
      ) : null}
      {can.bid ? <BidForm event={e} onDone={done} /> : null}
      {e.status === "RFP_ISSUED" ? (
        <div className="row" role="group" aria-label="Extend bidding">
          <Field label="New due date">
            <input type="datetime-local" value={extend.bids_due} onChange={(ev) => setExtend({ ...extend, bids_due: ev.target.value })} />
          </Field>
          <Field label="Reason for more time" grow>
            <input value={extend.reason} onChange={(ev) => setExtend({ ...extend, reason: ev.target.value })} />
          </Field>
          <button
            type="button"
            className="btn ghost"
            disabled={w.busy}
            onClick={async () => {
              if (!extend.bids_due) return setProblems(["Choose the new due date."]);
              if (!extend.reason.trim()) return setProblems(["Say why bidders get more time."]);
              setProblems([]);
              if (await act("extend", { bids_due: new Date(extend.bids_due).toISOString(), reason: extend.reason.trim() }, "Bidding extended.")) setExtend({ bids_due: "", reason: "" });
            }}
          >
            Extend bidding
          </button>
        </div>
      ) : null}
      {e.bids.length ? <Comparison number={e.number} version={`${e.status}:${e.bids.length}:${e.updated_at}`} /> : null}
      {can.close ? (
        <div className="row">
          <button type="button" className="btn" disabled={w.busy} onClick={() => act("close-bidding", {}, "Bidding closed.")}>
            Close bidding
          </button>
        </div>
      ) : null}
      {e.bids.length ? (
        <table aria-label="Bids">
          <thead>
            <tr><th>Vendor and bid</th><th>Review</th></tr>
          </thead>
          <tbody>
            {can.review
              ? e.bids.map((b) => <ReviewRow key={`${b.id}-${b.technical.acceptable}-${b.commercial.reviewed}`} event={e} bid={b} onDone={done} />)
              : e.bids.map((b) => (
                  <tr key={b.id}>
                    <td>
                      {b.vendor.code} {b.vendor.name} {b.recommended ? <strong>(recommended)</strong> : null}
                      <div className="muted">{money(b.total, b.currency)}{b.lead_time_days != null ? ` · ${b.lead_time_days} days` : ""}</div>
                    </td>
                    <td>
                      {b.technical.acceptable === null ? "Not reviewed" : b.technical.acceptable ? "Technically acceptable" : "Not acceptable"}
                      {b.technical.score != null ? ` (${b.technical.score})` : ""}
                      {b.commercial.rank ? ` · price rank ${b.commercial.rank}` : ""}
                    </td>
                  </tr>
                ))}
          </tbody>
        </table>
      ) : null}
      {can.recommend ? (
        <section className="sk-form" aria-label="Recommend">
          <h4>Letter of recommendation</h4>
          {open.length ? <p className="muted">Still to review: {open.join(", ")}.</p> : null}
          <div className="row">
            <Field label="Recommended vendor">
              <select value={rec.vendor} onChange={(ev) => setRec({ ...rec, vendor: ev.target.value })}>
                <option value="">Choose…</option>
                {e.bids.map((b) => (
                  <option key={b.id} value={b.vendor.code}>
                    {b.vendor.code}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Letter" grow>
              <input value={rec.recommendation} onChange={(ev) => setRec({ ...rec, recommendation: ev.target.value })} />
            </Field>
            <button
              type="button"
              className="btn"
              disabled={w.busy}
              onClick={() => {
                const built = buildRecommendBody(rec);
                setProblems(built.errors || []);
                if (!built.errors) w.run(() => mes.sourcingStep(e.number, "recommend", built.body), "Recommendation made.");
              }}
            >
              Recommend
            </button>
          </div>
        </section>
      ) : null}
      {e.recommendation ? (
        <p>
          <strong>Recommendation{e.recommended_by ? ` by ${e.recommended_by}` : ""}:</strong> {e.recommendation}
        </p>
      ) : null}
      {e.decision_note ? <p className="muted">Decision note: {e.decision_note}</p> : null}
      {can.decide ? (
        <div className="row" role="group" aria-label="Decide">
          <Field label="Note or reason" grow>
            <input value={text.note} onChange={(ev) => setText({ ...text, note: ev.target.value })} />
          </Field>
          <button type="button" className="btn" disabled={w.busy} onClick={() => act("approve", { note: text.note.trim() }, "Approved.")}>
            Approve
          </button>
          <button
            type="button"
            className="btn ghost"
            disabled={w.busy}
            onClick={() => {
              if (!text.note.trim()) return setProblems(["Say why it is returned."]);
              setProblems([]);
              act("return", { reason: text.note.trim() }, "Returned for review.");
            }}
          >
            Return for review
          </button>
        </div>
      ) : null}
      {can.award ? (
        <div className="row" role="group" aria-label="Award">
          <Field label="Terms" grow>
            <input value={text.terms} onChange={(ev) => setText({ ...text, terms: ev.target.value })} />
          </Field>
          <button type="button" className="btn" disabled={w.busy} onClick={() => act("award", { terms: text.terms.trim() }, "Awarded: purchase agreement created.")}>
            Award and create the purchase agreement
          </button>
        </div>
      ) : null}
      {procurementLicensed() ? <SourcingExtrasPanel event={e} onChanged={done} /> : null}
      {can.cancel ? (
        <div className="row" role="group" aria-label="Cancel">
          <Field label="Reason for cancelling" grow>
            <input value={text.reason} onChange={(ev) => setText({ ...text, reason: ev.target.value })} />
          </Field>
          <button
            type="button"
            className="btn ghost"
            disabled={w.busy}
            onClick={() => {
              if (!text.reason.trim()) return setProblems(["Say why it is cancelled."]);
              setProblems([]);
              act("cancel", { reason: text.reason.trim() }, "Sourcing event cancelled.");
            }}
          >
            Cancel event
          </button>
        </div>
      ) : null}
    </section>
  );
}

function Sourcing() {
  const [filters, setFilters] = useState({ status: "", q: "" });
  const query = listQuery(filters);
  const list = useAsync(() => mes.sourcing(query), query);
  const [open, setOpen] = useState(null);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({ title: "", scope: "", lines: "", work_order: "" });
  const [problems, setProblems] = useState([]);
  const w = useWrite((created) => {
    list.reload();
    if (created?.number) { setCreating(false); setOpen(created.number); }
  });
  const items = list.data?.items || [];
  if (open) return <SourcingDetail key={open} number={open} onChanged={list.reload} onBack={() => setOpen(null)} />;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="m-0 text-sm text-muted">From scope of work to bids, review, a recommendation and approval.</p>
        <Button onClick={() => setCreating(true)}>New sourcing event</Button>
      </div>
      <DataTable
        label="Sourcing events"
        noun="sourcing events"
        columns={[
          {
            key: "number", header: "Event",
            render: (s) => (
              <button type="button" aria-label={s.number} onClick={() => setOpen(s.number)} className="flex cursor-pointer flex-col items-start border-0 bg-transparent p-0 text-left">
                <span className="font-semibold text-accent hover:underline">{s.title || s.number}</span>
                <span className="text-xs text-muted">{s.number}</span>
              </button>
            ),
          },
          { key: "status", header: "Status", render: (s) => <Badge tone={EVENT_TONE[s.status]} size="small">{EVENT_LABEL[s.status]}</Badge> },
          { key: "bidders", header: "Bidders", align: "right" },
          { key: "bids", header: "Bids", align: "right" },
        ]}
        rows={items}
        loading={list.status === "loading"}
        error={list.error}
        onRetry={list.reload}
        isFiltered={Boolean(query)}
        emptyMessage="No sourcing events. Start one when something has to be bought."
        emptyFilteredMessage="No sourcing events match."
        emptyAction={!query ? <Button size="small" onClick={() => setCreating(true)}>New sourcing event</Button> : null}
        toolbar={
          <div className="flex w-full flex-wrap items-center gap-2 pb-3">
            <Input type="search" aria-label="Search sourcing events" placeholder="Search number or title" value={filters.q} onChange={(e) => setFilters({ ...filters, q: e.target.value })} className={`${toolbarBox} max-w-sm flex-[1_1_240px]`} />
            <Select aria-label="Status" value={filters.status} onChange={(e) => setFilters({ ...filters, status: e.target.value })} className={`${toolbarBox} w-auto`}>
              <option value="">Any status</option>
              {Object.entries(EVENT_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </Select>
          </div>
        }
      />
      <Drawer open={creating} onClose={() => setCreating(false)} title="New sourcing event">
        <section className="flex flex-col gap-4" aria-label="New sourcing event">
          <ErrorNotice error={w.error} ctx={{ method: "POST" }} onDismiss={w.clear} />
          <Field label="Title">
            <input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
          </Field>
          <Field label="Scope of work">
            <textarea rows={2} value={form.scope} onChange={(e) => setForm({ ...form, scope: e.target.value })} />
          </Field>
          <Field label="What to buy, one per line: ITEM=QUANTITY">
            <textarea rows={4} value={form.lines} onChange={(e) => setForm({ ...form, lines: e.target.value })} placeholder={"SEAL-MECH=40\nBRG-6205=100"} />
          </Field>
          <Field label="For work order (optional)">
            <input value={form.work_order} onChange={(e) => setForm({ ...form, work_order: e.target.value })} />
          </Field>
          <Errors list={problems} />
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={w.busy}
              onClick={async () => {
                const built = buildEventBody(form);
                setProblems(built.errors || []);
                if (built.errors) return;
                if (await w.run(() => mes.createSourcing(built.body), "Sourcing event started.")) setForm({ title: "", scope: "", lines: "", work_order: "" });
              }}
            >
              Start
            </Button>
            <Button
              variant="secondary"
              disabled={w.busy}
              onClick={async () => {
                if (!form.work_order.trim()) return setProblems(["Give the work order to draft from."]);
                setProblems([]);
                const made = await w.run(() => mes.sourcingFromShortages({ work_order: form.work_order.trim(), ...(form.title.trim() ? { title: form.title.trim() } : {}) }), "Drafted from the shortages.");
                if (made?.event?.number) { setCreating(false); setOpen(made.event.number); }
              }}
            >
              Draft from the work order's shortages
            </Button>
          </div>
        </section>
      </Drawer>
    </div>
  );
}

// ── Purchase agreements ─────────────────────────────────────────────────────

function AgreementDetail({ number, onChanged, onBack }) {
  const { status, data, error, reload } = useAsync(() => mes.agreement(number), number);
  const [text, setText] = useState({ erp: "", reason: "" });
  const [problems, setProblems] = useState([]);
  const w = useWrite(async () => {
    reload();
    onChanged?.();
  });
  const crumbs = <Breadcrumbs items={[{ label: "Procurement" }, { label: "Purchase agreements", onClick: onBack }, { label: number }]} />;
  if (status === "loading" && !data) return <div className="flex flex-col gap-4">{crumbs}<p role="status" className="text-muted">Loading…</p></div>;
  if (error && !data) return <div className="flex flex-col gap-4">{crumbs}<ErrorNotice error={error} ctx={{ method: "GET" }} onRetry={reload} /></div>;
  const a = data;
  const act = (path, body, message) => w.run(() => mes.agreementStep(a.number, path, body), message);
  return (
    <section className="sv-detail flex flex-col gap-4" aria-label={`Agreement ${a.number}`}>
      {crumbs}
      <RecordHeader
        title={a.vendor.name || a.number}
        status={<Badge tone={AGREEMENT_TONE[a.status]}>{AGREEMENT_LABEL[a.status]}</Badge>}
        meta={[a.number, `from ${a.event.number}`, money(a.total, a.currency), a.erp_reference ? `ERP reference ${a.erp_reference}` : null].filter(Boolean).join(" · ")}
      >
        {a.status !== "CANCELLED" ? <Steps label="Progress" steps={pathSteps(["DRAFT", "SENT", "EXECUTED"], AGREEMENT_LABEL, a.status)} /> : null}
        {a.terms ? <p className="m-0 text-sm text-muted">{a.terms}</p> : null}
      </RecordHeader>
      <ErrorNotice error={w.error} ctx={{ method: "POST" }} onDismiss={w.clear} />
      <Errors list={problems} />
      <table aria-label="Agreement lines">
        <thead>
          <tr><th>Item</th><th>Quantity</th><th>Unit price</th><th>Amount</th></tr>
        </thead>
        <tbody>
          {a.lines.map((l) => (
            <tr key={l.item_number}>
              <td>{l.item_number}</td>
              <td>{l.quantity} {l.uom}</td>
              <td>{l.unit_price}</td>
              <td>{l.amount}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {a.status === "DRAFT" ? (
        <div className="row">
          <button type="button" className="btn" disabled={w.busy} onClick={() => act("send", {}, "Handed to the ERP.")}>
            Send to ERP
          </button>
        </div>
      ) : null}
      {a.status === "SENT" ? (
        <div className="row" role="group" aria-label="Confirm">
          <Field label="ERP reference" grow>
            <input value={text.erp} onChange={(e) => setText({ ...text, erp: e.target.value })} />
          </Field>
          <button
            type="button"
            className="btn"
            disabled={w.busy}
            onClick={() => {
              if (!text.erp.trim()) return setProblems(["Enter the reference the ERP gave."]);
              setProblems([]);
              act("confirm", { erp_reference: text.erp.trim() }, "Agreement executed.");
            }}
          >
            Confirm executed
          </button>
        </div>
      ) : null}
      {a.status === "EXECUTED" ? <Receipts agreement={a} onDone={onChanged} /> : null}
      {["DRAFT", "SENT"].includes(a.status) ? (
        <div className="row" role="group" aria-label="Cancel agreement">
          <Field label="Reason for cancelling the agreement" grow>
            <input value={text.reason} onChange={(e) => setText({ ...text, reason: e.target.value })} />
          </Field>
          <button
            type="button"
            className="btn ghost"
            disabled={w.busy}
            onClick={() => {
              if (!text.reason.trim()) return setProblems(["Say why it is cancelled."]);
              setProblems([]);
              act("cancel", { reason: text.reason.trim() }, "Agreement cancelled.");
            }}
          >
            Cancel agreement
          </button>
        </div>
      ) : null}
    </section>
  );
}

function Agreements() {
  const [filters, setFilters] = useState({ status: "", q: "" });
  const query = listQuery(filters);
  const list = useAsync(() => mes.agreements(query), query);
  const [open, setOpen] = useState(null);
  const items = list.data?.items || [];
  if (open) return <AgreementDetail key={open} number={open} onChanged={list.reload} onBack={() => setOpen(null)} />;
  return (
    <DataTable
      label="Purchase agreements"
      noun="purchase agreements"
      columns={[
        {
          key: "number", header: "Agreement",
          render: (a) => (
            <button type="button" aria-label={a.number} onClick={() => setOpen(a.number)} className="flex cursor-pointer flex-col items-start border-0 bg-transparent p-0 text-left">
              <span className="font-semibold text-accent hover:underline">{a.vendor.name}</span>
              <span className="text-xs text-muted">{a.number} · from {a.event}</span>
            </button>
          ),
        },
        { key: "status", header: "Status", render: (a) => <Badge tone={AGREEMENT_TONE[a.status]} size="small">{AGREEMENT_LABEL[a.status]}</Badge> },
        { key: "total", header: "Total", align: "right", render: (a) => <span className="tabular-nums">{money(a.total, a.currency)}</span> },
        { key: "erp_reference", header: "ERP reference", render: (a) => a.erp_reference || <span className="text-muted">Not yet</span> },
      ]}
      rows={items}
      loading={list.status === "loading"}
      error={list.error}
      onRetry={list.reload}
      isFiltered={Boolean(query)}
      emptyMessage="No purchase agreements. They are made when an approved sourcing event is awarded."
      emptyFilteredMessage="No agreements match."
      toolbar={
        <div className="flex w-full flex-wrap items-center gap-2 pb-3">
          <Input type="search" aria-label="Search agreements" placeholder="Search number or vendor" value={filters.q} onChange={(e) => setFilters({ ...filters, q: e.target.value })} className={`${toolbarBox} max-w-sm flex-[1_1_240px]`} />
          <Select aria-label="Status" value={filters.status} onChange={(e) => setFilters({ ...filters, status: e.target.value })} className={`${toolbarBox} w-auto`}>
            <option value="">Any status</option>
            {Object.entries(AGREEMENT_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </Select>
        </div>
      }
    />
  );
}

export default function ProcurementPage() {
  const [tab, setTab] = useState("sourcing");
  return (
    <Page>
      <div>
        <h1 className="m-0 text-2xl font-semibold">Sourcing & agreements</h1>
        <p className="m-0 mt-1 text-sm text-muted">Sourcing events from scope of work to an approved award, the purchase agreements that follow, and who may bid.</p>
      </div>
      <SavedViews label="Views" views={[{ key: "sourcing", label: "Sourcing" }, { key: "agreements", label: "Purchase agreements" }, { key: "vendors", label: "Vendors" }]} value={tab} onChange={setTab} />
      {tab === "sourcing" ? <Sourcing /> : null}
      {tab === "vendors" ? <Vendors /> : null}
      {tab === "agreements" ? <Agreements /> : null}
    </Page>
  );
}
