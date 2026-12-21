// The sample-company panel (D12): for a presenter. Is the company at its start, the scripted events as buttons, and reset to the start. It is only for the sample company's
// administrator; anywhere else the server says no and this page says it is not available.
import * as React from "react";
import { samplePanel } from "../api.js";
import { Badge, Button, Card, CardTitle, Page } from "../ui/index.ts";

// What each button should do, and the alert it raises: the same table as docs/WALKTHROUGH_SCRIPT.md ("What each panel button should do"). The plan alerts need a committed plan.
const EVENTS: Array<{ key: string; label: string; hint: string }> = [
  { key: "new-enquiry", label: "New customer enquiry", hint: "A draft quote arrives for Sales to price and send. No alert: a quote is not an order yet." },
  { key: "supplier-late", label: "Supplier confirms late", hint: "A delivery moves later. The planner gets an alert with a fix (needs a committed plan)." },
  { key: "machine-down", label: "Machine down", hint: "The busiest machine stops: red in Factory, Live. The planner is told its jobs will be late (needs a committed plan)." },
  { key: "machine-up", label: "Machine back up", hint: "The machine runs again, and its alert clears by itself." },
  { key: "pallet-arrives", label: "Pallet arrives", hint: "A good pallet is booked in; the forklift takes it to a rack. No alert." },
  { key: "bad-pallet", label: "Truck arrives with a bad pallet", hint: "A lot waits on the dock for Receiving. Rejecting it makes the return to the supplier and a non-conformance for Quality." },
];

const say = (r: any) => Object.entries(r ?? {}).filter(([, v]) => v !== null && typeof v !== "object").map(([k, v]) => `${k.replace(/_/g, " ")}: ${v}`).join(" · ");

export function SamplePanel() {
  const [status, setStatus] = React.useState<any>(null);
  const [error, setError] = React.useState<string>("");
  const [log, setLog] = React.useState<Array<{ key: string; text: string; ok: boolean }>>([]);
  const [busy, setBusy] = React.useState<string>("");
  const load = React.useCallback(() => { samplePanel.status().then((s: any) => { setStatus(s); setError(""); }).catch((e: any) => setError(String(e?.message ?? e))); }, []);
  React.useEffect(load, [load]);
  const running = status?.reset?.state === "running";
  React.useEffect(() => {
    if (!running) return;
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, [running, load]);

  const fire = async (e: { key: string; label: string }) => {
    setBusy(e.key);
    try {
      const out = await samplePanel.event(e.key);
      setLog((l) => [{ key: e.key, text: `${e.label} — ${say(out)}`, ok: true }, ...l].slice(0, 8));
    } catch (err: any) {
      setLog((l) => [{ key: e.key, text: `${e.label} — ${String(err?.message ?? err)}`, ok: false }, ...l].slice(0, 8));
    } finally { setBusy(""); load(); }
  };
  const doReset = async () => {
    if (!window.confirm("Reset the sample company to its start? Everything done in it is removed, and everyone signs in again.")) return;
    setBusy("reset");
    try { await samplePanel.reset(); } catch (err: any) { setError(String(err?.message ?? err)); } finally { setBusy(""); load(); }
  };

  if (error && !status) return <Page title="Sample company"><p className="text-muted" role="alert">This panel is not available here. {error}</p></Page>;
  if (!status) return <Page title="Sample company"><p className="text-muted">Loading…</p></Page>;
  if (!status.allowed) return <Page title="Sample company"><p className="text-muted">This is only for the sample company.</p></Page>;
  const diffs: any[] = status.differences ?? [];
  const r = status.reset ?? {};
  return (
    <Page title="Sample company">
      <div className="flex flex-col gap-6" data-sample-panel>
        <Card className="flex flex-col gap-2">
          <CardTitle>Where it stands</CardTitle>
          {status.at_start ? <p><Badge tone="good">At the start</Badge> The company holds exactly what the seed gave it. Ready to present.</p> : (
            <>
              <p><Badge tone="attention">Changed since the start</Badge> Reset before the next showing.</p>
              <ul className="m-0 list-none p-0 text-sm text-muted" data-differences>{diffs.map((d) => <li key={d.key}>{d.label}: {d.start} at the start, {d.now} now</li>)}</ul>
            </>
          )}
        </Card>

        <Card className="flex flex-col gap-3">
          <CardTitle>Scripted events</CardTitle>
          <div className="grid gap-3 md:grid-cols-2">
            {EVENTS.map((e) => (
              <div key={e.key} className="flex flex-col gap-1">
                <Button onClick={() => fire(e)} disabled={Boolean(busy) || running} data-event={e.key}>{busy === e.key ? "Working…" : e.label}</Button>
                <span className="text-sm text-muted">{e.hint}</span>
              </div>
            ))}
          </div>
          <ul className="m-0 list-none p-0 text-sm" aria-live="polite" data-event-log>{log.map((l, i) => <li key={i} className={l.ok ? "text-ok" : "text-danger"}>{l.text}</li>)}</ul>
        </Card>

        <Card className="flex flex-col gap-2">
          <CardTitle>Reset to the start</CardTitle>
          <p className="text-sm text-muted">Removes the sample company and builds it again, the same each time. It takes a few minutes; everyone then signs in again.</p>
          {r.ok === false ? <p className="text-sm text-danger" role="alert">Not set up on this server: {r.missing?.join(", ")} must be set.</p> : null}
          <div><Button onClick={doReset} disabled={Boolean(busy) || running || r.ok === false} data-reset>{running ? "Resetting…" : "Reset to the start"}</Button></div>
          {r.state && r.state !== "idle" ? <p className="text-sm" data-reset-state={r.state}>{r.state === "running" ? "Resetting…" : r.state === "done" ? "Done. Sign out and sign in again." : "The reset failed. See the last lines below."}</p> : null}
          {r.lines?.length ? <pre className="max-h-40 overflow-auto rounded bg-surface-2 p-2 text-xs">{r.lines.slice(-8).join("\n")}</pre> : null}
        </Card>
      </div>
    </Page>
  );
}
