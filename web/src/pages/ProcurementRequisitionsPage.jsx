import React, { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { procurement } from "../api.js";
import { Banner, Page, useNotice } from "../ui/index.ts";
import RequisitionList from "../procurement/requisitions/RequisitionList.jsx";
import RequisitionRecord from "../procurement/requisitions/RequisitionRecord.jsx";
import RequisitionForm from "../procurement/requisitions/RequisitionForm.jsx";
import { EMPTY_FORM, OPEN_STATUSES, VIEWS, fromView, toPayload } from "../procurement/requisitions/requisitionModel.js";

// Purchase requisitions, on the same list / record / form templates as purchase orders. The address says which shows:
//   ?view=waiting        the list, on a view
//   ?req=PR-000012       one requisition
//   ?new=1               the form for a new one
//   ?edit=PR-000012      the form for an existing draft
export default function ProcurementRequisitionsPage() {
  const [params, setParams] = useSearchParams();
  const { notice, show, clear } = useNotice();
  const [items, setItems] = useState([]);
  const [centres, setCentres] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [editForm, setEditForm] = useState(null);

  const view = VIEWS.some((v) => v.key === params.get("view")) ? params.get("view") : "mine";
  const req = params.get("req");
  const editing = params.get("edit");
  const creating = params.get("new") === "1";

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const r = view === "waiting"
        ? await procurement.requisitionApprovals()
        : await procurement.requisitions(view === "mine" ? "?mine=1" : view === "templates" ? "?templates=1" : view === "open" ? `?status=${OPEN_STATUSES}` : "");
      setItems(r.items || []);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [view]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { procurement.costCentres().then((r) => setCentres(r.items || [])).catch(() => {}); }, []);

  useEffect(() => {
    setEditForm(null);
    if (!editing) return;
    procurement.requisition(editing).then((v) => setEditForm(fromView(v))).catch((err) => setError(err));
  }, [editing]);

  const go = useCallback((next = {}) => {
    const p = new URLSearchParams();
    if (view !== "mine") p.set("view", view);
    Object.entries(next).forEach(([k, v]) => (v ? p.set(k, v) : p.delete(k)));
    setParams(p);
  }, [view, setParams]);

  const save = async (form) => {
    const result = editing ? await procurement.updateRequisition(editing, toPayload(form)) : await procurement.createRequisition(toPayload(form));
    await load();
    show(editing ? `Saved ${result.number}` : `Draft ${result.number} saved`);
    go({ req: result.number });
  };

  const fromShortage = async (workOrder) => {
    const r = await procurement.requisitionsFromShortages({ work_order: workOrder });
    await load();
    show(`Draft ${r.requisition.number} made from the shortage on ${workOrder}`);
    go({ req: r.requisition.number });
    return true;
  };

  const consolidate = async (numbers) => {
    try {
      const r = await procurement.consolidateRequisitions({ requisitions: numbers });
      await load();
      show(`Sourcing event ${r.event.number} created from ${numbers.length} requisition${numbers.length === 1 ? "" : "s"}`);
      return true;
    } catch (err) {
      setError(err);
      return false;
    }
  };

  let body;
  if (creating) {
    body = <RequisitionForm initial={EMPTY_FORM} centres={centres} onCancel={() => go({})} onSave={save} />;
  } else if (editing) {
    body = editForm
      ? <RequisitionForm key={editing} initial={editForm} editing={editing} centres={centres} onCancel={() => go({ req: editing })} onSave={save} />
      : <p className="text-muted">Loading the requisition…</p>;
  } else if (req) {
    body = <RequisitionRecord key={req} number={req} onBack={() => go({})} onEdit={() => go({ edit: req })} onOpen={(n) => go({ req: n })} onChanged={load} notify={show} />;
  } else {
    body = (
      <RequisitionList
        items={items} loading={loading} error={error} onRetry={load}
        view={view} onView={(v) => { const p = new URLSearchParams(); if (v !== "mine") p.set("view", v); setParams(p); }}
        onOpen={(n) => go({ req: n })} onNew={() => go({ new: "1" })}
        onFromShortage={fromShortage} onConsolidate={consolidate}
      />
    );
  }

  return (
    <Page>
      {notice ? <Banner tone="good" onClose={clear}>{notice}</Banner> : null}
      {body}
    </Page>
  );
}
