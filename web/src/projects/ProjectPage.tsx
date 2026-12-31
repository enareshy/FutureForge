// One project (customer contract): its status, customer and value; what it cost so far and is planned to cost; its margin; and, in tabs, the graph
// of everything linked to it, cost and margin by kind, progress, its records (with Add for each kind), its other direct costs, its alerts and team.
import * as React from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { projects as projectsApi } from "../api.js";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import { Badge, Button, Card, Page, RecordHeader, Tabs, TabsContent, TabsList, TabsTrigger, WORDS } from "../ui/index.ts";
import { ProjectGraph } from "./ProjectGraph.tsx";
import { STATUS_LABEL, statusTone } from "./ProjectList.tsx";
import { marginTone, money } from "./model.ts";

const OPEN = ["ENQUIRY", "QUOTED", "WON", "IN_PRODUCTION", "DELIVERED"];
const KIND_LABEL: Record<string, string> = { SUBCONTRACT: "Subcontracting", FREIGHT: "Freight", TRAVEL: "Travel", COMMISSIONING: "Commissioning", OTHER: "Other" };
const TYPE_LABEL: Record<string, string> = { requirement: "Requirements", sales_quote: "Quotes", ap_demand: "Customer orders", pdm_item: "Products", mes_work_order: "Work orders", proc_order: "Purchase orders", proc_invoice: "Supplier invoices", project_expense: "Expenses", mes_dispatch_list: "Dispatch lists", quality_issue: "Quality issues", bom_header: "Bills of materials", mes_process_plan: "Process plans" };

function useLoad<T>(fn: () => Promise<T>, key: unknown[]) {
  const [state, setState] = React.useState<{ data: T | null; error: string }>({ data: null, error: "" });
  const [nonce, setNonce] = React.useState(0);
  React.useEffect(() => {
    let live = true;
    fn().then((data) => live && setState({ data, error: "" })).catch((e: any) => live && setState({ data: null, error: e?.message ?? WORDS.couldNotLoad }));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...key, nonce]);
  return { ...state, reload: () => setNonce((n) => n + 1) };
}

function Tile({ label, value, tone }: { label: string; value: React.ReactNode; tone?: string }) {
  return (
    <Card className="flex min-w-40 flex-col gap-1">
      <span className="text-xs text-muted">{label}</span>
      <span className="text-lg font-bold" data-tone={tone}>{value}</span>
    </Card>
  );
}

function Move({ project, onDone }: { project: any; onDone: () => void }) {
  const [to, setTo] = React.useState<"close" | "lost" | "cancel" | null>(null);
  const [reason, setReason] = React.useState("");
  const [error, setError] = React.useState("");
  if (!OPEN.includes(project.status)) return null;
  if (!to) {
    return (
      <>
        <Button variant="secondary" onClick={() => setTo("close")}>Close project</Button>
        <Button variant="ghost" onClick={() => setTo("lost")}>Mark lost</Button>
        <Button variant="ghost" onClick={() => setTo("cancel")}>Cancel project</Button>
      </>
    );
  }
  const verb = { close: "Close it", lost: "Mark it lost", cancel: "Cancel it" }[to];
  return (
    <form className="flex flex-wrap items-end gap-2" onSubmit={async (e) => {
      e.preventDefault();
      if (to !== "close" && !reason.trim()) return setError("Say why.");
      try { await projectsApi.move(project.number, to, reason.trim()); setTo(null); onDone(); } catch (err: any) { setError(err?.message ?? "Not changed."); }
    }}>
      <label className="field"><span>Reason</span><input value={reason} onChange={(e) => setReason(e.target.value)} /></label>
      <Button type="submit">{verb}</Button>
      <Button type="button" variant="ghost" onClick={() => setTo(null)}>Keep it open</Button>
      {error ? <span role="alert" className="text-sm text-danger">{error}</span> : null}
    </form>
  );
}

function CostTable({ cost, onCsv }: { cost: any; onCsv: () => void }) {
  const c = cost.currency;
  const row = (label: string, k: string) => (
    <tr key={k}><td>{label}</td><td>{money(cost[k].planned, c)}</td><td>{money(cost[k].actual, c)}</td></tr>
  );
  const lines = ["material", "labour", "other"].flatMap((k) => cost[k].lines.map((l: any, i: number) => ({ ...l, kind: k, key: `${k}${i}` })));
  return (
    <>
      <table aria-label="Cost and margin">
        <thead><tr><th>Kind</th><th>Planned</th><th>Actual</th></tr></thead>
        <tbody>
          <tr><td>Contract value</td><td>{money(cost.contract.open + cost.contract.won, c)}</td><td>{money(cost.contract.won, c)}</td></tr>
          {row("Material", "material")}
          {row("Labour", "labour")}
          {row("Other direct costs", "other")}
          {row("Total cost", "total")}
          <tr><td>Margin</td><td>{money(cost.margin.planned, c)} ({cost.margin.planned_percent ?? "–"}%)</td><td>{money(cost.margin.actual, c)} ({cost.margin.actual_percent ?? "–"}%)</td></tr>
        </tbody>
      </table>
      <p className="m-0"><Button variant="ghost" onClick={onCsv}>Download CSV</Button></p>
      {lines.length ? (
        <table aria-label="Cost lines">
          <thead><tr><th>Kind</th><th>From</th><th>What</th><th>Quantity</th><th>Amount</th><th>Priced at</th></tr></thead>
          <tbody>{lines.map((l: any) => <tr key={l.key}><td>{l.kind}</td><td>{l.source_ref}</td><td>{l.label}</td><td>{l.quantity}</td><td>{money(l.amount, c)}</td><td>{l.basis.replace(/_/g, " ")}</td></tr>)}</tbody>
        </table>
      ) : null}
    </>
  );
}

function Expenses({ number, currency, onChanged }: { number: string; currency: string; onChanged: () => void }) {
  const list = useLoad(() => projectsApi.expenses(number), [number]);
  const blank = { spent_on: new Date().toISOString().slice(0, 10), kind: "OTHER", description: "", amount: "", supplier: "", planned: false };
  const [form, setForm] = React.useState<any>(blank);
  const [error, setError] = React.useState("");
  async function add(e: React.FormEvent) {
    e.preventDefault();
    const amount = Number(form.amount);
    if (!form.description.trim() || !Number.isFinite(amount) || amount < 0) return setError("Give a description and an amount.");
    setError("");
    try {
      await projectsApi.addExpense(number, { ...form, description: form.description.trim(), amount });
      setForm(blank);
      list.reload();
      onChanged();
    } catch (err: any) { setError(err?.message ?? "Not recorded."); }
  }
  return (
    <>
      <form aria-label="New expense" className="flex flex-wrap items-end gap-2" onSubmit={add}>
        <label className="field"><span>Date</span><input type="date" value={form.spent_on} onChange={(e) => setForm({ ...form, spent_on: e.target.value })} /></label>
        <label className="field"><span>Kind</span><select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>{Object.entries(KIND_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
        <label className="field"><span>Description</span><input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
        <label className="field"><span>Amount</span><input inputMode="decimal" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} /></label>
        <label className="field"><span>Supplier</span><input value={form.supplier} onChange={(e) => setForm({ ...form, supplier: e.target.value })} /></label>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.planned} onChange={(e) => setForm({ ...form, planned: e.target.checked })} /> Planned, not spent yet</label>
        <Button type="submit">Add expense</Button>
        {error ? <span role="alert" className="text-sm text-danger">{error}</span> : null}
      </form>
      {(list.data as any)?.items?.length ? (
        <table aria-label="Expenses">
          <thead><tr><th>Date</th><th>Kind</th><th>Description</th><th>Supplier</th><th>Amount</th></tr></thead>
          <tbody>{(list.data as any).items.map((x: any) => <tr key={x.id}><td>{x.spent_on}</td><td>{KIND_LABEL[x.kind] ?? x.kind}{x.planned ? " (planned)" : ""}</td><td>{x.description}</td><td>{x.supplier}</td><td>{money(x.amount, currency)}</td></tr>)}</tbody>
        </table>
      ) : <p className="text-muted">No other direct costs recorded.</p>}
    </>
  );
}

function TeamView({ p }: { p: any }) {
  return (
    <>
      <p className="m-0">{`Manager: ${p.manager?.name ?? "none"}`}</p>
      <p className="m-0">{`Team: ${p.members.map((m: any) => m.name).join(", ") || "none"}`}</p>
      <p className="m-0 text-sm text-muted">The manager and team get the project's alerts.</p>
    </>
  );
}

/**
 * The project's manager and team, chosen from the customer's people. Shown to those who may change a team (the people list answers them); others,
 * and everyone on a closed project, see the team read-only.
 */
function Team({ p, onSaved }: { p: any; onSaved: () => void }) {
  const open = OPEN.includes(p.status);
  const people = useLoad(() => (open ? projectsApi.people() : Promise.resolve(null)), [p.number, open]);
  const { success } = useFeedback();
  const startManager = p.manager?.user_id == null ? "" : String(p.manager.user_id);
  const startTeam = React.useMemo(() => p.members.map((m: any) => Number(m.user_id)), [p]);
  const [manager, setManager] = React.useState(startManager);
  const [team, setTeam] = React.useState<number[]>(startTeam);
  const [find, setFind] = React.useState("");
  const [error, setError] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  React.useEffect(() => { setManager(startManager); setTeam(startTeam); }, [startManager, startTeam]);

  const active: any[] = (people.data as any)?.items ?? [];
  // the current manager and team stay in the choice even when no longer active, so they can be seen and taken off
  const known = new Set(active.map((x) => Number(x.user_id)));
  const gone = [p.manager, ...p.members].filter((m: any) => m && !known.has(Number(m.user_id))).map((m: any) => ({ user_id: Number(m.user_id), name: `${m.name} (inactive)`, username: "" }));
  const list: any[] = [...active, ...gone.filter((g, i) => gone.findIndex((x) => x.user_id === g.user_id) === i)];
  if (!open || people.error || !(people.data as any)) return <TeamView p={p} />;

  const sameTeam = team.length === startTeam.length && team.every((id) => startTeam.includes(id));
  const changed = manager !== startManager || !sameTeam;
  const term = find.trim().toLowerCase();
  const shown = list.filter((x) => team.includes(x.user_id) || !term || `${x.name} ${x.username}`.toLowerCase().includes(term));
  const toggle = (id: number) => setTeam((t) => (t.includes(id) ? t.filter((x) => x !== id) : [...t, id]));

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setSaving(true);
    try {
      if (manager !== startManager) await projectsApi.update(p.number, { manager_user_id: manager === "" ? null : Number(manager) });
      if (!sameTeam) await projectsApi.setMembers(p.number, [...team].sort((a, b) => a - b));
      success?.("Team saved");
      onSaved();
    } catch (err: any) {
      setError(err?.message ?? "The team was not saved.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form aria-label="Project team" className="flex flex-col gap-3" onSubmit={save}>
      <label className="field"><span>Project manager</span>
        <select value={manager} onChange={(e) => setManager(e.target.value)}>
          <option value="">No manager</option>
          {list.map((x) => <option key={x.user_id} value={String(x.user_id)}>{x.name}</option>)}
        </select>
      </label>
      <fieldset className="flex flex-col gap-1">
        <legend>Team</legend>
        <label className="field"><span>Find a person</span><input type="search" value={find} onChange={(e) => setFind(e.target.value)} /></label>
        <ul aria-label="People" className="m-0 flex max-h-72 list-none flex-col gap-1 overflow-auto p-0">
          {shown.map((x) => (
            <li key={x.user_id}>
              <label className="flex items-center gap-2"><input type="checkbox" checked={team.includes(x.user_id)} onChange={() => toggle(x.user_id)} />{x.name}</label>
            </li>
          ))}
          {!shown.length ? <li className="text-muted">No one matches.</li> : null}
        </ul>
      </fieldset>
      <p className="m-0 text-sm text-muted">The manager and team get the project's alerts.</p>
      <div className="flex items-center gap-2">
        <Button type="submit" disabled={!changed || saving}>Save team</Button>
        {error ? <span role="alert" className="text-sm text-danger">{error}</span> : null}
      </div>
    </form>
  );
}

export function ProjectPage() {
  const { ref = "" } = useParams();
  const navigate = useNavigate();
  const project = useLoad(() => projectsApi.get(ref), [ref]);
  const cost = useLoad(() => projectsApi.cost(ref), [ref]);
  const graph = useLoad(() => projectsApi.graph(ref), [ref]);
  const progress = useLoad(() => projectsApi.progress(ref), [ref]);
  const alerts = useLoad(() => projectsApi.alerts(ref), [ref]);
  const p: any = project.data;
  const c: any = cost.data;
  const pr: any = progress.data;

  async function csv() {
    try {
      const { blob, filename } = await projectsApi.costCsv(ref);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename || `${ref}-cost.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch { /* the table is on screen */ }
  }

  if (project.error) return <Page title="Project"><p role="alert" className="text-danger">{project.error}</p></Page>;
  if (!p) return <Page title="Project"><p className="text-muted">{WORDS.loading}</p></Page>;
  const records = ((graph.data as any)?.nodes ?? []).filter((n: any) => n.type !== "project");
  const byType = records.reduce((m: Record<string, any[]>, n: any) => ((m[n.type] ??= []).push(n), m), {});
  const add = [["Requirement", `/requirements?project=${p.number}`], ["Quote", `/quotes/new?project=${p.number}`], ["Customer order", `/planning/demand?project=${p.number}`], ["Product", `/pdm?project=${p.number}`], ["Work order", `/production?project=${p.number}`]];

  return (
    <Page>
      <RecordHeader
        title={`${p.number} · ${p.name}`}
        status={<Badge tone={statusTone(p.status) as any}>{STATUS_LABEL[p.status] ?? p.status}</Badge>}
        meta={<span>{p.customer}{p.contract_ref ? ` · contract ${p.contract_ref}` : ""}{p.due_date ? ` · due ${p.due_date}` : ""}{p.manager ? ` · manager ${p.manager.name}` : ""}</span>}
        actions={<Move project={p} onDone={() => { project.reload(); cost.reload(); }} />}
      />
      <div className="flex flex-wrap gap-3">
        <Tile label="Contract value" value={c ? money(c.contract.won, c.currency) : "–"} />
        <Tile label="Cost so far" value={c ? money(c.total.actual, c.currency) : "–"} />
        <Tile label="Cost planned" value={c ? money(c.total.planned, c.currency) : "–"} />
        <Tile label="Margin so far" value={c?.margin.actual_percent != null ? `${c.margin.actual_percent}%` : "–"} tone={marginTone(c?.margin.actual_percent)} />
        <Tile label="Work orders done" value={pr ? `${pr.work_orders.done} of ${pr.work_orders.total}` : "–"} />
        <Tile label="Late" value={pr ? pr.work_orders.late : "–"} tone={pr?.work_orders.late ? "alert" : undefined} />
      </div>
      <Tabs defaultValue="graph">
        <TabsList>
          {["Graph", "Cost and margin", "Progress", "Records", "Expenses", "Alerts", "Team"].map((t) => <TabsTrigger key={t} value={t.toLowerCase()}>{t}</TabsTrigger>)}
        </TabsList>
        <TabsContent value="graph">
          {graph.error ? <p role="alert" className="text-danger">{graph.error}</p> : graph.data ? <ProjectGraph graph={graph.data as any} currency={c?.currency ?? ""} onOpen={(href) => navigate(href)} /> : <p className="text-muted">{WORDS.loading}</p>}
        </TabsContent>
        <TabsContent value="cost and margin">{c ? <CostTable cost={c} onCsv={csv} /> : <p className="text-muted">{cost.error || WORDS.loading}</p>}</TabsContent>
        <TabsContent value="progress">
          {pr ? (
            <>
              <p className="m-0">{`Work orders: ${pr.work_orders.done} done, ${pr.work_orders.in_progress} in progress, ${pr.work_orders.late} late, of ${pr.work_orders.total}.`}</p>
              <p className="m-0">{`Customer orders: ${Object.entries(pr.orders.by_status).map(([s, n]) => `${n} ${s.toLowerCase()}`).join(", ") || "none"}.`}</p>
              {pr.shortages.length ? <ul aria-label="Shortages">{pr.shortages.map((s: any) => <li key={`${s.item}${s.for_work_order}`}>{`${s.item}: ${s.quantity} short for ${s.for_work_order}`}</li>)}</ul> : <p className="m-0 text-muted">Nothing is short.</p>}
              {pr.dispatches.length ? <ul aria-label="Dispatches">{pr.dispatches.map((d: any) => <li key={d.number}>{`${d.number} ${d.status.toLowerCase()}${d.planned_date ? ` (${d.planned_date})` : ""}`}</li>)}</ul> : null}
            </>
          ) : <p className="text-muted">{progress.error || WORDS.loading}</p>}
        </TabsContent>
        <TabsContent value="records">
          <div className="flex flex-wrap gap-2">{add.map(([label, href]) => <Button key={label} asChild variant="secondary"><Link to={href}>{`Add ${label.toLowerCase()}`}</Link></Button>)}</div>
          {Object.entries(byType).map(([type, nodes]) => (
            <section key={type} aria-label={TYPE_LABEL[type] ?? type}>
              <h3 className="m-0 text-sm font-semibold">{`${TYPE_LABEL[type] ?? type} (${(nodes as any[]).length})`}</h3>
              <ul className="m-0">{(nodes as any[]).map((n) => <li key={n.id}><Link to={n.href}>{`${n.number} · ${n.label}`}</Link>{n.shared ? " (shared)" : ""}</li>)}</ul>
            </section>
          ))}
        </TabsContent>
        <TabsContent value="expenses"><Expenses number={p.number} currency={c?.currency ?? ""} onChanged={() => cost.reload()} /></TabsContent>
        <TabsContent value="alerts">
          {((alerts.data as any)?.items ?? []).length ? (
            <ul aria-label="Alerts">{(alerts.data as any).items.map((a: any, i: number) => <li key={i}><Link to={a.href}>{a.title}</Link>{a.cause ? ` — ${a.cause}` : ""}</li>)}</ul>
          ) : <p className="text-muted">No open alerts on this project.</p>}
        </TabsContent>
        <TabsContent value="team"><Team p={p} onSaved={() => project.reload()} /></TabsContent>
      </Tabs>
    </Page>
  );
}
