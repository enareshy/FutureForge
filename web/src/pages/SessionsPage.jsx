import React, { useEffect, useState } from "react";
import { iam } from "../api.js";
import DataTable from "../components/DataTable.jsx";

const common = [
  { key: "public_id", header: "Id", mono: true },
];
const tail = [
  { key: "provider_code", header: "Provider" },
];
const mineColumns = [
  ...common,
  ...tail,
  { key: "mfa_verified", header: "MFA", render: (s) => (s.mfa_verified ? "yes" : "no") },
  { key: "ip", header: "IP", mono: true, render: (s) => s.ip || "—" },
  { key: "expires_at", header: "Expires", mono: true },
];
const allColumns = [
  ...common,
  { key: "user_id", header: "User", mono: true },
  ...tail,
  { key: "ip", header: "IP", mono: true, render: (s) => s.ip || "—" },
  { key: "expires_at", header: "Expires", mono: true },
];

export default function SessionsPage() {
  const [mine, setMine] = useState([]);
  const [admin, setAdmin] = useState(null);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState(null);
  const [loading, setLoading] = useState(true);

  async function load() {
    const [s, a] = await Promise.all([
      iam.mySessions(),
      iam.adminSessions("?pageSize=50&active=1").catch(() => null),
    ]);
    setMine(s.items || []);
    setAdmin(a);
  }

  function reload() {
    setLoading(true);
    setLoadError(null);
    return load().catch(setLoadError).finally(() => setLoading(false));
  }

  useEffect(() => { reload(); }, []);

  async function act(fn) {
    setError("");
    try { await fn(); await load(); } catch (e) { setError(e.message); }
  }

  return (
    <>
      <div className="topbar">
        <div>
          <div className="brand">Security</div>
          <h1>Sessions</h1>
          <p className="sub">Opaque bearer tokens. APIs expose public_id only — the token is never listed.</p>
        </div>
        <button className="btn secondary" onClick={() => act(() => iam.revokeAllSessions())}>Revoke other sessions</button>
      </div>
      {error ? <div className="error">{error}</div> : null}
      <div className="panel">
        <h3>This account</h3>
        <DataTable
          label="This account sessions"
          noun="sessions"
          columns={mineColumns}
          rows={mine}
          rowKey={(s) => s.public_id}
          rowLabel={(s) => `session ${s.public_id}`}
          loading={loading}
          error={loadError}
          onRetry={reload}
          emptyMessage="No active sessions."
          rowActions={(s) => [{ id: "revoke", label: "Revoke", onSelect: () => act(() => iam.revokeSession(s.public_id)) }]}
        />
      </div>
      {admin ? (
        <div className="panel">
          <h3>All sessions</h3>
          <DataTable
            label="All sessions"
            noun="sessions"
            columns={allColumns}
            rows={admin.items || []}
            rowKey={(s) => s.public_id}
            rowLabel={(s) => `session ${s.public_id}`}
            emptyMessage="No active sessions."
            rowActions={(s) => [{ id: "revoke", label: "Revoke", onSelect: () => act(() => iam.adminRevokeSession(s.public_id)) }]}
          />
        </div>
      ) : null}
    </>
  );
}
