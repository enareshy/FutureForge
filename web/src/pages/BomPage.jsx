import React, { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { bom as bomApi } from "../api.js";
import { Banner, Page, useNotice } from "../ui/index.ts";
import BomList from "../bom/BomList.jsx";
import BomRecord from "../bom/BomRecord.jsx";
import BomToolsPage, { TABS as TOOL_TABS } from "./BomToolsPage.jsx";

// Bills of material, on the same list / record templates as purchase orders. The address says which shows:
//   ?view=MBOM          the list, on one kind
//   ?bom=MBOM-PX-300    one BOM and its structure
//   ?tools=baselines    the specialist tools
export default function BomPage() {
  const [params, setParams] = useSearchParams();
  const { notice, show, clear } = useNotice();
  const [boms, setBoms] = useState([]);
  const [meta, setMeta] = useState(null);
  const [units, setUnits] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [b, m, u] = await Promise.all([bomApi.boms("?page_size=500"), bomApi.meta(), bomApi.units().catch(() => [])]);
      setBoms(b.items || []);
      setMeta(m);
      setUnits(u.items || u || []);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const types = meta?.capabilities?.bom_types || ["EBOM", "MBOM", "BOP"];
  const view = types.includes(params.get("view")) ? params.get("view") : "all";
  const bom = params.get("bom");
  const tools = TOOL_TABS.some((t) => t.key === params.get("tools")) ? params.get("tools") : null;
  const go = useCallback((next = {}) => {
    const p = new URLSearchParams();
    if (view !== "all") p.set("view", view);
    Object.entries(next).forEach(([k, v]) => (v ? p.set(k, v) : p.delete(k)));
    setParams(p);
  }, [view, setParams]);

  const create = async (form) => {
    const made = await bomApi.createBom({ bom_number: form.bom_number.trim(), name: form.name.trim(), bom_type: form.bom_type, description: form.description });
    if (form.revision_number?.trim()) await bomApi.createRevision(made.id, { revision_number: form.revision_number.trim() }).catch(() => {});
    await load();
    show(`BOM created: ${made.bom_number}`);
    go({ bom: made.bom_number });
    return made;
  };

  let content;
  if (tools) content = <BomToolsPage key={tools} initialTab={tools} onBack={() => go({})} />;
  else if (bom) content = <BomRecord key={bom} number={bom} boms={boms} meta={meta} units={units} onBack={() => go({})} onOpenBom={(n) => go({ bom: n })} notify={show} />;
  else content = <BomList boms={boms} types={types} loading={loading} error={error} onRetry={load} view={view} onView={(v) => go({ view: v === "all" ? null : v })} onOpen={(n) => go({ bom: n })} onCreate={create} onTools={(t) => go({ tools: t })} />;

  return (
    <Page>
      {notice ? <Banner tone="good" onClose={clear}>{notice}</Banner> : null}
      {content}
    </Page>
  );
}
