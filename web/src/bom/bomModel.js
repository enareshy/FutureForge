// Statuses, their badge tones and the next steps a revision can take; and turning the server's tree into rows for the tree table.

export const STATUS = {
  DRAFT: { label: "Draft", tone: "neutral" },
  IN_REVIEW: { label: "In review", tone: "attention" },
  RELEASED: { label: "Released", tone: "good" },
  ACTIVE: { label: "Active", tone: "good" },
  FROZEN: { label: "Frozen", tone: "info" },
  SUPERSEDED: { label: "Superseded", tone: "neutral" },
  OBSOLETE: { label: "Obsolete", tone: "alert" },
};
export const statusLabel = (s) => STATUS[s]?.label || String(s || "").toLowerCase();
export const statusTone = (s) => STATUS[s]?.tone || "neutral";

// What to offer from each revision status. "Revise" makes the next revision from a released one.
export const REVISION_STEPS = {
  DRAFT: [{ status: "IN_REVIEW", label: "Send for review" }],
  IN_REVIEW: [{ status: "RELEASED", label: "Release" }, { status: "DRAFT", label: "Back to draft" }],
  RELEASED: [{ revise: true, label: "Make next revision" }, { status: "OBSOLETE", label: "Make obsolete" }],
};

/** The next revision number after one: A1 → A2, B → C, 3 → 4; anything else gets ".1". */
export function nextRevision(rev) {
  const m = /^(.*?)(\d+)$/.exec(rev || "");
  if (m) return `${m[1]}${Number(m[2]) + 1}`;
  if (/^[A-Y]$/.test(rev || "")) return String.fromCharCode(rev.charCodeAt(0) + 1);
  return `${rev || "A"}.1`;
}

/**
 * The server's tree ({ roots: [{ line, children }] }) as tree-table rows. A part with a BOM of its own (found in `bomsByPart`) gets a loader,
 * so the structure opens level by level into its sub-assemblies.
 */
export function toTreeRows(roots, { bomsByPart, loadSub, prefix = "" }) {
  return (roots || []).map((node, i) => {
    const line = node.line || {};
    const id = `${prefix}${line.id ?? i}`;
    const sub = bomsByPart.get(line.child_object_id);
    const children = node.children?.length ? toTreeRows(node.children, { bomsByPart, loadSub, prefix: `${id}/` }) : undefined;
    return {
      id,
      label: line.child_object_id,
      line,
      sub,
      children,
      loadChildren: !children && sub ? () => loadSub(sub, `${id}/`) : undefined,
    };
  });
}

/** Which BOM, if any, describes a part: a BOM named after it (MBOM-BF-300 for BF-300) or one that says it is for that object. */
export function indexBomsByPart(boms, type) {
  const map = new Map();
  (boms || []).forEach((b) => {
    const part = b.owner_object_id || String(b.bom_number || "").replace(/^(EBOM|MBOM|BOP)-/, "");
    if (!part) return;
    const have = map.get(part);
    if (!have || (b.bom_type === type && have.bom_type !== type)) map.set(part, b);
  });
  return map;
}
