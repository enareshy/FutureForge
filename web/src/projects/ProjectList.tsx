// Projects: every customer contract with its status, customer and due date; a tap opens it; "New project" opens one (sales works project first:
// quotes are then made inside it).
import * as React from "react";
import { Link, useNavigate } from "react-router-dom";
import { projects as projectsApi } from "../api.js";
import { Badge, Button, Card, Drawer, Input, Page, SavedViews, WORDS } from "../ui/index.ts";
import { TeamFields, type Person } from "./TeamFields.tsx";

export const STATUS_LABEL: Record<string, string> = { ENQUIRY: "Enquiry", QUOTED: "Quoted", WON: "Won", IN_PRODUCTION: "In production", DELIVERED: "Delivered", CLOSED: "Closed", LOST: "Lost", CANCELLED: "Cancelled" };
export const statusTone = (s: string) => (s === "WON" || s === "DELIVERED" ? "good" : s === "LOST" || s === "CANCELLED" ? "alert" : s === "IN_PRODUCTION" || s === "QUOTED" ? "attention" : "neutral");
const VIEWS = [{ key: "", label: "All projects" }, { key: "ENQUIRY,QUOTED,WON,IN_PRODUCTION,DELIVERED", label: "Open" }, { key: "mine", label: "Mine" }, ...Object.entries(STATUS_LABEL).map(([key, label]) => ({ key, label }))];

/** What an empty list says, by the filters in use. */
function emptyText({ customer, person }: { customer: string; person: string }) {
  if (customer && person) return `${person} is not on any of ${customer}'s projects in this view.`;
  if (customer) return `${customer} has no project in this view.`;
  if (person) return `${person} is not on any project in this view.`;
  return "No projects here. Open one with “New project”.";
}

/** "Manager: … · Team: a, b, c and 2 more" for a list row; "" when the project has neither. */
export function teamLine(p: any, shown = 3) {
  const names: string[] = (p.members ?? []).map((m: any) => m.name);
  const team = names.length > shown ? `${names.slice(0, shown).join(", ")} and ${names.length - shown} more` : names.join(", ");
  return [p.manager ? `Manager: ${p.manager.name}` : "", team ? `Team: ${team}` : ""].filter(Boolean).join(" · ");
}

function NewProject({ onDone }: { onDone: (p: any) => void }) {
  const [form, setForm] = React.useState({ name: "", customer: "", contract_ref: "", start_date: "", due_date: "" });
  // the manager and team, from the customer's people; left out of the form when the people cannot be listed (the project opens without them)
  const [people, setPeople] = React.useState<Person[] | null>(null);
  const [manager, setManager] = React.useState("");
  const [team, setTeam] = React.useState<number[]>([]);
  React.useEffect(() => {
    let live = true;
    projectsApi.people().then((r: any) => live && setPeople(r?.items ?? [])).catch(() => live && setPeople(null));
    return () => { live = false; };
  }, []);
  const [problem, setProblem] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));
  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!form.name.trim() || !form.customer.trim()) return setProblem("Give the project a name and a customer.");
    setProblem("");
    setBusy(true);
    try {
      const body: Record<string, unknown> = { name: form.name.trim(), customer: form.customer.trim() };
      for (const k of ["contract_ref", "start_date", "due_date"] as const) if (form[k]) body[k] = form[k];
      if (people && manager) body.manager_user_id = Number(manager);
      if (people && team.length) body.members = [...team].sort((a, b) => a - b);
      onDone(await projectsApi.create(body));
    } catch (err: any) {
      setProblem(err?.message ?? "The project was not opened.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <form aria-label="New project" className="flex flex-col gap-2" onSubmit={save}>
      <label className="field"><span>Name</span><input value={form.name} onChange={set("name")} /></label>
      <label className="field"><span>Customer</span><input value={form.customer} onChange={set("customer")} /></label>
      <label className="field"><span>Contract number</span><input value={form.contract_ref} onChange={set("contract_ref")} /></label>
      <label className="field"><span>Start</span><input type="date" value={form.start_date} onChange={set("start_date")} /></label>
      <label className="field"><span>Due</span><input type="date" value={form.due_date} onChange={set("due_date")} /></label>
      {people ? <TeamFields people={people} manager={manager} team={team} onManager={setManager} onTeam={setTeam} /> : null}
      {problem ? <p role="alert" className="m-0 text-sm text-danger">{problem}</p> : null}
      <Button type="submit" disabled={busy} className="self-start">Open project</Button>
    </form>
  );
}

export function ProjectList() {
  const navigate = useNavigate();
  const [view, setView] = React.useState("ENQUIRY,QUOTED,WON,IN_PRODUCTION,DELIVERED");
  const [q, setQ] = React.useState("");
  const [rows, setRows] = React.useState<any[] | null>(null);
  const [error, setError] = React.useState("");
  const [creating, setCreating] = React.useState(false);
  // the team member filter: a person who manages or is on a project; left out when the people on projects cannot be listed
  const [members, setMembers] = React.useState<Person[] | null>(null);
  const [person, setPerson] = React.useState("");
  // the customer filter: the customers that have projects; left out when they cannot be listed
  const [customers, setCustomers] = React.useState<{ customer: string; projects: number }[] | null>(null);
  const [customer, setCustomer] = React.useState("");
  React.useEffect(() => {
    let live = true;
    projectsApi.teamMembers().then((r: any) => live && setMembers(r?.items ?? [])).catch(() => live && setMembers(null));
    projectsApi.customers().then((r: any) => live && setCustomers(r?.items ?? [])).catch(() => live && setCustomers(null));
    return () => { live = false; };
  }, []);

  React.useEffect(() => {
    let live = true;
    const qs = new URLSearchParams();
    if (view === "mine") qs.set("mine", "1");
    else if (view) qs.set("status", view);
    if (q.trim()) qs.set("q", q.trim());
    if (customer) qs.set("customer", customer);
    if (person) qs.set("person", person);
    const t = setTimeout(() => {
      projectsApi.list(qs.toString() ? `?${qs}` : "").then((r: any) => { if (live) { setRows(r.items ?? []); setError(""); } }).catch((e: any) => { if (live) setError(e?.message ?? WORDS.couldNotLoad); });
    }, q ? 250 : 0);
    return () => { live = false; clearTimeout(t); };
  }, [view, q, customer, person]);

  return (
    <Page title="Projects" subtitle="Every customer contract: what was made for it, what it cost and what it earned." actions={<Button onClick={() => setCreating(true)}>New project</Button>}>
      <Drawer open={creating} onClose={() => setCreating(false)} title="New project">
        <NewProject onDone={(p) => { setCreating(false); navigate(`/projects/${p.number}`); }} />
      </Drawer>
      <SavedViews label="Projects" views={VIEWS} value={view} onChange={setView} />
      <div className="flex flex-wrap items-end gap-3">
        <Input type="search" aria-label="Search projects" placeholder="Search by number, name, customer or contract" value={q} onChange={(e) => setQ(e.target.value)} className="max-w-md" />
        {customers ? (
          <label className="field"><span>Customer</span>
            <select value={customer} onChange={(e) => setCustomer(e.target.value)}>
              <option value="">All customers</option>
              {customers.map((c) => <option key={c.customer} value={c.customer}>{`${c.customer} (${c.projects})`}</option>)}
            </select>
          </label>
        ) : null}
        {members ? (
          <label className="field"><span>Team member</span>
            <select value={person} onChange={(e) => setPerson(e.target.value)}>
              <option value="">Anyone</option>
              {members.map((m) => <option key={m.user_id} value={String(m.user_id)}>{m.name}</option>)}
            </select>
          </label>
        ) : null}
      </div>
      {error ? <p role="alert" className="text-danger">{error}</p> : null}
      {rows === null && !error ? <p className="text-muted">{WORDS.loading}</p> : null}
      {rows && rows.length === 0 ? <p className="text-muted">{emptyText({ customer, person: person ? members?.find((m) => String(m.user_id) === person)?.name ?? "This person" : "" })}</p> : null}
      <div className="flex flex-col gap-3">
        {(rows ?? []).map((p) => (
          <Link key={p.number} to={`/projects/${p.number}`} className="no-underline" data-project={p.number}>
            <Card className="flex flex-wrap items-center justify-between gap-3 hover:border-accent">
              <div>
                <div className="text-lg font-semibold">{`${p.number} · ${p.name}`}</div>
                <div className="text-sm text-muted">{p.customer}{p.contract_ref ? ` · ${p.contract_ref}` : ""}{p.due_date ? ` · due ${p.due_date}` : ""}</div>
                {teamLine(p) ? <div className="text-sm text-muted">{teamLine(p)}</div> : null}
              </div>
              <Badge tone={statusTone(p.status) as any}>{STATUS_LABEL[p.status] ?? p.status}</Badge>
            </Card>
          </Link>
        ))}
      </div>
    </Page>
  );
}
