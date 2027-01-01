import React, { useCallback, useEffect, useState } from "react";
import { toMajor, toMinor } from "../procurement/currency.js";
import { procurement } from "../api.js";
import ChangeWorkflowDesigner from "../components/ChangeWorkflowDesigner.jsx";

// Where a procurement administrator sets up how requisitions are approved: the matrix of rules (who approves, chosen from the value,
// category, department and vendor status), how rules combine, cost centres with budgets, exchange rates, and the requisition workflow.
const MODES = [
  ["PRIORITY", "The first matching rule, by priority"],
  ["SPECIFIC", "The most specific matching rule"],
  ["ALL", "Every matching rule, one after another"],
];
const WORKFLOW_KINDS = [["requisition", "Purchase requisition"], ["purchase_order", "Purchase order"]];
const RULE_KINDS = [["requisition", "Requisitions"], ["purchase_order", "Purchase orders"]];
const workflowClient = { workflow: procurement.workflow, saveWorkflow: procurement.saveWorkflow, publishWorkflow: procurement.publishWorkflow };
const EMPTY_RULE = { name: "", priority: "100", from: "", to: "", vendor_status: "", stages: "" };

export default function ProcurementApprovalSetupPage() {
  const [settings, setSettings] = useState(null);
  const [rules, setRules] = useState([]);
  const [ruleKind, setRuleKind] = useState("requisition");
  const [centres, setCentres] = useState([]);
  const [rates, setRates] = useState([]);
  const [rule, setRule] = useState(EMPTY_RULE);
  const [probe, setProbe] = useState({ amount: "", result: null });
  const [centre, setCentre] = useState({ code: "", name: "", budget: "" });
  const [rate, setRate] = useState({ from_currency: "", to_currency: "", rate: "", effective_on: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [s, r, c, x] = await Promise.all([procurement.settings(), procurement.approvalRules(ruleKind), procurement.costCentres(true), procurement.exchangeRates()]);
      setSettings(s);
      setRules(r.items || []);
      setCentres(c.items || []);
      setRates(x.items || []);
    } catch (err) {
      setError(err.message);
    }
  }, [ruleKind]);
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

  // Limits and budgets are in the customer's default currency, whose decimals decide what a minor unit is.
  const minor = (major) => (major === "" ? null : toMinor(major, settings?.default_currency));
  const major = (m) => toMajor(m, settings?.default_currency);
  const stagesOf = (text) => text.split(",").map((t) => t.trim()).filter(Boolean).map((role) => ({ role, label: role }));
  const describe = (r) => [
    r.amount_from_minor != null ? `from ${major(r.amount_from_minor)}` : "", r.amount_to_minor != null ? `up to ${major(r.amount_to_minor)}` : "", r.vendor_status ? `vendor ${r.vendor_status.toLowerCase()}` : "",
  ].filter(Boolean).join(", ") || "every requisition";

  if (!settings) return <section><h2>Approval setup</h2>{error ? <p className="error" role="alert">{error}</p> : <p>Loading...</p>}</section>;

  return (
    <section>
      <h1 className="m-0 mb-4 text-2xl font-semibold">Approval setup</h1>
      {error ? <p className="error" role="alert">{error}</p> : null}

      <div className="panel">
        <h3>Approval matrix</h3>
        <label className="field">
          <span>Rules for</span>
          <select value={ruleKind} onChange={(e) => setRuleKind(e.target.value)}>{RULE_KINDS.map(([code, label]) => <option key={code} value={code}>{label}</option>)}</select>
        </label>
        <label className="field">
          <span>When several rules match</span>
          <select value={settings.approval_rule_match} onChange={(e) => run(() => procurement.updateSettings({ approval_rule_match: e.target.value }))}>
            {MODES.map(([code, label]) => <option key={code} value={code}>{label}</option>)}
          </select>
        </label>
        <p className="subtle">Amounts include the lower limit and exclude the upper one, in {settings.default_currency}. A rule with no conditions applies to everything.</p>
        <table>
          <thead><tr><th>Priority</th><th>Rule</th><th>Applies to</th><th>Approvers, in order</th><th></th></tr></thead>
          <tbody>
            {rules.map((r) => (
              <tr key={r.id}>
                <td>{r.priority}</td><td>{r.name}{r.active ? "" : " (off)"}</td><td>{describe(r)}</td><td>{r.stages.map((s) => s.role).join(" → ")}</td>
                <td><button className="btn ghost" disabled={busy} onClick={() => run(() => procurement.deleteApprovalRule(r.id))}>Delete {r.name}</button></td>
              </tr>
            ))}
            {!rules.length ? <tr><td colSpan="5">No rule yet: requisitions cannot be submitted until there is one.</td></tr> : null}
          </tbody>
        </table>
        <div className="grid">
          <label className="field"><span>Rule name</span><input value={rule.name} onChange={(e) => setRule({ ...rule, name: e.target.value })} /></label>
          <label className="field"><span>Priority</span><input type="number" value={rule.priority} onChange={(e) => setRule({ ...rule, priority: e.target.value })} /></label>
          <label className="field"><span>Amount from</span><input type="number" value={rule.from} onChange={(e) => setRule({ ...rule, from: e.target.value })} /></label>
          <label className="field"><span>Amount up to</span><input type="number" value={rule.to} onChange={(e) => setRule({ ...rule, to: e.target.value })} /></label>
          <label className="field">
            <span>Vendor status</span>
            <select value={rule.vendor_status} onChange={(e) => setRule({ ...rule, vendor_status: e.target.value })}>
              <option value="">Any</option><option value="CANDIDATE">Candidate</option><option value="QUALIFIED">Qualified</option><option value="SUSPENDED">Suspended</option>
            </select>
          </label>
          <label className="field"><span>Approver roles (role codes, in order, comma separated)</span><input value={rule.stages} onChange={(e) => setRule({ ...rule, stages: e.target.value })} /></label>
        </div>
        <button className="btn" disabled={busy || !rule.name || !rule.stages} onClick={() => run(async () => {
          await procurement.saveApprovalRule({ record_kind: ruleKind, name: rule.name, priority: Number(rule.priority), amount_from_minor: minor(rule.from), amount_to_minor: minor(rule.to), vendor_status: rule.vendor_status, stages: stagesOf(rule.stages) });
          setRule(EMPTY_RULE);
        })}>Add rule</button>

        <h4>Try a {ruleKind === "purchase_order" ? "purchase order" : "requisition"}</h4>
        <div className="grid">
          <label className="field"><span>{ruleKind === "purchase_order" ? "Purchase order" : "Requisition"} value to try</span><input type="number" value={probe.amount} onChange={(e) => setProbe({ ...probe, amount: e.target.value })} /></label>
        </div>
        <button className="btn ghost" disabled={busy || probe.amount === ""} onClick={() => run(async () => setProbe({ ...probe, result: await procurement.testApprovalRules({ record_kind: ruleKind, amount_minor: minor(probe.amount) }) }))}>Show who would approve</button>
        {probe.result ? (
          <p aria-label="Matrix result">
            {probe.result.stages.length ? `Approvers: ${probe.result.stages.map((s) => s.role).join(" → ")} (rules used: ${probe.result.used.map((u) => u.name).join(", ")})` : "No rule matches: the requisition could not be submitted."}
          </p>
        ) : null}
      </div>

      <div className="panel">
        <h3>Order amendments</h3>
        <label className="field">
          <span>An amendment changing the total by more than this percent needs approval</span>
          <input type="number" defaultValue={settings.order_revision_threshold_percent} onBlur={(e) => Number(e.target.value) !== settings.order_revision_threshold_percent && run(() => procurement.updateSettings({ order_revision_threshold_percent: Number(e.target.value) }))} />
        </label>
      </div>

      <div className="panel">
        <h3>Cost centres</h3>
        <ul>{centres.map((c) => <li key={c.id}><span className="mono">{c.code}</span> {c.name}{c.budget_minor != null ? `, budget ${major(c.budget_minor)}, approved this year ${(c.committed_minor || 0) / 100}` : ""}{c.active ? "" : " (not in use)"}</li>)}</ul>
        <div className="grid">
          <label className="field"><span>Cost centre code</span><input value={centre.code} onChange={(e) => setCentre({ ...centre, code: e.target.value })} /></label>
          <label className="field"><span>Cost centre name</span><input value={centre.name} onChange={(e) => setCentre({ ...centre, name: e.target.value })} /></label>
          <label className="field"><span>Yearly budget (warning only)</span><input type="number" value={centre.budget} onChange={(e) => setCentre({ ...centre, budget: e.target.value })} /></label>
        </div>
        <button className="btn" disabled={busy || !centre.code} onClick={() => run(async () => { await procurement.saveCostCentre({ code: centre.code, name: centre.name, budget_minor: minor(centre.budget) }); setCentre({ code: "", name: "", budget: "" }); })}>Add cost centre</button>
      </div>

      <div className="panel">
        <h3>Exchange rates</h3>
        <p className="subtle">Entered here or imported; there is no live rate service. The newest rate on or before the day applies. Prices in {settings.default_currency} need none.</p>
        <ul>{rates.map((r) => <li key={r.id}>1 {r.from_currency} = {r.rate} {r.to_currency} from {r.effective_on}</li>)}</ul>
        <div className="grid">
          <label className="field"><span>From currency</span><input value={rate.from_currency} onChange={(e) => setRate({ ...rate, from_currency: e.target.value })} /></label>
          <label className="field"><span>To currency</span><input value={rate.to_currency} onChange={(e) => setRate({ ...rate, to_currency: e.target.value })} /></label>
          <label className="field"><span>Rate</span><input type="number" step="any" value={rate.rate} onChange={(e) => setRate({ ...rate, rate: e.target.value })} /></label>
          <label className="field"><span>Effective from</span><input type="date" value={rate.effective_on} onChange={(e) => setRate({ ...rate, effective_on: e.target.value })} /></label>
        </div>
        <button className="btn" disabled={busy || !rate.from_currency || !rate.to_currency || !rate.rate} onClick={() => run(async () => {
          await procurement.saveExchangeRate({ from_currency: rate.from_currency, to_currency: rate.to_currency, rate: Number(rate.rate), ...(rate.effective_on ? { effective_on: rate.effective_on } : {}) });
          setRate({ from_currency: "", to_currency: "", rate: "", effective_on: "" });
        })}>Add rate</button>
      </div>

      <ChangeWorkflowDesigner kinds={WORKFLOW_KINDS} client={workflowClient} title="Requisition workflow" intro="Define the statuses and steps of a requisition in your own words. Approving, rejecting and returning always go through the approval stages of the matrix; the workflow decides what each status is called and what happens around them." />
    </section>
  );
}
