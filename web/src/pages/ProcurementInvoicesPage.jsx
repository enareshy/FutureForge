import React, { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { procurement } from "../api.js";
import { Banner, Page, useNotice } from "../ui/index.ts";
import InvoiceList from "../procurement/invoices/InvoiceList.jsx";
import InvoiceRecord from "../procurement/invoices/InvoiceRecord.jsx";
import InvoiceForm from "../procurement/invoices/InvoiceForm.jsx";
import { LIST_VIEWS, VIEWS, words } from "../procurement/invoices/invoiceModel.js";

// Vendor invoices, on the same list / record / form templates as purchase orders. The address says which shows:
//   ?view=attention          the list, on a view (open, attention, plant, all, payments, grni)
//   ?invoice=INV-000003      one invoice (with &plant=1, as the receiving plant sees it)
//   ?new=1                   entering a new invoice
export default function ProcurementInvoicesPage() {
  const [params, setParams] = useSearchParams();
  const { notice, show, clear } = useNotice();
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const view = VIEWS.some((v) => v.key === params.get("view")) ? params.get("view") : "open";
  const invoice = params.get("invoice");
  const plant = params.get("plant") === "1" || (view === "plant" && params.get("plant") !== "0");
  const creating = params.get("new") === "1";

  const load = useCallback(async () => {
    if (!LIST_VIEWS.includes(view)) return;
    setLoading(true);
    setError("");
    try {
      if (view === "attention") {
        const [m, h] = await Promise.all([procurement.invoices("?view=mismatch"), procurement.invoices("?view=hold")]);
        const all = [...(m.items || []), ...(h.items || [])];
        setItems(all.filter((x, i) => all.findIndex((y) => y.id === x.id) === i));
      } else if (view === "plant") {
        setItems((await procurement.siteInvoices()).items || []);
      } else {
        setItems((await procurement.invoices(view === "open" ? "?view=open" : "")).items || []);
      }
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [view]);
  useEffect(() => { load(); }, [load]);

  const go = useCallback((next = {}) => {
    const p = new URLSearchParams();
    if (view !== "open") p.set("view", view);
    Object.entries(next).forEach(([k, v]) => (v ? p.set(k, v) : p.delete(k)));
    setParams(p);
  }, [view, setParams]);

  const save = async (body) => {
    const r = await procurement.captureInvoice(body);
    await load();
    show(`Invoice ${r.number} routed to finance and the receiving plant. Match: ${words(r.match_status)}.${r.warnings?.length ? ` Note: ${r.warnings.join("; ")}` : ""}`);
    go({ invoice: r.number });
  };

  let body;
  if (creating) body = <InvoiceForm onCancel={() => go({})} onSave={save} />;
  else if (invoice) body = <InvoiceRecord key={`${invoice}:${plant}`} number={invoice} plant={plant} onBack={() => go({})} onChanged={load} notify={show} />;
  else body = (
    <InvoiceList
      items={items} loading={loading} error={error} onRetry={load} notify={show}
      view={view} onView={(v) => { const p = new URLSearchParams(); if (v !== "open") p.set("view", v); setParams(p); }}
      onOpen={(n) => go({ invoice: n })} onNew={() => go({ new: "1" })}
    />
  );

  return (
    <Page>
      {notice ? <Banner tone="good" onClose={clear}>{notice}</Banner> : null}
      {body}
    </Page>
  );
}
