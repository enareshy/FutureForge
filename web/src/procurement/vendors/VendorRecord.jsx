import React, { useCallback, useEffect, useState } from "react";
import { procurement } from "../../api.js";
import { Badge, Banner, Breadcrumbs, Button, Field, Input, KeyValues, RecordHeader, Section, Select, Tabs, TabsContent, TabsList, TabsTrigger, Textarea } from "../../ui/index.ts";
import { MOVES, PROFILE_FIELDS, PROFILE_GROUPS, STATUS, statusOf } from "./vendorModel.js";

// One vendor: its standing and what to do next in the header, then tabs for the profile, the documents (a required document that expires
// lapses the vendor) and the approved items, with a summary beside them.

const EMPTY_DOC = { kind: "", title: "", number: "", issued_on: "", expires_on: "", required_for_qualification: false };
const EMPTY_AVL = { item: "", status: "APPROVED", reason: "" };
const STANDING = { PREFERRED: ["Preferred", "good"], APPROVED: ["Approved", "info"], TRIAL: ["Trial", "attention"], BLOCKED: ["Blocked", "alert"] };
const grid = "grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3";

export default function VendorRecord({ code, categories, terms, onBack, onChanged, notify }) {
  const [profile, setProfile] = useState(null);
  const [draft, setDraft] = useState({});
  const [documents, setDocuments] = useState([]);
  const [approved, setApproved] = useState([]);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState("profile");
  const [move, setMove] = useState(null);
  const [reason, setReason] = useState("");
  const [doc, setDoc] = useState(EMPTY_DOC);
  const [avl, setAvl] = useState(EMPTY_AVL);

  const load = useCallback(async () => {
    setLoadError("");
    try {
      const [p, d, a] = await Promise.all([procurement.profile(code), procurement.documents(code), procurement.approved(code)]);
      setProfile(p);
      setDraft(p);
      setDocuments(d.items || []);
      setApproved(a.items || []);
    } catch (err) {
      setLoadError(err.message);
    }
  }, [code]);
  useEffect(() => { load(); }, [load]);

  async function run(action, message) {
    setBusy(true);
    setError("");
    try {
      await action();
      await load();
      if (message) notify(message);
      return true;
    } catch (err) {
      setError(err.message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  const crumbs = <Breadcrumbs items={[{ label: "Procurement" }, { label: "Vendors", onClick: onBack }, { label: code }]} />;
  if (loadError) return <div className="flex flex-col gap-4">{crumbs}<Banner tone="alert" title="This vendor could not be opened.">{loadError} <Button variant="secondary" size="small" onClick={load}>Try again</Button></Banner></div>;
  if (!profile) return <div className="flex flex-col gap-4">{crumbs}<p className="text-muted">Loading the vendor…</p></div>;

  const bind = (setter) => (name) => (e) => setter((f) => ({ ...f, [name]: e.target.type === "checkbox" ? e.target.checked : e.target.value }));
  const changed = [...PROFILE_FIELDS.map(([f]) => f), "risk", "risk_review_on", "category_id", "payment_terms_id"].some((f) => String(draft[f] ?? "") !== String(profile[f] ?? ""));
  const saveProfile = () => run(() => {
    const body = {};
    for (const [field] of PROFILE_FIELDS) body[field] = draft[field] ?? "";
    body.risk = draft.risk ?? "";
    body.risk_review_on = draft.risk_review_on || "";
    body.category_id = draft.category_id || null;
    body.payment_terms_id = draft.payment_terms_id || null;
    return procurement.updateProfile(code, body);
  }, "Profile saved");

  const doMove = async (m) => {
    const ok = await run(() => procurement.setVendorStatus(code, { status: m.to, reason }), `${profile.name} is now ${statusOf(m.to).toLowerCase()}`);
    if (ok) { setMove(null); setReason(""); onChanged(); }
  };

  const expired = documents.filter((d) => d.expired);
  const category = categories.find((c) => String(c.id) === String(profile.category_id))?.name;
  const term = terms.find((t) => String(t.id) === String(profile.payment_terms_id))?.name;

  return (
    <div className="flex flex-col gap-4">
      {crumbs}
      <RecordHeader
        title={profile.name}
        status={<Badge tone={STATUS[profile.status]?.tone || "neutral"}>{statusOf(profile.status)}</Badge>}
        meta={<>{profile.code}{profile.email ? ` · ${profile.email}` : ""}{profile.country ? ` · ${profile.country}` : ""}</>}
        actions={(MOVES[profile.status] || []).map((m, i) => (
          <Button key={m.to} size="small" variant={i === 0 && !m.reason ? "primary" : "secondary"} disabled={busy} onClick={() => (m.reason ? setMove(m) : doMove(m))}>{m.label}</Button>
        ))}
      >
        {move ? (
          <div className="flex max-w-xl flex-col gap-2 rounded-ui border border-solid border-border bg-surface-2 p-3">
            <Field label={`Why ${move.label.toLowerCase()} ${profile.name}?`}><Textarea value={reason} onChange={(e) => setReason(e.target.value)} autoFocus /></Field>
            <div className="flex gap-2">
              <Button size="small" variant="danger" disabled={busy || reason.trim().length < 3} onClick={() => doMove(move)}>{move.label}</Button>
              <Button size="small" variant="secondary" onClick={() => { setMove(null); setReason(""); }}>Cancel</Button>
            </div>
          </div>
        ) : null}
      </RecordHeader>

      {error ? <Banner tone="alert" onClose={() => setError("")}>{error}</Banner> : null}
      {profile.usable ? null : (
        <Banner tone={profile.holds?.length ? "attention" : "info"} title={profile.holds?.length ? "This vendor cannot be used right now" : "Not qualified yet"}>
          {profile.holds?.length ? profile.holds.join("; ") : "Qualify the vendor to invite it to bids and place orders with it."}
        </Banner>
      )}

      <div className="flex flex-wrap items-start gap-4">
        <div className="min-w-0 flex-[999_1_560px]">
          <Tabs value={tab} onValueChange={setTab}>
            <TabsList aria-label="Vendor sections">
              <TabsTrigger value="profile">Profile</TabsTrigger>
              <TabsTrigger value="documents">Documents {documents.length ? `(${documents.length})` : ""}</TabsTrigger>
              <TabsTrigger value="approved">Approved items {approved.length ? `(${approved.length})` : ""}</TabsTrigger>
            </TabsList>

            <TabsContent value="profile">
              <div className="flex flex-col gap-4">
                <Section title="Profile">
                  <div className="flex flex-col gap-5">
                    {PROFILE_GROUPS.map((g) => (
                      <fieldset key={g.title} className="m-0 border-0 p-0">
                        <legend className="mb-2 p-0 text-sm font-semibold text-foreground">{g.title}</legend>
                        <div className={grid}>
                          {g.fields.map(([field, label]) => (
                            <Field key={field} label={label}><Input value={draft[field] ?? ""} onChange={bind(setDraft)(field)} /></Field>
                          ))}
                        </div>
                      </fieldset>
                    ))}
                    <fieldset className="m-0 border-0 p-0">
                      <legend className="mb-2 p-0 text-sm font-semibold text-foreground">Terms and risk</legend>
                  <div className={grid}>
                    <Field label="Category">
                      <Select value={draft.category_id ?? ""} onChange={bind(setDraft)("category_id")}>
                        <option value="">None</option>
                        {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                      </Select>
                    </Field>
                    <Field label="Payment terms">
                      <Select value={draft.payment_terms_id ?? ""} onChange={bind(setDraft)("payment_terms_id")}>
                        <option value="">None</option>
                        {terms.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                      </Select>
                    </Field>
                    <Field label="Risk">
                      <Select value={draft.risk ?? ""} onChange={bind(setDraft)("risk")}>
                        <option value="">Not rated</option><option value="LOW">Low</option><option value="MEDIUM">Medium</option><option value="HIGH">High</option>
                      </Select>
                    </Field>
                    <Field label="Next risk review"><Input type="date" value={draft.risk_review_on ?? ""} onChange={bind(setDraft)("risk_review_on")} /></Field>
                  </div>
                    </fieldset>
                  </div>
                </Section>
                <div className="sticky bottom-0 flex gap-2 border-0 border-t border-solid border-border bg-background py-3">
                  <Button disabled={busy || !changed} onClick={saveProfile}>Save profile</Button>
                  {changed ? <Button variant="secondary" onClick={() => setDraft(profile)}>Discard changes</Button> : <span className="self-center text-sm text-muted">No unsaved changes</span>}
                </div>
              </div>
            </TabsContent>

            <TabsContent value="documents">
              <div className="flex flex-col gap-4">
                <Section title="Documents">
                  {documents.length ? (
                    <div className="overflow-x-auto">
                      <table aria-label="Vendor documents">
                        <thead><tr><th>Document</th><th>Number</th><th>Expires</th><th>Needed to qualify</th><th /></tr></thead>
                        <tbody>
                          {documents.map((d) => (
                            <tr key={d.id}>
                              <td><span className="font-semibold">{d.kind}</span>{d.title ? <span className="block text-xs text-muted">{d.title}</span> : null}</td>
                              <td className="mono">{d.number}</td>
                              <td>{d.expired ? <Badge tone="alert" size="small">Expired {d.expires_on}</Badge> : d.expires_on || <span className="text-muted">No expiry</span>}</td>
                              <td>{d.required_for_qualification ? "Yes" : "No"}</td>
                              <td><button className="btn ghost" disabled={busy} onClick={() => run(() => procurement.deleteDocument(code, d.id), "Document removed")}>Remove</button></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : <p className="m-0 text-sm text-muted">No documents yet. Add certificates, tax registrations and agreements below.</p>}
                </Section>
                <Section title="Add a document">
                  <div className={grid}>
                    <Field label="Kind"><Input value={doc.kind} onChange={bind(setDoc)("kind")} placeholder="ISO 9001, GST certificate…" /></Field>
                    <Field label="Title"><Input value={doc.title} onChange={bind(setDoc)("title")} /></Field>
                    <Field label="Number"><Input value={doc.number} onChange={bind(setDoc)("number")} /></Field>
                    <Field label="Issued"><Input type="date" value={doc.issued_on} onChange={bind(setDoc)("issued_on")} /></Field>
                    <Field label="Expires"><Input type="date" value={doc.expires_on} onChange={bind(setDoc)("expires_on")} /></Field>
                  </div>
                  <label className="mt-3 flex items-center gap-2 text-sm"><input type="checkbox" checked={doc.required_for_qualification} onChange={bind(setDoc)("required_for_qualification")} /> Needed to stay qualified (the vendor lapses when it expires)</label>
                  <Button className="mt-3" size="small" disabled={busy || !doc.kind.trim()} onClick={async () => { if (await run(() => procurement.addDocument(code, doc), "Document added")) setDoc(EMPTY_DOC); }}>Add document</Button>
                </Section>
              </div>
            </TabsContent>

            <TabsContent value="approved">
              <div className="flex flex-col gap-4">
                <Section title="Approved items">
                  {approved.length ? (
                    <div className="overflow-x-auto">
                      <table aria-label="Approved items">
                        <thead><tr><th>Item or category</th><th>Standing</th><th>Reason</th><th /></tr></thead>
                        <tbody>
                          {approved.map((a) => (
                            <tr key={a.id}>
                              <td className="font-semibold">{a.item_number || a.category_code}</td>
                              <td><Badge tone={STANDING[a.status]?.[1] || "neutral"} size="small">{STANDING[a.status]?.[0] || a.status}</Badge></td>
                              <td className="text-muted">{a.reason}</td>
                              <td><button className="btn ghost" disabled={busy} onClick={() => run(() => procurement.removeApproved(code, a.id), "Removed from the approved list")}>Remove</button></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : <p className="m-0 text-sm text-muted">No items yet. Say which items this vendor may supply, and which it may not.</p>}
                </Section>
                <Section title="Set an item's standing">
                  <div className={grid}>
                    <Field label="Item number"><Input value={avl.item} onChange={bind(setAvl)("item")} /></Field>
                    <Field label="Standing">
                      <Select value={avl.status} onChange={bind(setAvl)("status")}>
                        {Object.entries(STANDING).map(([k, [label]]) => <option key={k} value={k}>{label}</option>)}
                      </Select>
                    </Field>
                    <Field label={avl.status === "BLOCKED" ? "Reason (needed to block)" : "Reason (optional)"}><Input value={avl.reason} onChange={bind(setAvl)("reason")} /></Field>
                  </div>
                  <Button className="mt-3" size="small" disabled={busy || !avl.item.trim()} onClick={async () => { if (await run(() => procurement.setApproved(code, avl), "Standing saved")) setAvl(EMPTY_AVL); }}>Set standing</Button>
                </Section>
              </div>
            </TabsContent>
          </Tabs>
        </div>

        <aside className="grid min-w-0 flex-[1_1_300px] content-start gap-4 sm:grid-cols-2 xl:max-w-sm xl:grid-cols-1">
          <Section title="Summary">
            <KeyValues columns={1} items={[
              { label: "Status", value: statusOf(profile.status) },
              { label: "Can be used", value: profile.usable ? "Yes" : "No" },
              { label: "Qualification lapses", value: profile.qualification_lapses_on || "Not set" },
              { label: "Risk", value: profile.risk ? profile.risk.toLowerCase() : "Not rated" },
              { label: "Category", value: category || "None" },
              { label: "Payment terms", value: term || "None" },
            ]} />
          </Section>
          <Section title="Documents">
            <KeyValues columns={1} items={[
              { label: "On file", value: String(documents.length) },
              { label: "Expired", value: expired.length ? <span className="font-semibold text-danger">{expired.length}</span> : "None" },
              { label: "Needed to qualify", value: String(documents.filter((d) => d.required_for_qualification).length) },
            ]} />
          </Section>
        </aside>
      </div>
    </div>
  );
}
