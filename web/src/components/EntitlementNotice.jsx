import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { deployment } from "../api.js";
import ErrorNotice from "./ErrorNotice.jsx";
import { explainFeature } from "../entitlements/model.js";

// Shown in place of a module the deployment is not entitled to (reached by a bookmark or by typing
// the address). It explains the deployment-side cause only. It never says anything about the
// user's permissions: that is a different message (a plain "not allowed"). If the explanation
// cannot be loaded it says so and still does not guess.
//
// This is guidance, not enforcement: the module's API refuses the request regardless.
export default function EntitlementNotice({ feature }) {
  const [state, setState] = useState({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setState({ status: "loading" });
    deployment
      .capabilities()
      .then((caps) => live && setState({ status: "ready", caps }))
      .catch((error) => live && setState({ status: "failed", error }));
    return () => {
      live = false;
    };
  }, [feature, attempt]);

  if (state.status === "loading") return <p className="mono" role="status">Checking what your edition includes…</p>;

  if (state.status === "failed") {
    return (
      <div className="panel entitlement-notice">
        <h2>We can't confirm whether this is available</h2>
        <p>We couldn't check your edition just now, so we can't say why this page isn't available.</p>
        <ErrorNotice error={state.error} ctx={{ method: "GET" }} onRetry={() => setAttempt((n) => n + 1)} />
        <p><Link to="/edition">Edition &amp; features</Link></p>
      </div>
    );
  }

  const { caps } = state;
  const entry = (caps.catalog || []).find((f) => f.feature_code === feature);
  const editionName = caps.edition ? caps.edition[0].toUpperCase() + caps.edition.slice(1) : "";
  const info = explainFeature(entry, { editionName });
  // The catalog says it is included: the block here is not about the edition.
  const included = info.status === "included";

  return (
    <div className="panel entitlement-notice">
      <div className="brand">Edition</div>
      <h2>{entry?.name || "This module"} isn't available</h2>
      {included ? (
        <p>Your deployment includes this module now. Reload the page; if it is still unavailable, ask your administrator.</p>
      ) : (
        <>
          <p>{info.summary}</p>
          <p className="muted">
            This is about your deployment, not your own permissions. Nobody in this deployment, whatever their role,
            can use it until that changes.
          </p>
        </>
      )}
      <p>
        <Link to="/edition">See what's included in your edition</Link>
      </p>
    </div>
  );
}
