import React, { useCallback, useEffect, useState } from "react";
import { mes } from "../api.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
import { DataState, LoadingState } from "../components/states/States.jsx";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import { STATUS_TONE, listQuery, nodeLabel, parseLabel, statusLabel, summarizeBackward, summarizeForward } from "../trace/model.js";

// Trace: where did this lot or serial number go (the recall question), and what is in it. The server builds both directions and shows
// only the records the user may open; this page searches, browses, draws the trees and offers the two corrections made at stock
// (renumbering a finished unit, splitting a lot).

function ForwardTree({ uses }) {
  if (!uses?.length) return null;
  return (
    <ul className="tr-tree">
      {uses.map((u, i) => (
        <li key={`${u.execution_id}-${i}`}>
          Used {u.quantity} {u.uom} in <strong>{u.work_order}</strong> <span className="muted">{String(u.at).slice(0, 16)}</span>
          {u.produced?.length ? (
            <ul className="tr-tree">
              {u.produced.map((n) => (
                <NodeItem key={`${n.type}-${n.id}`} node={n} />
              ))}
            </ul>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function NodeItem({ node }) {
  return (
    <li>
      <span className="tr-node">{nodeLabel(node)}</span> <span className={`badge ${STATUS_TONE[node.status] || ""}`}>{statusLabel(node.status)}</span>
      {node.used_in?.length ? <ForwardTree uses={node.used_in} /> : node.type === "serial" || node.status === "CONSUMED" ? <span className="muted"> not used further</span> : null}
      {node.split_into?.length ? (
        <ul className="tr-tree">
          {node.split_into.map((n) => (
            <NodeItem key={`${n.type}-${n.id}`} node={n} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function BackwardTree({ made_by }) {
  if (!made_by) return null;
  return (
    <div>
      <p>
        Made in <strong>{made_by.work_order}</strong>, which used:
      </p>
      <ul className="tr-tree">
        {made_by.consumed.map((c, i) => (
          <li key={`${c.type}-${c.id}-${i}`}>
            <span className="tr-node">{nodeLabel(c)}</span> <span className="muted">({c.quantity_used} used)</span>
            {c.split_from ? <span className="muted"> split from lot {c.split_from.lot_number}</span> : null}
            {c.made_by ? <BackwardTree made_by={c.made_by} /> : <span className="muted"> · received from outside</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Corrections({ result, onDone }) {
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
  if (result.type === "serial" && result.status === "FINISHED") {
    return (
      <section className="tr-section" aria-label="Renumber">
        <h4>Renumber this finished unit</h4>
        <ErrorNotice error={error} ctx={{ method: "POST" }} onDismiss={() => setError(null)} />
        <div className="row">
          <label className="field">
            <span>New serial number</span>
            <input value={form.serial_number} onChange={(e) => setForm({ ...form, serial_number: e.target.value })} />
          </label>
          <label className="field grow">
            <span>Why</span>
            <input value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
          </label>
          <button
            type="button"
            className="btn secondary"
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
          </button>
        </div>
        {problems.length ? <ul className="sf-errors" role="alert">{problems.map((p) => <li key={p}>{p}</li>)}</ul> : null}
      </section>
    );
  }
  if (result.type === "lot" && !["SCRAPPED", "CONSUMED"].includes(result.status)) {
    return (
      <section className="tr-section" aria-label="Split">
        <h4>Split part of this lot into a new lot</h4>
        <ErrorNotice error={error} ctx={{ method: "POST" }} onDismiss={() => setError(null)} />
        <div className="row">
          <label className="field">
            <span>New lot number</span>
            <input value={form.lot_number} onChange={(e) => setForm({ ...form, lot_number: e.target.value })} />
          </label>
          <label className="field">
            <span>Quantity</span>
            <input inputMode="decimal" value={form.quantity} onChange={(e) => setForm({ ...form, quantity: e.target.value })} />
          </label>
          <label className="field">
            <span>Location (if it is in stock)</span>
            <input value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} />
          </label>
          <button
            type="button"
            className="btn secondary"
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
          </button>
        </div>
        {problems.length ? <ul className="sf-errors" role="alert">{problems.map((p) => <li key={p}>{p}</li>)}</ul> : null}
      </section>
    );
  }
  return null;
}

function Result({ target, onChanged }) {
  const [state, setState] = useState({ status: "loading", data: null, error: null, label: null });
  const [nonce, setNonce] = useState(0);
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
  if (state.status === "loading") return <LoadingState what="trace" />;
  if (state.status === "error") return <ErrorNotice error={state.error} ctx={{ method: "GET" }} onRetry={() => setNonce((n) => n + 1)} />;
  const t = state.data;
  const forward = summarizeForward(t);
  const back = summarizeBackward(t.backward);
  return (
    <section className="panel tr-result" aria-label="Trace result">
      <div className="panel-head">
        <h3>{nodeLabel(t)}</h3>
        <span className={`badge ${STATUS_TONE[t.status] || ""}`}>{statusLabel(t.status)}</span>
      </div>
      <p className="muted">
        {t.type === "lot" ? `${t.quantity_remaining} left of ${t.quantity_initial}${t.expires_on ? ` · expires ${t.expires_on}` : ""}` : ""}
        {state.label ? ` · label ${state.label.code}` : ""}
      </p>
      {t.previous_numbers?.length ? <p className="muted">Earlier numbers: {t.previous_numbers.map((p) => p.serial_number).join(", ")}</p> : null}
      <Corrections result={t} onDone={() => { setNonce((n) => n + 1); onChanged?.(); }} />
      <section className="tr-section" aria-label="Where it went">
        <h4>Where it went</h4>
        {t.forward?.length || t.split_into?.length ? (
          <>
            <p className="muted">
              Reached {forward.work_orders.length} work order{forward.work_orders.length === 1 ? "" : "s"}, {forward.units} unit{forward.units === 1 ? "" : "s"} and {forward.lots} lot{forward.lots === 1 ? "" : "s"}.
            </p>
            <ForwardTree uses={t.forward} />
            {t.split_into?.length ? (
              <>
                <p>Split into:</p>
                <ul className="tr-tree">{t.split_into.map((n) => <NodeItem key={`${n.type}-${n.id}`} node={n} />)}</ul>
              </>
            ) : null}
          </>
        ) : (
          <p className="muted">Not used anywhere yet.</p>
        )}
      </section>
      <section className="tr-section" aria-label="What is in it">
        <h4>What is in it</h4>
        {t.split_from ? <p>Split from lot {t.split_from.lot_number}.</p> : null}
        {t.backward ? (
          <>
            <p className="muted">
              {back.sources.length} source{back.sources.length === 1 ? "" : "s"} across {back.work_orders.length} work order{back.work_orders.length === 1 ? "" : "s"}.
            </p>
            <BackwardTree made_by={t.backward} />
          </>
        ) : (
          <p className="muted">{t.type === "lot" ? "Received from outside the factory." : "Nothing recorded went into it."}</p>
        )}
      </section>
    </section>
  );
}

function Browse({ onOpen, refreshKey }) {
  const [kind, setKind] = useState("lot");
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
  return (
    <section className="panel" aria-label="Browse">
      <div className="panel-head">
        <h3>Browse</h3>
        <div className="pb-tabs" role="group" aria-label="What to list">
          {[["lot", "Lots"], ["serial", "Serial numbers"]].map(([key, label]) => (
            <button key={key} type="button" className={`btn ${kind === key ? "" : "ghost"}`} aria-pressed={kind === key} onClick={() => setKind(key)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="row">
        <label className="field grow">
          <span>Search</span>
          <input value={filters.q} onChange={(e) => setFilters({ ...filters, q: e.target.value })} placeholder="Number, item or supplier reference" />
        </label>
        <label className="field">
          <span>Status</span>
          <select value={filters.status} onChange={(e) => setFilters({ ...filters, status: e.target.value })}>
            <option value="">Any</option>
            {(kind === "lot" ? ["AVAILABLE", "QUARANTINED", "SCRAPPED", "CONSUMED"] : ["IN_PROCESS", "FINISHED", "CONSUMED", "SCRAPPED"]).map((s) => (
              <option key={s} value={s}>
                {statusLabel(s)}
              </option>
            ))}
          </select>
        </label>
        {kind === "lot" ? (
          <label className="sf-check">
            <input type="checkbox" checked={filters.expired} onChange={(e) => setFilters({ ...filters, expired: e.target.checked })} /> Expired only
          </label>
        ) : null}
      </div>
      <DataState loading={state.status === "loading"} error={state.error} hasData={items.length > 0} isFiltered={Boolean(query)} noun={kind === "lot" ? "lots" : "serial numbers"} emptyTitle={kind === "lot" ? "No lots yet" : "No serial numbers yet"} onClearFilters={() => setFilters({ q: "", status: "", expired: false })} onRetry={load}>
        <table>
          <thead>
            <tr>
              <th>{kind === "lot" ? "Lot" : "Serial number"}</th>
              <th>Item</th>
              <th>Status</th>
              <th>{kind === "lot" ? "Left" : "Work order"}</th>
              {kind === "lot" ? <th>Expires</th> : null}
            </tr>
          </thead>
          <tbody>
            {items.map((r) => (
              <tr key={r.id}>
                <td>
                  <button type="button" className="pb-link" onClick={() => onOpen({ kind, ref: String(r.id) })}>
                    {kind === "lot" ? r.lot_number : r.serial_number}
                  </button>
                </td>
                <td>{r.item_number}</td>
                <td>
                  <span className={`badge ${STATUS_TONE[r.status] || ""}`}>{statusLabel(r.status)}</span>
                </td>
                <td>{kind === "lot" ? `${r.quantity_remaining} ${r.uom}` : r.work_order || ""}</td>
                {kind === "lot" ? <td className={r.expired ? "pb-out" : ""}>{r.expires_on || ""}{r.expired ? " (expired)" : ""}</td> : null}
              </tr>
            ))}
          </tbody>
        </table>
      </DataState>
    </section>
  );
}

export default function TracePage() {
  const [form, setForm] = useState({ kind: "lot", item: "", number: "", scan: "" });
  const [target, setTarget] = useState(null);
  const [problem, setProblem] = useState("");
  const [refresh, setRefresh] = useState(0);

  const search = () => {
    setProblem("");
    if (!form.item.trim() || !form.number.trim()) {
      setProblem("Enter the item and the number.");
      return;
    }
    setTarget({ kind: form.kind, ref: form.number.trim(), item: form.item.trim() });
  };
  const scan = () => {
    setProblem("");
    const parsed = parseLabel(form.scan);
    if (!parsed) {
      setProblem("That is not a lot or serial number label (they look like LOT:ITEM:NUMBER or SER:ITEM:NUMBER).");
      return;
    }
    setForm({ ...form, kind: parsed.kind, item: parsed.item, number: parsed.number });
    setTarget({ kind: parsed.kind, ref: parsed.number, item: parsed.item });
  };

  return (
    <div className="tr-page">
      <div className="page-head">
        <div>
          <h2>Trace</h2>
          <p className="muted">Where a lot or serial number went, and what is in it. You see only the records your departments can open.</p>
        </div>
      </div>
      <section className="panel" aria-label="Find">
        <div className="row">
          <label className="field">
            <span>Lot or serial number</span>
            <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
              <option value="lot">Lot</option>
              <option value="serial">Serial number</option>
            </select>
          </label>
          <label className="field">
            <span>Item</span>
            <input value={form.item} onChange={(e) => setForm({ ...form, item: e.target.value })} />
          </label>
          <label className="field">
            <span>Number</span>
            <input value={form.number} onChange={(e) => setForm({ ...form, number: e.target.value })} />
          </label>
          <button type="button" className="btn" onClick={search}>
            Trace
          </button>
        </div>
        <div className="row">
          <label className="field grow">
            <span>Or scan or paste a label</span>
            <input value={form.scan} onChange={(e) => setForm({ ...form, scan: e.target.value })} placeholder="LOT:NUT-M8:RCV-1" />
          </label>
          <button type="button" className="btn secondary" onClick={scan}>
            Look up
          </button>
        </div>
        {problem ? <p className="sf-errors" role="alert">{problem}</p> : null}
      </section>
      {target ? <Result target={target} onChanged={() => setRefresh((n) => n + 1)} /> : null}
      <Browse refreshKey={refresh} onOpen={(t) => setTarget(t)} />
    </div>
  );
}
