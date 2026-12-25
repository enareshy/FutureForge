import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { requirements } from "../api.js";
import RecordSharingPanel from "../components/RecordSharingPanel.jsx";
import { Badge, Breadcrumbs, Button, KeyValues, MenuButton, RecordHeader, Section, Steps, Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/index.ts";
import { REQ_PATH, listOf, toneOf, when, words } from "./reqModel.js";

// One requirement: where it is in its life, what can be done to it now, and its revisions, trace links, rule checks and history.
export default function RequirementRecord({ entry, items, meta, busy, run, onBack, onChanged, onOpen }) {
  const [tab, setTab] = useState("checks");
  const [revisions, setRevisions] = useState([]);
  const [history, setHistory] = useState([]);
  const [validation, setValidation] = useState(null);
  const [link, setLink] = useState({ relationship_type: "RELATED_TO", target_id: "" });
  const [hierarchy, setHierarchy] = useState(null);

  async function load() {
    const [revs, hist, val] = await Promise.all([
      requirements.revisions(entry.requirement_ref),
      requirements.history(entry.requirement_ref),
      requirements.validateRequirement(entry.requirement_ref),
    ]);
    setRevisions(revs.items || []);
    setHistory(hist.items || []);
    setValidation(val);
  }
  useEffect(() => {
    setHierarchy(null);
    run(load);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry.requirement_ref, entry.revision, entry.status]);

  const next = listOf(meta, "status_transitions", {})?.[entry.status] || [];
  const at = REQ_PATH.indexOf(entry.status);
  const verification = listOf(meta, "verification_statuses", ["NOT_VERIFIED", "IN_PROGRESS", "VERIFIED", "FAILED", "WAIVED"]);
  const relTypes = listOf(meta, "relationship_types", ["RELATED_TO"]);
  const label = (id) => {
    const r = items.find((x) => x.id === id);
    return r ? `${r.requirement_number} ${r.title}` : `#${id}`;
  };

  return (
    <section aria-label={`Requirement ${entry.requirement_number}`} className="flex flex-col gap-5">
      <Breadcrumbs items={[{ label: "Engineering" }, { label: "Requirements", onClick: onBack }, { label: entry.requirement_number }]} />
      <RecordHeader
        title={entry.title}
        status={<Badge tone={toneOf(entry.status)}>{words(entry.status)}</Badge>}
        meta={<span>{entry.requirement_number} · Revision {entry.revision} · {words(entry.requirement_type)}</span>}
        actions={
          <>
            <div role="group" aria-label="Requirement status" className="flex flex-wrap gap-2">
              {next.map((s, i) => (
                <Button key={s} variant={i === 0 ? "primary" : "secondary"} disabled={busy} onClick={async () => { await run(() => requirements.transition(entry.requirement_ref, s), `${entry.requirement_number} is now ${words(s).toLowerCase()}.`); await onChanged(); }}>
                  {words(s)}
                </Button>
              ))}
            </div>
            <Button variant="secondary" disabled={busy} onClick={async () => { const r = await run(() => requirements.revise(entry.requirement_ref, { change_reason: "Revision from the requirement page" }), "New revision created."); if (r) await onChanged(); }}>
              New revision
            </Button>
            <MenuButton
              label="Verification"
              items={verification.map((v) => ({ label: words(v), onSelect: () => run(async () => { await requirements.setVerification(entry.requirement_ref, v); await load(); }, `Verification set to ${words(v).toLowerCase()}.`) }))}
            />
          </>
        }
      >
        {at >= 0 ? <Steps label="Life cycle" steps={REQ_PATH.map((s, i) => ({ label: words(s), state: i < at ? "done" : i === at ? "current" : "todo" }))} /> : null}
        {entry.description ? <p className="m-0 text-sm text-muted">{entry.description}</p> : null}
      </RecordHeader>

      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="min-w-0">
          <Tabs value={tab} onValueChange={setTab}>
            <TabsList aria-label="Requirement sections">
              <TabsTrigger value="checks">Rule checks{validation && !validation.valid ? ` (${validation.error_count})` : ""}</TabsTrigger>
              <TabsTrigger value="links">Trace links</TabsTrigger>
              <TabsTrigger value="revisions">Revisions ({revisions.length})</TabsTrigger>
              <TabsTrigger value="history">History</TabsTrigger>
              <TabsTrigger value="sharing">Sharing</TabsTrigger>
            </TabsList>

            <TabsContent value="checks">
              <Section title="Rule checks">
                {!validation ? <p className="m-0 text-sm text-muted">Checking…</p> : validation.violations?.length ? (
                  <ul aria-label="Rule violations" className="m-0 flex list-none flex-col gap-2 p-0">
                    {validation.violations.map((v, i) => (
                      <li key={i} className="flex items-start gap-2 text-sm">
                        <Badge size="small" tone={toneOf(v.severity)}>{words(v.severity)}</Badge>
                        <span>{v.message} <span className="text-muted">({v.rule_code})</span></span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="m-0 text-sm text-ok">Passes every rule.</p>
                )}
              </Section>
            </TabsContent>

            <TabsContent value="links">
              <Section title="Link to another requirement">
                <div className="flex flex-wrap items-end gap-3">
                  <label className="field">
                    <span>Relationship</span>
                    <select value={link.relationship_type} onChange={(e) => setLink({ ...link, relationship_type: e.target.value })}>
                      {relTypes.map((v) => <option key={v} value={v}>{words(v)}</option>)}
                    </select>
                  </label>
                  <label className="field grow">
                    <span>Requirement</span>
                    <select value={link.target_id} onChange={(e) => setLink({ ...link, target_id: e.target.value })}>
                      <option value="">Choose a requirement…</option>
                      {items.filter((x) => x.id !== entry.id).map((x) => <option key={x.id} value={x.id}>{x.requirement_number} {x.title}</option>)}
                    </select>
                  </label>
                  <Button
                    className="mb-[14px]"
                    disabled={busy || !link.target_id}
                    onClick={async () => {
                      await run(() => requirements.createRelationship({ relationship_type: link.relationship_type, source_type: "requirement", source_id: entry.id, target_type: "requirement", target_id: link.target_id, status: "ACTIVE" }), "Link added.");
                      setLink({ relationship_type: "RELATED_TO", target_id: "" });
                      setHierarchy(await requirements.hierarchy(entry.requirement_ref, 5).catch(() => null));
                    }}
                  >
                    Add link
                  </Button>
                </div>
              </Section>
              <Section title="Linked requirements" actions={<Button size="small" variant="secondary" disabled={busy} onClick={async () => setHierarchy(await run(() => requirements.hierarchy(entry.requirement_ref, 5)))}>Show links</Button>} className="mt-4">
                {!hierarchy ? <p className="m-0 text-sm text-muted">Show links follows the trace links from this requirement, five levels deep.</p> : hierarchy.edges?.length ? (
                  <table aria-label="Trace links">
                    <thead><tr><th>Level</th><th>From</th><th>Relationship</th><th>To</th></tr></thead>
                    <tbody>
                      {hierarchy.edges.map((e, i) => (
                        <tr key={i}>
                          <td className="tabular-nums">{e.depth}</td>
                          <td>{label(e.source_id)}</td>
                          <td>{words(e.relationship_type)}</td>
                          <td>
                            {items.some((x) => x.id === e.target_id) ? (
                              <button type="button" className="link" onClick={() => onOpen(items.find((x) => x.id === e.target_id))}>{label(e.target_id)}</button>
                            ) : label(e.target_id)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <p className="m-0 text-sm text-muted">No trace links yet.</p>
                )}
              </Section>
            </TabsContent>

            <TabsContent value="revisions">
              <Section title="Revisions">
                {revisions.length ? (
                  <table aria-label="Revisions">
                    <thead><tr><th>Revision</th><th>Status</th><th>Why</th><th>When</th></tr></thead>
                    <tbody>
                      {revisions.map((r) => (
                        <tr key={r.id}>
                          <td className="font-semibold">{r.revision}</td>
                          <td><Badge size="small" tone={toneOf(r.revision_status)}>{words(r.revision_status)}</Badge></td>
                          <td>{r.change_reason}</td>
                          <td className="text-muted">{when(r.created_at)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : <p className="m-0 text-sm text-muted">No revisions yet.</p>}
              </Section>
            </TabsContent>

            <TabsContent value="history">
              <Section title="History">
                {history.length ? (
                  <ol aria-label="History" className="m-0 flex list-none flex-col gap-2 p-0">
                    {history.map((h) => (
                      <li key={h.id} className="flex flex-wrap items-baseline gap-2 border-b border-border pb-2 text-sm last:border-0">
                        <span className="font-semibold">{words(h.action)}</span>
                        {h.status ? <Badge size="small" tone={toneOf(h.status)}>{words(h.status)}</Badge> : null}
                        <span className="ml-auto text-muted">{when(h.created_at)}</span>
                      </li>
                    ))}
                  </ol>
                ) : <p className="m-0 text-sm text-muted">Nothing recorded yet.</p>}
              </Section>
            </TabsContent>

            <TabsContent value="sharing">
              <RecordSharingPanel objectType="requirement" objectId={entry.id} label={`requirement ${entry.requirement_number}`} />
            </TabsContent>
          </Tabs>
        </div>

        <aside className="flex flex-col gap-4">
          <Section title="Summary">
            <KeyValues
              columns={1}
              items={[
                { label: "Priority", value: words(entry.priority) },
                { label: "Criticality", value: words(entry.criticality) },
                { label: "Source", value: words(entry.source) },
                { label: "Domain", value: words(entry.domain) },
                { label: "Discipline", value: words(entry.discipline) },
                { label: "Classification", value: words(entry.classification) },
              ]}
            />
          </Section>
          <Section title="Verification">
            <p className="m-0 text-sm text-muted">See which tests and evidence cover this requirement.</p>
            <Link className="font-semibold" to={`/verification-validation?requirement=${encodeURIComponent(entry.requirement_ref)}`}>Open verification &amp; validation</Link>
          </Section>
        </aside>
      </div>
    </section>
  );
}
