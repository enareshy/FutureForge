import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { procurement } from "../api.js";

// The customer administrator's setup guide: what is configured, what is missing, and where to do it. It changes nothing itself.
export default function ProcurementSetupPage() {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => { procurement.setupStatus().then(setData).catch((err) => setError(err.message)); }, []);
  if (!data) return <section><h2>Setup guide</h2>{error ? <p className="error" role="alert">{error}</p> : <p>Loading...</p>}</section>;
  const groups = [...new Set(data.items.map((i) => i.group))];
  return (
    <section>
      <h1 className="m-0 mb-4 text-2xl font-semibold">Setup guide</h1>
      <p className={data.ready ? "notice" : "muted"}>
        {data.ready ? "Everything required is set up." : `${data.required_done} of ${data.required_total} required items are set up.`} Procurement starts from a generic process; each item below is yours to adapt to your company.
      </p>
      {groups.map((group) => (
        <div className="panel" key={group}>
          <h3>{group}</h3>
          <table aria-label={group}>
            <thead><tr><th>Item</th><th>Status</th><th>Details</th><th /></tr></thead>
            <tbody>
              {data.items.filter((i) => i.group === group).map((i) => (
                <tr key={i.key}>
                  <td>{i.label}{i.required ? " (required)" : ""}</td>
                  <td>{i.done ? "Done" : i.required ? "To do" : "Optional"}</td>
                  <td>{i.detail}</td>
                  <td><Link className="btn ghost" to={i.link}>{i.done ? "Review" : "Set up"} {i.label}</Link></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
    </section>
  );
}
