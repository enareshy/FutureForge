// Engineering view (D11): the parts, their revisions, bills of material and changes in one list, each with where it came from. The badge at the top is the customer's
// PDM switch: "Source: FutureForge PDM" when the PDM module is on, or the name of the engineering system (Teamcenter, 3DEXPERIENCE) when it is off and data is imported.
// A change opens its impact: the assemblies that use the parts and the open work orders, planned orders and customer orders it touches.
import * as React from "react";
import { Link } from "react-router-dom";
import { controlTower } from "../api.js";
import { Badge, Button, Card, CardTitle, Input, Page, Sheet, SheetClose, SheetContent, cn } from "../ui/index.ts";

const STATUS_TONE: Record<string, "good" | "attention" | "neutral"> = { RELEASED: "good", APPROVED: "good", IN_REVIEW: "attention", DRAFT: "neutral" };
const readText = (file: File) => new Promise<string>((ok, fail) => { const r = new FileReader(); r.onload = () => ok(String(r.result ?? "")); r.onerror = () => fail(new Error("The file could not be read.")); r.readAsText(file); });
const words = (s: string) => String(s ?? "").toLowerCase().replace(/_/g, " ");

function Impact({ change, onClose }: { change: any | null; onClose: () => void }) {
  const [data, setData] = React.useState<any>(null);
  const [error, setError] = React.useState("");
  React.useEffect(() => {
    setData(null); setError("");
    if (!change) return;
    let live = true;
    controlTower.impact(change.number).then((d: any) => live && setData(d)).catch((e: any) => live && setError(e?.message || "The impact could not be worked out."));
    return () => { live = false; };
  }, [change]);
  const List = ({ title, rows, render, id }: { title: string; rows: any[]; render: (r: any) => React.ReactNode; id: string }) => (
    <section data-impact={id} className="mt-3">
      <h4 className="text-sm font-semibold text-muted">{title} ({rows.length})</h4>
      {rows.length ? <ul className="ml-5 list-disc">{rows.map((r, i) => <li key={i}>{render(r)}</li>)}</ul> : <p className="text-sm text-muted">None.</p>}
    </section>
  );
  return (
    <Sheet open={Boolean(change)} onOpenChange={(open) => { if (!open) onClose(); }}>
      {change ? (
        <SheetContent title={`${change.number}: what it touches`} data-impact-sheet>
          {error ? <p role="alert" className="text-danger">{error}</p> : !data ? <p className="text-muted">Working it out…</p> : (
            <>
              <p className="mb-1" data-impact-summary>{data.summary}</p>
              {!data.change.released ? <p className="text-sm text-muted">This change is {words(data.change.status)}: this is what it would touch once released.</p> : null}
              <List id="parts" title="Parts it changes" rows={data.parts} render={(p) => `${p.item_number} ${p.name}`} />
              <List id="used_in" title="Assemblies that use them" rows={data.used_in} render={(u) => `${u.item_number} ${u.name} (uses ${u.via})`} />
              <List id="work_orders" title="Open work orders" rows={data.work_orders} render={(w) => `${w.number}${w.item ? ` · ${w.item}` : ""}${w.customer ? ` · ${w.customer}` : ""} · ${words(w.status)}${w.due ? ` · due ${w.due}` : ""}`} />
              <List id="planned_orders" title="Planned orders" rows={data.planned_orders} render={(p) => `${p.number} · ${p.item} · ${p.quantity}${p.due ? ` · due ${p.due}` : ""}`} />
              <List id="customer_orders" title="Customer orders" rows={data.customer_orders} render={(d) => `${d.number} · ${d.customer}${d.due ? ` · due ${d.due}` : ""}`} />
            </>
          )}
          <div className="mt-4"><SheetClose asChild><Button variant="secondary" type="button">Close</Button></SheetClose></div>
        </SheetContent>
      ) : null}
    </Sheet>
  );
}

export function EngineeringView() {
  const [q, setQ] = React.useState("");
  const [data, setData] = React.useState<any>(null);
  const [error, setError] = React.useState("");
  const [open, setOpen] = React.useState<any | null>(null);
  const [importMessage, setImportMessage] = React.useState("");
  const load = React.useCallback(async (text: string) => {
    try { setData(await controlTower.engineering(text)); setError(""); } catch (e: any) { setError(e?.message || "Engineering data could not be loaded."); }
  }, []);
  React.useEffect(() => { void load(""); }, [load]);
  React.useEffect(() => { const t = setTimeout(() => void load(q), 250); return () => clearTimeout(t); }, [q, load]);

  // an export file from the engineering system: { source_system, sample?, records: [{ item_number, name, revision, status }] }
  const importFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      const body = JSON.parse(await readText(file));
      const result = await controlTower.importExport({ source_system: body.source_system, sample: body.sample === true, records: body.records });
      setImportMessage(`${result.message}${result.sample ? " This is sample data." : ""}`);
      await load(q);
    } catch (e: any) { setImportMessage(e?.message || "The file could not be imported."); }
  };

  if (error && !data) return <Page title="Engineering"><p role="alert" className="text-danger">{error}</p></Page>;
  if (!data) return <Page title="Engineering"><p className="text-muted">Loading…</p></Page>;
  const src = data.source;
  return (
    <Page title="Engineering" actions={<Link to="/control-tower" className="text-accent">Control tower</Link>}>
      <div className="flex flex-wrap items-center gap-3">
        <Badge tone={src.own_pdm ? "good" : "attention"} data-source-badge>{src.badge}</Badge>
        <span className="text-sm text-muted" data-source-why>{src.why}</span>
        <label className="ml-auto cursor-pointer text-sm text-accent">
          Import an export file
          <input type="file" accept="application/json,.json" className="sr-only" aria-label="Import an export file" onChange={(e) => { void importFile(e.target.files?.[0]); e.target.value = ""; }} />
        </label>
      </div>
      {importMessage ? <p role="status" className="text-sm" data-import-message>{importMessage}</p> : null}

      <section aria-label="Engineering changes">
        <h2 className="mb-2 text-lg font-semibold">Changes</h2>
        {data.changes.length === 0 ? <p className="text-muted">No engineering change is open.</p> : (
          <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3" data-changes>
            {data.changes.map((c: any) => (
              <li key={c.id}>
                <button type="button" className="h-full w-full text-left" onClick={() => setOpen(c)} data-change={c.number}>
                  <Card className="h-full transition-colors hover:border-accent">
                    <CardTitle>{c.number}</CardTitle>
                    <div className="font-semibold">{c.title}</div>
                    <div className="mt-1 flex flex-wrap items-center gap-2"><Badge tone={c.released ? "good" : "attention"}>{words(c.status)}</Badge><span className="text-sm text-muted">{c.parts.join(", ")}</span></div>
                    <div className="mt-1 text-sm text-accent">What does it touch?</div>
                  </Card>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-label="Parts">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-semibold">Parts <span className="font-normal text-muted">({data.total})</span></h2>
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a part" aria-label="Find a part" className="max-w-xs" />
        </div>
        <div className="overflow-x-auto rounded-ui border border-border">
          <table className="w-full text-left text-sm" data-parts>
            <thead className="bg-surface-2 text-muted"><tr><th className="p-2">Part</th><th className="p-2">Revision</th><th className="p-2">Bill of materials</th><th className="p-2">Change</th><th className="p-2">Source</th></tr></thead>
            <tbody>
              {data.items.map((i: any) => (
                <tr key={i.id} className="border-t border-border" data-part={i.item_number}>
                  <td className="p-2"><div className="font-semibold">{i.item_number}</div><div className="text-muted">{i.name}</div></td>
                  <td className="p-2">{i.revision ? <>{i.revision.number} <Badge tone={STATUS_TONE[i.revision.status] ?? "neutral"}>{words(i.revision.status)}</Badge></> : <span className="text-muted">none</span>}</td>
                  <td className="p-2">{i.bom ? <>{i.bom.number}{i.bom.revision ? ` ${i.bom.revision}` : ""} <Badge tone={STATUS_TONE[i.bom.status] ?? "neutral"}>{words(i.bom.status)}</Badge></> : <span className="text-muted">none</span>}</td>
                  <td className="p-2">{i.changes.length ? i.changes.map((c: any) => <div key={c.number}>{c.number} <span className="text-muted">{words(c.status)}</span></div>) : <span className="text-muted">none</span>}</td>
                  <td className={cn("p-2", i.source !== src.source && "font-semibold")}>{i.source}{i.sample ? <Badge className="ml-2" tone="attention">Sample data</Badge> : null}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <Impact change={open} onClose={() => setOpen(null)} />
    </Page>
  );
}

export default EngineeringView;
