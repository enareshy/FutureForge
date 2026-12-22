import React, { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { procurement } from "../api.js";
import { Banner, Page, useNotice } from "../ui/index.ts";
import OrderList, { VIEWS } from "../procurement/orders/OrderList.jsx";
import OrderRecord from "../procurement/orders/OrderRecord.jsx";
import OrderForm, { MODES } from "../procurement/orders/OrderForm.jsx";

// Purchase orders, on the shared list / record / form templates (the pilot of the new screens). Which of the three shows is in the address:
//   ?view=late           the list, on a saved view
//   ?order=PO-000042     one order
//   ?new=requisition     a new order (manual, requisition, agreement or operation)
//   ?edit=PO-000042      editing an order that has not been sent
// so the back button, a bookmark and a link in a message all land on the same screen.

export default function ProcurementOrdersPage() {
  const [params, setParams] = useSearchParams();
  const { notice, show, clear } = useNotice();
  const [vendors, setVendors] = useState([]);
  useEffect(() => {
    procurement.vendors("").then((r) => setVendors(r.items || [])).catch(() => {});
  }, []);

  const view = VIEWS.some((v) => v.key === params.get("view")) ? params.get("view") : "mine";
  const order = params.get("order");
  const edit = params.get("edit");
  const mode = MODES.some((m) => m.key === params.get("new")) ? params.get("new") : null;

  // Every move keeps the list's view, so "back to the list" returns to where the person was.
  const go = useCallback(
    (next = {}) => {
      const p = new URLSearchParams();
      if (view !== "mine") p.set("view", view);
      Object.entries(next).forEach(([k, v]) => (v ? p.set(k, v) : p.delete(k)));
      setParams(p);
    },
    [view, setParams]
  );
  const openOrder = useCallback((number) => go({ order: number }), [go]);
  const toList = useCallback(() => go({}), [go]);

  let content;
  if (edit) {
    content = <OrderForm key={`edit-${edit}`} mode="manual" editRef={edit} vendors={vendors} onMode={() => {}} onCancel={() => openOrder(edit)} onSaved={(o, message) => { show(message); openOrder(o.number); }} />;
  } else if (mode) {
    content = <OrderForm key="new" mode={mode} vendors={vendors} onMode={(m) => go({ new: m })} onCancel={toList} onSaved={(o, message) => { show(`${message}: ${o.number}`); openOrder(o.number); }} />;
  } else if (order) {
    content = <OrderRecord number={order} onBack={toList} onEdit={() => go({ edit: order })} notify={show} />;
  } else {
    content = <OrderList view={view} onView={(v) => go({ view: v === "mine" ? null : v })} onOpen={openOrder} onNew={(m) => go({ new: m })} notify={show} vendors={vendors} />;
  }

  return (
    <Page>
      {notice ? <Banner tone="good" onClose={clear}>{notice}</Banner> : null}
      {content}
    </Page>
  );
}
