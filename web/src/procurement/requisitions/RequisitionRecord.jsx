import React, { useCallback, useEffect, useState } from "react";
import { procurement } from "../../api.js";
import { Badge, Banner, Breadcrumbs, Button, Field, Input, KeyValues, MenuButton, RecordHeader, Section, Steps, Tabs, TabsContent, TabsList, TabsTrigger, Textarea } from "../../ui/index.ts";
import { formatMoney } from "../currency.js";
import { DECISION_VERBS, STAGE_STEP, STAGE_WORD, toneOfKind } from "./requisitionModel.js";
import { localStamp } from "../../ui/time.ts";

// One requisition: the next steps in the header, a decision card when a stage waits for you, then tabs for the lines, the approval
// route, attachments and history, with a summary beside them. Steps and who may decide come from the server.

const when = (v) => (v ? localStamp(v) : "");
const words = (action) => action.toLowerCase().replace(/_/g, " ");

export default function RequisitionRecord({ number, onBack, onEdit, onOpen, onChanged, notify }) {
  const [view, setView] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState("lines");
  const [decision, setDecision] = useState("");
  const [step, setStep] = useState(null);
  const [reason, setReason] = useState("");
  const [attachment, setAttachment] = useState({ title: "", file_reference: "" });

  const load = useCallback(async () => {
    setLoadError("");
    try {
      setView(await procurement.requisition(number));
    } catch (err) {
      setLoadError(err.message);
    }
  }, [number]);
  useEffect(() => { load(); }, [load]);

  async function run(action, message) {
    setBusy(true);
    setError("");
    try {
      const result = await action();
      if (message) notify(message);
      return result || true;
    } catch (err) {
      setError(err.message);
      return null;
    } finally {
      setBusy(false);
    }
  }

  const crumbs = <Breadcrumbs items={[{ label: "Procurement" }, { label: "Requisitions", onClick: onBack }, { label: number }]} />;
  if (loadError) return <div className="flex flex-col gap-4">{crumbs}<Banner tone="alert" title="This requisition could not be opened.">{loadError} <Button variant="secondary" size="small" onClick={load}>Try again</Button></Banner></div>;
  if (!view) return <div className="flex flex-col gap-4">{crumbs}<p className="text-muted">Loading the requisition…</p></div>;

  const after = async (result, message) => {
    if (!result) return;
    setView(typeof result === "object" && result.number ? result : await procurement.requisition(number));
    setReason("");
    setStep(null);
    setDecision("");
    onChanged();
    if (message) notify(message);
  };

  const decide = async (verb) => {
    const r = await run(() => procurement.decideRequisition(number, { decision: verb, reason }));
    await after(r, verb === "approve" ? "Approved at your step" : verb === "reject" ? "Requisition rejected" : "Returned for changes");
  };
  const takeStep = async (s) => {
    const r = await run(() => procurement.requisitionStep(number, s.code, { reason }));
    await after(r, `${s.label}: done`);
  };

  const steps = (view.steps || []).filter((s) => !DECISION_VERBS.includes(s.verb));
  const round = Math.max(0, ...(view.stages || []).map((s) => s.round));
  const thisRound = (view.stages || []).filter((s) => s.round === round);
  const mine = view.my_stage?.can_decide ? view.my_stage : null;
  const needsReason = decision === "reject" || decision === "return";

  const more = [
    { label: "Copy into a new draft", onSelect: async () => { const r = await run(() => procurement.copyRequisition(number), "Copied into a new draft"); if (r?.number) { onChanged(); onOpen(r.number); } } },
    { label: "Save as template", hint: "Start later requisitions from it", onSelect: async () => { if (await run(() => procurement.saveRequisitionTemplate(number, { name: view.title }), "Saved as a template")) onChanged(); } },
  ];

  return (
    <div className="flex flex-col gap-4">
      {crumbs}
      <RecordHeader
        title={view.title || view.number}
        status={<Badge tone={toneOfKind(view.status_kind)}>{view.status_label || view.status}</Badge>}
        meta={<>{view.number} · {formatMoney(view.total_minor, view.currency)}{view.need_by ? ` · need by ${view.need_by}` : ""}</>}
        actions={<>
          {steps.map((s, i) => (
            <Button key={s.code} size="small" variant={i === 0 && !s.requires_reason ? "primary" : "secondary"} disabled={busy} onClick={() => (s.requires_reason ? setStep(s) : takeStep(s))}>{s.label}</Button>
          ))}
          {view.editable ? <Button size="small" variant="secondary" onClick={onEdit}>Edit</Button> : null}
          <MenuButton label="More" items={more} />
        </>}
      >
        {step ? (
          <div className="flex max-w-xl flex-col gap-2 rounded-ui border border-solid border-border bg-surface-2 p-3">
            <Field label={`Why “${step.label}”?`}><Textarea value={reason} onChange={(e) => setReason(e.target.value)} autoFocus /></Field>
            <div className="flex gap-2">
              <Button size="small" disabled={busy || !reason.trim()} onClick={() => takeStep(step)}>{step.label}</Button>
              <Button size="small" variant="secondary" onClick={() => { setStep(null); setReason(""); }}>Cancel</Button>
            </div>
          </div>
        ) : null}
      </RecordHeader>

      {error ? <Banner tone="alert" onClose={() => setError("")}>{error}</Banner> : null}

      {mine ? (
        <section aria-label="Your decision" className="flex flex-col gap-3 rounded-ui border border-solid border-accent bg-surface p-5">
          <div>
            <h2 className="m-0 text-base font-semibold">Waiting for your decision: {mine.label}</h2>
            <p className="m-0 mt-1 text-sm text-muted">{formatMoney(view.total_minor, view.currency)} across {view.lines.length} line{view.lines.length === 1 ? "" : "s"}.{mine.on_behalf_of ? " You are deciding as a deputy." : ""}</p>
          </div>
          {needsReason ? (
            <Field label={decision === "reject" ? "Why reject it?" : "What should be changed?"}><Textarea value={reason} onChange={(e) => setReason(e.target.value)} autoFocus /></Field>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {needsReason ? (
              <>
                <Button variant={decision === "reject" ? "danger" : "primary"} disabled={busy || !reason.trim()} onClick={() => decide(decision)}>{decision === "reject" ? "Reject" : "Return for changes"}</Button>
                <Button variant="secondary" onClick={() => { setDecision(""); setReason(""); }}>Cancel</Button>
              </>
            ) : (
              <>
                <Button disabled={busy} onClick={() => decide("approve")}>Approve</Button>
                <Button variant="secondary" disabled={busy} onClick={() => setDecision("return")}>Return for changes</Button>
                <Button variant="secondary" disabled={busy} onClick={() => setDecision("reject")}>Reject</Button>
              </>
            )}
          </div>
        </section>
      ) : null}

      {view.warnings?.length ? (
        <Banner tone="attention" title="Check before sending">
          <ul aria-label="Warnings" className="m-0 mt-1 list-disc pl-5">{view.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
        </Banner>
      ) : null}
      {view.consolidated_into ? <Banner tone="info">Being sourced in {view.consolidated_into}.</Banner> : null}

      <div className="flex flex-wrap items-start gap-4">
        <div className="min-w-0 flex-[999_1_560px]">
          <Tabs value={tab} onValueChange={setTab}>
            <TabsList aria-label="Requisition sections">
              <TabsTrigger value="lines">Lines ({view.lines.length})</TabsTrigger>
              <TabsTrigger value="approval">Approval</TabsTrigger>
              <TabsTrigger value="attachments">Attachments {view.attachments.length ? `(${view.attachments.length})` : ""}</TabsTrigger>
              <TabsTrigger value="history">History</TabsTrigger>
            </TabsList>

            <TabsContent value="lines">
              <Section title="Lines">
                <div className="overflow-x-auto">
                  <table aria-label="Lines">
                    <thead><tr><th>#</th><th>Item or service</th><th className="text-right">Quantity</th><th className="text-right">Unit price</th><th className="text-right">Line total</th></tr></thead>
                    <tbody>
                      {view.lines.map((l) => (
                        <tr key={l.id}>
                          <td className="text-muted">{l.line_no}</td>
                          <td>
                            <span className="font-semibold">{l.item_number || l.description}</span>
                            {l.item_name || (l.item_number && l.description) ? <span className="block text-xs text-muted">{l.item_name || l.description}</span> : null}
                            {l.vendor_code ? <span className="block text-xs text-muted">Suggested vendor {l.vendor_code}</span> : null}
                          </td>
                          <td className="text-right tabular-nums">{l.quantity} {l.uom}</td>
                          <td className="text-right tabular-nums">{formatMoney(l.price_minor, l.currency)}</td>
                          <td className="text-right font-semibold tabular-nums">{formatMoney(l.line_total_minor, l.currency)}</td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot><tr><td /><td className="font-semibold">Total</td><td /><td /><td className="text-right font-semibold tabular-nums">{formatMoney(view.total_minor, view.currency)}</td></tr></tfoot>
                  </table>
                </div>
              </Section>
            </TabsContent>

            <TabsContent value="approval">
              <Section title={round > 1 ? `Approval, round ${round}` : "Approval"}>
                {thisRound.length ? (
                  <>
                    <Steps label="Approval route" steps={thisRound.map((s) => ({ label: s.label, state: STAGE_STEP[s.state] || "todo", hint: `${s.role} · ${STAGE_WORD[s.state] || s.state}` }))} />
                    {thisRound.some((s) => s.reason) ? (
                      <ul className="m-0 list-none p-0 text-sm">{thisRound.filter((s) => s.reason).map((s) => <li key={s.id}><span className="font-semibold">{s.label}:</span> {s.reason}</li>)}</ul>
                    ) : null}
                  </>
                ) : <p className="m-0 text-sm text-muted">Not sent for approval yet. The route is worked out from the value and cost centre when you send it.</p>}
                {round > 1 ? (
                  <details className="text-sm">
                    <summary className="cursor-pointer text-muted">Earlier rounds</summary>
                    <ol aria-label="Approval stages" className="m-0 mt-2 pl-5">
                      {view.stages.filter((s) => s.round < round).map((s) => <li key={s.id}>Round {s.round}, {s.label} ({s.role}): {STAGE_WORD[s.state] || s.state}{s.reason ? ` (${s.reason})` : ""}</li>)}
                    </ol>
                  </details>
                ) : null}
              </Section>
            </TabsContent>

            <TabsContent value="attachments">
              <div className="flex flex-col gap-4">
                <Section title="Attachments">
                  {view.attachments.length ? (
                    <ul className="m-0 flex list-none flex-col gap-2 p-0">
                      {view.attachments.map((a) => (
                        <li key={a.id} className="flex items-center justify-between gap-3 border-0 border-b border-solid border-border pb-2">
                          <span><span className="font-semibold">{a.title || a.file_reference}</span><span className="block text-xs text-muted">{a.file_reference}</span></span>
                          <button className="btn ghost" disabled={busy} onClick={async () => { if (await run(() => procurement.removeRequisitionAttachment(number, a.id), "Attachment removed")) load(); }}>Remove</button>
                        </li>
                      ))}
                    </ul>
                  ) : <p className="m-0 text-sm text-muted">No attachments. Add quotes, drawings or specifications the approver should see.</p>}
                </Section>
                <Section title="Add an attachment">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <Field label="Title"><Input value={attachment.title} onChange={(e) => setAttachment({ ...attachment, title: e.target.value })} /></Field>
                    <Field label="File reference"><Input value={attachment.file_reference} onChange={(e) => setAttachment({ ...attachment, file_reference: e.target.value })} placeholder="Document number or link" /></Field>
                  </div>
                  <Button className="mt-1 self-start" size="small" disabled={busy || !attachment.file_reference.trim()} onClick={async () => { if (await run(() => procurement.addRequisitionAttachment(number, attachment), "Attached")) { setAttachment({ title: "", file_reference: "" }); load(); } }}>Add attachment</Button>
                </Section>
              </div>
            </TabsContent>

            <TabsContent value="history">
              <Section title="History">
                {view.history.length ? (
                  <ol aria-label="History" className="m-0 flex list-none flex-col gap-3 p-0">
                    {[...view.history].reverse().map((h) => (
                      <li key={h.id} className="flex gap-3 text-sm">
                        <span className="w-32 shrink-0 tabular-nums text-muted">{when(h.at)}</span>
                        <span><span className="font-semibold">{h.actor || "System"}</span> {words(h.action)}{h.details?.reason ? <span className="block text-muted">“{h.details.reason}”</span> : null}</span>
                      </li>
                    ))}
                  </ol>
                ) : <p className="m-0 text-sm text-muted">Nothing has happened yet.</p>}
              </Section>
            </TabsContent>
          </Tabs>
        </div>

        <aside className="grid min-w-0 flex-[1_1_300px] content-start gap-4 sm:grid-cols-2 xl:max-w-sm xl:grid-cols-1">
          <Section title="Summary">
            <KeyValues columns={1} items={[
              { label: "Value", value: <span className="font-semibold">{formatMoney(view.total_minor, view.currency)}</span> },
              { label: "Need by", value: view.need_by || "Not set" },
              { label: "Cost centre", value: view.cost_centre ? `${view.cost_centre.code} ${view.cost_centre.name}` : "None" },
              { label: "Project", value: view.project || "None" },
              { label: "Submitted", value: when(view.submitted_at) || "Not yet" },
              { label: "Approved", value: when(view.approved_at) || "Not yet" },
            ]} />
          </Section>
          {view.reason ? <Section title="Why it is needed"><p className="m-0 text-sm">{view.reason}</p></Section> : null}
        </aside>
      </div>
    </div>
  );
}
