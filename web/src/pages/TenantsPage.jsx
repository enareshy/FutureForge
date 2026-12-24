import React, { useEffect, useState } from "react";
import { iam } from "../api.js";
import { Badge, Breadcrumbs, Button, Drawer, Page, RecordHeader, Section } from "../ui/index.ts";
import TenantModules from "../components/TenantModules.jsx";
import { TenantIndexLimit, SizeClasses } from "../components/RegistryLimits.jsx";

const empty = { name: "", code: "", description: "" };

export default function TenantsPage() {
  const [items, setItems] = useState([]);
  const [form, setForm] = useState(empty);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selected, setSelected] = useState(null);
  const [context, setContext] = useState(null);
  const [config, setConfig] = useState(null);
  const [values, setValues] = useState({});
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);

  async function load() {
    setLoading(true);
    try {
      const res = await iam.tenants();
      setItems(res.items || []);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { load(); }, []);

  async function open(tenant) {
    setError("");
    setNotice("");
    setSelected(tenant);
    setContext(null);
    setConfig(null);
    try {
      const [ctx, cfg] = await Promise.all([iam.tenantContext(tenant.id), iam.tenantConfig(tenant.id)]);
      setContext(ctx);
      setConfig(cfg);
      setValues({});
    } catch (err) {
      setError(err.message);
    }
  }

  async function create(e) {
    e.preventDefault();
    setError("");
    try {
      await iam.createTenant(form);
      setForm(empty);
      setCreating(false);
      setNotice("Tenant created.");
      load();
    } catch (err) {
      setError(err.message);
    }
  }

  async function setStatus(tenant, active) {
    setError("");
    try {
      if (active) await iam.activateTenant(tenant.id);
      else await iam.deactivateTenant(tenant.id);
      load();
      if (selected?.id === tenant.id) open({ ...tenant, status: active ? "active" : "inactive" });
    } catch (err) {
      setError(err.message);
    }
  }

  async function enter(tenant) {
    setError("");
    try {
      await iam.selectTenant(tenant.id);
      window.location.reload();
    } catch (err) {
      setError(err.message);
    }
  }

  async function saveConfig(e) {
    e.preventDefault();
    setError("");
    setNotice("");
    try {
      const patch = {};
      for (const [key, value] of Object.entries(values)) {
        if (value === "" || value === undefined) continue;
        patch[key] = value;
      }
      if (!Object.keys(patch).length) {
        setError("No overrides to save.");
        return;
      }
      const res = await iam.updateTenantConfig(selected.id, patch);
      setConfig(res);
      setValues({});
      setNotice("Tenant overrides saved.");
    } catch (err) {
      setError(err.message);
    }
  }

  const statusBadge = (t) => <Badge size="small" tone={t.status === "active" ? "good" : "neutral"}>{t.status}</Badge>;

  if (selected) {
    const current = items.find((t) => t.id === selected.id) || selected;
    return (
      <Page>
        <Breadcrumbs items={[{ label: "Tenants", onClick: () => setSelected(null) }, { label: current.name }]} />
        <RecordHeader
          title={current.name}
          status={statusBadge(current)}
          meta={<span>{current.code} · {context ? `${context.org_count} organizations, ${context.user_count} users` : "Loading…"}</span>}
          actions={
            <>
              <Button variant="secondary" onClick={() => setStatus(current, current.status !== "active")}>{current.status === "active" ? "Deactivate" : "Activate"}</Button>
              <Button onClick={() => enter(current)}>Enter tenant</Button>
            </>
          }
        />
        {error ? <div className="error" role="alert">{error}</div> : null}
        {notice ? <p className="text-sm text-ok" role="status">{notice}</p> : null}
        {config ? (
          <Section title="Settings for this tenant">
            <form onSubmit={saveConfig} className="flex flex-col gap-3">
              <p className="m-0 text-sm text-muted">Leave a value empty to keep what applies now.</p>
              <table aria-label="Tenant settings">
                <thead><tr><th>Setting</th><th>Applies now</th><th>From</th><th>Change to</th></tr></thead>
                <tbody>
                  {config.effective
                    .filter((item) => item.scopes.includes("tenant") && !item.system_only)
                    .map((item) => (
                      <tr key={item.key}>
                        <td className="mono">{item.key}</td>
                        <td className="mono">{String(item.value)}</td>
                        <td><Badge size="small">{item.source}</Badge></td>
                        <td>
                          <input
                            aria-label={`New value for ${item.key}`}
                            placeholder={item.type === "boolean" ? "true or false" : "value"}
                            value={values[item.key] ?? ""}
                            onChange={(e) => setValues({ ...values, [item.key]: e.target.value })}
                          />
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
              <div><Button type="submit">Save overrides</Button></div>
            </form>
          </Section>
        ) : null}
        <TenantIndexLimit tenant={current} />
        <TenantModules tenant={current} />
      </Page>
    );
  }

  return (
    <Page title="Tenants" subtitle="Each tenant keeps its data apart from the others. Entering a tenant is recorded in the audit log." actions={<Button onClick={() => setCreating(true)}>New tenant</Button>}>
      {error && !creating ? <div className="error" role="alert">{error}</div> : null}
      {notice ? <p className="text-sm text-ok" role="status">{notice}</p> : null}
      <div className="panel">
        <table aria-label="Tenants">
          <thead>
            <tr><th>Name</th><th>Code</th><th>Status</th><th className="text-right">Organizations</th><th className="text-right">Users</th><th><span className="sr-only">Actions</span></th></tr>
          </thead>
          <tbody>
            {items.map((t) => (
              <tr key={t.id}>
                <td><button type="button" className="link font-semibold" onClick={() => open(t)}>{t.name}</button></td>
                <td className="mono">{t.code}</td>
                <td>{statusBadge(t)}</td>
                <td className="text-right tabular-nums">{t.org_count ?? 0}</td>
                <td className="text-right tabular-nums">{t.user_count ?? 0}</td>
                <td className="text-right">
                  <span className="inline-flex gap-2">
                    <Button size="small" variant="secondary" onClick={() => enter(t)}>Enter</Button>
                    <Button size="small" variant="ghost" onClick={() => setStatus(t, t.status !== "active")}>{t.status === "active" ? "Deactivate" : "Activate"}</Button>
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {loading ? <p className="text-sm text-muted" role="status">Loading tenants…</p> : null}
        {!loading && !items.length ? <p className="text-sm text-muted">{error || "No tenants yet."}</p> : null}
      </div>
      <SizeClasses />
      <Drawer open={creating} onClose={() => setCreating(false)} title="New tenant" className="legacy-surface">
        <form className="flex flex-col" onSubmit={create} aria-label="New tenant">
          {error ? <div className="error" role="alert">{error}</div> : null}
          <label className="field"><span>Name</span><input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required /></label>
          <label className="field"><span>Code</span><input value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} required /></label>
          <label className="field"><span>Description</span><textarea value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
          <div><Button type="submit">Create tenant</Button></div>
        </form>
      </Drawer>
    </Page>
  );
}
