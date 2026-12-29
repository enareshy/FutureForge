// "Your next job" (D20): the operator terminal's first job as a mission card, with Start, Pause and End as 72 px buttons. They are the terminal's own
// actions (the same calls and the same offline queue the operation panel uses), so sign-in, offline work and the execution rules do not change. Bolt says
// one line when the job is not ready (from the terminal's own data). Points are the team's; no screen here shows anyone else's.
import * as React from "react";
import { cn } from "../ui/index.ts";
import { Helper } from "./Helper.tsx";
import { stateOf } from "../shopfloor/model.js";
import { localStamp } from "../ui/time.ts";

interface Props {
  item: any;
  terminal: any;
  helper?: { name: string; color: string };
  /** End opens the operation's own end form (quantities, rejects, serials) in the panel below. */
  onEnd: (item: any) => void;
  onChanged: () => void;
  points?: number;
}

const BIG = "min-h-[72px] min-w-[160px] rounded-ui px-6 text-xl font-bold disabled:opacity-50";

export function JobMission({ item, terminal, helper = { name: "Bolt", color: "#FACC15" }, onEnd, onChanged, points = 1 }: Props) {
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState("");
  const state = stateOf(item);
  const execution = item.open_execution ?? null;
  const machine = (item.machines_and_tools ?? []).find((m: any) => m.type === "MACHINE") ?? null;
  const blocked = state === "blocked" && (item.blockers ?? []).length ? `This job is not ready: ${item.blockers.join("; ")}.` : "";
  const run = async (work: () => Promise<any>, done: string) => {
    setBusy(true); setMessage("");
    try { const r = await work(); setMessage(r?.queued ? `${done} Saved on this device; it is sent when the network is back.` : done); onChanged(); } catch (e: any) { setMessage(e?.message ?? "That could not be done."); } finally { setBusy(false); }
  };
  return (
    <section className="flex flex-col gap-4 rounded-ui border border-border bg-surface p-5" aria-label="Your next job" data-job-mission={`${item.work_order}:${item.operation}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-heading text-2xl font-semibold">Your next job</h2>
        <span className="font-bold text-gold" aria-label={`Ending it earns ${points} point${points === 1 ? "" : "s"} for the team`}>+{points}</span>
      </div>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div><dt className="text-sm text-muted">Work order</dt><dd className="text-xl font-bold">{item.work_order}</dd></div>
        <div><dt className="text-sm text-muted">Operation</dt><dd className="text-xl font-bold">{item.operation} {item.operation_name ?? ""}</dd></div>
        <div><dt className="text-sm text-muted">Machine</dt><dd className="text-xl font-bold">{machine ? machine.name || machine.code : "None booked"}</dd></div>
        <div><dt className="text-sm text-muted">Make</dt><dd className="text-xl font-bold">{item.quantity} {item.uom ?? ""}</dd></div>
      </dl>
      {item.planned_start ? <p className="text-muted">Planned to start {localStamp(item.planned_start)}{item.planned_duration ? `, about ${item.planned_duration}` : ""}.</p> : null}
      {blocked ? (
        <div className="flex items-start gap-3" data-helper-line>
          <Helper color={helper.color} name={helper.name} size={44} />
          <p className="rounded-ui border border-warn p-3">“{blocked}”</p>
        </div>
      ) : null}
      <div className="flex flex-wrap gap-3">
        {state === "ready" || state === "blocked" ? (
          <button type="button" className={cn(BIG, "bg-ok text-[#0B1426]")} disabled={busy || state === "blocked"} onClick={() => run(() => terminal.start(item.work_order, item.operation), "Started.")} aria-label="Start the job" data-start>Start</button>
        ) : null}
        {state === "running" && execution ? (
          <button type="button" className={cn(BIG, "bg-warn text-[#0B1426]")} disabled={busy} onClick={() => run(() => terminal.pause(execution.id, { kind: "BREAK" }), "Paused for a break.")} aria-label="Pause the job" data-pause>Pause</button>
        ) : null}
        {state === "paused" && execution ? (
          <button type="button" className={cn(BIG, "bg-ok text-[#0B1426]")} disabled={busy} onClick={() => run(() => terminal.resume(execution.id), "Back at it.")} aria-label="Go on with the job" data-resume>Go on</button>
        ) : null}
        {(state === "running" || state === "paused") && execution ? (
          <button type="button" className={cn(BIG, "bg-accent text-accent-foreground")} disabled={busy} onClick={() => onEnd(item)} aria-label="End the job" data-end>End</button>
        ) : null}
      </div>
      {message ? <p role="status" className="font-semibold">{message}</p> : null}
      <p className="text-sm text-muted">Measurements, material and the steps are in the job below.</p>
    </section>
  );
}
export default JobMission;
