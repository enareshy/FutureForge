import React, { useCallback, useEffect, useState } from "react";
import { procurement } from "../../api.js";
import { Banner, Breadcrumbs, Button, Field, Input, SearchPicker, Section } from "../../ui/index.ts";
import { EMPTY_FORM, EMPTY_LINE, formProblems, toBody } from "./invoiceModel.js";

// Entering a vendor invoice: the vendor is picked by searching, the header as printed on the paper, then the order lines it bills.
// Routing sends it to finance and to the plant that received the goods, and runs the three-way match straight away.

const cell = "h-9 w-full min-w-0 rounded-md border border-border bg-surface px-2 text-sm text-foreground";

export default function InvoiceForm({ onCancel, onSave }) {
  const [form, setForm] = useState(EMPTY_FORM);
  const [vendor, setVendor] = useState(null);
  const [vendors, setVendors] = useState([]);
  const [showTax, setShowTax] = useState(false);
  const [tried, setTried] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { procurement.vendors().then((r) => setVendors(r.items || [])).catch(() => {}); }, []);
  const findVendor = useCallback((text) => {
    const t = text.toLowerCase();
    return vendors.filter((v) => !t || `${v.code} ${v.name}`.toLowerCase().includes(t)).slice(0, 20).map((v) => ({ value: v.code, label: v.name, hint: v.code }));
  }, [vendors]);

  const field = (name) => (e) => setForm((f) => ({ ...f, [name]: e.target.value }));
  const line = (i, name) => (e) => setForm((f) => ({ ...f, lines: f.lines.map((l, n) => (n === i ? { ...l, [name]: e.target.value } : l)) }));
  const current = { ...form, vendor: vendor?.value || "" };
  const problems = formProblems(current);

  async function save() {
    setTried(true);
    if (problems.length) return;
    setBusy(true);
    setError("");
    try {
      await onSave(toBody(current));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <Breadcrumbs items={[{ label: "Procurement" }, { label: "Invoices", onClick: onCancel }, { label: "Enter invoice" }]} />
      <div>
        <h1 className="m-0 text-2xl font-semibold">Enter a vendor invoice</h1>
        <p className="m-0 mt-1 text-sm text-muted">Type it as printed. It is matched against the order and the receipt as soon as you route it.</p>
      </div>
      {error ? <Banner tone="alert" onClose={() => setError("")}>{error}</Banner> : null}
      {tried && problems.length ? (
        <Banner tone="alert" title={`Fix ${problems.length === 1 ? "this" : `these ${problems.length} things`} first:`}>
          <ul aria-label="What to fix" className="m-0 mt-1 list-disc pl-5">{problems.map((p) => <li key={p}>{p}</li>)}</ul>
        </Banner>
      ) : null}

      <Section title="From the invoice">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <SearchPicker label="Vendor" value={vendor} onChange={setVendor} search={findVendor} placeholder="Type a name or code" invalid={tried && !vendor} />
          <Field label="Vendor's invoice number"><Input value={form.vendor_invoice_number} onChange={field("vendor_invoice_number")} /></Field>
          <Field label="Total printed on the invoice"><Input type="number" step="0.01" value={form.stated_total} onChange={field("stated_total")} /></Field>
          <Field label="Invoice date"><Input type="date" value={form.invoice_date} onChange={field("invoice_date")} /></Field>
          <Field label="Due date"><Input type="date" value={form.due_date} onChange={field("due_date")} /></Field>
          <Field label="E-invoice reference (IRN)"><Input value={form.e_invoice_ref} onChange={field("e_invoice_ref")} /></Field>
        </div>
        <button type="button" className="self-start border-0 bg-transparent p-0 text-sm text-accent hover:underline" aria-expanded={showTax || Boolean(form.tds || form.tds_section)} onClick={() => setShowTax(!showTax)}>Tax deducted at source (TDS)</button>
        {showTax || form.tds || form.tds_section ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <Field label="TDS section"><Input value={form.tds_section} onChange={field("tds_section")} placeholder="194Q" /></Field>
            <Field label="TDS deducted"><Input type="number" step="0.01" value={form.tds} onChange={field("tds")} /></Field>
          </div>
        ) : null}
      </Section>

      <Section title="What it bills" actions={<Button size="small" variant="secondary" onClick={() => setForm((f) => ({ ...f, lines: [...f.lines, { ...EMPTY_LINE }] }))}>Add line</Button>}>
        <div className="overflow-x-auto">
          <table aria-label="Invoice lines" style={{ minWidth: 640 }}>
            <thead><tr><th style={{ width: "5%" }}>#</th><th style={{ width: "30%" }}>Purchase order</th><th style={{ width: "14%" }}>Order line</th><th style={{ width: "18%" }}>Quantity invoiced</th><th style={{ width: "25%" }}>Unit price, if different</th><th style={{ width: "8%" }}><span className="sr-only">Remove</span></th></tr></thead>
            <tbody>
              {form.lines.map((l, i) => (
                <tr key={i}>
                  <td className="text-muted">{i + 1}</td>
                  <td><input aria-label={`Invoice line ${i + 1} order`} className={cell} placeholder="PO-000001" value={l.order} onChange={line(i, "order")} /></td>
                  <td><input aria-label={`Invoice line ${i + 1} order line`} className={cell} type="number" min="1" value={l.line} onChange={line(i, "line")} /></td>
                  <td><input aria-label={`Invoice line ${i + 1} quantity`} className={cell} type="number" min="0" value={l.quantity} onChange={line(i, "quantity")} /></td>
                  <td><input aria-label={`Invoice line ${i + 1} price`} className={cell} type="number" step="0.01" placeholder="Order price" value={l.price} onChange={line(i, "price")} /></td>
                  <td><Button variant="ghost" size="small" aria-label={`Remove line ${i + 1}`} disabled={form.lines.length === 1} onClick={() => setForm((f) => ({ ...f, lines: f.lines.filter((_, n) => n !== i) }))}>×</Button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>

      <div className="sticky bottom-0 flex gap-2 border-0 border-t border-solid border-border bg-background py-3">
        <Button disabled={busy} onClick={save}>Route the invoice</Button>
        <Button variant="secondary" onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}
