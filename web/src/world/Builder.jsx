import React, { useRef, useState } from "react";
import { KIT } from "./kit.js";
import { rotateQuarter, toLayoutJson, fromLayoutJson } from "./layoutStore.js";
import { mes } from "../api.js";

/** Longest side of a floor-plan picture before it is sent (the server keeps at most 700 KB). */
const MAX_SIDE = 1400;

/** Shrinks a picked image to a JPEG the server accepts. */
export async function downscale(file, maxSide = MAX_SIDE) {
  const bitmap = await createImageBitmap(file);
  const k = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * k);
  canvas.height = Math.round(bitmap.height * k);
  canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.8));
  const data = await new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1]);
    r.onerror = reject;
    r.readAsDataURL(blob);
  });
  return { mime: "image/jpeg", data_base64: data, aspect: canvas.width / canvas.height };
}

/** The builder's tool strip: the kit to pick from, the selected item's name, work centre and turn, the floor-plan picture, and save. */
export default function Builder({ kitKey, onKit, selected, onRename, onRotate, onRemove, draftCount, message, onSave, saving, onDiscard, items, onImport, hallId, onPicture, centres, onCentre, onSimulate }) {
  const file = useRef(null);
  const json = useRef(null);
  const [err, setErr] = useState("");
  const pick = async (e) => {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (!f) return;
    try {
      setErr("");
      const img = await downscale(f);
      await onPicture(img);
    } catch (x) {
      setErr(x.message || "That picture could not be used.");
    }
  };
  const importJson = async (e) => {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (!f) return;
    try {
      setErr("");
      onImport(fromLayoutJson(await f.text()));
    } catch (x) {
      setErr(x.message);
    }
  };
  const exportJson = () => {
    const blob = new Blob([JSON.stringify(toLayoutJson(items), null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "plant-layout.json";
    a.click();
    URL.revokeObjectURL(a.href);
  };
  return (
    <section className="world-builder panel" aria-label="Quick builder">
      <div className="panel-head"><h3>Build</h3></div>
      <p className="muted">Pick a machine, then tap or click the floor to put it down. Drag a placed machine to move it.</p>
      <div className="world-kit" role="listbox" aria-label="Machine kit">
        {KIT.map((k) => (
          <button key={k.key} type="button" role="option" aria-selected={kitKey === k.key} className={`world-kit-item ${kitKey === k.key ? "on" : ""}`} draggable onDragStart={(e) => { e.dataTransfer.setData("text/kit", k.key); onKit(k.key); }} onClick={() => onKit(kitKey === k.key ? null : k.key)}>
            {k.label}
          </button>
        ))}
      </div>
      {selected ? (
        <div className="world-edit">
          <label className="field">Name<input value={selected.name} onChange={(e) => onRename(e.target.value)} /></label>
          <div className="muted">Work centre: <strong>{selected.nodeCode || "—"}</strong>{centres?.length ? (
            <select aria-label="Work centre" value={selected.nodeId ?? ""} onChange={(e) => onCentre(Number(e.target.value))}>
              {centres.map((c) => <option key={c.id} value={c.id}>{c.code}</option>)}
            </select>) : null}</div>
          <div className="row">
            <button type="button" className="btn secondary" onClick={onRotate}>Turn {rotateQuarter(selected.r || 0)}°</button>
            {selected.isNew ? <button type="button" className="btn ghost" onClick={onRemove}>Remove</button> : null}
          </div>
        </div>
      ) : null}
      {message ? <p role={/^(Saved|Floor plan picture saved|\d+ machine)/.test(message) ? "status" : "alert"} className={/^(Saved|Floor plan picture saved|\d+ machine)/.test(message) ? "muted" : "world-warn"}>{message}</p> : null}
      {err ? <p role="alert" className="world-warn">{err}</p> : null}
      <div className="row">
        <button type="button" className="btn primary" disabled={!draftCount || saving} onClick={onSave}>{saving ? "Saving…" : `Save ${draftCount || ""} change${draftCount === 1 ? "" : "s"}`.replace("  ", " ")}</button>
        <button type="button" className="btn ghost" disabled={!draftCount} onClick={onDiscard}>Discard</button>
        {onSimulate ? <button type="button" className="btn secondary" disabled={!draftCount} onClick={onSimulate} title="Run the factory simulation on a copy that has these changes; nothing is saved">Try in simulation</button> : null}
      </div>
      <div className="row">
        <button type="button" className="btn secondary" disabled={!hallId} onClick={() => file.current?.click()}>Floor plan picture…</button>
        <button type="button" className="btn ghost" onClick={exportJson}>Export layout</button>
        <button type="button" className="btn ghost" onClick={() => json.current?.click()}>Import layout</button>
      </div>
      <input ref={file} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={pick} />
      <input ref={json} type="file" accept="application/json" hidden onChange={importJson} />
    </section>
  );
}
