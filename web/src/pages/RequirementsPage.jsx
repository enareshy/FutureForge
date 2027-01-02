import React, { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { requirements } from "../api.js";
import DataTable from "../components/DataTable.jsx";
import RequirementRecord from "../requirements/RequirementRecord.jsx";
import { CLOSED, EMPTY_REQUIREMENT, EMPTY_RULE, VIEWS, listOf, toPayload, toneOf, words } from "../requirements/reqModel.js";
import { Badge, Banner, Button, Drawer, Page, SavedViews, Section } from "../ui/index.ts";
import { ProjectPicker } from "../projects/ProjectPicker.tsx";

// Requirements manager: the list of requirements first; each requirement on its own page with its life cycle, trace links,
// rule checks and history. Baselines, rules and settings are views of their own. The server holds every rule.

function Choice({ label, name, value, onChange, options, blank }) {
  return (
    <label className="field">
      <span>{label}</span>
      <select name={name} value={value} onChange={onChange}>
        {blank ? <option value="">{blank}</option> : null}
        {options.map((o) => (typeof o === "string" ? <option key={o} value={o}>{words(o)}</option> : <option key={o.value} value={o.value}>{o.label}</option>))}
      </select>
    </label>
  );
}

export default function RequirementsPage() {
  const [params, setParams] = useSearchParams();
  const view = VIEWS.some((v) => v.key === params.get("view")) ? params.get("view") : "requirements";
  const openRef = params.get("req");
  const creating = params.get("new");
  const go = (next) => setParams(Object.fromEntries(Object.entries(next).filter(([, v]) => v)));

  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [meta, setMeta] = useState(null);
  const [health, setHealth] = useState(null);
  const [configuration, setConfiguration] = useState({});
  const [types, setTypes] = useState([]);
  const [items, setItems] = useState([]);
  const [baselines, setBaselines] = useState([]);
  const [rules, setRules] = useState([]);
  const [q, setQ] = useState("");
  const [show, setShow] = useState("open");
  const [form, setForm] = useState(EMPTY_REQUIREMENT);
  const [baselineForm, setBaselineForm] = useState({ name: "", description: "" });
  const [ruleForm, setRuleForm] = useState(EMPTY_RULE);
  const [compare, setCompare] = useState(null);
  const [sweep, setSweep] = useState(null);

  async function refresh() {
    setError("");
    try {
      const [met, h, cfg, ty, reqs, bl, rl] = await Promise.all([
        requirements.meta(),
        requirements.health(),
        requirements.configuration(),
        requirements.types("?page_size=200"),
        requirements.list("?page_size=200"),
        requirements.baselines("?page_size=200"),
        requirements.validationRules("?page_size=200"),
      ]);
      setMeta(met);
      setHealth(h);
      setConfiguration(cfg || {});
      setTypes(ty.items || []);
      setItems(reqs.items || []);
      setBaselines(bl.items || []);
      setRules(rl.items || []);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    refresh();
  }, []);

  async function run(action, message) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await action();
      if (message) setNotice(message);
      return result ?? true;
    } catch (err) {
      setError(err.message);
      return null;
    } finally {
      setBusy(false);
    }
  }

  const bind = (setter, current) => (e) => setter({ ...current, [e.target.name]: e.target.value });
  const close = () => go({ view: view === "requirements" ? "" : view });

  const shown = useMemo(() => {
    const term = q.trim().toLowerCase();
    return items.filter((r) => (show === "all" || !CLOSED.includes(r.status)) && (!term || `${r.requirement_number} ${r.title} ${r.requirement_type}`.toLowerCase().includes(term)));
  }, [items, q, show]);

  const messages = (
    <>
      {error ? <Banner tone="alert">{error}</Banner> : null}
      {notice ? <p role="status" className="m-0 text-sm font-semibold text-ok">{notice}</p> : null}
    </>
  );

  const open = items.find((r) => r.requirement_ref === openRef);
  if (openRef) {
    return (
      <Page>
        {messages}
        {open ? (
          <RequirementRecord entry={open} items={items} meta={meta} busy={busy} run={run} onBack={() => go({})} onChanged={refresh} onOpen={(r) => go({ req: r.requirement_ref })} />
        ) : loading ? <p role="status" className="text-sm text-muted">Loading requirement…</p> : <Banner tone="alert">This requirement was not found. It may have been removed.</Banner>}
      </Page>
    );
  }

  const columns = [
    {
      key: "title",
      header: "Requirement",
      sortable: true,
      render: (r) => (
        <button type="button" aria-label={`Open ${r.requirement_number}`} onClick={() => go({ req: r.requirement_ref })} className="flex cursor-pointer flex-col items-start border-0 bg-transparent p-0 text-left">
          <span className="font-semibold text-accent hover:underline">{r.title}</span>
          <span className="text-xs text-muted">{r.requirement_number}</span>
        </button>
      ),
    },
    { key: "requirement_type", header: "Type", sortable: true, render: (r) => words(r.requirement_type) },
    { key: "project", header: "Project", render: (r) => r.project?.number ?? "" },
    { key: "priority", header: "Priority", sortable: true, render: (r) => words(r.priority) },
    { key: "revision", header: "Revision", align: "right" },
    { key: "status", header: "Status", sortable: true, render: (r) => <Badge size="small" tone={toneOf(r.status)}>{words(r.status)}</Badge> },
  ];

  const headerAction = {
    requirements: <Button onClick={() => go({ new: "requirement" })}>New requirement</Button>,
    baselines: <Button onClick={() => go({ view: "baselines", new: "baseline" })}>New baseline</Button>,
    rules: <Button onClick={() => go({ view: "rules", new: "rule" })}>New rule</Button>,
  }[view];

  return (
    <Page title="Requirements" subtitle="What the product must do, with revisions, trace links, baselines and rule checks." actions={headerAction}>
      <SavedViews label="Views" views={VIEWS} value={view} onChange={(v) => go({ view: v === "requirements" ? "" : v })} />
      {messages}

      {view === "requirements" ? (
        <>
          <ul aria-label="Totals" className="m-0 grid list-none grid-cols-2 gap-3 p-0 sm:grid-cols-4">
            {[
              ["Requirements", health?.counts?.requirements],
              ["Baselines", health?.counts?.baselines],
              ["Trace links", health?.counts?.relationships],
              ["Rules", health?.counts?.validation_rules],
            ].map(([label, n]) => (
              <li key={label} className="rounded-ui border border-border bg-surface p-4">
                <div className="text-xs font-semibold text-muted">{label}</div>
                <div className="text-2xl font-semibold tabular-nums">{n ?? "–"}</div>
              </li>
            ))}
          </ul>
          <DataTable
            label="Requirements"
            noun="requirements"
            columns={columns}
            rows={shown}
            rowKey={(r) => r.id}
            loading={loading}
            isFiltered={Boolean(q.trim()) || show !== "all"}
            emptyMessage="No requirements yet. Use New requirement to write the first one, or add example data under Settings."
            emptyFilteredMessage="No requirements match. Clear the search or show closed ones too."
            toolbar={
              <div className="flex flex-wrap items-center gap-2">
                <input type="search" aria-label="Search requirements" placeholder="Number, title or type" value={q} onChange={(e) => setQ(e.target.value)} className="min-w-[240px]" />
                <select aria-label="Show" value={show} onChange={(e) => setShow(e.target.value)}>
                  <option value="open">Open</option>
                  <option value="all">All</option>
                </select>
              </div>
            }
          />
        </>
      ) : null}

      {view === "baselines" ? (
        <>
          <DataTable
            label="Baselines"
            noun="baselines"
            columns={[
              { key: "name", header: "Baseline", render: (b) => <div className="flex flex-col"><span className="font-semibold">{b.name}</span><span className="text-xs text-muted">{b.baseline_number}</span></div> },
              { key: "status", header: "Status", render: (b) => <Badge size="small" tone={toneOf(b.status)}>{words(b.status)}</Badge> },
              { key: "member_count", header: "Requirements", align: "right", render: (b) => b.member_count ?? "–" },
            ]}
            rows={baselines}
            rowKey={(b) => b.id}
            loading={loading}
            emptyMessage="No baselines yet. A baseline records every released requirement at its revision."
            rowActions={(b) => [
              { id: "compare", label: "Compare with now", onSelect: async () => setCompare(await run(() => requirements.compareBaseline(b.baseline_ref))) },
              { id: "release", label: "Release", hidden: b.status !== "DRAFT", onSelect: async () => { await run(() => requirements.releaseBaseline(b.baseline_ref), `${b.baseline_number} released.`); await refresh(); } },
            ]}
            rowLabel={(b) => b.baseline_number}
          />
          {compare && compare !== true ? (
            <Section title={`${compare.baseline?.baseline_number || "Baseline"} compared with now`} actions={compare.in_sync ? <Badge tone="good">No changes</Badge> : <Badge tone="attention">{compare.differences.length} changes</Badge>}>
              {compare.differences?.length ? (
                <table aria-label="Changes since the baseline">
                  <thead><tr><th>Requirement</th><th>Change</th><th>In the baseline</th><th>Now</th></tr></thead>
                  <tbody>
                    {compare.differences.map((d, i) => (
                      <tr key={i}>
                        <td>{items.find((r) => r.requirement_ref === d.requirement_ref)?.requirement_number || d.requirement_ref}</td>
                        <td>{words(d.change)}</td>
                        <td>{d.baseline_revision}</td>
                        <td>{d.current_revision ?? "–"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : <p className="m-0 text-sm text-muted">Every requirement is still at the revision the baseline recorded.</p>}
            </Section>
          ) : null}
        </>
      ) : null}

      {view === "rules" ? (
        <>
          <DataTable
            label="Rules"
            noun="rules"
            columns={[
              { key: "name", header: "Rule", render: (r) => <div className="flex flex-col"><span className="font-semibold">{r.name}</span><span className="text-xs text-muted">{r.code}</span></div> },
              { key: "rule_type", header: "Checks", render: (r) => `${words(r.rule_type)}${r.target_attribute ? `: ${words(r.target_attribute)}` : ""}` },
              { key: "severity", header: "Severity", render: (r) => <Badge size="small" tone={toneOf(r.severity)}>{words(r.severity)}</Badge> },
              { key: "status", header: "Status", render: (r) => words(r.status) },
            ]}
            rows={rules}
            rowKey={(r) => r.id}
            loading={loading}
            emptyMessage="No rules yet. A rule checks every requirement, for example that each one has a title."
            toolbar={<Button variant="secondary" disabled={busy || !rules.length} onClick={async () => setSweep(await run(() => requirements.runValidation({ limit: 500 })))}>Check all requirements</Button>}
            rowActions={(r) => [{ id: "delete", label: "Delete", danger: true, onSelect: async () => { await run(() => requirements.deleteValidationRule(r.code), `${r.code} deleted.`); await refresh(); } }]}
            rowLabel={(r) => r.code}
          />
          {sweep && sweep !== true ? (
            <Section title="Check results" aria-label="Check results">
              <p className="m-0 text-sm text-muted">Checked {sweep.evaluated} requirements against {sweep.rule_count} rules: {sweep.total_violations ? `${sweep.total_violations} problems.` : "no problems."}</p>
              {sweep.results?.length ? (
                <table aria-label="Requirements with problems">
                  <thead><tr><th>Requirement</th><th>Rules not met</th></tr></thead>
                  <tbody>
                    {sweep.results.map((row) => (
                      <tr key={row.requirement_id}>
                        <td>{row.requirement_number}</td>
                        <td>{row.violations.map((v) => v.rule_code).join(", ")}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : null}
            </Section>
          ) : null}
        </>
      ) : null}

      {view === "settings" ? (
        <>
          <Section title="Settings">
            <p className="m-0 text-sm text-muted">Change a value and leave the box to save it.</p>
            <table aria-label="Requirement settings">
              <thead><tr><th>Setting</th><th>Value</th></tr></thead>
              <tbody>
                {Object.entries(configuration).map(([key, value]) => (
                  <tr key={key}>
                    <td>{words(key)}</td>
                    <td>
                      <input
                        aria-label={words(key)}
                        defaultValue={typeof value === "object" ? JSON.stringify(value) : String(value)}
                        onBlur={async (e) => {
                          let parsed = e.target.value;
                          try { parsed = JSON.parse(e.target.value); } catch { /* keep the text */ }
                          await run(() => requirements.setConfiguration(key, parsed), `${words(key)} saved.`);
                        }}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Section>
          <Section title="Example data" actions={<Button variant="secondary" disabled={busy} onClick={async () => { await run(() => requirements.seed(), "Example requirements added."); await refresh(); }}>Add example requirements</Button>}>
            <p className="m-0 text-sm text-muted">Adds a business requirement with system requirements under it, trace links between them, a second revision and a released baseline.</p>
          </Section>
        </>
      ) : null}

      <Drawer open={creating === "requirement"} onClose={close} title="New requirement" className="legacy-surface">
        <section aria-label="New requirement" className="flex flex-col">
          <label className="field"><span>Title</span><input name="title" value={form.title} onChange={bind(setForm, form)} /></label>
          <ProjectPicker value={form.project_id ?? null} initialNumber={params.get("project")} onChange={(id) => setForm((f) => ({ ...f, project_id: id }))} />
          <label className="field"><span>Description</span><textarea name="description" rows={3} value={form.description} onChange={bind(setForm, form)} /></label>
          <Choice label="Type" name="requirement_type" value={form.requirement_type} onChange={bind(setForm, form)} options={types.length ? types.map((t) => ({ value: t.code, label: t.name })) : [form.requirement_type]} />
          <div className="grid grid-cols-2 gap-x-3">
            <Choice label="Priority" name="priority" value={form.priority} onChange={bind(setForm, form)} options={listOf(meta, "requirement_priorities", ["LOW", "NORMAL", "HIGH", "URGENT"])} />
            <Choice label="Criticality" name="criticality" value={form.criticality} onChange={bind(setForm, form)} options={listOf(meta, "requirement_criticalities", ["LOW", "MEDIUM", "HIGH", "CRITICAL"])} />
            <Choice label="Source" name="source" value={form.source} onChange={bind(setForm, form)} blank="None" options={listOf(meta, "requirement_sources", [])} />
            <Choice label="Domain" name="domain" value={form.domain} onChange={bind(setForm, form)} blank="None" options={listOf(meta, "requirement_domains", [])} />
            <Choice label="Discipline" name="discipline" value={form.discipline} onChange={bind(setForm, form)} blank="None" options={listOf(meta, "requirement_disciplines", [])} />
            <Choice label="Classification" name="classification" value={form.classification} onChange={bind(setForm, form)} blank="None" options={listOf(meta, "requirement_classifications", [])} />
          </div>
          <div>
            <Button
              disabled={busy || !form.title.trim()}
              onClick={async () => {
                const made = await run(() => requirements.create(toPayload(form)), "Requirement created.");
                if (!made) return;
                setForm(EMPTY_REQUIREMENT);
                await refresh();
                go(made.requirement_ref ? { req: made.requirement_ref } : {});
              }}
            >
              Create requirement
            </Button>
          </div>
        </section>
      </Drawer>

      <Drawer open={creating === "baseline"} onClose={close} title="New baseline" className="legacy-surface">
        <section aria-label="New baseline" className="flex flex-col">
          <p className="m-0 mb-3 text-sm text-muted">Records every released requirement at its current revision.</p>
          <label className="field"><span>Name</span><input name="name" value={baselineForm.name} onChange={bind(setBaselineForm, baselineForm)} /></label>
          <label className="field"><span>Description</span><textarea name="description" rows={3} value={baselineForm.description} onChange={bind(setBaselineForm, baselineForm)} /></label>
          <div>
            <Button
              disabled={busy || !baselineForm.name.trim()}
              onClick={async () => {
                if (!(await run(() => requirements.createBaseline({ name: baselineForm.name, description: baselineForm.description, include_all_released: true }), "Baseline created."))) return;
                setBaselineForm({ name: "", description: "" });
                await refresh();
                close();
              }}
            >
              Create baseline
            </Button>
          </div>
        </section>
      </Drawer>

      <Drawer open={creating === "rule"} onClose={close} title="New rule" className="legacy-surface">
        <section aria-label="New rule" className="flex flex-col">
          <div className="grid grid-cols-2 gap-x-3">
            <label className="field"><span>Code</span><input name="code" value={ruleForm.code} onChange={bind(setRuleForm, ruleForm)} /></label>
            <label className="field"><span>Name</span><input name="name" value={ruleForm.name} onChange={bind(setRuleForm, ruleForm)} /></label>
            <Choice label="Kind of check" name="rule_type" value={ruleForm.rule_type} onChange={bind(setRuleForm, ruleForm)} options={listOf(meta, "validation_rule_types", ["REQUIRED"])} />
            <label className="field"><span>Field it checks</span><input name="target_attribute" value={ruleForm.target_attribute} onChange={bind(setRuleForm, ruleForm)} placeholder="title" /></label>
            <Choice label="Severity" name="severity" value={ruleForm.severity} onChange={bind(setRuleForm, ruleForm)} options={listOf(meta, "validation_severities", ["ERROR", "WARNING", "INFO"])} />
          </div>
          <label className="field"><span>Message when it fails</span><input name="message" value={ruleForm.message} onChange={bind(setRuleForm, ruleForm)} /></label>
          <div>
            <Button
              disabled={busy || !ruleForm.code.trim() || !ruleForm.name.trim()}
              onClick={async () => {
                if (!(await run(() => requirements.createValidationRule({ ...ruleForm, target_attribute: ruleForm.target_attribute || null }), "Rule created."))) return;
                setRuleForm(EMPTY_RULE);
                await refresh();
                close();
              }}
            >
              Create rule
            </Button>
          </div>
        </section>
      </Drawer>
    </Page>
  );
}
