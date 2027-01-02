import React, { useCallback, useEffect, useState } from "react";
import { change } from "../api.js";
import AiChangeImpactPanel from "../components/AiChangeImpactPanel.jsx";
import AiOrderDecisionProposer from "../components/AiOrderDecisionProposer.jsx";
import CustomPropertiesPanel from "../components/CustomPropertiesPanel.jsx";
import ItemPicker from "../components/ItemPicker.jsx";
import RecordSharingPanel from "../components/RecordSharingPanel.jsx";
import { Badge, Banner, Breadcrumbs, Button, Field, Input, KeyValues, RecordHeader, Section, Select, Steps, Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/index.ts";
import { DEFAULT_VOCAB, EMPTY_AFFECTED, KINDS, OPEN_KINDS, objectType, pathOf, toneOfKind, toneOfPriority, when, words } from "./changeModel.js";

// One change request, order or notice. The header carries the steps the record's own workflow offers from where it stands, and
// the path through that workflow; tabs hold the detail (affected items and impact for an order), history and the customer's own
// properties. Steps that need a reason ask for it in a dialog owned by the page; the server decides who may take each one.

const HISTORY = { request: change.requestHistory, order: change.orderHistory, notice: change.noticeHistory };

export default function ChangeRecord({ kind, entry, stepper, busy, onStep, onBack, onOpenOrder, onOpenNotice, vocab = DEFAULT_VOCAB, orders = [], notices = [], onPropertiesSaved, onNewNotice, version }) {
  const meta = KINDS[kind];
  const number = meta.number(entry);
  const ref = meta.ref(entry);
  const [tab, setTab] = useState(kind === "order" ? "affected" : "details");
  const [history, setHistory] = useState(null);
  const [historyError, setHistoryError] = useState(null);
  const [affected, setAffected] = useState([]);
  const [affectedForm, setAffectedForm] = useState(EMPTY_AFFECTED);
  const [impactQuery, setImpactQuery] = useState({ object_type: "pdm_item", object_id: "" });
  const [impact, setImpact] = useState(null);
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);

  const loadHistory = useCallback(async () => {
    setHistoryError(null);
    try {
      const r = await HISTORY[kind]?.(ref);
      setHistory(r?.items || []);
    } catch (err) {
      setHistoryError(err);
    }
  }, [kind, ref]);

  const loadAffected = useCallback(async () => {
    if (kind !== "order") return;
    try {
      const items = (await change.affectedItems(ref)).items || [];
      setAffected(items);
      if (items[0]) setImpactQuery((q) => (q.object_id ? q : { object_type: items[0].object_type, object_id: items[0].object_id }));
    } catch (err) {
      setError(err.message);
    }
  }, [kind, ref]);

  useEffect(() => { loadAffected(); }, [loadAffected, version]);
  useEffect(() => { if (tab === "history") loadHistory(); }, [tab, loadHistory, version]);

  async function act(fn, after) {
    setWorking(true);
    setError("");
    try {
      const r = await fn();
      if (after) await after(r);
      return r;
    } catch (err) {
      setError(err.message);
      return null;
    } finally {
      setWorking(false);
    }
  }

  const steps = stepper.stepsFor(entry).map((s) => ({ ...s, to_kind: stepper.kindOfStatus(entry, s.to_status) }));
  const primaryAt = Math.max(0, steps.findIndex((s) => ["released", "done", "approved"].includes(s.to_kind) && !s.requires_reason && !s.is_skip));
  const path = pathOf(stepper.statusesFor(entry), entry.status);
  const editable = kind !== "order" || OPEN_KINDS.includes(entry.status_kind);
  const order = kind === "notice" ? orders.find((o) => o.id === entry.change_order_id) : null;
  const ownNotices = kind === "order" ? notices.filter((n) => n.change_order_id === entry.id) : [];

  const metaLine = [number, kind === "request" ? words(entry.category) : null, kind === "order" && entry.effective_strategy ? `takes effect: ${words(entry.effective_strategy).toLowerCase()}` : null, order ? `for ${order.order_number}` : null].filter(Boolean).join(" · ");

  return (
    <div className="flex flex-col gap-4">
      <Breadcrumbs items={[{ label: "Engineering" }, { label: meta.plural, onClick: onBack }, { label: number }]} />
      <RecordHeader
        title={entry.title || number}
        status={<Badge tone={toneOfKind(entry.status_kind)}>{entry.status_label || words(entry.status)}</Badge>}
        meta={metaLine}
        actions={
          <div role="group" aria-label="Workflow steps" className="flex flex-wrap items-center gap-2">
            {steps.map((s, i) => (
              <Button key={s.code} size="small" variant={i === primaryAt ? "primary" : "secondary"} disabled={busy} title={s.is_skip ? `Skips: ${s.skips.join(", ")}` : undefined} onClick={() => onStep(kind, entry, s)}>
                {s.label}{s.is_skip ? " (skip)" : ""}
              </Button>
            ))}
            {!steps.length && stepper.ready ? <span className="text-sm text-muted">No steps from here.</span> : null}
          </div>
        }
      >
        {path.length > 1 ? <Steps label="Workflow" steps={path} /> : null}
      </RecordHeader>

      {error ? <Banner tone="alert" onClose={() => setError("")}>{error}</Banner> : null}

      <div className="flex flex-wrap items-start gap-4">
        <div className="min-w-0 flex-[999_1_560px]">
          <Tabs value={tab} onValueChange={setTab}>
            <TabsList aria-label={`${meta.noun} sections`}>
              {kind === "order" ? <TabsTrigger value="affected">Affected items ({affected.length})</TabsTrigger> : <TabsTrigger value="details">Details</TabsTrigger>}
              {kind === "order" ? <TabsTrigger value="impact">Impact</TabsTrigger> : null}
              <TabsTrigger value="history">History</TabsTrigger>
              <TabsTrigger value="properties">Properties</TabsTrigger>
            </TabsList>

            <TabsContent value="details">
              <Section title={kind === "request" ? "What and why" : "Notice"}>
                {kind === "notice" ? (
                  <KeyValues columns={1} items={[
                    { label: "Change order", value: order ? <button type="button" className="cursor-pointer border-0 bg-transparent p-0 font-semibold text-accent hover:underline" onClick={() => onOpenOrder(order)}>{order.order_number} {order.title}</button> : entry.change_order_id },
                    { label: "Sent to", value: (entry.distribution || []).length ? entry.distribution.join(", ") : "Nobody listed" },
                  ]} />
                ) : (
                  <>
                    <p className="m-0 whitespace-pre-wrap text-sm">{entry.description || <span className="text-muted">No description.</span>}</p>
                    {entry.reason ? <><h3 className="m-0 mt-2 text-sm font-semibold">Reason</h3><p className="m-0 whitespace-pre-wrap text-sm">{entry.reason}</p></> : null}
                  </>
                )}
              </Section>
            </TabsContent>

            <TabsContent value="affected">
              <div className="flex flex-col gap-4">
                <Section title="Affected items">
                  {affected.length ? (
                    <div className="overflow-x-auto">
                      <table aria-label="Affected items">
                        <thead><tr><th>Item</th><th>What happens</th><th>Effectivity</th><th /></tr></thead>
                        <tbody>
                          {affected.map((a) => (
                            <tr key={a.id}>
                              <td><span className="font-semibold">{a.object_id}</span>{a.object_label ? <span className="block text-xs text-muted">{a.object_label}</span> : null}<span className="block text-xs text-muted">{objectType(a.object_type)}</span></td>
                              <td>{words(a.disposition)}{a.notes ? <span className="block text-xs text-muted">{a.notes}</span> : null}</td>
                              <td>{a.effectivity_assignment_id ? `Assignment #${a.effectivity_assignment_id}` : <span className="text-muted">On release</span>}</td>
                              <td className="text-right">{editable ? <Button size="small" variant="secondary" disabled={working} aria-label={`Remove ${a.object_id}`} onClick={() => act(() => change.removeAffectedItem(ref, a.id), loadAffected)}>Remove</Button> : null}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : <p className="m-0 text-sm text-muted">No affected items yet. Add the parts and documents this change will revise.</p>}
                </Section>
                {editable ? (
                  <Section title="Add an affected item">
                    <ItemPicker disabled={working} onPick={(p) => setAffectedForm((f) => ({ ...f, object_type: "pdm_item", object_id: p.item_number, object_label: p.name }))} />
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                      <Field label="Item number"><Input value={affectedForm.object_id} onChange={(e) => setAffectedForm({ ...affectedForm, object_id: e.target.value })} placeholder="DEMO-SEAL-004" /></Field>
                      <Field label="What happens to it">
                        <Select value={affectedForm.disposition} onChange={(e) => setAffectedForm({ ...affectedForm, disposition: e.target.value })}>
                          {(vocab.affected_item_dispositions || DEFAULT_VOCAB.affected_item_dispositions).map((v) => <option key={v} value={v}>{words(v)}</option>)}
                        </Select>
                      </Field>
                      <Field label="Notes"><Input value={affectedForm.notes} onChange={(e) => setAffectedForm({ ...affectedForm, notes: e.target.value })} /></Field>
                    </div>
                    <details className="text-sm">
                      <summary className="cursor-pointer text-muted">Not a product data item?</summary>
                      <div className="mt-2 max-w-xs"><Field label="Object type"><Input value={affectedForm.object_type} onChange={(e) => setAffectedForm({ ...affectedForm, object_type: e.target.value })} /></Field></div>
                    </details>
                    <Button className="self-start" size="small" disabled={working || !affectedForm.object_id} onClick={() => act(() => change.addAffectedItem(ref, affectedForm), async () => { setAffectedForm(EMPTY_AFFECTED); await loadAffected(); })}>Add affected item</Button>
                  </Section>
                ) : <p className="m-0 text-sm text-muted">Affected items can be changed only while the order is open.</p>}
              </div>
            </TabsContent>

            <TabsContent value="impact">
              <div className="flex flex-col gap-4">
                <Section title="Where is it used?">
                  <p className="m-0 text-sm text-muted">Find the assemblies that use an item, to see what else this change touches.</p>
                  <div className="flex flex-wrap items-end gap-2">
                    <div className="w-40"><Field label="Object type"><Input value={impactQuery.object_type} onChange={(e) => setImpactQuery({ ...impactQuery, object_type: e.target.value })} /></Field></div>
                    <div className="min-w-48 flex-1"><Field label="Item number"><Input value={impactQuery.object_id} onChange={(e) => setImpactQuery({ ...impactQuery, object_id: e.target.value })} placeholder="DEMO-SEAL-004" /></Field></div>
                    <Button size="small" variant="secondary" disabled={working || !impactQuery.object_id} onClick={() => act(() => change.impact(`?objectType=${encodeURIComponent(impactQuery.object_type)}&objectId=${encodeURIComponent(impactQuery.object_id)}`), setImpact)}>Find affected assemblies</Button>
                  </div>
                  {impact ? (
                    (impact.items || impact.nodes || []).length ? (
                      <ul aria-label="Where used" className="m-0 pl-5 text-sm">
                        {(impact.items || impact.nodes).map((n, i) => <li key={i}>{n.item_number || n.object_id || n.label || n.name || JSON.stringify(n)}{n.name && n.item_number ? <span className="text-muted"> {n.name}</span> : null}</li>)}
                      </ul>
                    ) : <p className="m-0 text-sm text-muted">No assemblies use it, or where-used is not available for this kind of object.</p>
                  ) : null}
                </Section>
                <AiChangeImpactPanel orderNumber={number} orderRef={ref} status={entry.status} affectedItems={affected} onApplied={loadAffected} />
                <AiOrderDecisionProposer orderRef={ref} orderNumber={number} status={entry.status} onApplied={onPropertiesSaved} />
              </div>
            </TabsContent>

            <TabsContent value="history">
              <Section title="History">
                {historyError ? <Banner tone="alert">The history could not be loaded. <Button size="small" variant="secondary" onClick={loadHistory}>Try again</Button></Banner>
                  : history === null ? <p className="m-0 text-sm text-muted">Loading the history…</p>
                  : history.length ? (
                    <ol aria-label="History" className="m-0 flex list-none flex-col gap-3 p-0">
                      {[...history].reverse().map((h) => (
                        <li key={h.id} className="flex gap-3 text-sm">
                          <span className="w-32 shrink-0 tabular-nums text-muted">{when(h.created_at || h.at)}</span>
                          <span><span className="font-semibold">{h.actor || h.username || "System"}</span> {words(h.action).toLowerCase()}{h.status ? <span className="text-muted"> → {words(h.status)}</span> : null}{h.reason || h.details?.reason ? <span className="block text-muted">“{h.reason || h.details.reason}”</span> : null}</span>
                        </li>
                      ))}
                    </ol>
                  ) : <p className="m-0 text-sm text-muted">Nothing has happened yet.</p>}
              </Section>
            </TabsContent>

            <TabsContent value="properties">
              <div className="flex flex-col gap-4">
                <CustomPropertiesPanel onSaved={onPropertiesSaved} kind={`change_${kind}`} recordId={entry.id} label={`${meta.noun} ${number}`} />
                {kind === "order" ? <RecordSharingPanel objectType="change_order" objectId={entry.id} label={`change order ${number}`} /> : null}
              </div>
            </TabsContent>
          </Tabs>
        </div>

        <aside className="grid min-w-0 flex-[1_1_300px] content-start gap-4 sm:grid-cols-2 xl:max-w-sm xl:grid-cols-1">
          <Section title="Summary">
            <KeyValues columns={1} items={[
              { label: "Number", value: number },
              { label: "Status", value: entry.status_label || words(entry.status) },
              ...(kind === "request" ? [
                { label: "Priority", value: <Badge tone={toneOfPriority(entry.priority)} size="small">{words(entry.priority)}</Badge> },
                { label: "Category", value: words(entry.category) },
              ] : []),
              ...(kind === "order" ? [
                { label: "Takes effect", value: [words(entry.effective_strategy) || "Not set", entry.effective_context?.date].filter(Boolean).join(" on ") },
                { label: "Baseline", value: entry.baseline_id ? `#${entry.baseline_id}` : "Made on release" },
              ] : []),
              ...(entry.created_at ? [{ label: "Raised", value: when(entry.created_at) }] : []),
              ...(entry.updated_at ? [{ label: "Last change", value: when(entry.updated_at) }] : []),
            ]} />
          </Section>
          {kind === "order" ? (
            <Section title="Change notices" actions={entry.status_kind === "released" && onNewNotice ? <Button size="small" variant="secondary" onClick={() => onNewNotice(entry)}>New notice</Button> : null}>
              {ownNotices.length ? (
                <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
                  {ownNotices.map((n) => <li key={n.id}><button type="button" aria-label={`Open ${n.notice_number}`} className="cursor-pointer border-0 bg-transparent p-0 font-semibold text-accent hover:underline" onClick={() => onOpenNotice?.(n)}>{n.notice_number}</button> <Badge tone={toneOfKind(n.status_kind)} size="small">{n.status_label || words(n.status)}</Badge></li>)}
                </ul>
              ) : <p className="m-0 text-sm text-muted">{entry.status_kind === "released" ? "None yet. Tell the people who build and buy it." : "A notice can be sent once the order is released."}</p>}
            </Section>
          ) : null}
        </aside>
      </div>
    </div>
  );
}
