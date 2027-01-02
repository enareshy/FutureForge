import React, { useCallback, useEffect, useState } from "react";
import { pdm, projects as projectsApi } from "../api.js";
import { ProjectPicker } from "../projects/ProjectPicker.tsx";
import CustomPropertiesPanel from "../components/CustomPropertiesPanel.jsx";
import RecordSharingPanel from "../components/RecordSharingPanel.jsx";
import { Badge, Banner, Breadcrumbs, Button, Field, Input, KeyValues, MenuButton, RecordHeader, Section, Steps, Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/index.ts";
import { ITEM_PATH, toneOf, when, words } from "./pdmModel.js";

// One item: its life-cycle status in the header (the next statuses are the buttons), then its revisions with their own steps,
// the resolved structure, where it is used, and the customer's own properties and sharing.

// "Copy for a project": a project that needs this product changed gets its own copy (item, bill and process plan); the original stays as it is.
function CopyForProject({ item, notify, onClose }) {
  const [projectId, setProjectId] = useState(null);
  const [project, setProject] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <form aria-label="Copy for a project" className="flex max-w-xl flex-wrap items-end gap-2 rounded-ui border border-solid border-border bg-surface-2 p-3" onSubmit={async (e) => {
      e.preventDefault();
      if (!project) return setError("Choose the project.");
      setBusy(true);
      try {
        const r = await projectsApi.copyProduct(project.number, item.item_number);
        notify?.(`Copied as ${r.item.item_number} for ${project.number}${r.plan ? `, with plan ${r.plan.code}` : ""}. The original is unchanged.`);
        onClose();
      } catch (err) { setError(err?.message ?? "Not copied."); } finally { setBusy(false); }
    }}>
      <div className="w-72"><ProjectPicker value={projectId} onChange={setProjectId} onPicked={setProject} /></div>
      <Button type="submit" size="small" disabled={busy}>Copy it</Button>
      <Button type="button" size="small" variant="secondary" onClick={onClose}>Cancel</Button>
      {error ? <span role="alert" className="text-sm text-danger">{error}</span> : null}
    </form>
  );
}

export default function PdmItemRecord({ item, onBack, onChanged, notify, onPropertiesSaved }) {
  const [copying, setCopying] = useState(false);
  const [tab, setTab] = useState("revisions");
  const [revisions, setRevisions] = useState(null);
  const [structure, setStructure] = useState(null);
  const [whereUsed, setWhereUsed] = useState(null);
  const [validation, setValidation] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [newRevision, setNewRevision] = useState(null); // the revision number being typed, while its box is open

  const load = useCallback(async () => {
    try {
      const r = await pdm.itemRevisions(item.item_ref);
      setRevisions(r.items || r || []);
    } catch (err) {
      setError(err.message);
      setRevisions([]);
    }
  }, [item.item_ref]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (tab === "structure" && !structure) pdm.itemStructure(item.item_ref, "?rule_code=DEMO-LATEST-RELEASED").then(setStructure).catch((err) => setStructure({ error: err.message }));
    if (tab === "where" && !whereUsed) pdm.itemWhereUsed(item.item_ref).then(setWhereUsed).catch((err) => setWhereUsed({ error: err.message }));
  }, [tab, item.item_ref, structure, whereUsed]);

  async function run(fn, message, after) {
    setBusy(true);
    setError("");
    try {
      const r = await fn();
      if (message) notify(message);
      if (after) await after(r);
      return r || true;
    } catch (err) {
      setError(err.message);
      return null;
    } finally {
      setBusy(false);
    }
  }

  const at = ITEM_PATH.indexOf(item.status);
  const next = ITEM_PATH.filter((s) => s !== item.status);
  const primary = item.status === "RELEASED" ? null : at < ITEM_PATH.indexOf("RELEASED") ? "RELEASED" : null;
  const setStatus = (status) => run(() => pdm.setItemStatus(item.item_ref, status), `${item.item_number} is now ${words(status).toLowerCase()}.`, onChanged);
  const revAction = (entry, fn, message) => run(fn, message, async () => { await load(); onChanged(); });
  const list = revisions || [];
  const latest = list[list.length - 1];

  return (
    <div className="flex flex-col gap-4">
      <Breadcrumbs items={[{ label: "Engineering" }, { label: "Product data", onClick: onBack }, { label: item.item_number }]} />
      <RecordHeader
        title={item.name || item.item_number}
        status={<Badge tone={toneOf(item.status)}>{words(item.status)}</Badge>}
        meta={[item.item_number, words(item.item_type), latest ? `latest revision ${latest.revision_number}` : null].filter(Boolean).join(" · ")}
        actions={
          <div role="group" aria-label="Item status" className="flex flex-wrap items-center gap-2">
            {primary ? <Button size="small" disabled={busy} onClick={() => setStatus(primary)}>Release</Button> : null}
            <Button size="small" variant="secondary" disabled={busy} onClick={() => setNewRevision(newRevision === null ? nextRevision(latest) : null)}>New revision</Button>
            <MenuButton label="Set status" items={next.filter((s) => s !== primary).map((s) => ({ label: words(s), onSelect: () => setStatus(s) }))} />
            <Button size="small" variant="ghost" onClick={() => setCopying((c) => !c)}>Copy for a project</Button>
          </div>
        }
      >
        {copying ? <CopyForProject item={item} notify={notify} onClose={() => setCopying(false)} /> : null}
        {at >= 0 ? <Steps label="Life cycle" steps={ITEM_PATH.map((s, i) => ({ label: words(s), state: i < at || (i === at && s === "OBSOLETE") ? "done" : i === at ? "current" : "todo" }))} /> : null}
        {newRevision !== null ? (
          <form className="flex max-w-md flex-wrap items-end gap-2 rounded-ui border border-solid border-border bg-surface-2 p-3" onSubmit={(e) => { e.preventDefault(); run(() => pdm.createRevision(item.item_ref, { revision_number: newRevision }), `Revision ${newRevision} created.`, async () => { setNewRevision(null); await load(); onChanged(); }); }}>
            <div className="w-40"><Field label="Revision"><Input value={newRevision} onChange={(e) => setNewRevision(e.target.value)} autoFocus /></Field></div>
            <Button type="submit" size="small" disabled={busy || !newRevision.trim()}>Create revision</Button>
            <Button type="button" size="small" variant="secondary" onClick={() => setNewRevision(null)}>Cancel</Button>
          </form>
        ) : null}
      </RecordHeader>

      {error ? <Banner tone="alert" onClose={() => setError("")}>{error}</Banner> : null}

      <div className="flex flex-wrap items-start gap-4">
        <div className="min-w-0 flex-[999_1_560px]">
          <Tabs value={tab} onValueChange={setTab}>
            <TabsList aria-label="Item sections">
              <TabsTrigger value="revisions">Revisions{revisions ? ` (${list.length})` : ""}</TabsTrigger>
              <TabsTrigger value="structure">Structure</TabsTrigger>
              <TabsTrigger value="where">Where used</TabsTrigger>
              <TabsTrigger value="properties">Properties</TabsTrigger>
            </TabsList>

            <TabsContent value="revisions">
              <div className="flex flex-col gap-4">
                <Section title="Revisions">
                  {revisions === null ? <p className="m-0 text-sm text-muted">Loading revisions…</p> : list.length ? (
                    <div className="overflow-x-auto">
                      <table aria-label="Revisions">
                        <thead><tr><th>Revision</th><th>Status</th><th>Created</th><th className="text-right">Steps</th></tr></thead>
                        <tbody>
                          {[...list].reverse().map((r) => (
                            <tr key={r.id}>
                              <td className="font-semibold">{r.revision_number}</td>
                              <td><Badge tone={toneOf(r.status)} size="small">{words(r.status)}</Badge></td>
                              <td className="text-muted">{when(r.created_at)}</td>
                              <td className="text-right">
                                <div className="inline-flex flex-wrap justify-end gap-2">
                                  {r.status !== "RELEASED" && r.status !== "OBSOLETE" ? <Button size="small" disabled={busy} onClick={() => revAction(r, () => pdm.setRevisionStatus(r.revision_ref, "RELEASED"), `Revision ${r.revision_number} released.`)}>Release</Button> : null}
                                  <MenuButton label="More" items={[
                                    ...(["DRAFT", "IN_WORK"].includes(r.status) ? [{ label: "Send for review", onSelect: () => revAction(r, () => pdm.setRevisionStatus(r.revision_ref, "IN_REVIEW"), `Revision ${r.revision_number} is in review.`) }] : []),
                                    { label: "Revise", hint: "Start the next revision from this one", onSelect: () => revAction(r, () => pdm.reviseRevision(r.revision_ref, {}), "Next revision created.") },
                                    { label: "Validate", hint: "Check it against the validation rules", onSelect: () => run(() => pdm.revisionValidate(r.revision_ref), `Revision ${r.revision_number} checked.`, setValidation) },
                                  ]} />
                                </div>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : <p className="m-0 text-sm text-muted">No revisions yet. Choose “New revision” to start the first one.</p>}
                </Section>
                {validation?.issues ? (
                  <Section title={validation.issues.length ? `Validation: ${validation.issues.length} issue${validation.issues.length === 1 ? "" : "s"}` : "Validation passed"}>
                    {validation.issues.length ? (
                      <ul className="m-0 flex list-none flex-col gap-2 p-0 text-sm">
                        {validation.issues.map((i) => <li key={i.id || `${i.rule_code}-${i.field}`}><Badge tone={toneOf(i.severity)} size="small">{words(i.severity)}</Badge> {i.message}{i.field ? <span className="text-muted"> ({i.field})</span> : null}</li>)}
                      </ul>
                    ) : <p className="m-0 text-sm text-muted">No rule found a problem.</p>}
                  </Section>
                ) : null}
              </div>
            </TabsContent>

            <TabsContent value="structure">
              <Section title="Structure" actions={structure && !structure.error ? <span className="text-sm text-muted">{structure.node_count} part{structure.node_count === 1 ? "" : "s"}, latest released revisions{structure.truncated ? ", cut short" : ""}</span> : null}>
                {!structure ? <p className="m-0 text-sm text-muted">Working out the structure…</p> : structure.error ? <Banner tone="alert">{structure.error}</Banner> : (structure.nodes || []).length ? (
                  <div className="overflow-x-auto">
                    <table aria-label="Structure">
                      <thead><tr><th>Part</th><th>Revision</th><th>Status</th><th className="text-right">Quantity</th></tr></thead>
                      <tbody>
                        {structure.nodes.map((n) => (
                          <tr key={`${n.item_id}-${n.path}`}>
                            <td><span style={{ paddingLeft: `${(n.level || 0) * 18}px` }} className="font-semibold">{n.item_number}</span></td>
                            <td>{n.revision_number || <span className="text-muted">None</span>}</td>
                            <td><Badge tone={toneOf(n.revision_status || n.status)} size="small">{words(n.revision_status || n.status)}</Badge></td>
                            <td className="text-right tabular-nums">{n.quantity ?? 1}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : <p className="m-0 text-sm text-muted">This item has no parts under it.</p>}
              </Section>
            </TabsContent>

            <TabsContent value="where">
              <Section title="Where it is used">
                {!whereUsed ? <p className="m-0 text-sm text-muted">Looking for assemblies that use it…</p> : whereUsed.error ? <Banner tone="alert">{whereUsed.error}</Banner> : (whereUsed.nodes || []).filter((n) => n.level > 0).length ? (
                  <>
                    <p className="m-0 text-sm text-muted">{whereUsed.immediate_parent_count} direct parent{whereUsed.immediate_parent_count === 1 ? "" : "s"}{whereUsed.top_level?.length ? `; top level: ${whereUsed.top_level.map((t) => t.item_number).join(", ")}` : ""}.</p>
                    <ul aria-label="Where used" className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
                      {whereUsed.nodes.filter((n) => n.level > 0).map((n) => <li key={`${n.item_id}-${n.path}`} style={{ paddingLeft: `${(n.level - 1) * 18}px` }}><span className="font-semibold">{n.item_number}</span> <span className="text-muted">{words(n.relationship_type)}</span></li>)}
                    </ul>
                  </>
                ) : <p className="m-0 text-sm text-muted">Not used in any assembly.</p>}
              </Section>
            </TabsContent>

            <TabsContent value="properties">
              <div className="flex flex-col gap-4">
                <CustomPropertiesPanel onSaved={onPropertiesSaved} kind="pdm_item" recordId={item.id} label={`item ${item.item_number}`} />
                <RecordSharingPanel objectType="pdm_item" objectId={item.id} label={`item ${item.item_number}`} />
              </div>
            </TabsContent>
          </Tabs>
        </div>

        <aside className="grid min-w-0 flex-[1_1_300px] content-start gap-4 sm:grid-cols-2 xl:max-w-sm xl:grid-cols-1">
          <Section title="Summary">
            <KeyValues columns={1} items={[
              { label: "Number", value: item.item_number },
              { label: "Type", value: words(item.item_type) },
              { label: "Status", value: words(item.status) },
              { label: "Revisions", value: revisions ? String(list.length) : "…" },
              ...(item.created_at ? [{ label: "Created", value: when(item.created_at) }] : []),
            ]} />
          </Section>
          {item.description ? <Section title="Description"><p className="m-0 text-sm">{item.description}</p></Section> : null}
        </aside>
      </div>
    </div>
  );
}

/** A guess at the next revision number: A1 -> A2, B -> C. Only a starting value; the user can change it. */
function nextRevision(latest) {
  const r = latest?.revision_number;
  if (!r) return "A1";
  const m = /^(.*?)(\d+)$/.exec(r);
  if (m) return `${m[1]}${Number(m[2]) + 1}`;
  if (/^[A-Y]$/.test(r)) return String.fromCharCode(r.charCodeAt(0) + 1);
  return "";
}
