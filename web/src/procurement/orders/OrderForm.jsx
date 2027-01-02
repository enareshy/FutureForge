import React, { useCallback, useEffect, useMemo, useState } from "react";
import { mes, procurement } from "../../api.js";
import { Banner, Breadcrumbs, Button, Field, Input, SavedViews, SearchPicker, Section, Select } from "../../ui/index.ts";
import { EMPTY_ORDER_LINE, fromOrder, money, orderProblems, parsePastedLines, toLines, typedSubtotal } from "../orderModel.js";

// Raising a purchase order, four ways: by hand, from an approved requisition, as a release from an award or contract, or for a vendor to do one
// operation of a work order. Vendors, requisitions and agreements are picked by searching, not typed as codes. The server decides prices, tax and
// the approval route; this screen only spares a round trip for what is plainly missing.

export const MODES = [
  { key: "manual", label: "By hand" },
  { key: "requisition", label: "From a requisition" },
  { key: "agreement", label: "From an award or contract" },
  { key: "operation", label: "Outside operation" },
];

const vendorOption = (v) => ({ value: v.code, label: v.name, hint: v.code });
const vendorSearch = (vendors) => (text) => {
  const t = text.toLowerCase();
  return vendors.filter((v) => !t || `${v.code} ${v.name}`.toLowerCase().includes(t)).slice(0, 20).map(vendorOption);
};

function TextField({ label, ...props }) {
  return (
    <Field label={label}>
      <Input {...props} />
    </Field>
  );
}

function Problems({ problems }) {
  if (!problems.length) return null;
  return (
    <Banner tone="alert" title={`Fix ${problems.length === 1 ? "this" : `these ${problems.length} things`} first:`}>
      <ul aria-label="What to fix" className="m-0 mt-1 list-disc pl-5">{problems.map((p) => <li key={p}>{p}</li>)}</ul>
    </Banner>
  );
}

const cell = "h-9 w-full min-w-0 rounded-md border border-border bg-surface px-2 text-sm text-foreground";

/** The lines of a new or edited order: a grid typed from the keyboard; rows pasted from a spreadsheet into an item cell fill the lines below it. */
function LinesEditor({ lines, setLines }) {
  const update = (i, name, value) => setLines((ls) => ls.map((l, n) => (n === i ? { ...l, [name]: value } : l)));
  const onPaste = (i) => (e) => {
    const rows = parsePastedLines(e.clipboardData?.getData("text"), ["item", "quantity", "price", "due_date"]);
    if (!rows) return;
    e.preventDefault();
    setLines((ls) => {
      const next = [...ls];
      rows.forEach((r, k) => {
        const at = i + k;
        const filled = Object.fromEntries(Object.entries(r).filter(([, v]) => v !== ""));
        next[at] = { ...(next[at] || EMPTY_ORDER_LINE), kind: "ITEM", ...filled };
      });
      return next;
    });
  };
  return (
    <div className="overflow-x-auto">
      <table aria-label="Lines" style={{ minWidth: 900 }}>
        <thead>
          <tr>
            <th style={{ width: "4%" }}>#</th><th style={{ width: "10%" }}>Kind</th><th style={{ width: "26%" }}>Item or description</th><th style={{ width: "9%" }}>Quantity</th><th style={{ width: "7%" }}>Unit</th>
            <th style={{ width: "11%" }}>Unit price</th><th style={{ width: "9%" }}>Tax code</th><th style={{ width: "13%" }}>Delivery date</th><th style={{ width: "11%" }}><span className="sr-only">Line actions</span></th>
          </tr>
        </thead>
        <tbody>
          {lines.map((l, i) => {
            const n = i + 1;
            return (
              <React.Fragment key={i}>
                <tr>
                  <td>{n}</td>
                  <td>
                    <select aria-label={`Line ${n} kind`} className={cell} value={l.kind} onChange={(e) => update(i, "kind", e.target.value)}>
                      <option value="ITEM">Item</option><option value="SERVICE">Service</option>
                    </select>
                  </td>
                  <td>
                    {l.kind === "ITEM"
                      ? <input aria-label={`Line ${n} item`} className={cell} value={l.item} onChange={(e) => update(i, "item", e.target.value)} onPaste={onPaste(i)} placeholder="Item number" />
                      : <input aria-label={`Line ${n} description`} className={cell} value={l.description} onChange={(e) => update(i, "description", e.target.value)} placeholder="What the service is" />}
                  </td>
                  <td><input aria-label={`Line ${n} quantity`} className={cell} type="number" min="0" value={l.quantity} onChange={(e) => update(i, "quantity", e.target.value)} /></td>
                  <td><input aria-label={`Line ${n} unit`} className={cell} value={l.uom} onChange={(e) => update(i, "uom", e.target.value)} /></td>
                  <td><input aria-label={`Line ${n} price`} className={cell} type="number" step="0.01" value={l.price} onChange={(e) => update(i, "price", e.target.value)} /></td>
                  <td><input aria-label={`Line ${n} tax code`} className={cell} value={l.tax_code} onChange={(e) => update(i, "tax_code", e.target.value)} /></td>
                  <td><input aria-label={`Line ${n} delivery date`} className={cell} type="date" value={l.due_date} onChange={(e) => update(i, "due_date", e.target.value)} /></td>
                  <td>
                    <span className="flex gap-1">
                      {l.kind === "ITEM" ? (
                        <Button variant="ghost" size="small" aria-expanded={Boolean(l.showOutside || l.wo || l.op)} aria-label={`Line ${n}: done by the vendor as an operation of a work order`} onClick={() => update(i, "showOutside", !(l.showOutside || l.wo || l.op))}>
                          Outside op
                        </Button>
                      ) : null}
                      <Button variant="ghost" size="small" aria-label={`Remove line ${n}`} onClick={() => setLines((ls) => ls.filter((_, k) => k !== i))}>×</Button>
                    </span>
                  </td>
                </tr>
                {l.kind === "ITEM" && (l.showOutside || l.wo || l.op) ? (
                  <tr>
                    <td />
                    <td colSpan={8}>
                      <div className="flex flex-wrap items-center gap-2 text-sm">
                        <span className="text-muted">The vendor does an operation of a work order:</span>
                        <input aria-label={`Line ${n} work order`} className={`${cell} max-w-40`} placeholder="Work order" value={l.wo} onChange={(e) => update(i, "wo", e.target.value)} />
                        <input aria-label={`Line ${n} operation`} className={`${cell} max-w-40`} placeholder="Operation" value={l.op} onChange={(e) => update(i, "op", e.target.value)} />
                      </div>
                    </td>
                  </tr>
                ) : null}
              </React.Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** The release lines of a contract: item, quantity and date; pasted rows fill the lines too. Empty rows are left out. */
function ReleaseLines({ lines, setLines }) {
  const update = (i, name, value) => setLines((ls) => ls.map((l, n) => (n === i ? { ...l, [name]: value } : l)));
  const onPaste = (i) => (e) => {
    const rows = parsePastedLines(e.clipboardData?.getData("text"), ["item", "quantity", "due_date"]);
    if (!rows) return;
    e.preventDefault();
    setLines((ls) => {
      const next = [...ls];
      rows.forEach((r, k) => { next[i + k] = r; });
      return next;
    });
  };
  return (
    <div className="flex flex-col gap-2">
      <table aria-label="Release lines">
        <thead><tr><th>Item</th><th>Quantity</th><th>Due date</th><th><span className="sr-only">Remove</span></th></tr></thead>
        <tbody>
          {lines.map((l, i) => (
            <tr key={i}>
              <td><input aria-label={`Release ${i + 1} item`} className={cell} value={l.item} onChange={(e) => update(i, "item", e.target.value)} onPaste={onPaste(i)} /></td>
              <td><input aria-label={`Release ${i + 1} quantity`} className={cell} type="number" value={l.quantity} onChange={(e) => update(i, "quantity", e.target.value)} /></td>
              <td><input aria-label={`Release ${i + 1} due date`} className={cell} type="date" value={l.due_date} onChange={(e) => update(i, "due_date", e.target.value)} /></td>
              <td><Button variant="ghost" size="small" aria-label={`Remove release ${i + 1}`} onClick={() => setLines((ls) => ls.filter((_, k) => k !== i))}>×</Button></td>
            </tr>
          ))}
        </tbody>
      </table>
      <Button variant="secondary" size="small" className="self-start" onClick={() => setLines((ls) => [...ls, { item: "", quantity: "", due_date: "" }])}>Add release line</Button>
    </div>
  );
}

export default function OrderForm({ mode, editRef, vendors, onMode, onSaved, onCancel }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [problems, setProblems] = useState([]);
  // by hand
  const [vendor, setVendor] = useState(null);
  const [head, setHead] = useState({ incoterms: "", ship_to: "", notes: "" });
  const [lines, setLines] = useState([{ ...EMPTY_ORDER_LINE }]);
  const [loadingEdit, setLoadingEdit] = useState(Boolean(editRef));
  // from a requisition / agreement / operation
  const [requisition, setRequisition] = useState(null);
  const [reqVendor, setReqVendor] = useState(null);
  const [agreement, setAgreement] = useState(null);
  const [release, setRelease] = useState([{ item: "", quantity: "", due_date: "" }]);
  const [op, setOp] = useState({ work_order: "", operation: "", item: "", price: "", due_date: "" });
  const [opVendor, setOpVendor] = useState(null);

  useEffect(() => {
    if (!editRef) return undefined;
    let live = true;
    procurement.order(editRef).then((o) => {
      if (!live) return;
      setVendor({ value: o.vendor_code, label: o.vendor_name || o.vendor_code, hint: o.vendor_code });
      setHead({ incoterms: o.incoterms || "", ship_to: o.ship_to || "", notes: o.notes || "" });
      setLines(fromOrder(o));
      setLoadingEdit(false);
    }).catch((e) => live && setError(e.message));
    return () => { live = false; };
  }, [editRef]);

  useEffect(() => {
    setProblems([]);
    setError("");
  }, [mode]);

  const findVendor = useMemo(() => vendorSearch(vendors), [vendors]);
  const findRequisition = useCallback(async (text) => {
    // only what may be ordered: an approved requisition (a draft or one in approval cannot become an order)
    const res = await procurement.requisitions(`?status=APPROVED&q=${encodeURIComponent(text)}&pageSize=20`);
    return (res.items || []).filter((r) => !r.is_template && r.status === "APPROVED").map((r) => ({ value: r.number, label: `${r.number} ${r.title || ""}`.trim(), hint: r.need_by ? `needed by ${r.need_by}` : "approved" }));
  }, []);
  // Awards and contracts are both purchase agreements; this list has every kind, licensed procurement or not.
  const findAgreement = useCallback(async (text) => {
    const res = await mes.agreements(`?q=${encodeURIComponent(text)}&pageSize=20`);
    return (res.items || []).map((a) => ({ value: a.number, label: `${a.number} ${a.title || ""}`.trim(), hint: a.vendor_name || a.vendor_code || "" }));
  }, []);

  async function submit(check, action, message) {
    const found = check();
    setProblems(found);
    if (found.length) return;
    setBusy(true);
    setError("");
    try {
      const result = await action();
      onSaved(result, message);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  const saveManual = () => submit(
    () => orderProblems({ vendor: vendor?.value, lines }),
    () => {
      const body = { vendor: vendor.value, incoterms: head.incoterms, ship_to: head.ship_to, notes: head.notes, lines: toLines(lines) };
      return editRef ? procurement.updateOrder(editRef, body) : procurement.createOrder(body);
    },
    editRef ? "Order saved" : "Order created"
  );

  const title = editRef ? `Edit ${editRef}` : "New purchase order";
  const subtotal = typedSubtotal(lines);

  return (
    <div className="flex flex-col gap-4">
      <Breadcrumbs items={[{ label: "Procurement" }, { label: "Purchase orders", onClick: onCancel }, { label: editRef ? `Edit ${editRef}` : "New order" }]} />
      <h1 className="m-0 text-3xl font-bold tracking-tight">{title}</h1>
      {editRef ? null : <SavedViews views={MODES} value={mode} onChange={onMode} label="How to start the order" />}
      <Problems problems={problems} />
      {error ? <Banner tone="alert" onClose={() => setError("")}>{error}</Banner> : null}

      {mode === "manual" ? (
        loadingEdit && !error ? <p className="text-muted">Loading {editRef}…</p> : (
          <div className="flex flex-wrap items-start gap-4">
            <div className="flex min-w-0 flex-[999_1_560px] flex-col gap-4">
              <Section title="Vendor and delivery">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <SearchPicker label="Vendor" value={vendor} onChange={setVendor} search={findVendor} placeholder="Type a name or code" disabled={Boolean(editRef)} invalid={problems.includes("Choose a vendor.")} hint={editRef ? "The vendor of a saved order does not change." : undefined} />
                  <TextField label="Incoterms" value={head.incoterms} onChange={(e) => setHead({ ...head, incoterms: e.target.value })} />
                  <TextField label="Ship to" value={head.ship_to} onChange={(e) => setHead({ ...head, ship_to: e.target.value })} />
                  <TextField label="Notes to the vendor" value={head.notes} onChange={(e) => setHead({ ...head, notes: e.target.value })} />
                </div>
              </Section>
            </div>
            <aside aria-label="Order summary" className="flex min-w-0 flex-[1_1_280px] flex-col gap-3 self-start rounded-ui border border-border bg-surface p-5 xl:max-w-sm">
              <h2 className="m-0 text-base font-semibold">Summary</h2>
              <div className="flex justify-between text-sm"><span className="text-muted">Lines</span><span>{lines.length}</span></div>
              <div className="flex justify-between text-lg font-bold"><span>Lines before tax</span><span className="tabular-nums">{money(subtotal, "")}</span></div>
              <p className="m-0 text-xs text-muted">Tax, the vendor's currency and the approval route are worked out when the order is saved.</p>
              <Button disabled={busy} onClick={saveManual}>Save order</Button>
              <Button variant="ghost" onClick={onCancel}>Cancel</Button>
            </aside>
            {/* The lines get the full width: a purchase order line has eight things to type. */}
            <Section title="Lines" className="w-full" actions={<span className="text-xs text-muted">Tip: paste rows from a spreadsheet (item, quantity, price, date) into an item cell</span>}>
              <LinesEditor lines={lines} setLines={setLines} />
              <Button variant="secondary" size="small" className="self-start" onClick={() => setLines((ls) => [...ls, { ...EMPTY_ORDER_LINE }])}>Add line</Button>
            </Section>
          </div>
        )
      ) : null}

      {mode === "requisition" ? (
        <Section title="Order an approved requisition">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <SearchPicker
              label="Approved requisition"
              value={requisition}
              onChange={setRequisition}
              invalid={problems.length > 0}
              placeholder="Type a number or title"
              emptyText="No requisition matches."
              search={findRequisition}
            />
            <SearchPicker label="Vendor for the requisition" value={reqVendor} onChange={setReqVendor} search={findVendor} placeholder="The one it names" hint="Leave empty to use the vendor the requisition names." />
          </div>
          <div className="flex gap-2">
            <Button disabled={busy} onClick={() => submit(() => (requisition ? [] : ["Choose a requisition."]), () => procurement.orderFromRequisition({ requisition: requisition.value, ...(reqVendor ? { vendor: reqVendor.value } : {}) }), "Order made from the requisition")}>Create order</Button>
            <Button variant="ghost" onClick={onCancel}>Cancel</Button>
          </div>
        </Section>
      ) : null}

      {mode === "agreement" ? (
        <Section title="Release from an award or contract">
          <SearchPicker
            label="Award agreement or contract"
            value={agreement}
            onChange={setAgreement}
            invalid={problems.length > 0}
            placeholder="Type a number, title or vendor"
            emptyText="No agreement matches."
            className="max-w-xl"
            search={findAgreement}
          />
          <div>
            <h3 className="m-0 mb-1 text-sm font-semibold">Release lines</h3>
            <p className="m-0 mb-2 text-xs text-muted">For a contract: what to release now. Leave empty for an award, which orders what it awarded.</p>
            <ReleaseLines lines={release} setLines={setRelease} />
          </div>
          <div className="flex gap-2">
            <Button disabled={busy} onClick={() => submit(() => (agreement ? [] : ["Choose an award or contract."]), () => {
              const chosen = release.filter((l) => String(l.item).trim()).map((l) => ({ item: l.item.trim(), quantity: Number(l.quantity), ...(l.due_date ? { due_date: l.due_date } : {}) }));
              return procurement.orderFromAgreement({ agreement: agreement.value, ...(chosen.length ? { lines: chosen } : {}) });
            }, "Order made from the agreement")}>Create order</Button>
            <Button variant="ghost" onClick={onCancel}>Cancel</Button>
          </div>
        </Section>
      ) : null}

      {mode === "operation" ? (
        <Section title="A vendor does an operation of a work order">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <TextField label="Work order" value={op.work_order} onChange={(e) => setOp({ ...op, work_order: e.target.value })} />
            <TextField label="Operation (code or number)" value={op.operation} onChange={(e) => setOp({ ...op, operation: e.target.value })} />
            <SearchPicker label="Processing vendor" value={opVendor} onChange={setOpVendor} search={findVendor} placeholder="Type a name or code" invalid={problems.includes("Choose the processing vendor.")} />
            <TextField label="Part that is processed (if the work order names none)" value={op.item} onChange={(e) => setOp({ ...op, item: e.target.value })} />
            <TextField label="Processing price per part" type="number" step="0.01" value={op.price} onChange={(e) => setOp({ ...op, price: e.target.value })} />
            <TextField label="Back by" type="date" value={op.due_date} onChange={(e) => setOp({ ...op, due_date: e.target.value })} />
          </div>
          <div className="flex gap-2">
            <Button disabled={busy} onClick={() => submit(
              () => [!op.work_order.trim() && "Name the work order.", !op.operation.trim() && "Name the operation.", !opVendor && "Choose the processing vendor."].filter(Boolean),
              () => procurement.orderFromOperation({ work_order: op.work_order.trim(), operation: op.operation.trim(), vendor: opVendor.value, ...(op.item ? { item: op.item } : {}), ...(op.price ? { unit_price: Number(op.price) } : {}), ...(op.due_date ? { due_date: op.due_date } : {}) }),
              "Order made for the operation"
            )}>Create order</Button>
            <Button variant="ghost" onClick={onCancel}>Cancel</Button>
          </div>
        </Section>
      ) : null}
    </div>
  );
}
