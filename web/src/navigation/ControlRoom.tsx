// The Control room (D22): every administration and set-up page, grouped as the full menu groups them, for platform and customer administrators only.
// "All apps": every page the person may open, grouped by place and searchable, for people who know a page by its name. Both read the one menu
// definition (navigation/places.ts) and the menu entries App.jsx already checks (role, entitlement, capability).
import * as React from "react";
import { Link } from "react-router-dom";
import { Card, Field, Input, Page } from "../ui/index.ts";
import { NAV_PLACES, ownerOf, type Owner } from "./places.ts";

export interface MenuEntry { to: string; label: string; section: string }

export function ControlRoom({ entries, allowed, tenants = [], tenant = null, onSwitch }: { entries: MenuEntry[]; allowed: boolean; tenants?: Array<{ id: number; name: string }>; tenant?: { id: number } | null; onSwitch?: (id: number) => void }) {
  if (!allowed) return <Page title="Control room"><p className="text-muted" data-control-room-closed>The Control room is for your administrators.</p></Page>;
  const mine = entries.filter((e) => ownerOf(e.to) === "control_room");
  const groups = [...new Set(mine.map((e) => e.section))];
  return (
    <Page title="Control room">
      <p className="-mt-2 mb-4 text-muted">Setting up the company, its people and its data. The everyday work is in the places.</p>
      {tenants.length > 1 && onSwitch ? (
        <Field label="Customer you are working in" className="mb-4 max-w-sm">
          <select className="h-11 rounded-ui border border-border bg-surface px-3" value={tenant?.id ?? ""} onChange={(e) => onSwitch(Number(e.target.value))} data-tenant-switch>
            {tenants.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </Field>
      ) : null}
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3" data-control-room>
        {groups.map((g) => (
          <Card key={g} className="flex flex-col gap-2" data-group={g}>
            <h2 className="font-heading text-lg font-semibold">{g}</h2>
            <ul className="flex flex-col gap-1">{mine.filter((e) => e.section === g).map((e) => <li key={e.to}><Link to={e.to} className="underline">{e.label}</Link></li>)}</ul>
          </Card>
        ))}
      </div>
    </Page>
  );
}

export function AllApps({ entries }: { entries: MenuEntry[] }) {
  const [q, setQ] = React.useState("");
  const shown = entries.filter((e) => !q.trim() || `${e.label} ${e.section}`.toLowerCase().includes(q.trim().toLowerCase()));
  const byPlace = new Map<Owner, MenuEntry[]>();
  for (const e of shown) { const o = ownerOf(e.to) ?? "top_bar"; byPlace.set(o, [...(byPlace.get(o) ?? []), e]); }
  return (
    <Page title="All apps">
      <Field label="Find a page by its name" className="mb-4 max-w-xl"><Input value={q} onChange={(e) => setQ(e.target.value)} autoFocus /></Field>
      {!shown.length ? <p className="text-muted">No page matches.</p> : null}
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3" data-all-apps>
        {NAV_PLACES.filter((p) => byPlace.has(p.key)).map((p) => (
          <Card key={p.key} className="flex flex-col gap-2" data-place-apps={p.key}>
            <h2 className="font-heading text-lg font-semibold">{p.name}</h2>
            <ul className="flex flex-col gap-1">{byPlace.get(p.key)!.map((e) => <li key={e.to}><Link to={e.to} className="underline">{e.label}</Link></li>)}</ul>
          </Card>
        ))}
      </div>
    </Page>
  );
}
