import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ProjectPicker } from "../projects/ProjectPicker.tsx";
import { useSearchParams } from "react-router-dom";
import { pdm } from "../api.js";
import DataTable from "../components/DataTable.jsx";
import ErrorNotice from "../components/ErrorNotice.jsx";
import usePropertyColumns from "../components/usePropertyColumns.jsx";
import PdmItemRecord from "../pdm/PdmItemRecord.jsx";
import { ITEM_TYPES, VIEWS, toneOf, when, words } from "../pdm/pdmModel.js";
import { Badge, Banner, Button, Drawer, Field, Input, Page, SavedViews, Section, Select, Textarea, useNotice } from "../ui/index.ts";

// Product data: the items (parts, products, assemblies, documents) and their revisions, the baselines that freeze a set of them,
// the revision and configuration rules, validation, and the module's settings. The address says what shows:
//   ?view=baselines     a view          ?item=ITEM-REF   one item          ?new=item   the side panel for a new item

const EMPTY_ITEM = { item_number: "", name: "", item_type: "PART", description: "" };

export default function PdmPage() {
  const [params, setParams] = useSearchParams();
  const { notice, show, clear } = useNotice();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [busy, setBusy] = useState(false);

  const [meta, setMeta] = useState(null);
  const [health, setHealth] = useState(null);
  const [metrics, setMetrics] = useState(null);
  const [configuration, setConfiguration] = useState({});
  const [items, setItems] = useState([]);
  const itemColumns = usePropertyColumns("pdm_item", items);
  const [revisionRules, setRevisionRules] = useState([]);
  const [configurationRules, setConfigurationRules] = useState([]);
  const [baselines, setBaselines] = useState([]);
  const [validationRules, setValidationRules] = useState([]);
  const [validationResults, setValidationResults] = useState([]);
  const [validationDetail, setValidationDetail] = useState(null);
  const [history, setHistory] = useState(null);

  const view = VIEWS.some((v) => v.key === params.get("view")) ? params.get("view") : "items";
  const itemRef = params.get("item");
  const creating = params.get("new");

  const refresh = useCallback(async () => {
    setLoadError(null);
    setLoading(true);
    try {
      const [met, h, m, cfg, it, rr, cr, bl, vr] = await Promise.all([
        pdm.meta(),
        pdm.health(),
        pdm.metrics(),
        pdm.configuration(),
        pdm.items("?page_size=100"),
        pdm.revisionRules("?page_size=100"),
        pdm.configurationRules("?page_size=100"),
        pdm.baselines("?page_size=100"),
        pdm.validationRules("?page_size=100"),
      ]);
      setMeta(met);
      setHealth(h);
      setMetrics(m);
      setConfiguration(cfg || {});
      setItems(it.items || []);
      setRevisionRules(rr.items || []);
      setConfigurationRules(cr.items || []);
      setBaselines(bl.items || []);
      setValidationRules(vr.items || []);
      const results = await pdm.validationResults("?page_size=50");
      setValidationResults(results.items || []);
    } catch (err) {
      setLoadError(err);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { refresh(); }, [refresh]);

  async function run(action, message) {
    setBusy(true);
    setError("");
    clear();
    try {
      const result = await action();
      if (message) show(message);
      return result || true;
    } catch (err) {
      setError(err.message);
      return null;
    } finally {
      setBusy(false);
    }
  }

  const go = (next = {}, nextView = view) => {
    const p = new URLSearchParams();
    if (nextView !== "items") p.set("view", nextView);
    Object.entries(next).forEach(([k, v]) => (v ? p.set(k, v) : p.delete(k)));
    setParams(p);
  };

  const item = itemRef ? items.find((i) => i.item_ref === itemRef || i.item_number === itemRef) : null;
  const [fetched, setFetched] = useState(null);
  useEffect(() => {
    if (!itemRef || loading || item) return;
    Promise.resolve().then(() => pdm.item(itemRef)).then((i) => setFetched({ ref: itemRef, item: i })).catch((err) => setFetched({ ref: itemRef, error: err }));
  }, [itemRef, loading, item]);
  const shownItem = item || (fetched?.ref === itemRef ? fetched.item : null);

  async function createItem(form) {
    const result = await run(() => pdm.createItem({ ...form, item_type: form.item_type.toUpperCase() }), `Item ${form.item_number} created.`);
    if (!result) return false;
    await refresh();
    go({ item: result.item_ref || form.item_number }, "items");
    return true;
  }

  let body;
  if (itemRef) {
    body = shownItem ? (
      <PdmItemRecord key={itemRef} item={shownItem} onBack={() => go({}, "items")} onChanged={refresh} notify={show} onPropertiesSaved={itemColumns.reload} />
    ) : fetched?.ref === itemRef && fetched.error ? (
      <ErrorNotice error={fetched.error} ctx={{ method: "GET" }} onRetry={() => { setFetched(null); refresh(); }} />
    ) : loadError ? <ErrorNotice error={loadError} ctx={{ method: "GET" }} onRetry={refresh} /> : <p className="text-muted">Loading the item…</p>;
  } else {
    body = (
      <>
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="m-0 text-2xl font-semibold">Product data</h1>
            <p className="m-0 mt-1 text-sm text-muted">Parts, products, assemblies and documents with their revisions, structure and where they are used.</p>
          </div>
          {view === "items" ? <Button onClick={() => go({ new: "item" })}>New item</Button> : null}
          {view === "baselines" ? <Button onClick={() => go({ new: "baseline" })}>New baseline</Button> : null}
        </div>
        {metrics?.totals && view === "items" ? (
          <ul aria-label="Totals" className="m-0 flex list-none flex-wrap gap-3 p-0">
            {[["Items", metrics.totals.items], ["Revisions", metrics.totals.revisions], ["Baselines", metrics.totals.baselines], ["Datasets", metrics.totals.datasets], ["CAD links", metrics.totals.cad_associations]].map(([label, n]) => (
              <li key={label} className="flex min-w-28 flex-1 flex-col rounded-ui border border-solid border-border bg-surface px-4 py-2.5">
                <strong className="text-xl font-semibold tabular-nums">{n ?? "—"}</strong>
                <span className="text-xs text-muted">{label}</span>
              </li>
            ))}
          </ul>
        ) : null}
        <SavedViews label="Product data views" views={VIEWS} value={view} onChange={(v) => go({}, v)} />
        {view === "items" ? <ItemList items={items} loading={loading} error={loadError} onRetry={refresh} onOpen={(i) => go({ item: i.item_ref || i.item_number })} onNew={() => go({ new: "item" })} columns={itemColumns} /> : null}
        {view === "baselines" ? <Baselines rows={baselines} loading={loading} error={loadError} onRetry={refresh} busy={busy} run={run} refresh={refresh} /> : null}
        {view === "rules" ? <Rules revisionRules={revisionRules} configurationRules={configurationRules} items={items} busy={busy} run={run} refresh={refresh} /> : null}
        {view === "validation" ? <Validation rules={validationRules} results={validationResults} detail={validationDetail} setDetail={setValidationDetail} busy={busy} run={run} refresh={refresh} /> : null}
        {view === "settings" ? <Settings health={health} configuration={configuration} history={history} setHistory={setHistory} busy={busy} run={run} refresh={refresh} /> : null}
      </>
    );
  }

  return (
    <Page>
      {notice ? <Banner tone="good" onClose={clear}>{notice}</Banner> : null}
      {error ? <Banner tone="alert" onClose={() => setError("")}>{error}</Banner> : null}
      {body}
      <Drawer open={creating === "item" || creating === "baseline"} onClose={() => go({})} title={creating === "baseline" ? "New baseline" : "New item"}>
        {creating === "item" ? <ItemForm types={meta?.capabilities?.item_types || ITEM_TYPES} busy={busy} onCancel={() => go({})} onCreate={createItem} /> : null}
        {creating === "baseline" ? <BaselineForm busy={busy} onCancel={() => go({})} onCreate={async (f) => { const r = await run(() => pdm.createBaseline({ ...f, name: f.name || f.baseline_number }), `Baseline ${f.baseline_number} created.`); if (r) { await refresh(); go({}); } }} /> : null}
      </Drawer>
    </Page>
  );
}

function ItemList({ items, loading, error, onRetry, onOpen, onNew, columns }) {
  const [text, setText] = useState("");
  const [type, setType] = useState("");
  const rows = useMemo(() => {
    const q = text.trim().toLowerCase();
    return items.filter((i) => (!type || i.item_type === type) && (!q || `${i.item_number} ${i.name} ${i.description || ""}`.toLowerCase().includes(q)));
  }, [items, text, type]);
  const types = [...new Set(items.map((i) => i.item_type))].sort();
  return (
    <DataTable
      label="Items"
      noun="items"
      columns={[
        {
          key: "name", header: "Item", sortable: true,
          render: (i) => (
            <button type="button" aria-label={`Open ${i.item_number}`} onClick={() => onOpen(i)} className="flex cursor-pointer flex-col items-start border-0 bg-transparent p-0 text-left">
              <span className="font-semibold text-accent hover:underline">{i.name || i.item_number}</span>
              <span className="text-xs text-muted">{i.item_number}</span>
            </button>
          ),
        },
        { key: "item_type", header: "Type", sortable: true, render: (i) => words(i.item_type) },
        { key: "status", header: "Status", render: (i) => <Badge tone={toneOf(i.status)} size="small">{words(i.status)}</Badge> },
        ...(columns?.columns || []),
      ]}
      rows={rows}
      loading={loading}
      error={error}
      onRetry={onRetry}
      isFiltered={Boolean(text.trim() || type)}
      emptyMessage="No items yet"
      emptyFilteredMessage="No items match."
      emptyAction={!text && !type ? <Button size="small" onClick={onNew}>New item</Button> : null}
      toolbar={
        <div className="flex w-full flex-wrap items-center gap-2 pb-3">
          <Input type="search" aria-label="Search items" placeholder="Search number, name or description" value={text} onChange={(e) => setText(e.target.value)} className="h-10 max-w-sm flex-[1_1_240px] text-sm" />
          <Select aria-label="Type" value={type} onChange={(e) => setType(e.target.value)} className="h-10 w-auto text-sm">
            <option value="">All types</option>
            {types.map((t) => <option key={t} value={t}>{words(t)}</option>)}
          </Select>
          {columns?.chooser}
        </div>
      }
    />
  );
}

function ItemForm({ types, busy, onCancel, onCreate }) {
  const [form, setForm] = useState(EMPTY_ITEM);
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  return (
    <form aria-label="New item" className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); const { project_id, ...rest } = form; onCreate({ ...rest, item_number: form.item_number.trim(), name: form.name.trim(), ...(project_id != null ? { project_id } : {}) }); }}>
      <Field label="Item number"><Input value={form.item_number} onChange={set("item_number")} autoFocus placeholder="PUMP-HSG-100" /></Field>
      <Field label="Name"><Input value={form.name} onChange={set("name")} /></Field>
      <Field label="Type"><Select value={form.item_type} onChange={set("item_type")}>{types.map((t) => <option key={t} value={t}>{words(t)}</option>)}</Select></Field>
      <Field label="Description"><Textarea value={form.description} onChange={set("description")} rows={3} /></Field>
      <ProjectPicker value={form.project_id ?? null} initialNumber={typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("project")} onChange={(id) => setForm((f) => ({ ...f, project_id: id }))} />
      <p className="m-0 -mt-2 text-xs text-muted">A product designed for a contract belongs to its project; a standard part has none.</p>
      <div className="flex gap-2">
        <Button type="submit" disabled={busy || !form.item_number.trim()}>Create item</Button>
        <Button type="button" variant="secondary" onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}

function BaselineForm({ busy, onCancel, onCreate }) {
  const [form, setForm] = useState({ baseline_number: "", name: "", item: "" });
  return (
    <form aria-label="New baseline" className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); onCreate({ baseline_number: form.baseline_number.trim(), name: form.name.trim(), ...(form.item.trim() ? { item: form.item.trim() } : {}) }); }}>
      <p className="m-0 text-sm text-muted">A baseline freezes a set of revisions, for a build, a delivery or an audit.</p>
      <Field label="Baseline number"><Input value={form.baseline_number} onChange={(e) => setForm({ ...form, baseline_number: e.target.value })} autoFocus /></Field>
      <Field label="Name"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
      <Field label="Item" hint="The product and its parts are frozen as they are now. Leave empty to add revisions yourself."><Input value={form.item} onChange={(e) => setForm({ ...form, item: e.target.value })} placeholder="PX-200" /></Field>
      <div className="flex gap-2">
        <Button type="submit" disabled={busy || !form.baseline_number.trim()}>Create baseline</Button>
        <Button type="button" variant="secondary" onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}

function Baselines({ rows, loading, error, onRetry, busy, run, refresh }) {
  const act = async (b, fn, verb) => { if (await run(() => fn(b.baseline_ref || b.baseline_number), `Baseline ${b.baseline_number} ${verb}.`)) await refresh(); };
  return (
    <DataTable
      label="Baselines"
      noun="baselines"
      columns={[
        { key: "baseline_number", header: "Baseline", sortable: true, render: (b) => <span><span className="font-semibold">{b.name || b.baseline_number}</span><span className="block text-xs text-muted">{b.baseline_number}</span></span> },
        { key: "status", header: "Status", render: (b) => <Badge tone={toneOf(b.status)} size="small">{words(b.status)}</Badge> },
        { key: "baseline_date", header: "Date", sortable: true, render: (b) => b.baseline_date || <span className="text-muted">Not set</span> },
      ]}
      rows={rows}
      loading={loading}
      error={error}
      onRetry={onRetry}
      emptyMessage="No baselines yet."
      rowLabel={(b) => b.baseline_number}
      rowActions={(b) => [
        { id: "release", label: "Release", hidden: b.status !== "DRAFT", disabled: busy, onSelect: () => act(b, pdm.releaseBaseline, "released") },
        { id: "freeze", label: "Freeze", hidden: b.status !== "RELEASED", disabled: busy, onSelect: () => act(b, pdm.freezeBaseline, "frozen") },
        { id: "retire", label: "Retire", hidden: b.status === "RETIRED", disabled: busy, danger: true, onSelect: () => act(b, pdm.retireBaseline, "retired") },
      ]}
    />
  );
}

function Rules({ revisionRules, configurationRules, items, busy, run, refresh }) {
  const [context, setContext] = useState('{"variant_code":"STANDARD"}');
  const [itemId, setItemId] = useState("");
  const [result, setResult] = useState(null);
  const parsed = () => { try { return JSON.parse(context || "{}"); } catch { return {}; } };
  const ruleTable = (label, rows, activate) => (
    <div className="overflow-x-auto">
      <table aria-label={label}>
        <thead><tr><th>Rule</th><th>Kind</th><th>Status</th><th /></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td><span className="font-semibold">{r.code}</span>{r.is_default ? <Badge tone="info" size="small" className="ml-2">Default</Badge> : null}{r.version_number ? <span className="block text-xs text-muted">version {r.version_number}</span> : null}</td>
              <td>{words(r.rule_type)}</td>
              <td><Badge tone={toneOf(r.status)} size="small">{words(r.status)}</Badge></td>
              <td className="text-right">{r.status !== "ACTIVE" ? <Button size="small" variant="secondary" disabled={busy} onClick={async () => { if (await run(() => activate(r.rule_ref), `Rule ${r.code} is now active.`)) await refresh(); }}>Activate</Button> : null}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
  return (
    <div className="flex flex-col gap-4">
      <Section title="Revision rules">
        <p className="m-0 text-sm text-muted">Which revision of a part a structure uses: the latest released, a date, a variant.</p>
        {revisionRules.length ? ruleTable("Revision rules", revisionRules, pdm.activateRevisionRule) : <p className="m-0 text-sm text-muted">No revision rules.</p>}
      </Section>
      <Section title="Configuration rules">
        {configurationRules.length ? ruleTable("Configuration rules", configurationRules, pdm.activateConfigurationRule) : <p className="m-0 text-sm text-muted">No configuration rules.</p>}
      </Section>
      <Section title="Try the rules">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Item"><Select value={itemId} onChange={(e) => setItemId(e.target.value)}><option value="">Choose an item…</option>{items.map((i) => <option key={i.id} value={i.id}>{i.item_number} {i.name}</option>)}</Select></Field>
          <Field label="Context" hint="As JSON, for example the variant."><Input value={context} onChange={(e) => setContext(e.target.value)} /></Field>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="small" variant="secondary" disabled={busy || !itemId} onClick={async () => { const r = await run(() => pdm.resolveRevisionRule({ item_id: Number(itemId), rule_code: "DEMO-LATEST-RELEASED", context: parsed() })); if (r && r !== true) setResult(r); }}>Which revision?</Button>
          <Button size="small" variant="secondary" disabled={busy} onClick={async () => { const r = await run(() => pdm.evaluateConfigurationRules({ context: parsed() })); if (r && r !== true) setResult(r); }}>Which configuration rules match?</Button>
        </div>
        {result?.revision !== undefined ? <p className="m-0 text-sm">Revision <strong>{result.revision?.revision_number || "none"}</strong>, by rule {result.rule?.code}.</p> : null}
        {result?.matched ? <p className="m-0 text-sm">{result.matched.length} rule{result.matched.length === 1 ? "" : "s"} matched.</p> : null}
      </Section>
    </div>
  );
}

function Validation({ rules, results, detail, setDetail, busy, run, refresh }) {
  return (
    <div className="flex flex-col gap-4">
      <Section title="Validation rules" actions={<Button size="small" disabled={busy} onClick={async () => { const r = await run(() => pdm.runValidation({ scope: "TENANT" }), "Every item checked."); if (r && r !== true) { setDetail(r); await refresh(); } }}>Check everything</Button>}>
        {rules.length ? <div className="flex flex-wrap gap-2">{rules.map((r) => <Badge key={r.id} tone={toneOf(r.severity)} size="small">{r.code} · {words(r.severity)}</Badge>)}</div> : <p className="m-0 text-sm text-muted">No validation rules.</p>}
      </Section>
      <DataTable
        label="Validation runs"
        noun="validation runs"
        columns={[
          { key: "created_at", header: "When", render: (r) => when(r.created_at) },
          { key: "scope", header: "Scope", render: (r) => words(r.scope) },
          { key: "status", header: "Result", render: (r) => <Badge tone={toneOf(r.status)} size="small">{words(r.status)}</Badge> },
          { key: "error_count", header: "Errors", align: "right" },
          { key: "warning_count", header: "Warnings", align: "right" },
        ]}
        rows={results}
        emptyMessage="Nothing has been checked yet."
        rowLabel={(r) => `run ${r.id}`}
        rowActions={(r) => [{ id: "inspect", label: "Show issues", onSelect: async () => { const d = await run(() => pdm.validationResult(r.id)); if (d && d !== true) setDetail(d); } }]}
      />
      {detail?.issues ? (
        <Section title={detail.issues.length ? `${detail.issues.length} issue${detail.issues.length === 1 ? "" : "s"}` : "No issues"}>
          {detail.issues.length ? (
            <ul className="m-0 flex list-none flex-col gap-2 p-0 text-sm">
              {detail.issues.map((i) => <li key={i.id}><Badge tone={toneOf(i.severity)} size="small">{words(i.severity)}</Badge> {i.message} <span className="text-muted">{i.rule_code}{i.field ? `, ${i.field}` : ""}</span></li>)}
            </ul>
          ) : <p className="m-0 text-sm text-muted">Every rule passed.</p>}
        </Section>
      ) : null}
    </div>
  );
}

function Settings({ health, configuration, history, setHistory, busy, run, refresh }) {
  const checks = health?.checks || [];
  const failing = checks.filter((c) => c.status !== "ok");
  return (
    <div className="flex flex-col gap-4">
      <Section title="Settings">
        {Object.keys(configuration).length ? (
          <div className="overflow-x-auto">
            <table aria-label="Product data settings">
              <thead><tr><th>Setting</th><th>Value</th></tr></thead>
              <tbody>
                {Object.entries(configuration).map(([key, value]) => (
                  <tr key={key}>
                    <td>{words(key)}<span className="block text-xs text-muted">{key}</span></td>
                    <td><Input aria-label={key} className="h-9 text-sm" defaultValue={typeof value === "object" ? JSON.stringify(value) : String(value)} onBlur={async (e) => { let v = e.target.value; try { v = JSON.parse(v); } catch { /* text */ } if (await run(() => pdm.setConfiguration(key, v), `Setting “${key}” saved.`)) await refresh(); }} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="m-0 mt-2 text-xs text-muted">A setting is saved when you leave its box.</p>
          </div>
        ) : <p className="m-0 text-sm text-muted">No settings.</p>}
      </Section>
      <Section title="Health">
        {checks.length ? (
          failing.length ? <Banner tone="alert">{failing.length} check{failing.length === 1 ? "" : "s"} failing: {failing.map((c) => c.name).join(", ")}</Banner> : <p className="m-0 text-sm"><Badge tone="good" size="small">All {checks.length} checks pass</Badge></p>
        ) : <p className="m-0 text-sm text-muted">No health information.</p>}
        {checks.length ? (
          <details className="text-sm">
            <summary className="cursor-pointer text-muted">Show each check</summary>
            <ul className="m-0 mt-2 grid list-none gap-1 p-0 sm:grid-cols-2">{checks.map((c) => <li key={c.name}><Badge tone={toneOf(c.status)} size="small">{c.status}</Badge> {c.name}</li>)}</ul>
          </details>
        ) : null}
      </Section>
      <Section title="Change history" actions={<Button size="small" variant="secondary" disabled={busy} onClick={async () => { const r = await run(() => pdm.history("?page_size=100")); if (r && r !== true) setHistory(r.items || []); }}>{history ? "Reload" : "Show history"}</Button>}>
        {history ? (
          history.length ? (
            <ol aria-label="History" className="m-0 flex list-none flex-col gap-2 p-0 text-sm">
              {history.map((h) => <li key={h.id} className="flex gap-3"><span className="w-32 shrink-0 tabular-nums text-muted">{when(h.created_at)}</span><span><span className="font-semibold">{h.entity_ref}</span> {words(h.action).toLowerCase()}{h.status ? <span className="text-muted"> → {words(h.status)}</span> : null}</span></li>)}
            </ol>
          ) : <p className="m-0 text-sm text-muted">Nothing recorded.</p>
        ) : <p className="m-0 text-sm text-muted">Every change to items, revisions and baselines.</p>}
      </Section>
      <Section title="Example data" actions={<Button size="small" variant="secondary" disabled={busy} onClick={async () => { if (await run(() => pdm.seed(), "Example product added.")) await refresh(); }}>Add example product</Button>}>
        <p className="m-0 text-sm text-muted">Adds a demonstration pump with its parts, revisions and rules.</p>
      </Section>
    </div>
  );
}
