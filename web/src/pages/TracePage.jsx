import React, { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { mes } from "../api.js";
import DataTable from "../components/DataTable.jsx";
import ErrorNotice from "../components/ErrorNotice.jsx";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import { listQuery, nodeLabel, parseLabel, statusLabel, summarizeBackward, summarizeForward } from "../trace/model.js";
import { Badge, Banner, Breadcrumbs, Button, Field, Input, KeyValues, MenuButton, Page, RecordHeader, SavedViews, Section, Select } from "../ui/index.ts";
import { localStamp } from "../ui/time.ts";

// Trace: where did this lot or serial number go (the recall question), and what is in it. The server builds both directions and shows
// only the records the user may open; this page finds one (scan a label, or type item and number), browses the lots and serial
// numbers, draws both trees and offers the two corrections made at stock (renumbering a finished unit, splitting a lot).
// The address says what shows:  ?kind=serial  the browse list  ·  ?trace=lot&ref=RCV-1&item=NUT-M8  one trace.

const TONE = { AVAILABLE: "good", QUARANTINED: "attention", SCRAPPED: "alert", CONSUMED: "neutral", IN_PROCESS: "info", FINISHED: "good" };
const StatusBadge = ({ status }) => <Badge tone={TONE[status] || "neutral"} size="small">{statusLabel(status)}</Badge>;
const tree = "m-0 flex list-none flex-col gap-2 border-0 border-l-2 border-solid border-border py-1 pl-4";

function ForwardTree({ uses }) {
  if (!uses?.length) return null;
  return (
    <ul className={tree}>
      {uses.map((u, i) => (
        <li key={`${u.execution_id}-${i}`} className="text-sm">
          Used {u.quantity} {u.uom} in <strong>{u.work_order}</strong> <span className="text-muted">{localStamp(u.at)}</span>
          {u.produced?.length ? (
            <ul className={`${tree} mt-2`}>
              {u.produced.map((n) => <NodeItem key={`${n.type}-${n.id}`} node={n} />)}
            </ul>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function NodeItem({ node }) {
  return (
    <li className="text-sm">
      <span className="font-semibold">{nodeLabel(node)}</span> <StatusBadge status={node.status} />
      {node.used_in?.length ? <div className="mt-2"><ForwardTree uses={node.used_in} /></div> : node.type === "serial" || node.status === "CONSUMED" ? <span className="text-muted"> not used further</span> : null}
      {node.split_into?.length ? (
        <ul className={`${tree} mt-2`}>
          {node.split_into.map((n) => <NodeItem key={`${n.type}-${n.id}`} node={n} />)}
        </ul>
      ) : null}
    </li>
  );
}

function BackwardTree({ made_by }) {
  if (!made_by) return null;
  return (
    <div className="flex flex-col gap-2 text-sm">
      <p className="m-0">Made in <strong>{made_by.work_order}</strong>, which used:</p>
      <ul className={tree}>
        {made_by.consumed.map((c, i) => (
          <li key={`${c.type}-${c.id}-${i}`}>
            <span className="font-semibold">{nodeLabel(c)}</span> <span className="text-muted">({c.quantity_used} used)</span>
            {c.split_from ? <span className="text-muted"> split from lot {c.split_from.lot_number}</span> : null}
            {c.made_by ? <div className="mt-2"><BackwardTree made_by={c.made_by} /></div> : <span className="text-muted"> · received from outside</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

const Problems = ({ list }) => (list.length ? <div role="alert" className="text-sm font-semibold text-danger">{list.map((p) => <p key={p} className="m-0">{p}</p>)}</div> : null);

/** The correction a node allows, in a box under the header: renumber a finished unit, or split part of a lot off. */
function Correction({ result, kind, onClose, onDone }) {
  const feedback = useFeedback();
  const [form, setForm] = useState({ serial_number: "", reason: "", quantity: "", lot_number: "", location: "" });
  const [error, setError] = useState(null);
  const [problems, setProblems] = useState([]);
  const [busy, setBusy] = useState(false);
  const act = async (fn, message) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      feedback.success(message);
      onDone();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  const box = "flex max-w-2xl flex-col gap-3 rounded-ui border border-solid border-border bg-surface-2 p-3";
  if (kind === "renumber") {
    return (
      <section className={box} aria-label="Renumber">
        <h2 className="m-0 text-base font-semibold">Renumber this finished unit</h2>
        <ErrorNotice error={error} ctx={{ method: "POST" }} onDismiss={() => setError(null)} />
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="New serial number"><Input value={form.serial_number} onChange={(e) => setForm({ ...form, serial_number: e.target.value })} autoFocus /></Field>
          <Field label="Why"><Input value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} /></Field>
        </div>
        <Problems list={problems} />
        <div className="flex gap-2">
          <Button
            size="small"
            disabled={busy}
            onClick={() => {
              const list = [];
              if (!form.serial_number.trim()) list.push("Enter the new serial number.");
              if (form.reason.trim().length < 3) list.push("Say why it is being renumbered.");
              setProblems(list);
              if (!list.length) act(() => mes.renumberSerial(result.id, { serial_number: form.serial_number.trim(), reason: form.reason.trim() }), "Renumbered. The old number still finds this unit.");
            }}
          >
            Renumber
          </Button>
          <Button size="small" variant="secondary" onClick={onClose}>Close</Button>
        </div>
      </section>
    );
  }
  return (
    <section className={box} aria-label="Split">
      <h2 className="m-0 text-base font-semibold">Split part of this lot into a new lot</h2>
      <ErrorNotice error={error} ctx={{ method: "POST" }} onDismiss={() => setError(null)} />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Field label="New lot number"><Input value={form.lot_number} onChange={(e) => setForm({ ...form, lot_number: e.target.value })} autoFocus /></Field>
        <Field label="Quantity"><Input inputMode="decimal" value={form.quantity} onChange={(e) => setForm({ ...form, quantity: e.target.value })} /></Field>
        <Field label="Location (if it is in stock)"><Input value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} /></Field>
      </div>
      <Problems list={problems} />
      <div className="flex gap-2">
        <Button
          size="small"
          disabled={busy}
          onClick={() => {
            const list = [];
            if (!form.lot_number.trim()) list.push("Enter the new lot number.");
            if (!(Number(form.quantity) > 0)) list.push("The quantity must be above 0.");
            setProblems(list);
            if (!list.length) act(() => mes.splitLot(result.id, { lot_number: form.lot_number.trim(), quantity: Number(form.quantity), ...(form.location.trim() ? { location: form.location.trim() } : {}) }), "Lot split.");
          }}
        >
          Split
        </Button>
        <Button size="small" variant="secondary" onClick={onClose}>Close</Button>
      </div>
    </section>
  );
}

function Result({ target, onBack, onChanged }) {
  const [state, setState] = useState({ status: "loading", data: null, error: null, label: null });
  const [nonce, setNonce] = useState(0);
  const [fixing, setFixing] = useState(null);
  useEffect(() => {
    let live = true;
    setState({ status: "loading", data: null, error: null, label: null });
    mes
      .trace(target.kind, target.ref, target.item)
      .then(async (data) => {
        const label = await mes.label(target.kind, data.id).catch(() => null);
        if (live) setState({ status: "ready", data, error: null, label });
      })
      .catch((error) => live && setState({ status: "error", data: null, error, label: null }));
    return () => {
      live = false;
    };
  }, [target.kind, target.ref, target.item, nonce]);
  const crumbs = (name) => <Breadcrumbs items={[{ label: "Production" }, { label: "Trace", onClick: onBack }, { label: name }]} />;
  if (state.status === "loading") return <div className="flex flex-col gap-4">{crumbs(target.item ? `${target.item} ${target.ref}` : "Trace")}<p role="status" className="text-muted">Tracing…</p></div>;
  if (state.status === "error") return <div className="flex flex-col gap-4">{crumbs(target.item ? `${target.item} ${target.ref}` : "Trace")}<ErrorNotice error={state.error} ctx={{ method: "GET" }} onRetry={() => setNonce((n) => n + 1)} /></div>;
  const t = state.data;
  const forward = summarizeForward(t);
  const back = summarizeBackward(t.backward);
  const canRenumber = t.type === "serial" && t.status === "FINISHED";
  const canSplit = t.type === "lot" && !["SCRAPPED", "CONSUMED"].includes(t.status);
  const corrections = [
    ...(canRenumber ? [{ label: "Renumber", hint: "Give the unit a new serial number", onSelect: () => setFixing("renumber") }] : []),
    ...(canSplit ? [{ label: "Split the lot", hint: "Move part of it to a new lot", onSelect: () => setFixing("split") }] : []),
  ];
  const meta = [
    t.type === "lot" ? `${t.quantity_remaining} left of ${t.quantity_initial}${t.expires_on ? ` · expires ${t.expires_on}` : ""}` : "",
    state.label ? `label ${state.label.code}` : "",
  ].filter(Boolean).join(" · ");
  return (
    <section className="flex flex-col gap-4" aria-label="Trace result">
      {crumbs(nodeLabel(t))}
      <RecordHeader
        title={nodeLabel(t)}
        status={<StatusBadge status={t.status} />}
        meta={meta}
        actions={corrections.length ? <MenuButton label="Correct" items={corrections} /> : null}
      >
        {t.previous_numbers?.length ? <p className="m-0 text-sm text-muted">Earlier numbers: {t.previous_numbers.map((p) => p.serial_number).join(", ")}</p> : null}
        {fixing ? <Correction result={t} kind={fixing} onClose={() => setFixing(null)} onDone={() => { setFixing(null); setNonce((n) => n + 1); onChanged?.(); }} /> : null}
      </RecordHeader>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Section title="Where it went" aria-label="Where it went">
          {t.forward?.length || t.split_into?.length ? (
            <>
              <p className="m-0 text-sm text-muted">
                Reached {forward.work_orders.length} work order{forward.work_orders.length === 1 ? "" : "s"}, {forward.units} unit{forward.units === 1 ? "" : "s"} and {forward.lots} lot{forward.lots === 1 ? "" : "s"}.
              </p>
              <ForwardTree uses={t.forward} />
              {t.split_into?.length ? (
                <>
                  <p className="m-0 text-sm font-semibold">Split into</p>
                  <ul className={tree}>{t.split_into.map((n) => <NodeItem key={`${n.type}-${n.id}`} node={n} />)}</ul>
                </>
              ) : null}
            </>
          ) : <p className="m-0 text-sm text-muted">Not used anywhere yet.</p>}
        </Section>
        <Section title="What is in it" aria-label="What is in it">
          {t.split_from ? <p className="m-0 text-sm">Split from lot {t.split_from.lot_number}.</p> : null}
          {t.backward ? (
            <>
              <p className="m-0 text-sm text-muted">{back.sources.length} source{back.sources.length === 1 ? "" : "s"} across {back.work_orders.length} work order{back.work_orders.length === 1 ? "" : "s"}.</p>
              <BackwardTree made_by={t.backward} />
            </>
          ) : <p className="m-0 text-sm text-muted">{t.type === "lot" ? "Received from outside the factory." : "Nothing recorded went into it."}</p>}
        </Section>
      </div>
      {t.type === "lot" ? (
        <Section title="Lot">
          <KeyValues columns={3} items={[
            { label: "Left", value: `${t.quantity_remaining} of ${t.quantity_initial}` },
            { label: "Expires", value: t.expires_on || "No expiry" },
            { label: "Label", value: state.label?.code || "None" },
          ]} />
        </Section>
      ) : null}
    </section>
  );
}

function Browse({ kind, onKind, onOpen, refreshKey }) {
  const [filters, setFilters] = useState({ q: "", status: "", expired: false });
  const query = listQuery(filters);
  const [state, setState] = useState({ status: "loading", data: null, error: null });
  const load = useCallback(() => {
    setState((s) => ({ ...s, status: "loading" }));
    (kind === "lot" ? mes.lots(query) : mes.serials(query))
      .then((data) => setState({ status: "ready", data, error: null }))
      .catch((error) => setState({ status: "error", data: null, error }));
  }, [kind, query]);
  useEffect(load, [load, refreshKey]);
  const items = state.data?.items || [];
  const lots = kind === "lot";
  const columns = [
    {
      key: "number", header: lots ? "Lot" : "Serial number",
      render: (r) => (
        <button type="button" onClick={() => onOpen({ kind, ref: String(r.id) })} className="cursor-pointer border-0 bg-transparent p-0 text-left font-semibold text-accent hover:underline">
          {lots ? r.lot_number : r.serial_number}
        </button>
      ),
    },
    { key: "item_number", header: "Item", sortable: true },
    { key: "status", header: "Status", render: (r) => <StatusBadge status={r.status} /> },
    lots
      ? { key: "quantity_remaining", header: "Left", align: "right", render: (r) => <span className="tabular-nums">{r.quantity_remaining} {r.uom}</span> }
      : { key: "work_order", header: "Work order", render: (r) => r.work_order || <span className="text-muted">None</span> },
    ...(lots ? [{ key: "expires_on", header: "Expires", render: (r) => (r.expired ? <span className="font-semibold text-danger">{r.expires_on} (expired)</span> : r.expires_on || <span className="text-muted">No expiry</span>) }] : []),
  ];
  return (
    <section className="flex flex-col gap-3" aria-label="Browse">
      <SavedViews label="What to list" views={[{ key: "lot", label: "Lots" }, { key: "serial", label: "Serial numbers" }]} value={kind} onChange={(k) => { setFilters({ q: "", status: "", expired: false }); onKind(k); }} />
      <DataTable
        label={lots ? "Lots" : "Serial numbers"}
        noun={lots ? "lots" : "serial numbers"}
        columns={columns}
        rows={items}
        loading={state.status === "loading"}
        error={state.error}
        onRetry={load}
        isFiltered={Boolean(query)}
        emptyMessage={lots ? "No lots yet. Lots are made when stock is received or produced." : "No serial numbers yet."}
        emptyFilteredMessage={`No ${lots ? "lots" : "serial numbers"} match.`}
        toolbar={
          <div className="flex w-full flex-wrap items-center gap-2 pb-3">
            <Input type="search" aria-label="Search" placeholder="Number, item or supplier reference" value={filters.q} onChange={(e) => setFilters({ ...filters, q: e.target.value })} className="h-10 max-w-sm flex-[1_1_240px] text-sm" />
            <Select aria-label="Status" value={filters.status} onChange={(e) => setFilters({ ...filters, status: e.target.value })} className="h-10 w-auto text-sm">
              <option value="">Any status</option>
              {(lots ? ["AVAILABLE", "QUARANTINED", "SCRAPPED", "CONSUMED"] : ["IN_PROCESS", "FINISHED", "CONSUMED", "SCRAPPED"]).map((s) => <option key={s} value={s}>{statusLabel(s)}</option>)}
            </Select>
            {lots ? (
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" className="h-4 w-4" checked={filters.expired} onChange={(e) => setFilters({ ...filters, expired: e.target.checked })} /> Expired only
              </label>
            ) : null}
          </div>
        }
      />
    </section>
  );
}

export default function TracePage() {
  const [params, setParams] = useSearchParams();
  const [form, setForm] = useState({ kind: "lot", item: "", number: "", scan: "" });
  const [problem, setProblem] = useState("");
  const [refresh, setRefresh] = useState(0);
  const kind = params.get("kind") === "serial" ? "serial" : "lot";
  const target = params.get("trace") ? { kind: params.get("trace") === "serial" ? "serial" : "lot", ref: params.get("ref") || "", item: params.get("item") || undefined } : null;

  const open = (t) => {
    const p = new URLSearchParams();
    if (kind !== "lot") p.set("kind", kind);
    p.set("trace", t.kind);
    p.set("ref", t.ref);
    if (t.item) p.set("item", t.item);
    setParams(p);
  };
  const back = () => setParams(kind !== "lot" ? { kind } : {});

  const search = () => {
    setProblem("");
    if (!form.item.trim() || !form.number.trim()) {
      setProblem("Enter the item and the number.");
      return;
    }
    open({ kind: form.kind, ref: form.number.trim(), item: form.item.trim() });
  };
  const scan = () => {
    setProblem("");
    const parsed = parseLabel(form.scan);
    if (!parsed) {
      setProblem("That is not a lot or serial number label (they look like LOT:ITEM:NUMBER or SER:ITEM:NUMBER).");
      return;
    }
    setForm({ ...form, kind: parsed.kind, item: parsed.item, number: parsed.number });
    open({ kind: parsed.kind, ref: parsed.number, item: parsed.item });
  };

  if (target) {
    return <Page><Result key={`${target.kind}:${target.ref}:${target.item || ""}`} target={target} onBack={back} onChanged={() => setRefresh((n) => n + 1)} /></Page>;
  }

  return (
    <Page>
      <div>
        <h1 className="m-0 text-2xl font-semibold">Trace</h1>
        <p className="m-0 mt-1 text-sm text-muted">Where a lot or serial number went, and what is in it. You see only the records your departments can open.</p>
      </div>
      <section className="flex flex-col gap-4 rounded-ui border border-solid border-border bg-surface p-5" aria-label="Find">
        <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); scan(); }}>
          <div className="min-w-64 flex-1">
            <Field label="Scan or paste a label"><Input value={form.scan} onChange={(e) => setForm({ ...form, scan: e.target.value })} placeholder="LOT:NUT-M8:RCV-1" className="h-12 text-lg" autoFocus /></Field>
          </div>
          <Button type="submit" size="large">Look up</Button>
        </form>
        <details className="text-sm" open={Boolean(form.item || form.number) || undefined}>
          <summary className="cursor-pointer font-semibold text-muted">No label? Type the item and number</summary>
          <form className="mt-3 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); search(); }}>
            <div className="w-40"><Field label="Lot or serial number"><Select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}><option value="lot">Lot</option><option value="serial">Serial number</option></Select></Field></div>
            <div className="w-48"><Field label="Item"><Input value={form.item} onChange={(e) => setForm({ ...form, item: e.target.value })} /></Field></div>
            <div className="w-48"><Field label="Number"><Input value={form.number} onChange={(e) => setForm({ ...form, number: e.target.value })} /></Field></div>
            <Button type="submit" variant="secondary">Trace</Button>
          </form>
        </details>
        {problem ? <Banner tone="alert">{problem}</Banner> : null}
      </section>
      <Browse kind={kind} onKind={(k) => setParams(k !== "lot" ? { kind: k } : {})} refreshKey={refresh} onOpen={open} />
    </Page>
  );
}
