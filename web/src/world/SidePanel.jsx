import React, { useState } from "react";
import { useNavigate } from "react-router-dom";
import { mes } from "../api.js";
import { actionFor, badgeOf } from "./worldModel.js";

/** The machine you tapped: what it is doing, what is waiting, and the one thing your role can do about it. */
export default function SidePanel({ machine, persona, onClose, onChanged, onFlow }) {
  const go = useNavigate();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  if (!machine) return null;
  const b = badgeOf(machine);
  const action = actionFor(persona, machine);

  const run = async () => {
    setBusy(true);
    setNote("");
    try {
      if (action.key === "start") {
        await mes.start(machine.next.work_order, machine.next.operation, {});
        setNote(`Started ${machine.next.work_order} on ${machine.name}.`);
      } else if (action.key === "fault") {
        await mes.updateResource(machine.resource_id, { status: "OUT_OF_SERVICE" });
        setNote(`${machine.name} is reported down. Planning has been told.`);
      } else if (action.key === "restore") {
        await mes.updateResource(machine.resource_id, { status: "ACTIVE" });
        setNote(`${machine.name} is back in service.`);
      } else {
        go(`/planning/previews?machine=${encodeURIComponent(machine.code)}`);
        return;
      }
      onChanged?.();
    } catch (e) {
      setNote(e.message || "That did not work.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside className="world-side panel" aria-label={`Machine ${machine.name}`}>
      <div className="panel-head">
        <h3>{machine.name}</h3>
        <button type="button" className="btn ghost" onClick={onClose} aria-label="Close">×</button>
      </div>
      <p><span className="world-dot" style={{ background: b.color }} /> <strong>{b.label}</strong>{machine.why ? <span className="muted"> — {machine.why}</span> : null}</p>
      <p>{b.job}</p>
      <p className="muted">Queue {b.queue} · Work centre load {b.load}%{machine.bottleneck ? " · bottleneck" : ""}{b.late ? " · has late orders" : ""}</p>
      {machine.jobs?.length ? (
        <ul className="world-jobs">
          {machine.jobs.map((j) => (
            <li key={`${j.work_order}-${j.operation}`}>
              <button type="button" className="linklike" onClick={() => onFlow?.(j.work_order)}>{j.work_order}</button> {j.operation_name || j.operation}
              {j.in_progress ? " · running" : ""}{j.late ? " · late" : ""}
            </li>
          ))}
        </ul>
      ) : <p className="muted">Nothing is waiting here.</p>}
      {action ? <button type="button" className="btn primary world-action" disabled={busy} onClick={run}>{action.label}</button> : null}
      {note ? <p role="status">{note}</p> : null}
    </aside>
  );
}
