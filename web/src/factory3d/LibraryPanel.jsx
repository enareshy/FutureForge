import React, { useMemo, useState } from "react";
import { filterParts } from "./editorModel.js";
import { partPicture } from "./library.js";

/**
 * The parts library: search, categories, and a card per part. Drag a card onto the floor, or tap it and then tap the floor (tablets). Sizes are shown in
 * metres so nobody has to guess what fits.
 */
export default function LibraryPanel({ items, categories, armed, onArm, onAddOwn }) {
  const [q, setQ] = useState("");
  const [category, setCategory] = useState("");
  const shown = useMemo(() => filterParts(items, { q, category }), [items, q, category]);
  return (
    <aside className="f3-library" aria-label="Parts library">
      <div className="f3-library-head">
        <h3>Library</h3>
        <input type="search" placeholder="Search parts" aria-label="Search parts" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="f3-chips" role="group" aria-label="Categories">
          <button type="button" className={`f3-chip ${category ? "" : "on"}`} aria-pressed={!category} onClick={() => setCategory("")}>All</button>
          {categories.map((c) => (
            <button key={c.key} type="button" className={`f3-chip ${category === c.key ? "on" : ""}`} aria-pressed={category === c.key} onClick={() => setCategory(category === c.key ? "" : c.key)}>{c.label}</button>
          ))}
        </div>
      </div>
      <ul className="f3-parts">
        {shown.map((p) => {
          const pic = partPicture(p);
          return (
            <li key={p.key}>
              <button type="button" className={`f3-part ${armed === p.key ? "armed" : ""}`} draggable aria-pressed={armed === p.key}
                title={`${p.label}: drag onto the floor, or tap and then tap the floor`}
                onDragStart={(e) => { e.dataTransfer.setData("text/x-layout-part", p.key); e.dataTransfer.effectAllowed = "copy"; }}
                onClick={() => onArm(armed === p.key ? null : p.key)}>
                {pic ? <img src={pic} alt="" width={44} height={44} loading="lazy" /> : <span className="f3-swatch" style={{ background: p.paint?.color ?? "#9aa5b1" }} aria-hidden="true" />}
                <span className="f3-part-name">{p.label}</span>
                <span className="f3-part-size">{p.size.w} × {p.size.d} m</span>
              </button>
            </li>
          );
        })}
        {!shown.length ? <li className="muted f3-none">No part matches “{q}”.</li> : null}
      </ul>
      {onAddOwn ? <button type="button" className="btn ghost f3-own" onClick={onAddOwn}>Add your own model…</button> : null}
    </aside>
  );
}
