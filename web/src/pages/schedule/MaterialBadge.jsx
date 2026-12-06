import React, { useEffect, useState } from "react";
import { mes } from "../../api.js";

// What purchasing and stock say about an operation's material, in plain words. `outlook` is the server's material outlook.
export function materialText(outlook) {
  if (!outlook || outlook.status === "not_checked") return "";
  const first = outlook.lines.find((l) => l.status !== "ready");
  if (outlook.status === "ready") return "Material ready";
  const refs = first ? [...new Set(first.supply.map((s) => s.ref))].join(", ") : "";
  const note = outlook.purchasingAvailable === false ? " (purchasing not available)" : "";
  if (outlook.status === "expected") return `Expected ${outlook.availableBy}${refs ? ` (${refs})` : ""}`;
  if (outlook.status === "at_risk") return `At risk: ${first && first.risks.length ? first.risks.join(", ") : "no date"}${refs ? ` (${refs})` : ""}`;
  return `Short: ${first && first.risks.includes("nothing on order") ? "nothing on order" : `by ${first ? first.shortfall : ""}`}${note}`;
}

export default function MaterialBadge({ outlook }) {
  const text = materialText(outlook);
  if (!text) return null;
  const tone = outlook.status === "ready" || outlook.status === "expected" ? "active" : "inactive";
  return <span className={`badge ${tone}`}>{text}</span>;
}

/** The outlook of each given operation id, fetched once and kept (the first `limit` only, so a long list does not mean a long wait). */
export function useMaterialOutlooks(operationIds, limit = 40) {
  const [map, setMap] = useState({});
  const key = operationIds.slice(0, limit).join(",");
  useEffect(() => {
    let live = true;
    const wanted = operationIds.slice(0, limit).filter((id) => map[id] === undefined);
    wanted.forEach((id) => {
      mes.planningMaterial(id).then((o) => live && setMap((m) => ({ ...m, [id]: o }))).catch(() => live && setMap((m) => ({ ...m, [id]: null })));
    });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return map;
}
