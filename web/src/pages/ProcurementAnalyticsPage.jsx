import React, { useCallback, useEffect, useState } from "react";
import { procurement } from "../api.js";
import { SavedViews } from "../ui/index.ts";
import { money } from "../procurement/orderModel.js";

// Procurement analytics: spend by vendor, category, item, department or month; open commitments; savings; how long each step takes; vendor
// scorecards (weights are the customer's, set here); and lookups by work order, item and order. Everything is read-only and follows the
// reader's departments. Amounts in other currencies are converted with the rate shown; without a rate they are listed, not counted.
const TABS = [["spend", "Spend"], ["commitments", "Open commitments"], ["savings", "Savings"], ["cycle", "Cycle times"], ["vendors", "Vendor scorecards"], ["lookups", "Lookups"]];
const GROUPS = [["vendor", "Vendor"], ["category", "Category"], ["item", "Item"], ["department", "Department"], ["month", "Month"]];
const WEIGHTS = [["delivery", "Delivery"], ["quality", "Quality"], ["price", "Price"], ["invoices", "Invoices"], ["acknowledgement", "Acknowledgement"]];
const EXPORT_KIND = { spend: "spend", commitments: "commitments", savings: "savings", cycle: "cycle-times", vendors: "vendors" };

/** A horizontal bar for a share of a whole (the figure is also written next to it, so the bar is only a picture). */
const Bar = ({ percent }) => <span aria-hidden="true" style={{ display: "inline-block", height: 10, width: `${Math.max(0, Math.min(100, Number(percent) || 0))}%`, minWidth: 1, background: "var(--accent, #3b82f6)", verticalAlign: "middle" }} />;

/** A month-by-month line of a vendor's score (the numbers are in the table beside it). */
function Spark({ values }) {
  const points = values.map((v, i) => (v == null ? null : [i, v])).filter(Boolean);
  if (points.length < 2) return null;
  const w = 160; const h = 36; const step = w / Math.max(1, values.length - 1);
  return (
    <svg role="img" aria-label="Score by month" width={w} height={h} viewBox={`0 0 ${w} ${h}`}>
      <polyline fill="none" stroke="currentColor" strokeWidth="2" points={points.map(([i, v]) => `${(i * step).toFixed(1)},${(h - (Number(v) / 100) * (h - 4) - 2).toFixed(1)}`).join(" ")} />
    </svg>
  );
}

const label = (s) => String(s || "").replace(/_/g, " ");
const score = (v) => (v == null ? "no data" : v);

export default function ProcurementAnalyticsPage() {
  const [tab, setTab] = useState("spend");
  const [range, setRange] = useState({ from: "", to: "" });
  const [group, setGroup] = useState("vendor");
  const [data, setData] = useState(null);
  const [trend, setTrend] = useState(null);
  const [weights, setWeights] = useState(null);
  const [lookup, setLookup] = useState({ wo: "", item: "", order: "" });
  const [found, setFound] = useState({});
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const qs = useCallback(() => {
    const p = new URLSearchParams();
    if (range.from) p.set("from", range.from);
    if (range.to) p.set("to", range.to);
    if (tab === "spend") p.set("group", group);
    const s = p.toString();
    return s ? `?${s}` : "";
  }, [range, group, tab]);

  const load = useCallback(async () => {
    setError("");
    try {
      if (tab === "spend") setData(await procurement.analyticsSpend(qs()));
      if (tab === "commitments") setData(await procurement.analyticsCommitments());
      if (tab === "savings") setData(await procurement.analyticsSavings(qs()));
      if (tab === "cycle") setData(await procurement.analyticsCycleTimes(qs()));
      if (tab === "vendors") {
        const d = await procurement.analyticsVendors(qs());
        setData(d);
        setWeights((w) => w || { ...d.weights });
      }
    } catch (err) {
      setError(err.message);
    }
  }, [tab, qs]);
  useEffect(() => { load(); }, [load]);

  async function saveWeights() {
    setError("");
    setMessage("");
    try {
      const body = Object.fromEntries(WEIGHTS.map(([k]) => [k, Number(weights[k])]));
      await procurement.updateSettings({ scorecard_weights: body });
      setMessage("Weights saved.");
      await load();
    } catch (err) {
      setError(err.message);
    }
  }
  async function exportCsv() {
    setError("");
    try {
      const { blob, filename } = await procurement.analyticsExport(EXPORT_KIND[tab], qs());
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = filename || `procurement-${EXPORT_KIND[tab]}.csv`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err.message);
    }
  }
  async function openTrend(code) {
    try { setTrend(await procurement.analyticsVendorTrend(code, 12)); } catch (err) { setError(err.message); }
  }
  async function find(kind) {
    setError("");
    try {
      const r = kind === "wo" ? await procurement.analyticsOnOrder(lookup.wo) : kind === "item" ? await procurement.analyticsCheapest(lookup.item) : await procurement.analyticsTrace(lookup.order);
      setFound((f) => ({ ...f, [kind]: r }));
    } catch (err) {
      setFound((f) => ({ ...f, [kind]: null }));
      setError(err.message);
    }
  }
  const cur = data?.currency || "";

  return (
    <section>
      <div className="mb-4">
        <h1 className="m-0 text-2xl font-semibold">Analytics and vendor scorecards</h1>
        <p className="m-0 mt-1 text-sm text-muted">Where the money goes, what is still committed, and how each vendor performs.</p>
      </div>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {message ? <p className="notice">{message}</p> : null}
      <div className="mb-4"><SavedViews label="Views" views={TABS.map(([key, label]) => ({ key, label }))} value={tab} onChange={(key) => { setTab(key); setData(null); setTrend(null); }} /></div>
      {["spend", "savings", "cycle", "vendors"].includes(tab) ? (
        <div className="row">
          <label><span>From</span><input type="date" value={range.from} onChange={(e) => setRange({ ...range, from: e.target.value })} /></label>
          <label><span>To</span><input type="date" value={range.to} onChange={(e) => setRange({ ...range, to: e.target.value })} /></label>
          {tab === "spend" ? <label><span>Group by</span><select value={group} onChange={(e) => setGroup(e.target.value)}>{GROUPS.map(([k, t]) => <option key={k} value={k}>{t}</option>)}</select></label> : null}
        </div>
      ) : null}
      {EXPORT_KIND[tab] ? <p><button className="btn ghost" onClick={exportCsv}>Download CSV</button></p> : null}
      {data?.note ? <p className="notice">{data.note}</p> : null}
      {data?.rates_used && Object.keys(data.rates_used).length ? <p className="muted">Rates used: {Object.entries(data.rates_used).map(([pair, r]) => `${pair} ${r.rate} (from ${r.effective_on})`).join("; ")}</p> : null}

      {tab === "spend" && data?.items ? (
        <div className="panel">
          <table aria-label="Spend">
            <thead><tr><th>{label(group)}</th><th>Orders</th><th>Ordered</th><th>Received</th><th>Invoiced</th><th>Share</th></tr></thead>
            <tbody>
              {data.items.map((r) => <tr key={r.key}><td>{r.key}</td><td>{r.orders}</td><td>{money(r.ordered_minor, cur)}</td><td>{money(r.received_minor, cur)}</td><td>{money(r.invoiced_minor, cur)}</td><td>{r.share_percent}% <Bar percent={r.share_percent} /></td></tr>)}
              <tr><th>Total</th><th>{data.total.orders}</th><th>{money(data.total.ordered_minor, cur)}</th><th>{money(data.total.received_minor, cur)}</th><th>{money(data.total.invoiced_minor, cur)}</th><th /></tr>
            </tbody>
          </table>
        </div>
      ) : null}

      {tab === "commitments" && data?.by_vendor ? (
        <div className="panel">
          <p>Still to arrive on sent orders: <strong>{money(data.total_minor, cur)}</strong> on {data.lines} lines.</p>
          <table aria-label="Commitments by vendor"><thead><tr><th>Vendor</th><th>Value</th></tr></thead><tbody>{data.by_vendor.map((r) => <tr key={r.key}><td>{r.key}</td><td>{money(r.value_minor, cur)}</td></tr>)}</tbody></table>
          <table aria-label="Commitments by month due"><thead><tr><th>Due month</th><th>Value</th></tr></thead><tbody>{data.by_month_due.map((r) => <tr key={r.key}><td>{r.key}</td><td>{money(r.value_minor, cur)}</td></tr>)}</tbody></table>
        </div>
      ) : null}

      {tab === "savings" && data?.vs_last ? (
        <div className="panel">
          <p>Against the last price paid: saved <strong>{money(data.vs_last.saved_minor, cur)}</strong>, overspent <strong>{money(data.vs_last.overspent_minor, cur)}</strong> (net {money(data.net_vs_last_minor, cur)}).</p>
          <p>Against the contract price: saved <strong>{money(data.vs_contract.saved_minor, cur)}</strong>, overspent <strong>{money(data.vs_contract.overspent_minor, cur)}</strong> (net {money(data.net_vs_contract_minor, cur)}).</p>
          <table aria-label="Biggest differences">
            <thead><tr><th>Order</th><th>Vendor</th><th>Item</th><th>Basis</th><th>Difference</th></tr></thead>
            <tbody>{data.biggest.map((b, i) => <tr key={i}><td>{b.order}</td><td>{b.vendor}</td><td>{b.item}</td><td>{label(b.basis)}</td><td>{money(b.difference_minor, cur)}</td></tr>)}</tbody>
          </table>
        </div>
      ) : null}

      {tab === "cycle" && data?.steps ? (
        <div className="panel">
          <table aria-label="Cycle times">
            <thead><tr><th>Step</th><th>Orders</th><th>Average days</th><th>Median</th><th>Slowest tenth</th></tr></thead>
            <tbody>{Object.entries(data.steps).map(([k, s]) => <tr key={k}><td>{label(k)}</td><td>{s.n}</td><td>{s.average_days ?? "-"}</td><td>{s.median_days ?? "-"}</td><td>{s.p90_days ?? "-"}</td></tr>)}</tbody>
          </table>
          <h3>Where open orders are waiting</h3>
          <table aria-label="Waiting now"><thead><tr><th>Status</th><th>Orders</th><th>Average days waiting</th></tr></thead><tbody>{(data.waiting_now || []).map((w) => <tr key={w.status}><td>{w.status}</td><td>{w.orders}</td><td>{w.average_days ?? "-"}</td></tr>)}</tbody></table>
        </div>
      ) : null}

      {tab === "vendors" && data?.items ? (
        <div className="panel">
          <table aria-label="Vendor scorecards">
            <thead><tr><th>Rank</th><th>Vendor</th><th>Orders</th><th>Score</th>{WEIGHTS.map(([k, t]) => <th key={k}>{t}</th>)}<th /></tr></thead>
            <tbody>
              {data.items.map((v) => (
                <tr key={v.vendor}><td>{v.rank ?? "-"}</td><td>{v.vendor} {v.name}</td><td>{v.orders}</td><td><strong>{score(v.score)}</strong></td>{WEIGHTS.map(([k]) => <td key={k}>{score(v.metrics[k].score)}</td>)}<td><button className="btn ghost" onClick={() => openTrend(v.vendor)}>Trend {v.vendor}</button></td></tr>
              ))}
            </tbody>
          </table>
          {trend ? (
            <table aria-label="Vendor trend">
              <caption>{trend.vendor} over the last 12 months <Spark values={trend.months.map((m) => m.score)} /></caption>
              <thead><tr><th>Month</th><th>Orders</th><th>Score</th><th>Delivery</th><th>Quality</th><th>Price</th><th>Invoices</th></tr></thead>
              <tbody>{trend.months.map((m) => <tr key={m.month}><td>{m.month}</td><td>{m.orders}</td><td>{score(m.score)}</td><td>{score(m.delivery)}</td><td>{score(m.quality)}</td><td>{score(m.price)}</td><td>{score(m.invoices)}</td></tr>)}</tbody>
            </table>
          ) : null}
          {weights ? (
            <fieldset>
              <legend>Weights (the customer decides what matters; a measure with no data is left out, not guessed)</legend>
              {WEIGHTS.map(([k, t]) => <label key={k}><span>{t} weight</span><input type="number" min="0" max="100" value={weights[k]} onChange={(e) => setWeights({ ...weights, [k]: e.target.value })} /></label>)}
              <button className="btn" onClick={saveWeights}>Save weights</button>
            </fieldset>
          ) : null}
        </div>
      ) : null}

      {tab === "lookups" ? (
        <div className="panel">
          <div className="row">
            <label><span>Work order</span><input value={lookup.wo} onChange={(e) => setLookup({ ...lookup, wo: e.target.value })} /></label>
            <button className="btn" onClick={() => find("wo")}>What is on order</button>
          </div>
          {found.wo ? (
            <div aria-label="On order">
              <p>{found.wo.work_order}: {found.wo.requisitions.length} requisitions, {found.wo.orders.length} orders, {found.wo.outside_processing.length} outside operations.</p>
              <ul>{found.wo.orders.map((o) => <li key={o.number}>{o.number} {o.vendor} {o.status}</li>)}</ul>
            </div>
          ) : null}
          <div className="row">
            <label><span>Item</span><input value={lookup.item} onChange={(e) => setLookup({ ...lookup, item: e.target.value })} /></label>
            <button className="btn" onClick={() => find("item")}>Cheapest vendors</button>
          </div>
          {found.item ? (
            <table aria-label="Cheapest vendors">
              <caption>{found.item.cheapest ? `Cheapest usable: ${found.item.cheapest}` : "No usable vendor with a price"}</caption>
              <thead><tr><th>Vendor</th><th>Price</th><th>Source</th><th>Usable</th><th>Holds</th></tr></thead>
              <tbody>{found.item.vendors.map((v) => <tr key={v.vendor}><td>{v.vendor}</td><td>{v.unit_price_default_minor == null ? "-" : money(v.unit_price_default_minor, found.item.currency)}</td><td>{v.price_source || "-"}</td><td>{v.usable ? "yes" : "no"}</td><td>{(v.holds || []).join("; ")}</td></tr>)}</tbody>
            </table>
          ) : null}
          <div className="row">
            <label><span>Purchase order</span><input value={lookup.order} onChange={(e) => setLookup({ ...lookup, order: e.target.value })} /></label>
            <button className="btn" onClick={() => find("order")}>Trace order</button>
          </div>
          {found.order ? (
            <ul aria-label="Trace">{found.order.links.map((l, i) => <li key={i}>{l.from.type} {l.from.ref} → {l.kind} → {l.to.type} {l.to.ref}</li>)}</ul>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
