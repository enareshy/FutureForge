import React, { useEffect, useState } from "react";
import { mes } from "../api.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
import { LoadingState, UnavailableState, unavailableReason } from "../components/states/States.jsx";
import { AS_BUILT_LABEL, AS_BUILT_TONE, STATUS_TONE, dueLabel, minutesLabel, statusLabel, whenLabel } from "./model.js";

// One work order in full: its routing, what was done and by whom, what it made, what it used against the MBOM, and its non-conformances.
// Each part loads on its own, so one the user may not see (or one that fails) does not hide the others.

function useSection(loader, key) {
  const [state, setState] = useState({ status: "loading", data: null, error: null });
  useEffect(() => {
    let live = true;
    setState({ status: "loading", data: null, error: null });
    Promise.resolve()
      .then(loader)
      .then((data) => live && setState({ status: "ready", data, error: null }))
      .catch((error) => live && setState({ status: "error", data: null, error }));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return state;
}

function Section({ title, state, noun, children }) {
  return (
    <section className="pb-section" aria-label={title}>
      <h4>{title}</h4>
      {state.status === "loading" ? <LoadingState what={noun} /> : null}
      {state.status === "error" ? (
        unavailableReason(state.error) ? <UnavailableState reason={unavailableReason(state.error)} what={noun} /> : <ErrorNotice error={state.error} ctx={{ method: "GET" }} compact />
      ) : null}
      {state.status === "ready" ? children(state.data) : null}
    </section>
  );
}

export default function WorkOrderDetail({ number, onClose }) {
  const order = useSection(() => mes.workOrder(number), number);
  const runs = useSection(() => mes.executions(`?work_order=${encodeURIComponent(number)}&pageSize=100`), number);
  const made = useSection(() => mes.identities(number), number);
  const built = useSection(() => mes.asBuilt(number), number);
  const ncs = useSection(() => mes.nonConformances(number), number);
  const wo = order.data;

  return (
    <aside className="panel pb-detail" aria-label={`Work order ${number}`}>
      <div className="panel-head">
        <h3>
          {number}
          {wo?.name ? ` · ${wo.name}` : ""}
        </h3>
        <button type="button" className="btn ghost" onClick={onClose}>
          Close
        </button>
      </div>
      {wo ? (
        <p className="muted">
          {wo.quantity} {wo.uom} · <span className={`badge ${STATUS_TONE[wo.status] || ""}`}>{statusLabel(wo.status)}</span> · {dueLabel({ due_date: wo.due_date, overdue: wo.due_date && wo.due_date < new Date().toISOString().slice(0, 10) && !["COMPLETED", "CANCELLED"].includes(wo.status) })}
          {wo.plan ? ` · plan ${wo.plan.code} rev ${wo.plan.revision}` : ""}
        </p>
      ) : null}
      <Section title="Operations" state={order} noun="operations">
        {(data) => (
          <table>
            <thead>
              <tr>
                <th>Operation</th>
                <th>Status</th>
                <th>Planned</th>
                <th>Planned time</th>
              </tr>
            </thead>
            <tbody>
              {(data.operations || []).map((o) => (
                <tr key={o.code}>
                  <td>
                    {o.code} {o.name}
                  </td>
                  <td>
                    <span className={`badge ${STATUS_TONE[o.status] || ""}`}>{statusLabel(o.status)}</span>
                  </td>
                  <td>{o.planned_start ? `${whenLabel(o.planned_start)} to ${whenLabel(o.planned_end)}` : "Not scheduled"}</td>
                  <td>{minutesLabel(o.planned_minutes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>
      <Section title="Who did what" state={runs} noun="executions">
        {(data) =>
          data.items?.length ? (
            <table>
              <thead>
                <tr>
                  <th>Operation</th>
                  <th>Operator</th>
                  <th>Started</th>
                  <th>Run time</th>
                  <th>Accepted</th>
                  <th>Rejected</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((e) => (
                  <tr key={e.id}>
                    <td>{e.operation}</td>
                    <td>{e.operator?.name || e.operator?.username}</td>
                    <td>
                      {whenLabel(e.started_at)}
                      {e.time_source === "MANUAL" ? <span className="badge inactive"> entered by hand</span> : null}
                    </td>
                    <td>
                      {e.duration}
                      {e.status === "OPEN" ? <span className="badge active"> running</span> : null}
                    </td>
                    <td>{e.qty_accepted ?? ""}</td>
                    <td>{e.qty_rejected ?? ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="muted">Nothing has been done on this order yet.</p>
          )
        }
      </Section>
      <Section title="What it made" state={made} noun="serial numbers and lots">
        {(data) =>
          data.serials?.length || data.lots?.length ? (
            <>
              {data.serials.length ? <p>Serial numbers: {data.serials.map((s) => `${s.serial_number} (${statusLabel(s.status)})`).join(", ")}</p> : null}
              {data.lots.length ? <p>Lots: {data.lots.map((l) => `${l.lot_number}: ${l.quantity_remaining} of ${l.quantity_initial}`).join(", ")}</p> : null}
            </>
          ) : (
            <p className="muted">No serial numbers or lots recorded.</p>
          )
        }
      </Section>
      <Section title="As built against the MBOM" state={built} noun="the as-built record">
        {(data) =>
          data.lines?.length ? (
            <>
              <table>
                <thead>
                  <tr>
                    <th>Item</th>
                    <th>Needed</th>
                    <th>Used</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {data.lines.map((l) => (
                    <tr key={`${l.find_number}-${l.item}`}>
                      <td>{l.item}</td>
                      <td>
                        {l.required} {l.uom}
                      </td>
                      <td>
                        {l.consumed}
                        {l.sources?.length ? <span className="muted"> ({l.sources.map((s) => s.lot || s.serial).join(", ")})</span> : null}
                      </td>
                      <td>
                        <span className={`badge ${AS_BUILT_TONE[l.status] || ""}`}>{AS_BUILT_LABEL[l.status] || l.status}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {data.not_in_mbom?.length ? <p className="pb-out">Not in the MBOM: {data.not_in_mbom.map((x) => `${x.item} × ${x.consumed}`).join(", ")}</p> : null}
            </>
          ) : (
            <p className="muted">This order has no MBOM lines to compare.</p>
          )
        }
      </Section>
      <Section title="Non-conformances" state={ncs} noun="non-conformances">
        {(data) =>
          data.items?.length ? (
            <ul className="pb-plain">
              {data.items.map((n) => (
                <li key={n.issue_code}>
                  {n.issue_code}: {n.title || "Non-conformance"} <span className="badge locked">{n.status || "OPEN"}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">None raised.</p>
          )
        }
      </Section>
    </aside>
  );
}
