import React, { Suspense, useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { layouts } from "../api.js";
import { webglAvailable } from "../world/worldModel.js";
import { useLibrary } from "./library.js";
import Plan2D from "./Plan2D.jsx";
import { qualityTier } from "./quality.js";

// /factory (D8, D9, D10): the factory in 3D, one screen with three modes. Edit draws the layout from the parts library (the layout role); Live shows the
// factory as it is now; Simulate tries a plan on the published layout. The 3D code is its own chunk, loaded only here. Without WebGL the published layout
// is shown from above in 2D, read-only.

const EditMode = React.lazy(() => import("./EditMode.jsx"));
const LiveMode = React.lazy(() => import("./LiveMode.jsx"));
const SimulationPage = React.lazy(() => import("../simulation/SimulationPage.jsx"));

const MODES = [
  { key: "edit", label: "Edit", hint: "Draw the factory from the library and publish it" },
  { key: "live", label: "Live", hint: "The factory as it is now" },
  { key: "simulate", label: "Simulate", hint: "Try a plan on the published layout" },
];

function useSites() {
  const [s, setS] = useState({ status: "loading", items: [] });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let alive = true;
    layouts.sites().then((r) => alive && setS({ status: "ready", items: r.items || [] })).catch((error) => alive && setS({ status: "error", items: [], error }));
    return () => { alive = false; };
  }, [nonce]);
  return { ...s, reload: () => setNonce((n) => n + 1) };
}

/** The published layout drawn flat, for a browser without WebGL. */
function Flat({ site, lib }) {
  const [s, setS] = useState({ status: "loading" });
  useEffect(() => {
    layouts.published(site.id).then((r) => setS({ status: "ready", layout: r.layout })).catch((error) => setS({ status: "error", error }));
  }, [site.id]);
  if (s.status === "loading") return <p className="muted" role="status">Loading the layout…</p>;
  if (s.status === "error") return <p className="f3-notice bad" role="alert">The layout could not be read: {s.error?.message}</p>;
  if (!s.layout) return <p className="f3-notice">This site has no published layout yet. Open this page in a browser that can draw 3D to draw it.</p>;
  return <Plan2D layout={s.layout} lookup={lib.lookup} />;
}

export default function FactoryPage({ forceFlat = false }) {
  const [params, setParams] = useSearchParams();
  const sites = useSites();
  const lib = useLibrary();
  const [webgl] = useState(() => !forceFlat && webglAvailable());
  const [quality] = useState(() => qualityTier());
  const [dirty, setDirty] = useState(false);
  const site = useMemo(() => sites.items.find((x) => String(x.id) === params.get("site")) || sites.items[0] || null, [sites.items, params]);
  const mode = MODES.some((m) => m.key === params.get("mode")) ? params.get("mode") : site?.published ? "live" : "edit";
  const go = (patch) => {
    if (dirty && patch.mode && patch.mode !== mode && !window.confirm("Leave the editor? Changes you have not saved are lost.")) return;
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) next.set(k, String(v));
    setParams(next, { replace: true });
  };

  return (
    <div className="f3-page">
      <header className="f3-head">
        <div className="f3-head-title">
          <h2>Factory</h2>
          {sites.items.length > 1 ? (
            <label className="f3-site"><span className="sr-only">Site</span>
              <select value={site?.id ?? ""} onChange={(e) => go({ site: e.target.value })} aria-label="Site">{sites.items.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>
            </label>
          ) : site ? <span className="f3-site-name">{site.name}</span> : null}
          {site?.published ? <span className="f3-status ok" title="The layout Live and Simulate use">Published v{site.published.version}</span> : site ? <span className="f3-status warn">Not published yet</span> : null}
        </div>
        {webgl && site ? (
          <nav className="f3-modes" role="tablist" aria-label="Mode">
            {MODES.map((m) => <button key={m.key} type="button" role="tab" aria-selected={mode === m.key} title={m.hint} className={`f3-mode ${mode === m.key ? "on" : ""}`} onClick={() => go({ mode: m.key })}>{m.label}</button>)}
          </nav>
        ) : null}
        <Link className="f3-structure-link" to="/factory/structure">Factory structure</Link>
      </header>
      {sites.status === "loading" ? <p className="muted" role="status">Loading…</p> : null}
      {sites.status === "error" ? <p className="f3-notice bad" role="alert">{sites.error?.status === 403 ? "You may not see the factory. Ask your administrator." : `The factory could not be read: ${sites.error?.message}`}</p> : null}
      {sites.status === "ready" && !site ? <p className="f3-notice">There is no factory site yet. Add one in <Link to="/factory/structure">Factory structure</Link>, then draw its layout here.</p> : null}
      {site && !webgl ? <Flat site={site} lib={lib} /> : null}
      {site && webgl ? (
        <Suspense fallback={<p className="muted f3-wait" role="status">Loading the 3D view…</p>}>
          {mode === "edit" ? <EditMode key={site.id} site={site} lib={lib} quality={quality} onDirty={setDirty} onPublished={sites.reload} /> : null}
          {mode === "live" ? <LiveMode key={site.id} site={site} lib={lib} quality={quality} /> : null}
          {mode === "simulate" ? <SimulationPage embedded /> : null}
        </Suspense>
      ) : null}
    </div>
  );
}
