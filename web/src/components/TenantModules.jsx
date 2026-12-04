import React, { useCallback, useEffect, useState } from "react";
import { deployment } from "../api.js";

// Which product modules ONE customer (tenant) may use, and what it has used. A platform administrator opens a "licensed" module
// for the customer (optionally for a date range) or switches an included one off. The installation's own edition still decides first.
const REASONS = {
  included: "Included",
  licensed: "Licensed",
  no_license: "Not licensed",
  license_disabled: "Switched off",
  license_not_started: "Starts later",
  license_expired: "Expired",
};

// Engineering features whose API is gated by the customer's module licence (the others are platform services every customer has).
const ENGINEERING_MODULES = ["pdm", "bom", "change_management", "digital_thread", "standards_exchange"];

export default function TenantModules({ tenant }) {
  const [features, setFeatures] = useState([]);
  const [data, setData] = useState(null);
  const [usage, setUsage] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [dates, setDates] = useState({});

  const load = useCallback(async () => {
    setError("");
    try {
      const [f, m, u] = await Promise.all([deployment.features(), deployment.tenantModules(tenant.id), deployment.tenantUsage(tenant.id)]);
      setFeatures((f.items || []).filter((x) => x.category === "modules" || ENGINEERING_MODULES.includes(x.feature_code)));
      setData(m);
      setUsage(u);
    } catch (err) {
      setError(err.message);
    }
  }, [tenant.id]);

  useEffect(() => {
    load();
  }, [load]);

  async function act(action) {
    setBusy(true);
    setError("");
    try {
      await action();
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  if (!data) return error ? <p className="error" role="alert">{error}</p> : <p className="sub">Loading modules…</p>;
  const license = (code) => data.licenses.find((l) => l.module_code === code);
  const used = (code) => usage?.modules?.[code] || {};

  return (
    <div>
      <h4>Modules and usage</h4>
      {error ? <p className="error" role="alert">{error}</p> : null}
      <table>
        <thead><tr><th>Module</th><th>Status for this customer</th><th>Valid from</th><th>Valid to</th><th>Requests (month)</th><th>Records</th><th></th></tr></thead>
        <tbody>
          {features.map((f) => {
            const access = data.access[f.feature_code] || {};
            const row = license(f.feature_code);
            const d = dates[f.feature_code] || { from: row?.valid_from || "", to: row?.valid_to || "" };
            const setD = (patch) => setDates({ ...dates, [f.feature_code]: { ...d, ...patch } });
            const u = used(f.feature_code);
            return (
              <tr key={f.feature_code}>
                <td>{f.name}<div className="mono subtle">{f.feature_code}</div></td>
                <td>
                  <span className={`badge ${access.available ? "ok" : "danger"}`}>{access.available ? "Available" : "Not available"}</span>{" "}
                  <span className="subtle">{access.installation ? REASONS[access.license] || access.license : "Not in this install's edition"}</span>
                </td>
                <td><input type="date" aria-label={`${f.name} valid from`} value={d.from} onChange={(e) => setD({ from: e.target.value })} /></td>
                <td><input type="date" aria-label={`${f.name} valid to`} value={d.to} onChange={(e) => setD({ to: e.target.value })} /></td>
                <td>{(u.requests_read || 0) + (u.requests_write || 0)}</td>
                <td>{u.records ?? "-"}</td>
                <td>
                  <button className="btn" disabled={busy} onClick={() => act(() => deployment.setTenantModule(tenant.id, f.feature_code, { enabled: true, valid_from: d.from || null, valid_to: d.to || null }))}>Open</button>{" "}
                  <button className="btn ghost" disabled={busy} onClick={() => act(() => deployment.setTenantModule(tenant.id, f.feature_code, { enabled: false }))}>Switch off</button>{" "}
                  {row ? <button className="btn ghost" disabled={busy} onClick={() => act(() => deployment.removeTenantModule(tenant.id, f.feature_code))}>Reset</button> : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <button className="btn ghost" disabled={busy} onClick={() => act(() => deployment.snapshotTenantUsage(tenant.id))}>Take a records snapshot now</button>
      <p className="subtle">Usage is from {usage?.from} to {usage?.to}. "Reset" removes the customer's row, so the module's default applies again.</p>
    </div>
  );
}
