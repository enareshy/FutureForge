import React, { useCallback, useEffect, useState } from "react";
import { procurement } from "../../api.js";
import { Badge, Banner, Breadcrumbs, Button, Field, Input, KeyValues, RecordHeader, Section, Select, Steps, Tabs, TabsContent, TabsList, TabsTrigger, toneForStatusKind } from "../../ui/index.ts";
import { money, orderMilestones } from "../orderModel.js";

// One purchase order: what it is and how far it has come at the top, the decision waiting for this person (if any) right under it, then its
// lines and the work done against it (the vendor's dates, receiving, outside processing, amendments) in tabs, with details and history beside.
// Statuses and steps are the customer's own (see "Approval setup"); limits only warn.

const DECISION_VERBS = ["approve", "reject", "return"];
const RECEIVING_VERBS = ["receive_partial", "receive_all"];
const HISTORY_SHOWN = 8;

const lineName = (l) => `${l.line_no} · ${l.item_number || l.description} (${l.received_quantity}/${l.quantity} ${l.uom} received)`;

function TextField({ label, ...props }) {
  return (
    <Field label={label}>
      <Input {...props} />
    </Field>
  );
}

function LineSelect({ label, lines, value, onChange }) {
  return (
    <Field label={label}>
      <Select value={value} onChange={(e) => onChange(e.target.value)}>
        {lines.map((l) => <option key={l.line_no} value={String(l.line_no)}>{lineName(l)}</option>)}
      </Select>
    </Field>
  );
}

const grid = "grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3";

function PrintView({ printing, onBack }) {
  return (
    <div className="print-order flex flex-col gap-3 rounded-ui border border-border bg-surface p-6" aria-label={`Print ${printing.number}`}>
      <h1 className="m-0 text-2xl font-bold">Purchase order {printing.number}{printing.revision ? ` revision ${printing.revision}` : ""}</h1>
      <p className="m-0">Date {printing.date} · {printing.currency}{printing.incoterms ? ` · ${printing.incoterms}` : ""}</p>
      <p className="m-0"><strong>Vendor</strong> {printing.vendor.legal_name || printing.vendor.name} {printing.vendor.tax_id ? `GSTIN ${printing.vendor.tax_id}` : ""} {printing.vendor.address || ""}</p>
      <p className="m-0"><strong>Ship to</strong> {printing.ship_to || printing.ship_to_site?.name || ""}{printing.payment_terms ? ` · Payment ${printing.payment_terms.name}` : ""}</p>
      <table>
        <thead><tr><th>#</th><th>Item</th><th>Quantity</th><th>Price</th><th>Tax</th><th>Total</th><th>Deliveries</th></tr></thead>
        <tbody>{printing.lines.map((l) => <tr key={l.line_no}><td>{l.line_no}</td><td>{l.item || l.description}</td><td>{l.quantity} {l.uom}</td><td>{money(l.unit_price_minor, printing.currency)}</td><td>{l.tax_code || ""}</td><td>{money(l.line_total_minor, printing.currency)}</td><td>{l.deliveries.map((d) => `${d.quantity} by ${d.due_date}`).join(", ")}</td></tr>)}</tbody>
      </table>
      <p className="m-0">Subtotal {money(printing.subtotal_minor, printing.currency)}; CGST {money(printing.tax_split.cgst, printing.currency)}, SGST {money(printing.tax_split.sgst, printing.currency)}, IGST {money(printing.tax_split.igst, printing.currency)}; <strong>Total {money(printing.total_minor, printing.currency)}</strong></p>
      {printing.notes ? <p className="m-0">{printing.notes}</p> : null}
      <div className="flex gap-2">
        <Button onClick={() => window.print()}>Print or save as PDF</Button>
        <Button variant="secondary" onClick={onBack}>Back to the order</Button>
      </div>
    </div>
  );
}

export default function OrderRecord({ number, onBack, onEdit, notify }) {
  const [detail, setDetail] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [decisionReason, setDecisionReason] = useState("");
  const [stepReason, setStepReason] = useState("");
  const [revisionReason, setRevisionReason] = useState("");
  const [printing, setPrinting] = useState(null);
  const [tab, setTab] = useState("lines");
  const [allHistory, setAllHistory] = useState(false);
  // An empty line means "the first line".
  const [ack, setAck] = useState({ line_no: "", confirmed_date: "", note: "" });
  const [receipt, setReceipt] = useState({ line: "", quantity: "", lot_number: "", location: "", delivery_note: "", certificate: "" });
  const [asn, setAsn] = useState({ asn_number: "", line_no: "", quantity: "", lot_number: "" });
  const [amend, setAmend] = useState({ line_no: "", quantity: "", price: "", reason: "" });
  const [sendOut, setSendOut] = useState({ line: "", lot_number: "", quantity: "", location: "" });
  const [backIn, setBackIn] = useState({ line: "", accepted: "", rejected: "", reject_reason: "", lot_number: "", location: "", complete: false, short_close_reason: "" });

  const load = useCallback(async () => {
    try {
      setDetail(await procurement.order(number));
      setLoadError("");
    } catch (e) {
      setLoadError(e.message);
    }
  }, [number]);
  useEffect(() => {
    setDetail(null);
    setPrinting(null);
    setTab("lines");
    load();
  }, [load]);

  async function run(action, done = "") {
    setBusy(true);
    setError("");
    try {
      const result = await action();
      if (done) notify(done);
      return result;
    } catch (e) {
      setError(e.message);
      return null;
    } finally {
      setBusy(false);
    }
  }

  const crumbs = <Breadcrumbs items={[{ label: "Procurement" }, { label: "Purchase orders", onClick: onBack }, { label: number }]} />;
  if (loadError) return <div className="flex flex-col gap-4">{crumbs}<Banner tone="alert" title="This order could not be opened.">{loadError} <Button variant="secondary" size="small" onClick={load}>Try again</Button></Banner></div>;
  if (!detail) return <div className="flex flex-col gap-4">{crumbs}<p className="text-muted">Loading {number}…</p></div>;
  if (printing) return <div className="flex flex-col gap-4">{crumbs}<PrintView printing={printing} onBack={() => setPrinting(null)} /></div>;

  const cur = detail.currency;
  const lines = detail.lines || [];
  const first = String(lines[0]?.line_no ?? 1);
  const stage = detail.my_stage?.can_decide ? detail.my_stage : null;
  const revStage = detail.my_revision_stage?.can_decide ? detail.my_revision_stage : null;
  const pendingRevision = detail.revisions?.find((r) => r.state === "PENDING");
  const sent = Boolean(detail.sent_at) || detail.mode === "ERP";
  const hasOutside = lines.some((l) => l.outside);
  const canAmend = detail.approved_at && detail.mode !== "ERP" && !pendingRevision && !["closed-negative", "done"].includes(detail.status_kind);
  const steps = (detail.steps || []).filter((s) => !DECISION_VERBS.includes(s.verb) && !RECEIVING_VERBS.includes(s.verb));
  const history = [...(detail.history || [])].reverse();

  const decide = async (decision) => {
    const r = await run(() => procurement.decideOrder(detail.number, { decision, reason: decisionReason }), `Order ${decision === "approve" ? "approved at this stage" : decision === "reject" ? "rejected" : "returned"}`);
    if (r) {
      setDetail(r);
      setDecisionReason("");
    }
  };
  const decideRevision = async (decision) => {
    const r = await run(() => procurement.decideRevision(detail.number, pendingRevision.revision_no, { decision, reason: revisionReason }), decision === "approve" ? "Amendment approved at this stage" : "Amendment rejected");
    if (r) {
      setDetail(r);
      setRevisionReason("");
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {crumbs}
      <RecordHeader
        title={`${detail.number}${detail.revision ? ` (revision ${detail.revision})` : ""}`}
        status={<Badge tone={toneForStatusKind(detail.status_kind)}>{detail.status_label || detail.status}</Badge>}
        meta={
          <>
            {detail.vendor_code} {detail.vendor_name} · {money(detail.subtotal_minor, cur)} + tax {money(detail.tax_minor, cur)} = <strong className="text-foreground">{money(detail.total_minor, cur)}</strong>
            {detail.source_kind && detail.source_kind !== "MANUAL" ? ` · from ${detail.source_kind.toLowerCase()} ${detail.source_ref}` : ""}
            {detail.erp_reference ? ` · ERP ${detail.erp_reference}` : ""}
          </>
        }
        actions={
          <>
            {steps.map((s, i) => (
              <Button key={s.code} variant={i === 0 ? "primary" : "secondary"} size="small" disabled={busy} onClick={async () => { const r = await run(() => procurement.orderStep(detail.number, s.code, { reason: stepReason }), "Done"); if (r) { setDetail(r); setStepReason(""); } }}>
                {s.label}
              </Button>
            ))}
            {detail.editable ? <Button variant="secondary" size="small" onClick={onEdit}>Edit</Button> : null}
            <Button variant="secondary" size="small" onClick={async () => { try { setPrinting(await procurement.orderPrint(detail.number)); } catch (e) { setError(e.message); } }}>Print order</Button>
          </>
        }
      >
        <Steps label="Order progress" steps={orderMilestones(detail)} />
        {steps.some((s) => s.requires_reason) ? <div className="max-w-xl"><TextField label="Reason for the step (when it asks for one)" value={stepReason} onChange={(e) => setStepReason(e.target.value)} /></div> : null}
      </RecordHeader>

      {error ? <Banner tone="alert" onClose={() => setError("")}>{error}</Banner> : null}
      {detail.warnings?.length ? (
        <Banner tone="attention" title="Check before it goes further">
          <ul aria-label="Warnings" className="m-0 mt-1 list-disc pl-5">{detail.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
        </Banner>
      ) : null}

      {stage ? (
        <Section title={`Your decision: ${stage.label}`} className="border-2 border-accent" aria-label="Your decision">
          <TextField label="Reason (needed to reject or return)" value={decisionReason} onChange={(e) => setDecisionReason(e.target.value)} />
          <div className="flex flex-wrap gap-2">
            <Button disabled={busy} onClick={() => decide("approve")}>Approve</Button>
            <Button variant="secondary" disabled={busy} onClick={() => decide("return")}>Return for changes</Button>
            <Button variant="danger" disabled={busy} onClick={() => decide("reject")}>Reject</Button>
          </div>
        </Section>
      ) : null}

      {pendingRevision ? (
        <Section title={`Amendment ${pendingRevision.revision_no} waits for approval (${pendingRevision.change_percent}% change)`} aria-label="Pending amendment" className={revStage ? "border-2 border-accent" : undefined}>
          {pendingRevision.reason ? <p className="m-0 text-sm">{pendingRevision.reason}</p> : null}
          <KeyValues columns={3} items={[
            { label: "Order total was", value: money(pendingRevision.total_before_minor, cur) },
            { label: "Order total would be", value: pendingRevision.total_after_minor ? money(pendingRevision.total_after_minor, cur) : "" },
            { label: "Change", value: `${pendingRevision.change_percent}%` },
          ]} />
          {revStage ? (
            <>
              <TextField label="Reason for the amendment decision" value={revisionReason} onChange={(e) => setRevisionReason(e.target.value)} />
              <div className="flex flex-wrap gap-2">
                <Button disabled={busy} onClick={() => decideRevision("approve")}>Approve amendment</Button>
                <Button variant="danger" disabled={busy} onClick={() => decideRevision("reject")}>Reject amendment</Button>
              </div>
            </>
          ) : null}
        </Section>
      ) : null}

      {detail.projects?.length ? (
        <p className="m-0 text-sm" aria-label="For projects">
          {"For projects: "}
          {detail.projects.map((p, i) => (
            <span key={p.project.number}>{i ? "; " : ""}<a href={`/projects/${p.project.number}`}>{p.project.number}</a> {p.project.name} (planned {p.planned_quantity}, used {p.used_quantity})</span>
          ))}
        </p>
      ) : null}
      <div className="flex flex-wrap items-start gap-4">
        <div className="min-w-0 flex-[999_1_560px]">
          <Tabs value={tab} onValueChange={setTab}>
            <TabsList aria-label="Order sections">
              <TabsTrigger value="lines">Lines</TabsTrigger>
              {sent ? <TabsTrigger value="vendor">Vendor &amp; receiving</TabsTrigger> : null}
              {hasOutside ? <TabsTrigger value="outside">Outside processing</TabsTrigger> : null}
              {canAmend || detail.revisions?.length ? <TabsTrigger value="amend">Amendments</TabsTrigger> : null}
            </TabsList>

            <TabsContent value="lines">
              <div className="overflow-x-auto rounded-ui border border-border bg-surface">
                <table aria-label="Order lines">
                  <thead><tr><th>#</th><th>Item or service</th><th style={{ textAlign: "right" }}>Quantity</th><th style={{ textAlign: "right" }}>Received</th><th style={{ textAlign: "right" }}>Unit price</th><th style={{ textAlign: "right" }}>Tax</th><th style={{ textAlign: "right" }}>Total</th><th>Deliveries</th></tr></thead>
                  <tbody>
                    {lines.map((l) => (
                      <tr key={l.id}>
                        <td>{l.line_no}</td>
                        <td>
                          <div className="font-semibold">{l.item_number || l.description}</div>
                          {l.outside ? <div className="text-xs text-muted">Outside: {l.outside.work_order} {l.outside.operation}, sent {l.outside.sent}, at vendor {l.outside.at_vendor}</div> : null}
                        </td>
                        <td style={{ textAlign: "right" }}>{l.quantity} {l.uom}</td>
                        <td style={{ textAlign: "right" }}>{l.received_quantity}</td>
                        <td style={{ textAlign: "right" }}>{money(l.unit_price_minor, cur)}</td>
                        <td style={{ textAlign: "right" }}>{money(l.tax_minor, cur)}</td>
                        <td style={{ textAlign: "right" }}>{money(l.line_total_minor, cur)}</td>
                        <td>{l.schedules.map((s) => `${s.quantity} on ${s.due_date}${s.confirmed_date ? ` (confirmed ${s.confirmed_date})` : ""}`).join("; ")}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot><tr><td /><td>Total</td><td /><td /><td /><td style={{ textAlign: "right" }}>{money(detail.tax_minor, cur)}</td><td style={{ textAlign: "right" }}>{money(detail.total_minor, cur)}</td><td /></tr></tfoot>
                </table>
              </div>
            </TabsContent>

            {sent ? (
              <TabsContent value="vendor">
                <Section title="The vendor's dates">
                  <div className={grid}>
                    <LineSelect label="Confirmed line" lines={lines} value={ack.line_no || first} onChange={(v) => setAck({ ...ack, line_no: v })} />
                    <TextField label="Confirmed date" type="date" value={ack.confirmed_date} onChange={(e) => setAck({ ...ack, confirmed_date: e.target.value })} />
                    <TextField label="Vendor's note" value={ack.note} onChange={(e) => setAck({ ...ack, note: e.target.value })} />
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button size="small" disabled={busy || !ack.confirmed_date} onClick={async () => { const r = await run(() => procurement.acknowledgeOrder(detail.number, { confirmations: [{ line_no: Number(ack.line_no || first), confirmed_date: ack.confirmed_date }], note: ack.note }), "Vendor's dates recorded"); if (r) { setDetail(r); setAck({ line_no: "", confirmed_date: "", note: "" }); } }}>Record acknowledgement</Button>
                    <Button variant="secondary" size="small" disabled={busy} onClick={async () => { const r = await run(() => procurement.remindVendor(detail.number), "Reminder recorded"); if (r) setDetail(r); }}>Remind vendor</Button>
                  </div>
                </Section>

                <Section title="Receive goods">
                  <div className={grid}>
                    <LineSelect label="Receive line" lines={lines} value={receipt.line || first} onChange={(v) => setReceipt({ ...receipt, line: v })} />
                    <TextField label="Quantity received" type="number" value={receipt.quantity} onChange={(e) => setReceipt({ ...receipt, quantity: e.target.value })} />
                    <TextField label="Lot number" value={receipt.lot_number} onChange={(e) => setReceipt({ ...receipt, lot_number: e.target.value })} />
                    <TextField label="Stock location" value={receipt.location} onChange={(e) => setReceipt({ ...receipt, location: e.target.value })} />
                    <TextField label="Delivery note number" value={receipt.delivery_note} onChange={(e) => setReceipt({ ...receipt, delivery_note: e.target.value })} />
                    <TextField label="Certificate of conformance (file reference)" value={receipt.certificate} onChange={(e) => setReceipt({ ...receipt, certificate: e.target.value })} />
                  </div>
                  <Button size="small" className="self-start" disabled={busy || !receipt.quantity || !receipt.lot_number} onClick={async () => {
                    const r = await run(() => procurement.receiveOrder(detail.number, { line: Number(receipt.line || first), quantity: Number(receipt.quantity), lot_number: receipt.lot_number, ...(receipt.location ? { location: receipt.location } : {}), ...(receipt.delivery_note ? { delivery_note: receipt.delivery_note } : {}), ...(receipt.certificate ? { certificate: receipt.certificate } : {}) }), "Goods received");
                    if (r) {
                      setDetail(r);
                      setReceipt({ ...receipt, quantity: "", lot_number: "", delivery_note: "", certificate: "" });
                      if (r.receipt_warnings?.length) notify(`Received.${r.inspection_id ? ` Held for inspection ${r.inspection_id}.` : ""} Note: ${r.receipt_warnings.join("; ")}`);
                    }
                  }}>Receive</Button>
                </Section>

                <Section title="Advance shipping notice from the vendor">
                  <div className={grid}>
                    <TextField label="Notice number" value={asn.asn_number} onChange={(e) => setAsn({ ...asn, asn_number: e.target.value })} />
                    <LineSelect label="Notice: line" lines={lines} value={asn.line_no || first} onChange={(v) => setAsn({ ...asn, line_no: v })} />
                    <TextField label="Notice: quantity" type="number" value={asn.quantity} onChange={(e) => setAsn({ ...asn, quantity: e.target.value })} />
                    <TextField label="Notice: lot" value={asn.lot_number} onChange={(e) => setAsn({ ...asn, lot_number: e.target.value })} />
                  </div>
                  <Button variant="secondary" size="small" className="self-start" disabled={busy || !asn.quantity} onClick={async () => { const r = await run(() => procurement.addAsn(detail.number, { asn_number: asn.asn_number, lines: [{ line_no: Number(asn.line_no || first), quantity: Number(asn.quantity), ...(asn.lot_number ? { lot_number: asn.lot_number } : {}) }] }), "Advance shipping notice recorded"); if (r) setAsn({ asn_number: "", line_no: "", quantity: "", lot_number: "" }); }}>Record advance notice</Button>
                </Section>
              </TabsContent>
            ) : null}

            {hasOutside ? (
              <TabsContent value="outside" aria-label="Outside processing">
                <Section title="Send material to the vendor">
                  <div className={grid}>
                    <LineSelect label="Send: line" lines={lines.filter((l) => l.outside)} value={sendOut.line || String(lines.find((l) => l.outside)?.line_no)} onChange={(v) => setSendOut({ ...sendOut, line: v })} />
                    <TextField label="Send: lot" value={sendOut.lot_number} onChange={(e) => setSendOut({ ...sendOut, lot_number: e.target.value })} />
                    <TextField label="Send: quantity" type="number" value={sendOut.quantity} onChange={(e) => setSendOut({ ...sendOut, quantity: e.target.value })} />
                    <TextField label="Send: from location" value={sendOut.location} onChange={(e) => setSendOut({ ...sendOut, location: e.target.value })} />
                  </div>
                  <Button size="small" className="self-start" disabled={busy || !sendOut.quantity || !sendOut.location} onClick={async () => {
                    const line = sendOut.line || String(lines.find((l) => l.outside)?.line_no);
                    const r = await run(() => procurement.sendOutside(detail.number, { line: Number(line), quantity: Number(sendOut.quantity), location: sendOut.location, ...(sendOut.lot_number ? { lot_number: sendOut.lot_number } : {}) }), "Material sent to the vendor");
                    if (r) {
                      setDetail(r);
                      setSendOut({ ...sendOut, quantity: "" });
                      if (r.outside_warnings?.length) notify(`Sent. Note: ${r.outside_warnings.join("; ")}`);
                    }
                  }}>Send material to the vendor</Button>
                </Section>
                <Section title="Receive parts back">
                  <div className={grid}>
                    <LineSelect label="Back: line" lines={lines.filter((l) => l.outside)} value={backIn.line || String(lines.find((l) => l.outside)?.line_no)} onChange={(v) => setBackIn({ ...backIn, line: v })} />
                    <TextField label="Back: good parts" type="number" value={backIn.accepted} onChange={(e) => setBackIn({ ...backIn, accepted: e.target.value })} />
                    <TextField label="Back: spoiled parts" type="number" value={backIn.rejected} onChange={(e) => setBackIn({ ...backIn, rejected: e.target.value })} />
                    <TextField label="Why they were spoiled" value={backIn.reject_reason} onChange={(e) => setBackIn({ ...backIn, reject_reason: e.target.value })} />
                    <TextField label="Back: lot of the processed parts" value={backIn.lot_number} onChange={(e) => setBackIn({ ...backIn, lot_number: e.target.value })} />
                    <TextField label="Back: to location" value={backIn.location} onChange={(e) => setBackIn({ ...backIn, location: e.target.value })} />
                  </div>
                  <label className="flex items-center gap-2 text-sm font-semibold">
                    <input type="checkbox" checked={backIn.complete} onChange={(e) => setBackIn({ ...backIn, complete: e.target.checked })} /> Close the operation short
                  </label>
                  {backIn.complete ? <TextField label="Why it is closed short" value={backIn.short_close_reason} onChange={(e) => setBackIn({ ...backIn, short_close_reason: e.target.value })} /> : null}
                  <Button size="small" className="self-start" disabled={busy || (!backIn.accepted && !backIn.rejected)} onClick={async () => {
                    const line = backIn.line || String(lines.find((l) => l.outside)?.line_no);
                    const r = await run(() => procurement.returnOutside(detail.number, { line: Number(line), accepted: Number(backIn.accepted || 0), rejected: Number(backIn.rejected || 0), ...(backIn.reject_reason ? { reject_reason: backIn.reject_reason } : {}), ...(backIn.lot_number ? { lot_number: backIn.lot_number } : {}), ...(backIn.location ? { location: backIn.location } : {}), ...(backIn.complete ? { complete: true, short_close_reason: backIn.short_close_reason } : {}) }), "");
                    if (r) {
                      setDetail(r);
                      setBackIn({ ...backIn, accepted: "", rejected: "", reject_reason: "", lot_number: "" });
                      notify(`Received back. ${r.operation?.completed ? `Operation ${r.operation.code} of ${r.operation.work_order} is complete. ` : ""}${r.non_conformance_suggested ? "Parts were spoiled: raise a non-conformance. " : ""}${r.outside_warnings?.length ? `Note: ${r.outside_warnings.join("; ")}` : ""}`.trim());
                    }
                  }}>Receive parts back</Button>
                </Section>
              </TabsContent>
            ) : null}

            {canAmend || detail.revisions?.length ? (
              <TabsContent value="amend">
                {canAmend ? (
                  <Section title="Amend this order">
                    <div className={grid}>
                      <LineSelect label="Amend line" lines={lines} value={amend.line_no || first} onChange={(v) => setAmend({ ...amend, line_no: v })} />
                      <TextField label="New quantity" type="number" placeholder={`Now ${lines.find((l) => String(l.line_no) === (amend.line_no || first))?.quantity ?? ""}`} value={amend.quantity} onChange={(e) => setAmend({ ...amend, quantity: e.target.value })} />
                      <TextField label="New unit price" type="number" step="0.01" value={amend.price} onChange={(e) => setAmend({ ...amend, price: e.target.value })} />
                    </div>
                    <TextField label="Reason for the amendment" value={amend.reason} onChange={(e) => setAmend({ ...amend, reason: e.target.value })} />
                    <Button size="small" className="self-start" disabled={busy || !amend.reason || (!amend.quantity && !amend.price)} onClick={async () => {
                      const r = await run(() => procurement.amendOrder(detail.number, { reason: amend.reason, lines: [{ line_no: Number(amend.line_no || first), ...(amend.quantity ? { quantity: Number(amend.quantity) } : {}), ...(amend.price ? { unit_price: Number(amend.price) } : {}) }] }), "");
                      if (r) {
                        setDetail(r);
                        setAmend({ line_no: "", quantity: "", price: "", reason: "" });
                        notify(r.amendment.state === "PENDING" ? `Amendment ${r.amendment.revision_no} (${r.amendment.change_percent}%) waits for approval` : `Amendment ${r.amendment.revision_no} applied`);
                      }
                    }}>Amend</Button>
                  </Section>
                ) : null}
                {detail.revisions?.length ? (
                  <Section title="Revisions">
                    <ul aria-label="Revisions" className="m-0 flex list-none flex-col gap-2 p-0 text-sm">
                      {detail.revisions.map((r) => (
                        <li key={r.revision_no} className="rounded-ui border border-border p-3">
                          <div className="font-semibold">Revision {r.revision_no}: {r.state.toLowerCase()}, {r.change_percent}%</div>
                          <div className="text-muted">{money(r.total_before_minor, cur)} → {r.total_after_minor ? money(r.total_after_minor, cur) : "pending"}: {r.reason}</div>
                        </li>
                      ))}
                    </ul>
                  </Section>
                ) : null}
              </TabsContent>
            ) : null}
          </Tabs>
        </div>

        {/* Beside the tabs on a wide window; under them, across the full width in two columns, on a narrower one. */}
        <aside className="grid min-w-0 flex-[1_1_300px] content-start gap-4 sm:grid-cols-2 xl:max-w-sm xl:grid-cols-1">
          <Section title="Details">
            <KeyValues items={[
              { label: "Vendor", value: `${detail.vendor_code} ${detail.vendor_name}` },
              { label: "Currency", value: cur },
              { label: "Incoterms", value: detail.incoterms },
              { label: "Ship to", value: detail.ship_to },
              { label: "Source", value: detail.source_kind && detail.source_kind !== "MANUAL" ? `${detail.source_kind.toLowerCase()} ${detail.source_ref}` : "Entered by hand" },
              { label: "ERP reference", value: detail.erp_reference },
            ]} />
            {detail.notes ? <p className="m-0 text-sm"><span className="font-semibold text-muted">Notes to the vendor: </span>{detail.notes}</p> : null}
          </Section>
          {detail.stages?.length ? (
            <Section title="Approvals">
              <ol aria-label="Approval stages" className="m-0 flex list-none flex-col gap-2 p-0 text-sm">
                {detail.stages.map((s) => (
                  <li key={s.id} className="flex flex-wrap items-center justify-between gap-2">
                    <span>{s.revision_no ? `Amendment ${s.revision_no}` : `Round ${s.round}`}, {s.label} <span className="text-muted">({s.role})</span>{s.reason ? <span className="block text-xs text-muted">{s.reason}</span> : null}</span>
                    <Badge size="small" tone={/approved/i.test(s.state) ? "good" : /reject/i.test(s.state) ? "alert" : /pending/i.test(s.state) ? "attention" : "neutral"}>{s.state}</Badge>
                  </li>
                ))}
              </ol>
            </Section>
          ) : null}
          <Section title="History">
            <ul aria-label="History" className="m-0 flex list-none flex-col gap-3 p-0 text-sm">
              {(allHistory ? history : history.slice(0, HISTORY_SHOWN)).map((h) => (
                <li key={h.id} className="flex gap-2">
                  <span aria-hidden="true" className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-muted" />
                  <span>
                    <span>{h.actor || "system"}: {h.action.toLowerCase().replace(/_/g, " ")}{h.details?.reason ? ` (${h.details.reason})` : ""}</span>
                    <span className="block text-xs text-muted">{h.at}</span>
                  </span>
                </li>
              ))}
            </ul>
            {history.length > HISTORY_SHOWN ? <Button variant="ghost" size="small" className="self-start" onClick={() => setAllHistory((a) => !a)}>{allHistory ? "Show fewer" : `Show all ${history.length}`}</Button> : null}
          </Section>
        </aside>
      </div>
    </div>
  );
}
