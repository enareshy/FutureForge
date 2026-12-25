import React, { useEffect, useMemo, useState } from "react";
import { properties } from "../api.js";

// Custom-property columns for a list of records. The administrator marks the default columns ("show in lists"); each user
// can add or remove columns for themselves, and the choice is remembered in this browser.
//
//   const cols = usePropertyColumns("pdm_item", items);
//   <thead><tr>...{cols.headers}...</tr></thead>   <td> cells: {cols.cells(row)}
//   {cols.chooser}  (the "Columns" picker; renders nothing when the customer has no properties)
const storageKey = (kind) => `ff.columns.${kind}`;

function savedChoice(kind) {
  try {
    const raw = window.localStorage.getItem(storageKey(kind));
    const parsed = raw ? JSON.parse(raw) : null;
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export default function usePropertyColumns(kind, rows) {
  const [choice, setChoice] = useState(() => savedChoice(kind));
  const [result, setResult] = useState({ definitions: [], defaults: [], values: {} });
  const [open, setOpen] = useState(false);
  const [tick, setTick] = useState(0);
  const ids = useMemo(() => (rows || []).map((r) => r.id).join(","), [rows]);
  const wanted = choice ? choice.join(",") : null;

  useEffect(() => {
    let live = true;
    properties
      .columns(kind, ids ? ids.split(",").map(Number) : [], wanted === null ? undefined : wanted.split(",").filter(Boolean))
      .then((r) => live && setResult(r))
      .catch(() => live && setResult({ definitions: [], defaults: [], values: {} }));
    return () => {
      live = false;
    };
  }, [kind, ids, wanted, tick]);

  const shown = choice ?? result.defaults;
  const columns = result.definitions.filter((d) => shown.includes(d.code));

  function toggle(code) {
    const next = shown.includes(code) ? shown.filter((c) => c !== code) : [...shown, code];
    setChoice(next);
    try {
      window.localStorage.setItem(storageKey(kind), JSON.stringify(next));
    } catch {
      /* private mode: the choice just is not remembered */
    }
  }

  const show = (v) => (v === null || v === undefined ? "" : typeof v === "boolean" ? (v ? "Yes" : "No") : String(v));

  return {
    reload: () => setTick((t) => t + 1),
    headers: columns.map((d) => <th key={d.code}>{d.label}</th>),
    cells: (row) => columns.map((d) => <td key={d.code}>{show(result.values[row.id]?.[d.code])}</td>),
    // The same columns for the shared DataTable.
    columns: columns.map((d) => ({ key: `prop_${d.code}`, header: d.label, render: (row) => show(result.values[row.id]?.[d.code]) })),
    chooser: result.definitions.length ? (
      <span className="column-chooser">
        <button className="btn ghost" onClick={() => setOpen((o) => !o)}>Columns</button>
        {open ? (
          <span role="group" aria-label="Property columns">
            {result.definitions.map((d) => (
              <label key={d.code} className="field inline">
                <input type="checkbox" checked={shown.includes(d.code)} onChange={() => toggle(d.code)} /> {d.label}
              </label>
            ))}
          </span>
        ) : null}
      </span>
    ) : null,
  };
}
