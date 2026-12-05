import React, { useCallback, useEffect, useState } from "react";
import { procurement } from "../api.js";

// What a sourcing event gains in procurement phase 3: files, questions and answers, addenda, rounds, the ranking in one currency and
// the split award. Shown only to a customer with the procurement licence (the page decides).
const money = (n, currency) => `${Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency || ""}`.trim();

export default function SourcingExtrasPanel({ event, onChanged }) {
  const number = event.number;
  const [files, setFiles] = useState([]);
  const [questions, setQuestions] = useState([]);
  const [addenda, setAddenda] = useState({ items: [], bids_before_latest_addendum: [] });
  const [rounds, setRounds] = useState(null);
  const [ranking, setRanking] = useState(null);
  const [file, setFile] = useState({ title: "", file_reference: "", vendor: "", share: false });
  const [question, setQuestion] = useState({ vendor: "", question: "" });
  const [answers, setAnswers] = useState({});
  const [addendum, setAddendum] = useState({ text: "", bids_due: "" });
  const [round, setRound] = useState({ note: "", bids_due: "" });
  const [split, setSplit] = useState({ reason: "", terms: "", rows: [] });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [f, q, a, r, k] = await Promise.all([procurement.sourcingFiles(number), procurement.sourcingQuestions(number), procurement.sourcingAddenda(number), procurement.sourcingRounds(number), procurement.sourcingRanking(number)]);
      setFiles(f.items || []);
      setQuestions(q.items || []);
      setAddenda(a);
      setRounds(r);
      setRanking(k);
    } catch (err) {
      setError(err.message);
    }
  }, [number]);
  useEffect(() => { load(); }, [load, event.status, event.bids?.length]);

  async function run(action, after) {
    setBusy(true);
    setError("");
    try {
      await action();
      await load();
      await after?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const isoOf = (local) => (local ? new Date(local).toISOString() : "");
  const bidding = event.status === "RFP_ISSUED";
  const field = (setter) => (name) => (e) => setter((s) => ({ ...s, [name]: e.target.value }));

  const startSplit = () => setSplit((s) => ({ ...s, rows: event.lines.map((l) => ({ item: l.item_number, vendor: "", quantity: String(l.quantity), reason: "" })) }));

  return (
    <div className="panel" aria-label={`More about ${number}`}>
      <h4>Files, questions, addenda and rounds</h4>
      {error ? <p className="error" role="alert">{error}</p> : null}

      <h5>Files</h5>
      <ul aria-label="Files">
        {files.map((f) => (
          <li key={f.id}>{f.title || f.file_reference} <span className="mono">{f.file_reference}</span> {f.kind === "bid" ? `(bid of ${f.vendor})` : f.shared_with_vendors ? "(event, shared with vendors)" : "(event, internal)"}{" "}
            <button type="button" className="link" disabled={busy} onClick={() => run(() => procurement.removeSourcingFile(number, f.id))}>remove {f.file_reference}</button>
          </li>
        ))}
        {!files.length ? <li className="muted">No files.</li> : null}
      </ul>
      <div className="grid">
        <label className="field"><span>File title</span><input value={file.title} onChange={field(setFile)("title")} /></label>
        <label className="field"><span>File reference</span><input value={file.file_reference} onChange={field(setFile)("file_reference")} /></label>
        <label className="field">
          <span>Belongs to</span>
          <select value={file.vendor} onChange={field(setFile)("vendor")}>
            <option value="">The event</option>
            {event.bids.map((b) => <option key={b.id} value={b.vendor.code}>Bid of {b.vendor.code}</option>)}
          </select>
        </label>
        {!file.vendor ? <label className="field"><span>Share with the invited vendors</span><input type="checkbox" checked={file.share} onChange={(e) => setFile((f) => ({ ...f, share: e.target.checked }))} /></label> : null}
      </div>
      <button type="button" className="btn ghost" disabled={busy || !file.file_reference} onClick={() => run(() => procurement.addSourcingFile(number, { title: file.title, file_reference: file.file_reference, ...(file.vendor ? { vendor: file.vendor } : { share_with_vendors: file.share }) }), () => setFile({ title: "", file_reference: "", vendor: "", share: false }))}>Attach file</button>

      <h5>Questions and answers</h5>
      <ul aria-label="Questions">
        {questions.map((q) => (
          <li key={q.id}>
            <strong>{q.vendor ? `${q.vendor} asks` : "Question"}:</strong> {q.question}
            {q.answer ? <div>Answer{q.shared ? " (shared with all invited vendors)" : " (private)"}: {q.answer}</div> : (
              <div>
                <input aria-label={`Answer to question ${q.id}`} value={answers[q.id] || ""} onChange={(e) => setAnswers({ ...answers, [q.id]: e.target.value })} />
                <button type="button" className="btn ghost" disabled={busy || !answers[q.id]} onClick={() => run(() => procurement.answerSourcingQuestion(number, q.id, { answer: answers[q.id] }))}>Answer</button>
              </div>
            )}
          </li>
        ))}
        {!questions.length ? <li className="muted">No questions.</li> : null}
      </ul>
      {bidding ? (
        <div className="grid">
          <label className="field">
            <span>Asked by</span>
            <select value={question.vendor} onChange={field(setQuestion)("vendor")}>
              <option value="">Not stated</option>
              {event.bidders.map((b) => <option key={b.id} value={b.code}>{b.code}</option>)}
            </select>
          </label>
          <label className="field"><span>Question</span><input value={question.question} onChange={field(setQuestion)("question")} /></label>
          <button type="button" className="btn ghost" disabled={busy || !question.question} onClick={() => run(() => procurement.askSourcingQuestion(number, { question: question.question, ...(question.vendor ? { vendor: question.vendor } : {}) }), () => setQuestion({ vendor: "", question: "" }))}>Record question</button>
        </div>
      ) : null}

      <h5>Addenda</h5>
      <ol aria-label="Addenda">
        {addenda.items.map((a) => <li key={a.addendum_no}>Addendum {a.addendum_no}: {a.text}{a.new_bids_due ? ` (new due date ${new Date(a.new_bids_due).toLocaleString()})` : ""}</li>)}
        {!addenda.items.length ? <li className="muted">None.</li> : null}
      </ol>
      {addenda.bids_before_latest_addendum.length ? <p className="warn">Bids made before the latest addendum: {addenda.bids_before_latest_addendum.join(", ")}. Ask these vendors to confirm.</p> : null}
      {bidding ? (
        <div className="grid">
          <label className="field"><span>Addendum text</span><input value={addendum.text} onChange={field(setAddendum)("text")} /></label>
          <label className="field"><span>New due date (optional)</span><input type="datetime-local" value={addendum.bids_due} onChange={field(setAddendum)("bids_due")} /></label>
          <button type="button" className="btn ghost" disabled={busy || !addendum.text} onClick={() => run(() => procurement.addSourcingAddendum(number, { text: addendum.text, ...(addendum.bids_due ? { bids_due: isoOf(addendum.bids_due) } : {}) }), () => setAddendum({ text: "", bids_due: "" }))}>Issue addendum</button>
        </div>
      ) : null}

      <h5>Rounds (current round {rounds?.current_round ?? event.round ?? 1})</h5>
      {rounds?.vendors?.length ? (
        <ul aria-label="Offers by round">
          {rounds.vendors.map((v) => <li key={v.vendor}>{v.vendor}: {v.offers.map((o) => `round ${o.round} ${money(o.total, o.currency)}`).join(" → ")}{v.change_percent != null ? ` (${v.change_percent > 0 ? "+" : ""}${v.change_percent}%)` : ""}</li>)}
        </ul>
      ) : <p className="muted">No offers yet.</p>}
      {event.status === "UNDER_REVIEW" ? (
        <div className="grid">
          <label className="field"><span>What to ask for in the new round</span><input value={round.note} onChange={field(setRound)("note")} /></label>
          <label className="field"><span>New round due date</span><input type="datetime-local" value={round.bids_due} onChange={field(setRound)("bids_due")} /></label>
          <button type="button" className="btn ghost" disabled={busy || !round.note || !round.bids_due} onClick={() => run(() => procurement.startSourcingRound(number, { note: round.note, bids_due: isoOf(round.bids_due) }), async () => { setRound({ note: "", bids_due: "" }); await onChanged?.(); })}>Ask for a better offer</button>
        </div>
      ) : null}

      {ranking?.items?.length ? (
        <div>
          <h5>Ranking in {ranking.default_currency}</h5>
          <table aria-label="Ranking">
            <thead><tr><th>Rank</th><th>Vendor</th><th>Offer</th><th>In {ranking.default_currency}</th><th>Rate</th><th>Above lowest</th></tr></thead>
            <tbody>
              {[...ranking.items].sort((a, b) => (a.rank ?? 1e9) - (b.rank ?? 1e9)).map((r) => (
                <tr key={r.bid_id}>
                  <td>{r.rank ?? "no rate"}</td><td>{r.vendor}</td><td>{money(r.total, r.currency)}</td><td>{r.converted_total == null ? "" : money(r.converted_total, ranking.default_currency)}</td>
                  <td>{r.currency === ranking.default_currency ? "" : r.rate == null ? "missing" : `${r.rate} from ${r.rate_effective_on}`}</td><td>{r.over_lowest_percent == null ? "" : `${r.over_lowest_percent}%`}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {ranking.missing_rates.length ? <p className="warn">No exchange rate for {ranking.missing_rates.join(", ")}: those offers are not ranked. Enter the rates under Approval setup.</p> : null}
        </div>
      ) : null}

      {event.status === "APPROVED" ? (
        <div>
          <h5>Award with a reason or split between vendors</h5>
          <p className="subtle">When the recommended bid is not the lowest, give the reason. To split the award, share each item between vendors that bid; one agreement is made per vendor.</p>
          <div className="grid">
            <label className="field"><span>Award reason</span><input value={split.reason} onChange={field(setSplit)("reason")} /></label>
            <label className="field"><span>Award terms</span><input value={split.terms} onChange={field(setSplit)("terms")} /></label>
          </div>
          <button type="button" className="btn ghost" disabled={busy || !split.reason} onClick={() => run(() => procurement.awardSourcing(number, { reason: split.reason, terms: split.terms }), () => onChanged?.())}>Award the recommended bid with this reason</button>
          {!split.rows.length ? <button type="button" className="btn ghost" onClick={startSplit}>Split the award</button> : (
            <div>
              <table aria-label="Split award">
                <thead><tr><th>Item</th><th>Vendor</th><th>Quantity</th><th>Reason (if not the lowest)</th></tr></thead>
                <tbody>
                  {split.rows.map((r, i) => (
                    <tr key={i}>
                      <td>{r.item}</td>
                      <td>
                        <select aria-label={`Vendor for row ${i + 1}`} value={r.vendor} onChange={(e) => setSplit((s) => ({ ...s, rows: s.rows.map((x, n) => (n === i ? { ...x, vendor: e.target.value } : x)) }))}>
                          <option value="">Choose</option>
                          {event.bids.map((b) => <option key={b.id} value={b.vendor.code}>{b.vendor.code}</option>)}
                        </select>
                      </td>
                      <td><input aria-label={`Quantity for row ${i + 1}`} type="number" value={r.quantity} onChange={(e) => setSplit((s) => ({ ...s, rows: s.rows.map((x, n) => (n === i ? { ...x, quantity: e.target.value } : x)) }))} /></td>
                      <td><input aria-label={`Reason for row ${i + 1}`} value={r.reason} onChange={(e) => setSplit((s) => ({ ...s, rows: s.rows.map((x, n) => (n === i ? { ...x, reason: e.target.value } : x)) }))} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <button type="button" className="btn" disabled={busy || !split.reason || split.rows.some((r) => !r.vendor)} onClick={() => run(() => procurement.awardSourcing(number, { reason: split.reason, terms: split.terms, splits: split.rows.map((r) => ({ item: r.item, vendor: r.vendor, quantity: Number(r.quantity), reason: r.reason })) }), () => onChanged?.())}>Award the split</button>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
