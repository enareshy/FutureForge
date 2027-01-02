import React, { useCallback, useEffect, useState } from "react";
import { procurement } from "../../api.js";
import { Badge, Banner, Breadcrumbs, Button, Field, Input, KeyValues, MenuButton, RecordHeader, Section, Steps, Tabs, TabsContent, TabsList, TabsTrigger, Textarea } from "../../ui/index.ts";
import { money } from "../orderModel.js";
import { MATCH, SITE, STATUS, tone, word, words } from "./invoiceModel.js";
import { localStamp } from "../../ui/time.ts";

// One vendor invoice. Finance sees the actions that fit its state in the header (hand off, match again, hold, waive, cancel); the receiving
// plant sees confirm, comment or dispute. Actions that need a reason open a reason box first. The server decides what is allowed.

const when = (v) => (v ? localStamp(v) : "");

export default function InvoiceRecord({ number, plant, onBack, onChanged, notify }) {
  const [inv, setInv] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState("lines");
  const [ask, setAsk] = useState(null); // { label, run(reason), danger }
  const [reason, setReason] = useState("");
  const [paid, setPaid] = useState({ payment_reference: "", finance_reference: "" });

  const load = useCallback(async () => {
    setLoadError("");
    try {
      setInv(plant ? await procurement.siteInvoice(number) : await procurement.invoice(number));
    } catch (err) {
      setLoadError(err.message);
    }
  }, [number, plant]);
  useEffect(() => { load(); }, [load]);

  const crumbs = <Breadcrumbs items={[{ label: "Procurement" }, { label: "Invoices", onClick: onBack }, { label: number }]} />;
  if (loadError) return <div className="flex flex-col gap-4">{crumbs}<Banner tone="alert" title="This invoice could not be opened.">{loadError} <Button variant="secondary" size="small" onClick={load}>Try again</Button></Banner></div>;
  if (!inv) return <div className="flex flex-col gap-4">{crumbs}<p className="text-muted">Loading the invoice…</p></div>;

  async function run(fn, message) {
    setBusy(true);
    setError("");
    try {
      const r = await fn();
      if (r && r.number) setInv(r); else await load();
      setAsk(null);
      setReason("");
      onChanged();
      if (message) notify(typeof message === "function" ? message(r) : message);
      return r || true;
    } catch (err) {
      setError(err.message);
      return null;
    } finally {
      setBusy(false);
    }
  }
  const act = (name, body, message) => run(() => procurement.invoiceAction(number, name, body), message);
  const siteAct = (action, message, note = "") => run(() => procurement.siteInvoiceAction(number, { action, note }), message);

  const live = !["PAID", "CANCELLED"].includes(inv.status);
  const withNotes = (base, list) => (r) => `${base}${r?.[list]?.length ? ` Note: ${r[list].join("; ")}` : ""}`;

  // The header buttons: one primary step, the rest in a menu. Reason-needing actions open the reason box.
  let primary = null;
  const more = [];
  if (plant) {
    if (inv.site_status !== "CONFIRMED") primary = <Button size="small" disabled={busy} onClick={() => siteAct("CONFIRM", "Confirmed: received as invoiced")}>Confirm: received as invoiced</Button>;
    more.push({ label: "Add a comment", onSelect: () => setAsk({ label: "Add comment", prompt: "Your comment", run: (r) => siteAct("COMMENT", "Comment recorded", r) }) });
    more.push({ label: "Dispute", hint: "Puts the invoice on hold", onSelect: () => setAsk({ label: "Dispute", prompt: "What is wrong with it?", danger: true, run: (r) => siteAct("DISPUTE", "Dispute recorded: the invoice is on hold", r) }) });
  } else {
    if (inv.status === "ROUTED") primary = <Button size="small" disabled={busy || inv.hold} title={inv.hold ? "Release the hold first" : undefined} onClick={() => act("hand-off", {}, withNotes("Handed to finance.", "hand_off_warnings"))}>Hand off to finance</Button>;
    if (live) more.push({ label: "Match again", hint: "Check order, receipt and invoice", onSelect: () => act("match", {}, "Matched again") });
    if (inv.match_status === "MISMATCH") more.push({ label: "Waive the differences", hint: "Needs a reason", onSelect: () => setAsk({ label: "Waive the differences", prompt: "Why are the differences acceptable?", run: (r) => act("match/waive", { reason: r }, "Differences waived") }) });
    if (inv.site_status === "DISPUTED") more.push({ label: "Resolve the plant's dispute", onSelect: () => setAsk({ label: "Resolve", prompt: "How was it resolved?", run: (r) => act("resolve", { note: r }, "Dispute resolved") }) });
    if (live && !inv.hold) more.push({ label: "Put on hold", hint: "Needs a reason", onSelect: () => setAsk({ label: "Put on hold", prompt: "Why hold it?", run: (r) => act("hold", { reason: r }, "Put on hold") }) });
    if (live) more.push({ label: "Cancel invoice", hint: "Needs a reason", onSelect: () => setAsk({ label: "Cancel invoice", prompt: "Why cancel it?", danger: true, run: (r) => act("cancel", { reason: r }, "Invoice cancelled") }) });
  }

  const steps = [
    { label: "Routed", state: "done", hint: when(inv.routed_at) },
    { label: "Handed to finance", state: inv.handed_off_at ? "done" : inv.status === "ROUTED" ? "current" : "todo", hint: when(inv.handed_off_at) },
    { label: "Paid", state: inv.status === "PAID" ? "done" : inv.status === "HANDED_OFF" ? "current" : "todo", hint: inv.paid_on || "" },
  ];

  return (
    <div className="flex flex-col gap-4">
      {crumbs}
      <RecordHeader
        title={`${inv.vendor_name || inv.vendor} ${inv.vendor_invoice_number}`}
        status={<Badge tone={tone(STATUS, inv.status)}>{word(STATUS, inv.status)}</Badge>}
        meta={<>{inv.number}{inv.total_minor == null ? "" : ` · ${money(inv.total_minor, inv.currency)}`}{inv.due_date ? ` · due ${inv.due_date}` : ""}{plant ? " · plant view" : ""}</>}
        actions={<>{primary}{more.length ? <MenuButton label={primary ? "More" : "Actions"} items={more} /> : null}</>}
      >
        {inv.status === "CANCELLED" ? null : <Steps label="Invoice progress" steps={steps} />}
        {ask ? (
          <div className="flex max-w-xl flex-col gap-2 rounded-ui border border-solid border-border bg-surface-2 p-3">
            <Field label={ask.prompt}><Textarea value={reason} onChange={(e) => setReason(e.target.value)} autoFocus /></Field>
            <div className="flex gap-2">
              <Button size="small" variant={ask.danger ? "danger" : "primary"} disabled={busy || !reason.trim()} onClick={() => ask.run(reason.trim())}>{ask.label}</Button>
              <Button size="small" variant="secondary" onClick={() => { setAsk(null); setReason(""); }}>Back</Button>
            </div>
          </div>
        ) : null}
      </RecordHeader>

      {error ? <Banner tone="alert" onClose={() => setError("")}>{error}</Banner> : null}
      {inv.hold ? (
        <Banner tone="attention" title="On hold" aria-label="Hold">
          {inv.hold_reason}
          {!plant ? <> <Button size="small" variant="secondary" disabled={busy} onClick={() => setAsk({ label: "Release the hold", prompt: "Why release it?", run: (r) => act("release", { note: r }, withNotes("Released.", "release_warnings")) })}>Release the hold</Button></> : null}
        </Banner>
      ) : null}
      {inv.match.length ? (
        <Banner tone={inv.match_status === "WAIVED" ? "info" : "alert"} title={inv.match_status === "WAIVED" ? `Differences waived: ${inv.match_waive_reason}` : "The order, receipt and invoice do not agree"}>
          <ul aria-label="Match differences" className="m-0 mt-1 list-disc pl-5">{inv.match.map((m) => <li key={m.issue}>{m.issue}</li>)}</ul>
        </Banner>
      ) : null}
      {inv.warnings.length ? (
        <Banner tone="info" title="Notes">
          <ul aria-label="Warnings" className="m-0 mt-1 list-disc pl-5">{inv.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
        </Banner>
      ) : null}

      <div className="flex flex-wrap items-start gap-4">
        <div className="min-w-0 flex-[999_1_560px]">
          <Tabs value={tab} onValueChange={setTab}>
            <TabsList aria-label="Invoice sections">
              <TabsTrigger value="lines">Lines ({inv.lines.length})</TabsTrigger>
              <TabsTrigger value="history">History ({inv.history.length})</TabsTrigger>
              {inv.projects ? <TabsTrigger value="projects">Projects ({new Set(inv.projects.lines.flatMap((l) => l.shares.map((s) => s.project.number))).size})</TabsTrigger> : null}
            </TabsList>
            <TabsContent value="lines">
              <Section title="Lines">
                <div className="overflow-x-auto">
                  <table aria-label="Invoice lines">
                    <thead><tr><th>#</th><th>Order line</th><th className="text-right">Quantity</th><th className="text-right">Unit price</th><th>Tax</th><th className="text-right">Total</th></tr></thead>
                    <tbody>
                      {inv.lines.map((l) => (
                        <tr key={l.id}>
                          <td className="text-muted">{l.line_no}</td>
                          <td><span className="font-semibold">{l.order}</span> <span className="text-muted">line {l.order_line_no}</span>{l.item ? <span className="block text-xs text-muted">{l.item}</span> : null}</td>
                          <td className="text-right tabular-nums">{l.quantity}</td>
                          <td className="text-right tabular-nums">{l.unit_price_minor == null ? "" : money(l.unit_price_minor, inv.currency)}</td>
                          <td className="text-muted">{l.tax_code || ""}</td>
                          <td className="text-right font-semibold tabular-nums">{l.line_total_minor == null ? "" : money(l.line_total_minor, inv.currency)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {inv.tax.length ? (
                  <div className="overflow-x-auto">
                    <table aria-label="Tax">
                      <thead><tr><th>Tax code</th><th className="text-right">CGST</th><th className="text-right">SGST</th><th className="text-right">IGST</th></tr></thead>
                      <tbody>{inv.tax.map((t) => <tr key={t.code}><td>{t.code}</td><td className="text-right tabular-nums">{money(t.cgst_minor, inv.currency)}</td><td className="text-right tabular-nums">{money(t.sgst_minor, inv.currency)}</td><td className="text-right tabular-nums">{money(t.igst_minor, inv.currency)}</td></tr>)}</tbody>
                    </table>
                  </div>
                ) : null}
              </Section>
            </TabsContent>
            {inv.projects ? (
              <TabsContent value="projects">
                <Section title="What each project used of it">
                  <table aria-label="Project shares">
                    <thead><tr><th>Line</th><th>Project</th><th className="text-right">Used</th><th className="text-right">Amount</th><th className="text-right">Planned</th></tr></thead>
                    <tbody>
                      {inv.projects.lines.flatMap((l) => [
                        ...l.shares.map((s) => (
                          <tr key={`${l.line_no}-${s.project.number}`}>
                            <td>{l.line_no}</td>
                            <td><a href={`/projects/${s.project.number}`}>{s.project.number}</a> {s.project.name}{s.after_close ? " (after close)" : ""}</td>
                            <td className="text-right">{s.actual.quantity}</td>
                            <td className="text-right">{Number(s.actual.amount).toFixed(2)}</td>
                            <td className="text-right">{s.planned.quantity ? Number(s.planned.amount).toFixed(2) : "–"}</td>
                          </tr>
                        )),
                        <tr key={`${l.line_no}-stock`}><td>{l.line_no}</td><td>Still in stock</td><td className="text-right">{l.in_stock.quantity}</td><td className="text-right">{Number(l.in_stock.amount).toFixed(2)}</td><td /></tr>,
                        ...(l.without_project.quantity ? [<tr key={`${l.line_no}-none`}><td>{l.line_no}</td><td>Used without a project</td><td className="text-right">{l.without_project.quantity}</td><td className="text-right">{Number(l.without_project.amount).toFixed(2)}</td><td /></tr>] : []),
                      ])}
                    </tbody>
                  </table>
                  <p className="m-0 text-sm text-muted">A project's share is what its work orders used, at this invoice's price; until the goods are used, the planned share shows.</p>
                </Section>
              </TabsContent>
            ) : null}
            <TabsContent value="history">
              <Section title="History">
                {inv.history.length ? (
                  <ol aria-label="History" className="m-0 flex list-none flex-col gap-3 p-0">
                    {[...inv.history].reverse().map((n) => (
                      <li key={n.id} className="flex gap-3 text-sm">
                        <span className="w-32 shrink-0 tabular-nums text-muted">{when(n.at)}</span>
                        <span><span className="font-semibold">{n.by || "System"}</span> {words(n.kind)}{n.note ? <span className="block text-muted">{n.note}</span> : null}</span>
                      </li>
                    ))}
                  </ol>
                ) : <p className="m-0 text-sm text-muted">Nothing recorded yet.</p>}
              </Section>
            </TabsContent>
          </Tabs>
        </div>

        <aside className="grid min-w-0 flex-[1_1_300px] content-start gap-4 sm:grid-cols-2 xl:max-w-sm xl:grid-cols-1">
          {inv.total_minor != null ? (
            <Section title="Amounts">
              <KeyValues columns={1} items={[
                { label: "Subtotal", value: money(inv.subtotal_minor, inv.currency) },
                { label: "Tax", value: money(inv.tax_minor, inv.currency) },
                { label: "Total", value: <span className="text-lg font-semibold">{money(inv.total_minor, inv.currency)}</span> },
                ...(inv.stated_total_minor != null && inv.stated_total_minor !== inv.total_minor ? [{ label: "Printed on the invoice", value: <span className="font-semibold text-danger">{money(inv.stated_total_minor, inv.currency)}</span> }] : []),
                ...(inv.tds_minor ? [{ label: `TDS ${inv.tds_section}`, value: money(inv.tds_minor, inv.currency) }] : []),
              ]} />
            </Section>
          ) : null}
          <Section title="Checks">
            <div className="flex flex-wrap gap-2">
              <Badge tone={tone(MATCH, inv.match_status)}>{word(MATCH, inv.match_status)}</Badge>
              <Badge tone={tone(SITE, inv.site_status)}>{word(SITE, inv.site_status)}</Badge>
            </div>
          </Section>
          <Section title="Details">
            <KeyValues columns={1} items={[
              { label: "Vendor", value: `${inv.vendor_name || ""} (${inv.vendor})` },
              { label: "Invoice date", value: inv.invoice_date || "Not given" },
              { label: "Due", value: inv.due_date || "Not set" },
              { label: "Orders", value: inv.orders.join(", ") || "None" },
              ...(inv.e_invoice_ref ? [{ label: "E-invoice (IRN)", value: <span className="break-all">{inv.e_invoice_ref}</span> }] : []),
              ...(inv.payment_reference ? [{ label: "Payment reference", value: inv.payment_reference }] : []),
            ]} />
          </Section>
          {!plant && inv.status === "HANDED_OFF" ? (
            <Section title="Record the payment">
              <p className="m-0 text-sm text-muted">When your finance system reports it paid.</p>
              <Field label="Payment reference"><Input value={paid.payment_reference} onChange={(e) => setPaid({ ...paid, payment_reference: e.target.value })} /></Field>
              <Field label="Finance system's reference (optional)"><Input value={paid.finance_reference} onChange={(e) => setPaid({ ...paid, finance_reference: e.target.value })} /></Field>
              <Button size="small" className="self-start" disabled={busy || !paid.payment_reference.trim()} onClick={() => act("paid", { payment_reference: paid.payment_reference, ...(paid.finance_reference ? { finance_reference: paid.finance_reference } : {}) }, "Recorded as paid")}>Record as paid</Button>
            </Section>
          ) : null}
        </aside>
      </div>
    </div>
  );
}
