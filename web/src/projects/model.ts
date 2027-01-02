// The project page's pure helpers: the graph's columns (one per stage, in the order work flows), where each node sits, and how money and margin read.

/** The stages of a project, left to right: what the graph's columns are. */
export const STAGES = ["project", "requirements", "sales", "products", "production", "purchasing", "costs", "dispatch"] as const;

export interface GraphNode { id: string; type: string; number: string; label: string; stage: string; status?: string; shared?: boolean; href?: string }
export interface Graph { stages?: Array<{ key: string; label: string; count: number; hidden?: number }>; nodes: GraphNode[]; edges: Array<{ from: string; to: string; kind: string; share?: { quantity: number; amount: number } }> }
export interface Column { key: string; label: string; count: number; hidden: number; nodes: GraphNode[] }

/** The graph's nodes in columns, in stage order; a stage with no node and nothing hidden is left out. */
export function stageColumns(graph: Graph): Column[] {
  const info = new Map((graph.stages ?? []).map((s) => [s.key, s]));
  return STAGES.map((key) => {
    const nodes = graph.nodes.filter((n) => n.stage === key);
    const s = info.get(key);
    return { key, label: s?.label ?? key, count: s?.count ?? nodes.length, hidden: s?.hidden ?? 0, nodes };
  }).filter((c) => c.nodes.length > 0 || c.hidden > 0);
}

/** Where each node sits: columns spread over the width, nodes one under another in their column. */
export function layout(columns: Column[], { width, rowHeight, top = 24 }: { width: number; rowHeight: number; top?: number }) {
  const step = columns.length > 1 ? width / columns.length : width;
  const out: Record<string, { x: number; y: number }> = {};
  columns.forEach((c, i) => {
    c.nodes.forEach((n, j) => {
      out[n.id] = { x: Math.round(i * step + step / 2), y: top + j * rowHeight };
    });
  });
  return out;
}

/** "USD 1,234.50"; a dash when there is no amount. */
export function money(amount: number | null | undefined, currency = "") {
  if (amount == null || !Number.isFinite(Number(amount))) return "–";
  const text = Number(amount).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return currency ? `${currency} ${text}` : text;
}

/** How a margin reads: 20% and over good, 0 to 20 attention, below 0 alert; none yet neutral. */
export function marginTone(percent: number | null | undefined): "good" | "attention" | "alert" | "neutral" {
  if (percent == null || !Number.isFinite(Number(percent))) return "neutral";
  if (Number(percent) >= 20) return "good";
  if (Number(percent) >= 0) return "attention";
  return "alert";
}
