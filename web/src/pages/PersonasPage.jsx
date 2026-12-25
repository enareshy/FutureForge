import React, { useCallback, useEffect, useState } from "react";
import { personas } from "../api.js";
import { HelperSettings } from "../game/HelperSettings.tsx";

// Personas: the kinds of person in this company (Buyer, Planner, Operator ...). Each gives its people their access and their home
// screen. The main action is "Add person"; renaming, copying, roles, home screen and the plan-owner flag are behind "More".

const BLANK_USER = { display_name: "", username: "", email: "", employee_id: "", password: "" };

function AddPerson({ persona, unassigned, onDone, onError }) {
  const [mode, setMode] = useState("existing");
  const [userId, setUserId] = useState("");
  const [form, setForm] = useState(BLANK_USER);
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    try {
      const body = mode === "existing" ? { user_id: Number(userId) } : { new_user: form };
      await personas.addPerson(persona.id, body);
      setUserId("");
      setForm(BLANK_USER);
      await onDone(`Added to ${persona.name}.`);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  return (
    <form className="persona-add" onSubmit={submit} aria-label={`Add person to ${persona.name}`}>
      <div className="row">
        <label><input type="radio" name={`mode-${persona.id}`} checked={mode === "existing"} onChange={() => setMode("existing")} /> Someone already here</label>
        <label><input type="radio" name={`mode-${persona.id}`} checked={mode === "new"} onChange={() => setMode("new")} /> A new person</label>
      </div>
      {mode === "existing" ? (
        <select aria-label="Person" value={userId} onChange={(e) => setUserId(e.target.value)} required>
          <option value="">Choose a person…</option>
          {unassigned.map((u) => <option key={u.id} value={u.id}>{u.display_name} ({u.username})</option>)}
        </select>
      ) : (
        <div className="row wrap">
          <input aria-label="Full name" placeholder="Full name" value={form.display_name} onChange={set("display_name")} required />
          <input aria-label="User name" placeholder="User name" value={form.username} onChange={set("username")} required />
          <input aria-label="Email" type="email" placeholder="Email" value={form.email} onChange={set("email")} required />
          <input aria-label="Employee ID" placeholder="Employee ID" value={form.employee_id} onChange={set("employee_id")} required />
          <input aria-label="Password" type="password" placeholder="First password" value={form.password} onChange={set("password")} required />
        </div>
      )}
      <button className="btn" disabled={busy}>Add person</button>
    </form>
  );
}

function PersonaCard({ persona, homes, roles, unassigned, reload, setError, setNotice }) {
  const [open, setOpen] = useState(false);
  const [more, setMore] = useState(false);
  const [people, setPeople] = useState(null);
  const [edit, setEdit] = useState({ name: persona.name, description: persona.description || "", home_key: persona.home_key, plan_owner: persona.plan_owner });
  const [roleIds, setRoleIds] = useState(persona.roles.map((r) => r.id));
  const [copyName, setCopyName] = useState("");

  const loadPeople = useCallback(async () => {
    try {
      setPeople((await personas.people(persona.id)).items || []);
    } catch (err) {
      setError(err.message);
    }
  }, [persona.id, setError]);
  useEffect(() => { if (open) loadPeople(); }, [open, loadPeople, persona.people]);

  async function run(fn, done) {
    setError("");
    setNotice("");
    try {
      await fn();
      await reload(done);
    } catch (err) {
      setError(err.message);
    }
  }
  const toggleRole = (id) => setRoleIds((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]));
  const codeOf = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32);

  return (
    <section className="panel persona-card" aria-label={persona.name}>
      <div className="row between">
        <div>
          <h3>{persona.name}{persona.plan_owner ? <span className="chip" title="Owns the plan">Plan owner</span> : null}</h3>
          <p className="sub">{persona.description || "—"}</p>
          <p className="sub">Starts on <b>{persona.home_path}</b> · {persona.people} {persona.people === 1 ? "person" : "people"}</p>
        </div>
        <div className="row">
          <button className="btn ghost" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Hide people" : "People"}</button>
        </div>
      </div>
      {open ? (
        <div>
          <ul className="persona-people" aria-label={`People in ${persona.name}`}>
            {people === null ? <li className="sub">Loading…</li> : people.length === 0 ? <li className="sub">Nobody yet.</li> : people.map((u) => (
              <li key={u.id} className="row between">
                <span>{u.display_name} <span className="sub">({u.username})</span></span>
                <button className="btn ghost" aria-label={`Remove ${u.display_name}`} onClick={() => run(() => personas.removePerson(persona.id, u.id), `${u.display_name} removed from ${persona.name}.`)}>Remove</button>
              </li>
            ))}
          </ul>
          <AddPerson persona={persona} unassigned={unassigned} onDone={reload} onError={setError} />
        </div>
      ) : null}
      <button className="btn ghost" aria-expanded={more} onClick={() => setMore(!more)}>More</button>
      {more ? (
        <div className="persona-more">
          <label>Name <input value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></label>
          <label>What they do <input value={edit.description} onChange={(e) => setEdit({ ...edit, description: e.target.value })} /></label>
          <label>Home screen
            <select value={edit.home_key} onChange={(e) => setEdit({ ...edit, home_key: e.target.value })}>
              {homes.map((h) => <option key={h.key} value={h.key}>{h.label}</option>)}
            </select>
          </label>
          <label><input type="checkbox" checked={edit.plan_owner} onChange={(e) => setEdit({ ...edit, plan_owner: e.target.checked })} /> Owns the plan (gets plan decisions to approve)</label>
          <button className="btn" onClick={() => run(() => personas.update(persona.id, edit), `${edit.name} saved.`)}>Save</button>
          <fieldset>
            <legend>What they can do</legend>
            <div className="row wrap">
              {roles.map((r) => (
                <label key={r.id}><input type="checkbox" checked={roleIds.includes(r.id)} onChange={() => toggleRole(r.id)} /> {r.name}</label>
              ))}
            </div>
            <button className="btn ghost" onClick={() => run(() => personas.setRoles(persona.id, roleIds), `Access of ${persona.name} saved.`)}>Save access</button>
          </fieldset>
          <div className="row">
            <input aria-label={`Name of the copy of ${persona.name}`} placeholder="Name of a copy" value={copyName} onChange={(e) => setCopyName(e.target.value)} />
            <button className="btn ghost" disabled={!copyName.trim()} onClick={() => run(async () => { await personas.copy(persona.id, { code: codeOf(copyName), name: copyName.trim() }); setCopyName(""); }, `Copied as ${copyName.trim()}.`)}>Copy</button>
            <button className="btn ghost" disabled={persona.people > 0} title={persona.people > 0 ? "Remove its people first" : ""} onClick={() => run(() => personas.remove(persona.id), `${persona.name} deleted.`)}>Delete</button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

export default function PersonasPage() {
  const [items, setItems] = useState(null);
  const [homes, setHomes] = useState([]);
  const [roles, setRoles] = useState([]);
  const [unassigned, setUnassigned] = useState([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({ name: "", description: "", home_key: "home" });

  const load = useCallback(async (done) => {
    try {
      const [list, h, r, u] = await Promise.all([personas.list(), personas.homes(), personas.roles(), personas.unassigned()]);
      setItems(list.items || []);
      setHomes(h.items || []);
      setRoles(r.items || []);
      setUnassigned(u.items || []);
      if (done) setNotice(done);
    } catch (err) {
      setError(err.message);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  async function create(e) {
    e.preventDefault();
    setError("");
    try {
      const code = form.name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32);
      await personas.create({ code, name: form.name.trim(), description: form.description, home_key: form.home_key });
      setForm({ name: "", description: "", home_key: "home" });
      setCreating(false);
      await load(`${form.name.trim()} added.`);
    } catch (err) {
      setError(err.message);
    }
  }

  if (!items) return error ? <p className="error" role="alert">{error}</p> : <p className="sub">Loading personas…</p>;
  return (
    <div className="page">
      <h1 className="m-0 mb-4 text-2xl font-semibold">People and their roles</h1>
      <p className="sub">A persona is a kind of person in your company. Put someone in one and they get that job's access and start on its screen.</p>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {notice ? <p className="sub" role="status">{notice}</p> : null}
      {items.map((p) => (
        <PersonaCard key={p.id} persona={p} homes={homes} roles={roles} unassigned={unassigned} reload={load} setError={setError} setNotice={setNotice} />
      ))}
      <button className="btn ghost" onClick={() => setCreating(!creating)} aria-expanded={creating}>New persona</button>
      {creating ? (
        <form className="panel" onSubmit={create} aria-label="New persona">
          <input aria-label="Persona name" placeholder="Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
          <input aria-label="Persona description" placeholder="What they do" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
          <select aria-label="Persona home screen" value={form.home_key} onChange={(e) => setForm({ ...form, home_key: e.target.value })}>
            {homes.map((h) => <option key={h.key} value={h.key}>{h.label}</option>)}
          </select>
          <button className="btn">Create persona</button>
        </form>
      ) : null}
      <HelperSettings />
    </div>
  );
}
