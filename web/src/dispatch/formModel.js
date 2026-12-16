// Small helpers for the customer form screen: what to show for a value, what is editable, what to save.

/** A field's value as text: lists one per line. */
export function fieldText(field) {
  const v = field.value;
  if (Array.isArray(v)) return v.join("\n");
  return v === null || v === undefined ? "" : String(v);
}

/** What the person can type: every field that is typed (not taken from the list), as text. */
export function editableValues(form) {
  const out = {};
  for (const s of form.sections) for (const f of s.fields) if (f.editable) out[f.key] = fieldText(f);
  return out;
}

/** What to send: typed fields; list fields one entry per non-empty line; an empty field is cleared. */
export function valuesToSave(form, draft) {
  const out = {};
  for (const s of form.sections) {
    for (const f of s.fields) {
      if (!f.editable) continue;
      const raw = String(draft[f.key] ?? "").trim();
      if (f.type === "list") out[f.key] = raw.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      else if (f.type === "number") out[f.key] = raw === "" ? null : Number(raw.replace(",", "."));
      else out[f.key] = raw === "" ? null : raw;
    }
  }
  return out;
}

/** The customers whose form can be shown: those the forms name, and the list's own. */
export function formCustomers(form, current) {
  const names = new Set([current, ...(form.available || []).flatMap((f) => f.customers)]);
  return [...names].filter(Boolean);
}
