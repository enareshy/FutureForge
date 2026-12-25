import React, { useCallback, useEffect, useMemo, useState } from "react";
import { bom as bomApi } from "../api.js";
import RecordSharingPanel from "../components/RecordSharingPanel.jsx";
import { Badge, Banner, Breadcrumbs, Button, Drawer, Field, Input, KeyValues, RecordHeader, SavedViews, Section, Select, Tabs, TabsContent, TabsList, TabsTrigger, TreeTable } from "../ui/index.ts";
import { REVISION_STEPS, indexBomsByPart, nextRevision, statusLabel, statusTone, toTreeRows } from "./bomModel.js";

// One bill of material: what it is and what to do next in the header, its revisions as tabs along the top, and the structure as a tree that
// opens level by level, into the sub-assemblies that have BOMs of their own. Lines are added in a side panel.

const EMPTY_LINE = { child_object_id: "", quantity: "1", uom: "EA", find_number: "", reference_designator: "", usage: "", optional: false };
const TYPE_NAMES = { EBOM: "Engineering BOM", MBOM: "Manufacturing BOM", BOP: "Bill of process" };

export default function BomRecord({ number, boms, meta, units, onBack, onOpenBom, notify }) {
  const header = boms.find((b) => b.bom_number === number);
  const [revisions, setRevisions] = useState([]);
  const [revId, setRevId] = useState("");
  const [tree, setTree] = useState(null);
  const [lines, setLines] = useState([]);
  const [validation, setValidation] = useState(null);
  const [rollup, setRollup] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState("structure");
  const [adding, setAdding] = useState(false);
  const [loadError, setLoadError] = useState("");

  const loadRevisions = useCallback(async (pick) => {
    setLoadError("");
    try {
      const r = await bomApi.bomRevisions(number, "?page_size=50");
      const items = (r.items || []).slice().sort((a, b) => (b.revision_sequence || 0) - (a.revision_sequence || 0));
      setRevisions(items);
      setRevId((cur) => String(pick || (items.some((i) => String(i.id) === String(cur)) ? cur : header?.current_revision_id || items[0]?.id || "")));
    } catch (err) {
      setLoadError(err.message);
    }
  }, [number, header?.current_revision_id]);
  useEffect(() => { loadRevisions(); }, [loadRevisions]);

  const loadRevision = useCallback(async () => {
    if (!revId) return;
    try {
      const [t, l, v] = await Promise.all([bomApi.revisionTree(revId), bomApi.revisionLines(revId, "?page_size=500"), bomApi.revisionValidationResults(revId, "?page_size=1")]);
      setTree(t);
      setLines(l.items || []);
      setValidation((v.items || [])[0] || null);
      setRollup(null);
    } catch (err) {
      setError(err.message);
    }
  }, [revId]);
  useEffect(() => { loadRevision(); }, [loadRevision]);

  async function run(action, message) {
    setBusy(true);
    setError("");
    try {
      const result = await action();
      if (message) notify(message);
      return result ?? true;
    } catch (err) {
      setError(err.message);
      return null;
    } finally {
      setBusy(false);
    }
  }

  const revision = revisions.find((r) => String(r.id) === String(revId));
  const bomsByPart = useMemo(() => indexBomsByPart(boms.filter((b) => b.bom_number !== number), header?.bom_type), [boms, number, header?.bom_type]);

  // A sub-assembly's lines come from its own BOM's current revision, fetched when its row is first opened.
  const loadSub = useCallback(async (sub, prefix) => {
    const ref = sub.current_revision_id;
    if (!ref) return [];
    const t = await bomApi.revisionTree(ref);
    return toTreeRows(t.roots, { bomsByPart, loadSub, prefix });
  }, [bomsByPart]);
  const rows = useMemo(() => toTreeRows(tree?.roots, { bomsByPart, loadSub }), [tree, bomsByPart, loadSub]);

  const crumbs = <Breadcrumbs items={[{ label: "Engineering" }, { label: "Bills of material", onClick: onBack }, { label: number }]} />;
  if (loadError) return <div className="flex flex-col gap-4">{crumbs}<Banner tone="alert" title="This BOM could not be opened.">{loadError} <Button variant="secondary" size="small" onClick={() => loadRevisions()}>Try again</Button></Banner></div>;

  const editable = revision?.status === "DRAFT";
  const steps = REVISION_STEPS[revision?.status] || [];
  const stepAction = async (s) => {
    if (s.revise) {
      const next = nextRevision(revision.revision_number);
      const made = await run(() => bomApi.reviseRevision(revision.id, { revision_number: next }), `Revision ${next} created as a draft`);
      if (made) await loadRevisions(made.revision?.id || made.id);
      return;
    }
    if (await run(() => bomApi.setRevisionStatus(revision.id, s.status), `Revision ${revision.revision_number}: ${statusLabel(s.status).toLowerCase()}`)) {
      await loadRevisions(revision.id);
      await loadRevision();
    }
  };
  const firstRevision = async () => {
    const made = await run(() => bomApi.createRevision(header.id, { revision_number: "A1" }), "Revision A1 created");
    if (made) await loadRevisions(made.id);
  };

  const columns = [
    {
      key: "part", header: "Part",
      render: (n) => (
        <span className="inline-flex flex-wrap items-center gap-2">
          <span className="font-mono text-[13px]">{n.line.child_object_id}</span>
          {n.sub ? (
            <button type="button" onClick={() => onOpenBom(n.sub.bom_number)} className="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-accent hover:underline" title={`Open ${n.sub.bom_number}`}>
              has its own BOM
            </button>
          ) : null}
          {n.line.optional ? <Badge size="small" tone="attention">Optional</Badge> : null}
          {n.line.substitute ? <Badge size="small" tone="info">Substitute</Badge> : null}
        </span>
      ),
    },
    { key: "find", header: "Find no.", render: (n) => <span className="tabular-nums text-muted">{n.line.find_number || ""}</span>, width: "90px" },
    { key: "qty", header: "Quantity", align: "right", render: (n) => <span className="whitespace-nowrap tabular-nums">{n.line.quantity} <span className="text-muted">{n.line.uom}</span></span>, width: "120px" },
    { key: "refdes", header: "Ref. designators", render: (n) => <span className="text-sm text-muted">{n.line.reference_designator || (n.line.reference_designators || []).join(", ")}</span> },
    { key: "usage", header: "Usage", render: (n) => <span className="text-sm">{String(n.line.usage || "").toLowerCase()}</span>, width: "130px" },
    ...(editable ? [{
      key: "remove", header: "", align: "right", width: "90px",
      render: (n, level) => level === 1 ? <button type="button" className="btn ghost" disabled={busy} onClick={async () => { if (await run(() => bomApi.deleteLine(n.line.id), `Removed ${n.line.child_object_id}`)) loadRevision(); }}>Remove</button> : null,
    }] : []),
  ];

  const revViews = revisions.map((r) => ({ key: String(r.id), label: `${r.revision_number} · ${statusLabel(r.status)}` }));

  return (
    <div className="flex flex-col gap-4">
      {crumbs}
      <RecordHeader
        title={header?.name || number}
        status={header ? <Badge tone={statusTone(header.status)}>{statusLabel(header.status)}</Badge> : null}
        meta={<>{number} · {TYPE_NAMES[header?.bom_type] || header?.bom_type}{header?.description ? ` · ${header.description}` : ""}</>}
        actions={revision ? (
          <>
            {steps.map((s, i) => <Button key={s.label} size="small" variant={i === 0 ? "primary" : "secondary"} disabled={busy} onClick={() => stepAction(s)}>{s.label}</Button>)}
            {editable ? <Button size="small" variant="secondary" onClick={() => setAdding(true)}>Add line</Button> : null}
            <Button size="small" variant="secondary" disabled={busy} onClick={async () => { if (await run(() => bomApi.revisionValidate(revision.id, {}), "Checked")) loadRevision(); }}>Check</Button>
          </>
        ) : null}
      >
        {revViews.length > 1 ? <SavedViews views={revViews} value={String(revId)} onChange={(k) => setRevId(k)} label="Revisions" /> : null}
      </RecordHeader>

      {error ? <Banner tone="alert" onClose={() => setError("")}>{error}</Banner> : null}
      {!revisions.length ? (
        <Banner tone="info" title="This BOM has no revision yet">Make the first revision to start adding lines. <Button size="small" disabled={busy} onClick={firstRevision}>Make revision A1</Button></Banner>
      ) : null}
      {revision && !editable ? (
        <p className="m-0 text-sm text-muted">Revision {revision.revision_number} is {statusLabel(revision.status).toLowerCase()}, so its lines are fixed. {revision.status === "RELEASED" ? "Make the next revision to change them." : ""}</p>
      ) : null}
      {validation && validation.status !== "PASS" && (validation.error_count || validation.warning_count) ? (
        <Banner tone={validation.error_count ? "alert" : "attention"} title="The last check found problems">
          {validation.error_count || 0} errors and {validation.warning_count || 0} warnings.
        </Banner>
      ) : null}

      {revision ? (
        <div className="flex flex-wrap items-start gap-4">
          <div className="min-w-0 flex-[999_1_560px]">
            <Tabs value={tab} onValueChange={setTab}>
              <TabsList aria-label="BOM sections">
                <TabsTrigger value="structure">Structure</TabsTrigger>
                <TabsTrigger value="rollup">Total quantities</TabsTrigger>
                <TabsTrigger value="sharing">Sharing</TabsTrigger>
              </TabsList>
              <TabsContent value="structure">
                <TreeTable
                  key={revId}
                  label={`Structure of ${number} revision ${revision.revision_number}`}
                  nodes={rows}
                  columns={columns}
                  matches={(n, q) => `${n.line.child_object_id} ${n.line.find_number || ""} ${n.line.reference_designator || ""}`.toLowerCase().includes(q)}
                  toolbar={editable ? <Button size="small" onClick={() => setAdding(true)} className="ml-auto">Add line</Button> : null}
                />
              </TabsContent>
              <TabsContent value="rollup">
                <Section title="How much of each part one assembly needs" actions={<Button size="small" variant="secondary" disabled={busy} onClick={async () => setRollup(await run(() => bomApi.revisionRollup(revision.id, { options: { includeOptional: true } })))}>{rollup ? "Work out again" : "Work it out"}</Button>}>
                  {rollup ? (
                    <div className="overflow-x-auto">
                      <table aria-label="Total quantities">
                        <thead><tr><th>Part</th><th style={{ textAlign: "right" }}>Total quantity</th><th style={{ textAlign: "right" }}>Used in places</th></tr></thead>
                        <tbody>
                          {(rollup.totals?.objects || []).map((o) => (
                            <tr key={`${o.object_type}:${o.object_id}`}><td className="font-mono text-[13px]">{o.object_id}</td><td style={{ textAlign: "right" }} className="tabular-nums">{o.quantity}</td><td style={{ textAlign: "right" }} className="tabular-nums">{o.occurrences}</td></tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : <p className="m-0 text-sm text-muted">Adds up every level, optional parts included.</p>}
                </Section>
              </TabsContent>
              <TabsContent value="sharing">
                {header ? <RecordSharingPanel objectType="bom_header" objectId={header.id} label={`BOM ${number}`} /> : null}
              </TabsContent>
            </Tabs>
          </div>

          <aside className="grid min-w-0 flex-[1_1_280px] content-start gap-4 sm:grid-cols-2 xl:max-w-sm xl:grid-cols-1">
            <Section title="This revision">
              <KeyValues columns={1} items={[
                { label: "Revision", value: revision.revision_number },
                { label: "Status", value: <Badge size="small" tone={statusTone(revision.status)}>{statusLabel(revision.status)}</Badge> },
                { label: "Lines", value: String(lines.length) },
                { label: "Levels", value: String(tree?.max_depth ?? 0) },
                { label: "Sub-assemblies", value: String(rows.filter((r) => r.sub).length) },
                { label: "Last check", value: validation ? `${statusLabel(validation.status)}${validation.error_count ? `, ${validation.error_count} errors` : ""}` : "Not checked" },
              ]} />
            </Section>
            <Section title="Revisions">
              <ul className="m-0 flex list-none flex-col gap-2 p-0">
                {revisions.map((r) => (
                  <li key={r.id} className="flex items-center justify-between gap-2">
                    <button type="button" onClick={() => setRevId(String(r.id))} aria-current={String(r.id) === String(revId) || undefined} className="cursor-pointer border-0 bg-transparent p-0 font-semibold text-accent hover:underline aria-[current]:text-foreground">{r.revision_number}</button>
                    <Badge size="small" tone={statusTone(r.status)}>{statusLabel(r.status)}</Badge>
                    <span className="ml-auto text-xs text-muted">{String(r.updated_at || r.created_at || "").slice(0, 10)}</span>
                  </li>
                ))}
              </ul>
            </Section>
          </aside>
        </div>
      ) : null}

      <Drawer open={adding} onClose={() => setAdding(false)} title={`Add a line to ${number}`}>
        <AddLine
          units={units}
          usages={meta?.capabilities?.usages || ["DESIGN", "MANUFACTURING"]}
          defaultUsage={header?.bom_type === "MBOM" ? "MANUFACTURING" : "DESIGN"}
          nextFind={String((Math.max(0, ...lines.map((l) => Number(l.find_number) || 0)) || 0) + 10)}
          onCancel={() => setAdding(false)}
          onAdd={async (form, keepOpen) => {
            const ok = await run(() => bomApi.createLine(revision.id, { ...form, quantity: Number(form.quantity), optional: Boolean(form.optional) }), `Added ${form.child_object_id}`);
            if (ok) { await loadRevision(); if (!keepOpen) setAdding(false); }
            return ok;
          }}
        />
      </Drawer>
    </div>
  );
}

function AddLine({ units, usages, defaultUsage, nextFind, onCancel, onAdd }) {
  const [form, setForm] = useState({ ...EMPTY_LINE, usage: defaultUsage, find_number: nextFind });
  useEffect(() => { setForm((f) => (f.child_object_id ? f : { ...f, find_number: nextFind })); }, [nextFind]);
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.type === "checkbox" ? e.target.checked : e.target.value }));
  const valid = form.child_object_id.trim() && Number(form.quantity) > 0;
  const submit = async (keepOpen) => {
    if (!valid) return;
    if (await onAdd(form, keepOpen)) setForm({ ...EMPTY_LINE, usage: form.usage, uom: form.uom });
  };
  return (
    <form onSubmit={(e) => { e.preventDefault(); submit(false); }} className="flex flex-col gap-4">
      <Field label="Part number"><Input value={form.child_object_id} onChange={set("child_object_id")} autoFocus /></Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Quantity"><Input inputMode="decimal" value={form.quantity} onChange={set("quantity")} /></Field>
        <Field label="Unit">
          <Select value={form.uom} onChange={set("uom")}>
            {(units.length ? units : [{ code: "EA" }]).map((u) => <option key={u.code} value={u.code}>{u.code}</option>)}
          </Select>
        </Field>
        <Field label="Find number"><Input value={form.find_number} onChange={set("find_number")} /></Field>
        <Field label="Usage">
          <Select value={form.usage} onChange={set("usage")}>
            {usages.map((u) => <option key={u} value={u}>{u.charAt(0) + u.slice(1).toLowerCase()}</option>)}
          </Select>
        </Field>
      </div>
      <Field label="Reference designators (optional)" hint="For example R1, R2"><Input value={form.reference_designator} onChange={set("reference_designator")} /></Field>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.optional} onChange={set("optional")} /> Optional part</label>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={!valid}>Add line</Button>
        <Button type="button" variant="secondary" disabled={!valid} onClick={() => submit(true)}>Add and add another</Button>
        <Button type="button" variant="ghost" onClick={onCancel}>Close</Button>
      </div>
    </form>
  );
}
