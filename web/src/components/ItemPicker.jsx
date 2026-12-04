import React, { useEffect, useState } from "react";
import { pdm } from "../api.js";

// Search the product data by part number or name and pick one, instead of typing its id by hand.
// onPick receives { item_number, name }.
export default function ItemPicker({ onPick, disabled = false }) {
  const [text, setText] = useState("");
  const [results, setResults] = useState([]);
  const [error, setError] = useState("");

  useEffect(() => {
    const q = text.trim();
    if (q.length < 2) {
      setResults([]);
      return undefined;
    }
    let live = true;
    const timer = setTimeout(() => {
      pdm
        .items(`?q=${encodeURIComponent(q)}&pageSize=8`)
        .then((r) => {
          if (!live) return;
          setError("");
          setResults(r.items || []);
        })
        .catch((err) => live && setError(err.message));
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [text]);

  return (
    <div className="item-picker">
      <label className="field">
        <span>Search parts (number or name)</span>
        <input value={text} disabled={disabled} onChange={(e) => setText(e.target.value)} placeholder="seal" />
      </label>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {results.length ? (
        <ul className="picker-results" aria-label="Matching parts">
          {results.map((r) => (
            <li key={r.id}>
              <button
                type="button"
                className="btn ghost"
                onClick={() => {
                  onPick({ item_number: r.item_number, name: r.name });
                  setText("");
                  setResults([]);
                }}
              >
                {r.item_number} — {r.name}
              </button>
            </li>
          ))}
        </ul>
      ) : text.trim().length >= 2 && !error ? <p className="subtle">No matching part. You can still type an id below for other kinds of object.</p> : null}
    </div>
  );
}
