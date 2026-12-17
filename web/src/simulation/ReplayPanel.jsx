import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { simulation } from "../api.js";
import { buildNavMesh } from "../world/living/navmesh.js";
import { obstaclesOf } from "../world/living/stations.js";
import { webglAvailable } from "../world/worldModel.js";
import { buildTimeline, clockText, kpisAt, machineAt, makePathOf, SPEEDS, STATE_WORDS } from "./playback.js";

const Scene3D = React.lazy(() => import("../world/Scene3D.jsx"));
const FRAME_MS = 200; // how often the numbers on the screen are refreshed; the 3D layer reads the clock every frame

/** One run, loaded and ready to be drawn: its timeline, the layout it simulated and the walkable floor. */
function useRunView(id) {
  const [state, setState] = useState({ status: "loading" });
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const log = await simulation.log(id);
        const layout = log.layout;
        const items = layout.items.map((i) => ({ ...i, id: i.id ?? i.code }));
        const timeline = buildTimeline({ ...log, layout });
        let nav = null;
        try { nav = await buildNavMesh(layout.bounds, obstaclesOf(items)); } catch { /* straight lines are drawn instead */ }
        if (alive) setState({ status: "ready", log, layout, items, timeline, pathOf: makePathOf(nav?.query ?? null, layout.stations) });
      } catch (error) {
        if (alive) setState({ status: "error", error });
      }
    })();
    return () => { alive = false; };
  }, [id]);
  return state;
}

const Strip = ({ k }) => (
  <dl className="sim-strip" aria-label="Key figures so far">
    <div><dt>Units</dt><dd data-kpi="units">{Math.round(k.units)}</dd></div>
    <div><dt>Per day</dt><dd data-kpi="per-day">{k.throughput_per_day}</dd></div>
    <div><dt>In progress</dt><dd data-kpi="wip">{k.wip}</dd></div>
    <div><dt>On time</dt><dd data-kpi="on-time">{k.finished ? `${k.on_time_percent}%` : "–"}</dd></div>
    <div><dt>Late orders</dt><dd data-kpi="late">{k.late_orders}</dd></div>
    <div><dt>Lead time</dt><dd>{k.finished ? `${k.lead_time_hours} h` : "–"}</dd></div>
    <div><dt>Travel</dt><dd>{Math.round(k.travel_metres)} m</dd></div>
  </dl>
);

function View({ run, data, clock, tick }) {
  const { timeline } = data;
  const [t, setT] = useState(0);
  useEffect(() => { setT(tick); }, [tick]);
  const live = useMemo(() => {
    const machines = new Map();
    for (const item of data.items) {
      const m = machineAt(timeline, item.code, t);
      if (m) machines.set(item.id, { state: m.view, job: m.job ? { work_order: m.job, operation: STATE_WORDS[m.state] } : null, queue: m.queue, load_percent: m.utilisation, late: false });
    }
    return { machines, centres: [] };
  }, [data.items, timeline, t]);
  const k = useMemo(() => kpisAt(timeline, t), [timeline, t]);
  const bounds = data.layout.bounds;
  return (
    <section className="sim-view" aria-label={`Simulation ${run.name}`}>
      <h4>{run.name}</h4>
      <Strip k={k} />
      <div className="sim-stage">
        {webglAvailable() ? (
          <Suspense fallback={<p className="muted">Loading the plant…</p>}>
            <Scene3D nodes={data.layout.nodes} items={data.items} live={live} selectedKey={null} onPick={() => {}} heat={false} flow={null} bounds={bounds} replay={{ timeline, clock, pathOf: data.pathOf }} />
          </Suspense>
        ) : <p className="muted">This browser cannot draw the plant in 3D. The key figures above still follow the replay.</p>}
      </div>
    </section>
  );
}

/** The replay of one or two runs on one clock: play, speed, a slider over the whole run, and the key figures that follow it. Two runs are shown side by side. */
export default function ReplayPanel({ runs }) {
  const views = runs.map((r) => useRunView(r.id)); // eslint-disable-line react-hooks/rules-of-hooks -- at most two, in a fixed order per mounted panel
  const ready = views.every((v) => v.status === "ready");
  const failed = views.find((v) => v.status === "error");
  const end = ready ? Math.min(...views.map((v) => v.timeline.end)) : 0;
  const clock = useRef({ t: 0 });
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(SPEEDS[2]);
  const [tick, setTick] = useState(0);
  const speedRef = useRef(speed);
  speedRef.current = speed;

  useEffect(() => {
    if (!playing || !ready) return undefined;
    let raf = 0;
    let last = performance.now();
    let shown = 0;
    const step = (now) => {
      const dt = (now - last) / 1000;
      last = now;
      clock.current.t = Math.min(end, clock.current.t + dt * speedRef.current.perSecond);
      if (now - shown > FRAME_MS) { shown = now; setTick(clock.current.t); }
      if (clock.current.t >= end) { setPlaying(false); setTick(end); return; }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [playing, ready, end]);

  const seek = useCallback((value) => { clock.current.t = Number(value); setTick(Number(value)); }, []);
  if (failed) return <p role="alert" className="text-danger">The replay could not be loaded: {failed.error?.message || "unknown error"}</p>;
  if (!ready) return <p className="muted" role="status">Loading the replay…</p>;
  return (
    <div className="sim-replay" data-split={runs.length > 1}>
      <div className="sim-controls">
        <button type="button" className="btn primary" onClick={() => { if (clock.current.t >= end) seek(0); setPlaying((p) => !p); }} aria-label={playing ? "Pause" : "Play"}>{playing ? "Pause" : "Play"}</button>
        <div className="sim-speeds" role="group" aria-label="Speed">
          {SPEEDS.map((s) => <button key={s.key} type="button" className={`btn ${s.key === speed.key ? "primary" : "secondary"}`} aria-pressed={s.key === speed.key} onClick={() => setSpeed(s)}>{s.label}</button>)}
        </div>
        <input type="range" className="sim-slider" min={0} max={Math.round(end)} step={1} value={Math.round(tick)} onChange={(e) => seek(e.target.value)} aria-label="Time in the simulation" />
        <output className="sim-clock" aria-live="off">{clockText(tick)}</output>
      </div>
      <div className="sim-views">
        {runs.map((run, i) => <View key={run.id} run={run} data={views[i]} clock={clock} tick={tick} />)}
      </div>
      <p className="muted sim-hint">Queues stand as boxes in front of a station. The badge over a station shows its state, job, queue and how busy it has been so far. Blue people walk, green people work, grey wait, yellow are on a break; the orange machine is the forklift.</p>
    </div>
  );
}
