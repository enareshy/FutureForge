// Interpretation helpers for report results, limited to fields the reporting service returns:
//   rows, total, page_size, query_type, columns[{attribute,alias,label}], truncated, cache_hit, took_ms
// Deliberately NOT used: `denied` and `scanned`. They describe rows removed by security filtering, and
// showing them would let a reader infer that restricted records exist.

/** Column keys in display order with their labels; falls back to the row's own keys. */
export function resultColumns(result) {
  const rows = result?.rows || [];
  const declared = Array.isArray(result?.columns) ? result.columns : [];
  const keys = Object.keys(rows[0] || {});
  if (!declared.length) return keys.map((key) => ({ key, label: key }));
  const byKey = new Map(declared.map((c) => [c.alias || c.attribute, c.label || c.alias || c.attribute]));
  // Declared columns that are really present, then any extra keys the rows carry.
  const ordered = declared.map((c) => c.alias || c.attribute).filter((k) => keys.includes(k));
  const extra = keys.filter((k) => !ordered.includes(k));
  return [...ordered, ...extra].map((key) => ({ key, label: byKey.get(key) || key }));
}

/**
 * What the reader should know about the completeness of a result:
 *   partial   the service says the result was cut off (truncated)
 *   showing   only some of the matching rows are displayed (rows < total)
 *   cached    this came from a saved copy, so recent changes may not be in it (no time is recorded)
 *   empty     the report ran and returned no rows
 */
export function resultNotes(result) {
  if (!result) return [];
  const notes = [];
  const shown = (result.rows || []).length;
  const total = Number(result.total);
  if (result.truncated) {
    notes.push({ kind: "partial", text: "This result is incomplete: the report reached its row limit before reading all the data. Totals and groups below cover only what was read." });
  }
  if (Number.isFinite(total) && shown > 0 && shown < total) {
    notes.push({ kind: "showing", text: `Showing ${shown} of ${total} rows.` });
  }
  if (result.cache_hit) {
    notes.push({ kind: "cached", text: "Shown from a saved copy of an earlier run, so very recent changes may not be included. The time of that run isn't recorded here." });
  }
  if (shown === 0) {
    notes.push({ kind: "empty", text: "The report ran and returned no rows. That means there is no data yet, or nothing matches what the report asks for." });
  }
  return notes;
}

/** Filters in a saved definition, as readable text, only when they are in the expected shape. */
export function definitionFilters(report) {
  const filters = report?.definition?.filters;
  if (!Array.isArray(filters)) return [];
  return filters
    .filter((f) => f && typeof f === "object" && (f.attribute || f.field))
    .map((f) => `${f.attribute || f.field} ${f.operator || f.op || "="} ${Array.isArray(f.value) ? f.value.join(", ") : (f.value ?? "")}`.trim());
}
