import React from "react";

// The database checks of a module, summed up in one line; the full list stays folded away for whoever needs it.
export default function HealthSummary({ checks }) {
  const list = checks || [];
  if (!list.length) return <p className="m-0 text-sm text-muted">No checks reported.</p>;
  const failing = list.filter((c) => c.status !== "ok");
  return (
    <div className="flex flex-col gap-2">
      <p className={`m-0 text-sm font-semibold ${failing.length ? "text-danger" : "text-ok"}`} role="status">
        {failing.length ? `${failing.length} of ${list.length} checks need attention: ${failing.map((c) => c.name.replace(/_/g, " ")).join(", ")}.` : `All ${list.length} checks pass.`}
      </p>
      <details className="text-sm text-muted">
        <summary className="cursor-pointer">Show every check</summary>
        <ul className="m-0 mt-2 grid list-none grid-cols-1 gap-1 p-0 sm:grid-cols-2">
          {list.map((c) => (
            <li key={c.name}>
              {c.name.replace(/_/g, " ")}: <span className={c.status === "ok" ? "text-ok" : "text-danger"}>{c.status === "ok" ? "passes" : c.status}</span>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}
