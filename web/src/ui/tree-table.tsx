import * as React from "react";
import { ChevronRight, Loader2 } from "lucide-react";
import { cn } from "./cn.ts";

/** One row of a tree: its own children, or a loader that fetches them when the row is first opened (a sub-assembly with its own BOM). */
export type TreeNode = { id: string; children?: TreeNode[]; loadChildren?: () => Promise<TreeNode[]>; [key: string]: unknown };
export type TreeColumn = { key: string; header: string; align?: "left" | "right"; render?: (node: TreeNode, level: number) => React.ReactNode; width?: string };

/**
 * A table whose first column is a tree: open and close rows, open or close everything, and a search that keeps the matching rows and the
 * rows above them. Rows can load their children on first open. A treegrid for screen readers: each row says its level and whether it is open.
 */
export function TreeTable({ nodes, columns, label, matches, initialDepth = 1, toolbar }: {
  nodes: TreeNode[]; columns: TreeColumn[]; label: string; matches?: (node: TreeNode, text: string) => boolean; initialDepth?: number; toolbar?: React.ReactNode;
}) {
  const [open, setOpen] = React.useState<Set<string>>(() => {
    const s = new Set<string>();
    const walk = (list: TreeNode[], depth: number) => list.forEach((n) => { if (depth < initialDepth && n.children?.length) { s.add(n.id); walk(n.children, depth + 1); } });
    walk(nodes, 0);
    return s;
  });
  const [loaded, setLoaded] = React.useState<Record<string, TreeNode[]>>({});
  const [loading, setLoading] = React.useState<Set<string>>(new Set());
  const [failed, setFailed] = React.useState<Record<string, string>>({});
  const [text, setText] = React.useState("");

  const kids = (n: TreeNode) => n.children?.length ? n.children : loaded[n.id];
  const canOpen = (n: TreeNode) => Boolean(n.children?.length || n.loadChildren);

  const toggle = async (n: TreeNode) => {
    const next = new Set(open);
    if (next.has(n.id)) { next.delete(n.id); setOpen(next); return; }
    next.add(n.id);
    setOpen(next);
    if (!n.children?.length && n.loadChildren && !loaded[n.id]) {
      setLoading((s) => new Set(s).add(n.id));
      try {
        const children = await n.loadChildren();
        setLoaded((l) => ({ ...l, [n.id]: children }));
      } catch (e) {
        setFailed((f) => ({ ...f, [n.id]: (e as Error).message }));
      } finally {
        setLoading((s) => { const c = new Set(s); c.delete(n.id); return c; });
      }
    }
  };

  // Open everything already in memory (sub-assemblies not yet fetched stay closed until opened).
  const openAll = () => {
    const s = new Set<string>();
    const walk = (list: TreeNode[]) => list.forEach((n) => { const k = kids(n); if (k?.length) { s.add(n.id); walk(k); } });
    walk(nodes);
    setOpen(s);
  };

  // With a search, a row shows when it or anything below it matches; those rows are shown open.
  const q = text.trim().toLowerCase();
  const visible = React.useMemo(() => {
    const rows: Array<{ node: TreeNode; level: number; hit: boolean }> = [];
    const keep = (n: TreeNode): boolean => (matches ? matches(n, q) : JSON.stringify(n).toLowerCase().includes(q)) || (kids(n) || []).some(keep);
    const walk = (list: TreeNode[], level: number) => list.forEach((n) => {
      if (q && !keep(n)) return;
      const hit = q ? (matches ? matches(n, q) : false) : false;
      rows.push({ node: n, level, hit });
      if ((q || open.has(n.id)) && kids(n)?.length) walk(kids(n)!, level + 1);
    });
    walk(nodes, 1);
    return rows;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodes, open, loaded, q]);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <input type="search" aria-label={`Search ${label}`} placeholder="Find a part" value={text} onChange={(e) => setText(e.target.value)} className="h-10 max-w-xs flex-[1_1_200px] rounded-ui border border-solid border-border bg-surface px-3 text-sm text-foreground" />
        <button type="button" onClick={openAll} className="h-10 cursor-pointer rounded-ui border border-solid border-border bg-surface px-3 text-sm font-semibold text-foreground hover:bg-surface-2">Open all</button>
        <button type="button" onClick={() => setOpen(new Set())} className="h-10 cursor-pointer rounded-ui border border-solid border-border bg-surface px-3 text-sm font-semibold text-foreground hover:bg-surface-2">Close all</button>
        {toolbar}
      </div>
      <div className="overflow-x-auto rounded-ui border border-solid border-border bg-surface">
        <table role="treegrid" aria-label={label} className="tree-table">
          <thead>
            <tr>{columns.map((c) => <th key={c.key} style={{ width: c.width, textAlign: c.align || "left" }}>{c.header}</th>)}</tr>
          </thead>
          <tbody>
            {visible.length ? visible.map(({ node, level, hit }) => {
              const isOpen = Boolean(q) || open.has(node.id);
              const busy = loading.has(node.id);
              return (
                <tr key={`${node.id}`} aria-level={level} aria-expanded={canOpen(node) ? isOpen : undefined} className={cn(hit && "tree-hit")}>
                  {columns.map((c, i) => (
                    <td key={c.key} style={{ textAlign: c.align || "left" }}>
                      {i === 0 ? (
                        <span className="tree-cell" style={{ paddingLeft: `${(level - 1) * 22}px` }}>
                          {canOpen(node) ? (
                            <button type="button" className="tree-toggle-btn" aria-label={`${isOpen ? "Close" : "Open"} ${String(node.label ?? node.id)}`} onClick={() => toggle(node)}>
                              {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <ChevronRight className={cn("h-4 w-4 transition-transform", isOpen && "rotate-90")} aria-hidden />}
                            </button>
                          ) : <span className="tree-leaf" aria-hidden />}
                          <span className="min-w-0">{c.render ? c.render(node, level) : String(node[c.key] ?? "")}</span>
                          {failed[node.id] ? <span className="text-xs text-danger"> {failed[node.id]}</span> : null}
                        </span>
                      ) : c.render ? c.render(node, level) : String(node[c.key] ?? "")}
                    </td>
                  ))}
                </tr>
              );
            }) : (
              <tr><td colSpan={columns.length} className="text-muted">{q ? `Nothing matches “${text}”.` : "No lines yet."}</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
