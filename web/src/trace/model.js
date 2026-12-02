// Pure helpers for the trace page. The server builds the trace (both directions, department rules applied); these helpers only name nodes,
// count what a recall touches and shape the requests.

/** What to call a node of a trace: `NUT-M8 lot RCV-1` or `SHAFT-100 serial SN-5`. */
export function nodeLabel(node) {
  if (!node) return "";
  return node.type === "lot" ? `${node.item_number} lot ${node.lot_number}` : `${node.item_number} serial ${node.serial_number}`;
}

/** Everything a forward trace reaches, flattened: the work orders it went into and the units and lots made from it. */
export function summarizeForward(node) {
  const orders = new Set();
  const made = [];
  const walk = (list) => {
    for (const use of list || []) {
      orders.add(use.work_order);
      for (const child of use.produced || []) {
        made.push(child);
        walk(child.used_in);
        for (const sub of child.split_into || []) {
          made.push(sub);
          walk(sub.used_in);
        }
      }
    }
  };
  walk(node?.forward || node?.used_in);
  for (const sub of node?.split_into || []) made.push(sub);
  return { work_orders: [...orders], made, units: made.filter((m) => m.type === "serial").length, lots: made.filter((m) => m.type === "lot").length };
}

/** The sources behind a unit, flattened: what went into it, however many levels down. */
export function summarizeBackward(made_by) {
  const sources = [];
  const walk = (entry) => {
    for (const c of entry?.consumed || []) {
      sources.push(c);
      walk(c.made_by);
    }
  };
  walk(made_by);
  return { work_orders: [...new Set(collectOrders(made_by))], sources };
}

function collectOrders(made_by, acc = []) {
  if (!made_by) return acc;
  acc.push(made_by.work_order);
  for (const c of made_by.consumed || []) collectOrders(c.made_by, acc);
  return acc;
}

/** Query for the identity lists. */
export function listQuery({ q, status, expired, item } = {}) {
  const params = new URLSearchParams();
  if (q && q.trim()) params.set("q", q.trim());
  if (status) params.set("status", status);
  if (expired) params.set("expired", "true");
  if (item && item.trim()) params.set("item", item.trim());
  const text = params.toString();
  return text ? `?${text}` : "";
}

/** A scanned label like `LOT:NUT-M8:RCV-1` or `SER:PUMP:SN-1` as the pieces a trace needs. Null when it is not a lot or serial label. */
export function parseLabel(code) {
  const m = /^(LOT|SER):(.+):([^:]+)$/i.exec(String(code || "").trim());
  if (!m) return null;
  return { kind: m[1].toUpperCase() === "LOT" ? "lot" : "serial", item: m[2], number: m[3] };
}

export const STATUS_TONE = { AVAILABLE: "active", QUARANTINED: "pending", SCRAPPED: "locked", CONSUMED: "inactive", IN_PROCESS: "pending", FINISHED: "active" };
export const statusLabel = (s) => String(s || "").toLowerCase().replace("_", " ").replace(/^./, (c) => c.toUpperCase());
