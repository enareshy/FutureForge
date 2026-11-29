import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { deployment } from "../api.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
import { CAUSE_LABELS, explainFeature, groupCatalog } from "../entitlements/model.js";

// "Edition & features": what the installed edition includes, and why anything is missing.
//
// Everything shown comes from the existing deployment ledger through GET /api/deployment/
// capabilities (open to any signed-in user) and /api/deployment/meta (vocabulary). Platform
// administrators additionally get the operator notes from /api/deployment/features, which the
// server only allows with the deployment-features permission; a refusal there simply hides that
// section. Feature codes and the deployment profile (support contact, notes) are never shown here.
//
// Included in the edition is not the same as "you can use it": a person also needs the right role
// and permissions, which the modules check themselves. The page says so.
const FILTERS = [
  ["all", "All"],
  ["included", "Included"],
  ["unavailable", "Not available"],
];

export default function EditionPage({ access }) {
  const isPlatformAdmin = (access?.roles || []).some((r) => r.code === "platform.admin");
  const [state, setState] = useState({ status: "loading" });
  const [admin, setAdmin] = useState(null);
  const [filter, setFilter] = useState("all");

  const load = useCallback(() => {
    setState({ status: "loading" });
    Promise.all([deployment.capabilities(), deployment.meta()])
      .then(([caps, meta]) => setState({ status: "ready", caps, meta }))
      .catch((error) => setState({ status: "failed", error }));
    if (isPlatformAdmin) {
      // The server decides; a refusal just means this person cannot manage the deployment.
      deployment
        .features()
        .then((res) => setAdmin({ items: res.items || [] }))
        .catch(() => setAdmin(null));
    } else {
      setAdmin(null);
    }
  }, [isPlatformAdmin]);

  useEffect(() => {
    load();
  }, [load]);

  const view = useMemo(() => {
    if (state.status !== "ready") return null;
    const { caps, meta } = state;
    const editions = meta?.vocabulary?.editions || [];
    const modes = meta?.vocabulary?.modes || [];
    const edition = editions.find((e) => e.code === caps.edition);
    const mode = modes.find((m) => m.code === caps.mode);
    return {
      editionName: edition?.name || caps.edition,
      editionDescription: edition?.description || "",
      modeName: mode?.name || caps.mode,
      groups: groupCatalog(caps.catalog),
      summary: caps.summary,
    };
  }, [state]);

  const notesFor = (code) => admin?.items?.find((f) => f.feature_code === code)?.notes || "";

  return (
    <>
      <div className="topbar">
        <div>
          <div className="brand">Your deployment</div>
          <h1>Edition &amp; features</h1>
          <p className="sub">What your edition includes, and why anything is unavailable.</p>
        </div>
      </div>

      {state.status === "loading" ? <p className="mono" role="status">Loading your edition…</p> : null}

      {state.status === "failed" ? (
        <div className="panel">
          <h3>We can't confirm what your edition includes</h3>
          <p>We couldn't load this information, so nothing is shown rather than a guess.</p>
          <ErrorNotice error={state.error} ctx={{ method: "GET" }} onRetry={load} />
        </div>
      ) : null}

      {view ? (
        <>
          <div className="panel edition-summary">
            <div>
              <div className="muted">Edition</div>
              <h2>{view.editionName}</h2>
              {view.editionDescription ? <p>{view.editionDescription}</p> : null}
            </div>
            <div>
              <div className="muted">Installation type</div>
              <h2>{view.modeName}</h2>
              <p>
                {view.summary.effective} of {view.summary.total} capabilities are included.
              </p>
            </div>
          </div>

          <p className="muted">
            A capability being included doesn't mean everyone can use it: you also need the right role and permissions.
            If something here is included but you can't open it, ask your administrator for access.
          </p>

          {isPlatformAdmin ? (
            <div className="panel edition-admin">
              <h3>For platform administrators</h3>
              <p>
                Editions and feature switches are <b>deployment-wide</b>: they apply to every tenant and cannot be
                overridden by a tenant or organization administrator. They are separate from the roles and permissions
                granted within a tenant.
              </p>
              <p>
                {admin ? (
                  <>
                    Review or change them under <Link to="/deployment">Deployment &amp; editions</Link>.
                  </>
                ) : (
                  <>Your account can't read the deployment settings, so only the summary above is shown.</>
                )}
              </p>
            </div>
          ) : (
            <p className="muted">
              Editions and feature switches are set for the whole deployment by a platform administrator. Organization
              administrators can't change them.
            </p>
          )}

          <div className="tabs" role="group" aria-label="Filter capabilities">
            {FILTERS.map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`tab ${filter === key ? "active" : ""}`}
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>

          {view.groups.map((group) => {
            const items = group.items.filter((f) =>
              filter === "all" ? true : filter === "included" ? f.effective : !f.effective
            );
            if (!items.length) return null;
            return (
              <section className="panel" key={group.category} aria-label={group.label}>
                <div className="panel-head">
                  <h3>{group.label}</h3>
                  <span className="muted">
                    {group.included} of {group.items.length} included
                  </span>
                </div>
                <ul className="edition-list">
                  {items.map((f) => {
                    const info = explainFeature(f, { editionName: view.editionName, modeName: view.modeName });
                    const notes = isPlatformAdmin ? notesFor(f.feature_code) : "";
                    return (
                      <li key={f.feature_code} className={f.effective ? "included" : "unavailable"}>
                        <div className="edition-row-top">
                          <b>{f.name}</b>
                          <span className={`badge ${f.effective ? "active" : "inactive"}`}>
                            {f.effective ? "Included" : "Not available"}
                          </span>
                        </div>
                        {f.description ? <div className="muted">{f.description}</div> : null}
                        {!f.effective ? (
                          <div className="edition-why">
                            <span>{info.summary}</span>{" "}
                            <span className="muted">
                              Controlled by: {info.causes.map((c) => CAUSE_LABELS[c]).join(", ") || "your deployment"}.
                            </span>
                          </div>
                        ) : null}
                        {notes ? <div className="muted">Administrator note: {notes}</div> : null}
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </>
      ) : null}
    </>
  );
}
