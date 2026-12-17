import React, { useState } from "react";
import { useNavigate } from "react-router-dom";
import { mes } from "../api.js";
import { actionFor, badgeOf } from "./worldModel.js";
import { ROLE_LABELS } from "./living/animationMap.js";
import { taskText } from "./living/liveModel.js";

/** The machine you tapped: what it is doing, what is waiting, and the one thing your role can do about it. */
export default function SidePanel({ machine: machineIn, person, place, stored, machines, persona, onClose, onChanged, onFlow }) {
  const go = useNavigate();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  // A person shows only name, role and current task (never where they have been); their one action is about the machine they are working at.
  const machine = machineIn || (person?.task?.machine_id != null ? machines?.get(person.task.machine_id) : null) || null;
  if (!machine && !person && !place) return null;
  const b = machine ? badgeOf(machine) : null;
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

  if (person && !machineIn) {
    return (
      <aside className="world-side panel" aria-label={`Person ${person.name}`}>
        <div className="panel-head"><h3>{person.name}</h3><button type="button" className="btn ghost" onClick={onClose} aria-label="Close">×</button></div>
        <p><strong>{ROLE_LABELS[person.role] || person.role}</strong></p>
        <p>{taskText(person)}</p>
        {machine ? <p className="muted">At {machine.name}: {b.label}</p> : null}
        {action ? <button type="button" className="btn primary world-action" disabled={busy} onClick={run}>{action.label}</button> : null}
        {note ? <p role="status">{note}</p> : null}
      </aside>
    );
  }
  if (place && !machineIn) {
    const here = [...(stored || new Map()).entries()].filter(([, rack]) => rack?.id === place.id).length;
    return (
      <aside className="world-side panel" aria-label={`Place ${place.name || place.code}`}>
        <div className="panel-head"><h3>{place.name || place.code}</h3><button type="button" className="btn ghost" onClick={onClose} aria-label="Close">×</button></div>
        <p className="muted">{place.zone === "storage" ? "Rack" : place.zone === "goods_in" ? "Goods in" : place.zone === "break" ? "Break area" : "Fixture"}</p>
        {place.zone === "storage" ? <p>{here ? `${here} pallet${here === 1 ? "" : "s"} stored by the forklift since you opened this screen.` : "No new pallets since you opened this screen."}</p> : null}
        <button type="button" className="btn primary world-action" onClick={() => go("/planning/previews")}>Open a plan preview</button>
      </aside>
    );
  }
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
