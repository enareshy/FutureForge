import React, { useState } from "react";
import { procurement } from "../../api.js";
import { Banner, Breadcrumbs, Button, Field, Input, Section, Select, Textarea } from "../../ui/index.ts";
import { EMPTY_LINE, estimate, formProblems } from "./requisitionModel.js";

// Raising or editing a requisition on one page: what and why at the top, the lines as a grid typed from the keyboard,
// and the contract catalogue beside them so a line can be picked at an agreed price. Save stays at the bottom of the screen.

const cell = "h-9 w-full min-w-0 rounded-md border border-border bg-surface px-2 text-sm text-foreground";

export default function RequisitionForm({ initial, editing, centres, onCancel, onSave }) {
  const [form, setForm] = useState(initial);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [tried, setTried] = useState(false);
  const [catalogue, setCatalogue] = useState({ q: "", items: null, busy: false });

  const field = (name) => (e) => setForm((f) => ({ ...f, [name]: e.target.value }));
  const line = (i, name) => (e) => setForm((f) => ({ ...f, lines: f.lines.map((l, n) => (n === i ? { ...l, [name]: e.target.value } : l)) }));
  const setLines = (fn) => setForm((f) => ({ ...f, lines: fn(f.lines) }));

  async function search(e) {
    e?.preventDefault();
    setCatalogue((c) => ({ ...c, busy: true }));
    try {
      const r = await procurement.catalogue(`?q=${encodeURIComponent(catalogue.q)}`);
      setCatalogue((c) => ({ ...c, items: r.items || [], busy: false }));
    } catch (err) {
      setError(err.message);
      setCatalogue((c) => ({ ...c, busy: false }));
    }
  }
  const pick = (c) => setLines((ls) => [...ls.filter((l) => l.item || l.description), { kind: "ITEM", item: c.item_number, description: "", quantity: String(c.min_quantity || 1), uom: c.uom, price: String(c.unit_price), currency: c.currency, vendor: c.vendor }]);

  const problems = formProblems(form);
  const total = estimate(form.lines);

  async function save() {
    setTried(true);
    if (problems.length) return;
    setBusy(true);
    setError("");
    try {
      await onSave({ ...form, lines: form.lines.filter((l) => l.item.trim() || l.description.trim()) });
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <Breadcrumbs items={[{ label: "Procurement" }, { label: "Requisitions", onClick: onCancel }, { label: editing ? `Edit ${editing}` : "New requisition" }]} />
      <div>
        <h1 className="m-0 text-2xl font-semibold">{editing ? `Edit ${editing}` : "New requisition"}</h1>
        <p className="m-0 mt-1 text-sm text-muted">Saved as a draft. Send it for approval from its page when it is ready.</p>
      </div>

      {error ? <Banner tone="alert" onClose={() => setError("")}>{error}</Banner> : null}
      {tried && problems.length ? (
        <Banner tone="alert" title={`Fix ${problems.length === 1 ? "this" : `these ${problems.length} things`} first:`}>
          <ul aria-label="What to fix" className="m-0 mt-1 list-disc pl-5">{problems.map((p) => <li key={p}>{p}</li>)}</ul>
        </Banner>
      ) : null}

      <Section title="What and why">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <div className="sm:col-span-2"><Field label="Title"><Input value={form.title} onChange={field("title")} placeholder="Bearings for line 2 rebuild" autoFocus /></Field></div>
          <Field label="Need by"><Input type="date" value={form.need_by} onChange={field("need_by")} /></Field>
          <Field label="Cost centre">
            <Select value={form.cost_centre} onChange={field("cost_centre")}>
              <option value="">None</option>
              {centres.map((c) => <option key={c.id} value={c.code}>{c.code} {c.name}</option>)}
            </Select>
          </Field>
          <Field label="Project (optional)"><Input value={form.project} onChange={field("project")} /></Field>
          <div className="sm:col-span-2 lg:col-span-3"><Field label="Why it is needed"><Textarea rows={2} value={form.reason} onChange={field("reason")} /></Field></div>
        </div>
      </Section>

      <div className="flex flex-wrap items-start gap-4">
        <Section title="Lines" className="min-w-0 flex-[999_1_560px]" actions={<Button size="small" variant="secondary" onClick={() => setLines((ls) => [...ls, { ...EMPTY_LINE }])}>Add line</Button>}>
          <div className="overflow-x-auto">
            <table aria-label="Lines" style={{ minWidth: 720 }}>
              <thead>
                <tr><th style={{ width: "4%" }}>#</th><th style={{ width: "12%" }}>Kind</th><th style={{ width: "32%" }}>Item or description</th><th style={{ width: "11%" }}>Quantity</th><th style={{ width: "9%" }}>Unit</th><th style={{ width: "14%" }}>Unit price</th><th style={{ width: "11%" }}>Currency</th><th style={{ width: "7%" }}><span className="sr-only">Remove</span></th></tr>
              </thead>
              <tbody>
                {form.lines.map((l, i) => {
                  const n = i + 1;
                  return (
                    <tr key={i}>
                      <td className="text-muted">{n}</td>
                      <td><select aria-label={`Line ${n} kind`} className={cell} value={l.kind} onChange={line(i, "kind")}><option value="ITEM">Item</option><option value="SERVICE">Service</option></select></td>
                      <td>
                        {l.kind === "ITEM"
                          ? <input aria-label={`Line ${n} item`} className={cell} placeholder="Item number" value={l.item} onChange={line(i, "item")} />
                          : <input aria-label={`Line ${n} description`} className={cell} placeholder="What is needed" value={l.description} onChange={line(i, "description")} />}
                        {l.vendor ? <span className="mt-1 block text-xs text-muted">From {l.vendor}</span> : null}
                      </td>
                      <td><input aria-label={`Line ${n} quantity`} className={cell} type="number" min="0" value={l.quantity} onChange={line(i, "quantity")} /></td>
                      <td><input aria-label={`Line ${n} unit`} className={cell} value={l.uom} onChange={line(i, "uom")} /></td>
                      <td><input aria-label={`Line ${n} price`} className={cell} type="number" step="0.01" value={l.price} onChange={line(i, "price")} /></td>
                      <td><input aria-label={`Line ${n} currency`} className={cell} placeholder="Default" value={l.currency} onChange={line(i, "currency")} /></td>
                      <td><Button variant="ghost" size="small" aria-label={`Remove line ${n}`} disabled={form.lines.length === 1} onClick={() => setLines((ls) => ls.filter((_, k) => k !== i))}>×</Button></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Section>

        <Section title="From the catalogue" className="min-w-0 flex-[1_1_300px] xl:max-w-sm">
          <form onSubmit={search} className="flex gap-2">
            <Input type="search" aria-label="Search the catalogue" placeholder="Item or vendor" value={catalogue.q} onChange={(e) => setCatalogue({ ...catalogue, q: e.target.value })} className="h-9 text-sm" />
            <Button type="submit" size="small" variant="secondary" disabled={catalogue.busy}>Search</Button>
          </form>
          {catalogue.items ? (
            catalogue.items.length ? (
              <ul aria-label="Catalogue results" className="m-0 flex max-h-80 list-none flex-col gap-2 overflow-y-auto p-0">
                {catalogue.items.map((c) => (
                  <li key={`${c.agreement}-${c.item_number}`} className="flex items-center justify-between gap-2 border-0 border-b border-solid border-border pb-2 text-sm">
                    <span><span className="font-semibold">{c.item_number}</span><span className="block text-xs text-muted">{c.vendor} · {c.unit_price} {c.currency} · contract {c.agreement}</span></span>
                    <Button size="small" variant="secondary" aria-label={`Add ${c.item_number} from ${c.vendor}`} onClick={() => pick(c)}>Add</Button>
                  </li>
                ))}
              </ul>
            ) : <p className="m-0 text-sm text-muted">Nothing in the catalogue matches.</p>
          ) : <p className="m-0 text-sm text-muted">Items on contract come with an agreed price and vendor.</p>}
        </Section>
      </div>

      <div className="sticky bottom-0 flex flex-wrap items-center gap-2 border-0 border-t border-solid border-border bg-background py-3">
        <Button disabled={busy} onClick={save}>{editing ? "Save changes" : "Save draft"}</Button>
        <Button variant="secondary" onClick={onCancel}>Cancel</Button>
        {total ? <span className="ml-auto text-sm text-muted">Estimate <span className="font-semibold tabular-nums text-foreground">{total.amount.toFixed(2)} {total.currency || ""}</span></span> : null}
      </div>
    </div>
  );
}
