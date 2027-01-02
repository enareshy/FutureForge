// The project a new record is for: a choice of the open projects (number, name and customer). Given a project number (the project page's Add), it
// picks that one. `required` when the customer has projects.required on, or the record is always on a project.
import * as React from "react";
import { projects as projectsApi } from "../api.js";

const OPEN = "ENQUIRY,QUOTED,WON,IN_PRODUCTION,DELIVERED";

export function ProjectPicker({ value, onChange, onPicked, required = false, disabled = false, initialNumber = null, label = "Project" }: { value: number | null; onChange: (id: number | null) => void; onPicked?: (project: any | null) => void; required?: boolean; disabled?: boolean; initialNumber?: string | null; label?: string }) {
  const [list, setList] = React.useState<any[] | null>(null);
  const id = React.useId();
  React.useEffect(() => {
    let live = true;
    projectsApi.list(`?status=${OPEN}&page_size=200`).then((r: any) => { if (live) setList(r?.items ?? []); }).catch(() => { if (live) setList([]); });
    return () => { live = false; };
  }, []);
  React.useEffect(() => {
    if (!list || !initialNumber || value != null) return;
    const hit = list.find((p) => String(p.number).toUpperCase() === String(initialNumber).toUpperCase());
    if (hit) { onChange(Number(hit.id)); onPicked?.(hit); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list, initialNumber]);
  return (
    <label className="field" htmlFor={id}>
      <span>{label}</span>
      <select id={id} value={value == null ? "" : String(value)} required={required} disabled={disabled} onChange={(e) => { const next = e.target.value ? Number(e.target.value) : null; onChange(next); onPicked?.((list ?? []).find((p) => Number(p.id) === next) ?? null); }}>
        <option value="" disabled={required}>{required ? "Choose the project" : list ? "No project" : "Loading projects…"}</option>
        {(list ?? []).map((p) => (
          <option key={p.id} value={String(p.id)}>{`${p.number} · ${p.name} (${p.customer})`}</option>
        ))}
      </select>
    </label>
  );
}
