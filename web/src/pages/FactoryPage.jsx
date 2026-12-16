import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useFloorLive } from "../live/useLive.ts";
import { mes } from "../api.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
import { DataState } from "../components/states/States.jsx";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import { analyticsQuery, minutesText, percent } from "../analytics/model.js";
import { boxFaces, buildPlan, findNode, flattenTree, kpiLines, nodeOfBox, paintOrder, pointsText, summarise, viewBoxOf } from "../factory/model.js";

// Factory: the tree of sites, areas, floors, lines and cells; for the chosen node its isometric floor plan, its resources, its KPIs and the
// availability of its machines. The plan comes from each record's saved place (metadata.layout) and is laid out automatically where there is none.

const NODE_TYPES = ["SITE", "AREA", "FLOOR", "LINE", "CELL"];
const RESOURCE_TYPES = ["MACHINE", "ROBOT", "TOOL", "FIXTURE", "GAUGE", "OPERATOR"];
const SCALE = 6;

function useAsync(loader, key) {
  const [state, setState] = useState({ status: "loading", data: null, error: null });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, status: "loading" }));
    Promise.resolve()
      .then(loader)
      .then((data) => live && setState({ status: "ready", data, error: null }))
      .catch((error) => live && setState({ status: "error", data: null, error }));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, nonce]);
  return { ...state, reload: useCallback(() => setNonce((n) => n + 1), []) };
}

function Tree({ items, selected, onSelect }) {
  return (
    <ul className="fy-tree">
      {items.map((n) => (
        <li key={n.id}>
          <button type="button" className={`fy-node ${selected === n.id ? "selected" : ""}`} aria-current={selected === n.id ? "true" : undefined} onClick={() => onSelect(n.id)}>
            <span className="fy-type">{n.node_type.toLowerCase()}</span> {n.code} <span className="muted">{n.name}</span>
            {n.status !== "ACTIVE" ? <span className="muted"> (inactive)</span> : null}
          </button>
          {n.children?.length ? <Tree items={n.children} selected={selected} onSelect={onSelect} /> : null}
        </li>
      ))}
    </ul>
  );
}

function Plan({ root, resources, selectedId, onSelect }) {
  const boxes = useMemo(() => paintOrder(buildPlan(root, resources)), [root, resources]);
  if (!boxes.length) return <p className="muted">Nothing to draw.</p>;
  return (
    <>
      <svg className="fy-plan" viewBox={viewBoxOf(boxes, SCALE)} role="group" aria-label="Floor plan, isometric view">
        {boxes.map((b) => {
          const faces = boxFaces(b, SCALE);
          const here = b.kind === "node" ? b.id === selectedId : b.nodeId === selectedId;
          const cls = `fy-box ${b.kind} ${b.status !== "ACTIVE" ? "off" : ""} ${here ? "here" : ""}`;
          return (
            <g key={b.key} className={cls} role="button" tabIndex={0} aria-label={`${b.kind === "node" ? b.type.toLowerCase() : b.type.toLowerCase()} ${b.code}${b.status !== "ACTIVE" ? ", not active" : ""}`} onClick={() => onSelect(nodeOfBox(b))} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && onSelect(nodeOfBox(b))}>
              <polygon className="left" points={pointsText(faces.left)} />
              <polygon className="right" points={pointsText(faces.right)} />
              <polygon className="top" points={pointsText(faces.top)} />
            </g>
          );
        })}
      </svg>
      <ul className="fy-legend" aria-label="Plan contents">
        {boxes.map((b) => (
          <li key={b.key}>
            <button type="button" className="link" onClick={() => onSelect(nodeOfBox(b))}>
              {b.type.toLowerCase()} {b.code}
            </button>
            <span className="muted"> {b.label !== b.code ? b.label : ""}</span>
          </li>
        ))}
      </ul>
    </>
  );
}

function ResourcesTab({ resources }) {
  return resources.length ? (
    <table aria-label="Resources">
      <thead>
        <tr><th>Code</th><th>Name</th><th>Type</th><th>Status</th><th>Maker</th><th>Per hour</th></tr>
      </thead>
      <tbody>
        {resources.map((r) => (
          <tr key={r.id}>
            <td>{r.code}</td>
            <td>{r.name}</td>
            <td>{r.resource_type.toLowerCase()}</td>
            <td>{r.status.toLowerCase().replace("_", " ")}</td>
            <td>{[r.manufacturer, r.model].filter(Boolean).join(" ")}</td>
            <td>{r.capacity_per_hour ?? ""}</td>
          </tr>
        ))}
      </tbody>
    </table>
  ) : (
    <p className="muted">No resources here.</p>
  );
}

function KpiTab({ resources }) {
  const query = useMemo(() => analyticsQuery({ days: 30, group: "machine" }, new Date(Math.floor(Date.now() / 60000) * 60000)), []);
  const { status, data, error } = useAsync(() => mes.analytics(query), query);
  const lines = kpiLines(data, resources);
  return (
    <DataState loading={status === "loading"} error={error} hasData={lines.length > 0} noun="KPIs" emptyTitle="No finished work on these machines in the last 30 days" emptyMessage="KPIs appear once operations that used these machines have ended.">
      <table aria-label="KPIs by machine">
        <thead>
          <tr><th>Machine</th><th>Executions</th><th>Yield</th><th>Run</th><th>Downtime</th><th>OEE</th></tr>
        </thead>
        <tbody>
          {lines.map((g) => (
            <tr key={g.key}>
              <td>{g.key}</td>
              <td>{g.executions}</td>
              <td>{percent(g.yield)}</td>
              <td>{minutesText(g.run_minutes)}</td>
              <td>{minutesText(g.downtime_minutes)}</td>
              <td>{percent(g.oee)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </DataState>
  );
}

function AvailabilityTab({ resources }) {
  const machines = resources.filter((r) => r.resource_type === "MACHINE").slice(0, 12);
  const key = machines.map((m) => m.code).join(",");
  const { status, data, error } = useAsync(
    () => Promise.all(machines.map((m) => mes.availability(m.code).catch(() => ({ machine: m.code, unavailable: true })))),
    key
  );
  const rows = data || [];
  return (
    <DataState loading={status === "loading"} error={error} hasData={rows.length > 0} noun="availability" emptyTitle="No machines here" emptyMessage="Availability is shown for machines that send their state.">
      <table aria-label="Availability, last 24 hours">
        <thead>
          <tr><th>Machine</th><th>Now</th><th>Running</th><th>Observed</th></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.machine}>
              <td>{r.machine}</td>
              <td>{r.unavailable ? "not available to you" : r.last_state || "no signal"}</td>
              <td>{r.run_percent == null ? "–" : `${r.run_percent}%`}</td>
              <td>{r.observed_minutes == null ? "–" : minutesText(r.observed_minutes)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </DataState>
  );
}

const numberOrNull = (v) => (v === "" || v === null || v === undefined ? null : Number(v));

function EditTab({ node, resources, onDone }) {
  const feedback = useFeedback();
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState([]);
  const [add, setAdd] = useState({ kind: "node", code: "", name: "", type: "AREA", skills: "" });
  const [place, setPlace] = useState({ target: "node", x: "", y: "", w: "", d: "", h: "" });
  const run = async (fn, message) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      feedback.success(message);
      await onDone?.();
      return true;
    } catch (e) {
      setError(e);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const submitAdd = async () => {
    const errs = [];
    if (!add.code.trim()) errs.push("Give a code.");
    if (!add.name.trim()) errs.push("Give a name.");
    setProblems(errs);
    if (errs.length) return;
    const skills = add.skills.split(",").map((s) => s.trim()).filter(Boolean);
    const ok = await run(
      () =>
        add.kind === "node"
          ? mes.createNode({ node_type: add.type, code: add.code.trim(), name: add.name.trim(), parent_id: node.id })
          : mes.createResource({ resource_type: add.type, code: add.code.trim(), name: add.name.trim(), node_id: node.id, ...(skills.length ? { skills } : {}) }),
      add.kind === "node" ? "Node added." : "Resource added."
    );
    if (ok) setAdd({ ...add, code: "", name: "", skills: "" });
  };
  const submitPlace = async () => {
    const target = place.target === "node" ? node : resources.find((r) => String(r.id) === place.target);
    const nums = { x: numberOrNull(place.x), y: numberOrNull(place.y), w: numberOrNull(place.w), d: numberOrNull(place.d), h: numberOrNull(place.h) };
    const errs = [];
    if (!target) errs.push("Choose what to place.");
    for (const k of ["x", "y", "w", "d"]) if (nums[k] === null || !Number.isFinite(nums[k])) errs.push(`Give ${k}.`);
    setProblems(errs);
    if (errs.length) return;
    const layout = { x: nums.x, y: nums.y, w: nums.w, d: nums.d, ...(nums.h ? { h: nums.h } : {}) };
    const metadata = { ...(target.metadata || {}), layout };
    await run(() => (place.target === "node" ? mes.updateNode(node.id, { metadata }) : mes.updateResource(target.id, { metadata })), "Place saved.");
  };
  return (
    <div className="fy-edit">
      <ErrorNotice error={error} ctx={{ method: "POST" }} onDismiss={() => setError(null)} />
      {problems.length ? (
        <ul className="sf-errors" role="alert">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      ) : null}
      <section aria-label="Add under this node" className="sk-form">
        <h4>Add under {node.code}</h4>
        <div className="row">
          <label className="field">
            <span>What</span>
            <select value={add.kind} onChange={(e) => setAdd({ ...add, kind: e.target.value, type: e.target.value === "node" ? "AREA" : "MACHINE" })}>
              <option value="node">Node</option>
              <option value="resource">Resource</option>
            </select>
          </label>
          <label className="field">
            <span>Type</span>
            <select value={add.type} onChange={(e) => setAdd({ ...add, type: e.target.value })}>
              {(add.kind === "node" ? NODE_TYPES : RESOURCE_TYPES).map((t) => (
                <option key={t} value={t}>
                  {t.toLowerCase()}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Code</span>
            <input value={add.code} onChange={(e) => setAdd({ ...add, code: e.target.value })} />
          </label>
          <label className="field grow">
            <span>Name</span>
            <input value={add.name} onChange={(e) => setAdd({ ...add, name: e.target.value })} />
          </label>
          {add.kind === "resource" && ["MACHINE", "OPERATOR"].includes(add.type) ? (
            <label className="field">
              <span>{add.type === "MACHINE" ? "Skills needed to run it" : "Skills"} (comma separated)</span>
              <input value={add.skills} onChange={(e) => setAdd({ ...add, skills: e.target.value })} />
            </label>
          ) : null}
          <button type="button" className="btn secondary" disabled={busy} onClick={submitAdd}>
            Add
          </button>
        </div>
      </section>
      <section aria-label="Place on the floor plan" className="sk-form">
        <h4>Place on the floor plan</h4>
        <p className="muted">Metres from the corner of the parent. Leave a thing unplaced and it is laid out automatically.</p>
        <div className="row">
          <label className="field">
            <span>Place</span>
            <select value={place.target} onChange={(e) => setPlace({ ...place, target: e.target.value })}>
              <option value="node">{node.code} (this node)</option>
              {resources.filter((r) => r.node_id === node.id).map((r) => (
                <option key={r.id} value={String(r.id)}>
                  {r.code}
                </option>
              ))}
            </select>
          </label>
          {[["x", "X"], ["y", "Y"], ["w", "Width"], ["d", "Depth"], ["h", "Height"]].map(([k, label]) => (
            <label className="field" key={k}>
              <span>{label}</span>
              <input inputMode="decimal" value={place[k]} onChange={(e) => setPlace({ ...place, [k]: e.target.value })} />
            </label>
          ))}
          <button type="button" className="btn secondary" disabled={busy} onClick={submitPlace}>
            Save place
          </button>
        </div>
      </section>
    </div>
  );
}

const TABS = [["layout", "Layout"], ["resources", "Resources"], ["kpis", "KPIs"], ["availability", "Availability"], ["edit", "Edit"]];

export default function FactoryPage() {
  const tree = useAsync(() => mes.factoryTree(), 0);
  const res = useAsync(() => mes.resources("?pageSize=500"), 0);
  const [selected, setSelected] = useState(null);
  const [tab, setTab] = useState("layout");
  const items = tree.data?.items || [];
  const resources = res.data?.items || [];
  const flat = useMemo(() => flattenTree(items), [items]);
  const current = selected != null ? findNode(items, selected) : items[0] || null;
  const below = useMemo(() => {
    if (!current) return [];
    const ids = new Set(flattenTree([current]).map((n) => n.id));
    return resources.filter((r) => ids.has(r.node_id));
  }, [current, resources]);
  const summary = summarise(below);
  useFloorLive(() => res.reload()); // the floor view follows the work
  const reload = async () => {
    tree.reload();
    res.reload();
  };
  return (
    <div className="fy-page">
      <div className="page-head">
        <div>
          <h2>Factory</h2>
          <p className="muted">Sites, areas, floors, lines and cells, what stands in them, and how they are doing.</p>
        </div>
      </div>
      <DataState loading={tree.status === "loading"} error={tree.error} hasData={flat.length > 0} noun="factory" emptyTitle="No factory yet" emptyMessage="Create a site through the API or an import; then add areas and machines here.">
        <div className="fy-cols">
          <nav aria-label="Factory tree">
            <Tree items={items} selected={current?.id} onSelect={setSelected} />
          </nav>
          {current ? (
            <section aria-label={`Node ${current.code}`}>
              <h3>
                {current.name || current.code} <span className="muted">{current.node_type.toLowerCase()} {current.code}</span>
              </h3>
              <p className="muted">
                {summary.machines} machine{summary.machines === 1 ? "" : "s"}
                {summary.machines ? `, ${summary.active} active${summary.other ? `, ${summary.other} not active` : ""}` : ""}
              </p>
              <div className="pb-tabs" role="tablist" aria-label="Views">
                {TABS.map(([key, label]) => (
                  <button key={key} type="button" role="tab" aria-selected={tab === key} className={`btn ${tab === key ? "" : "ghost"}`} onClick={() => setTab(key)}>
                    {label}
                  </button>
                ))}
              </div>
              {tab === "layout" ? <Plan root={current} resources={below} selectedId={current.id} onSelect={setSelected} /> : null}
              {tab === "resources" ? <ResourcesTab resources={below} /> : null}
              {tab === "kpis" ? <KpiTab resources={below} /> : null}
              {tab === "availability" ? <AvailabilityTab resources={below} /> : null}
              {tab === "edit" ? <EditTab node={current} resources={below} onDone={reload} /> : null}
            </section>
          ) : null}
        </div>
      </DataState>
    </div>
  );
}
