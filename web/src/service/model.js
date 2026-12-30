// Pure helpers for the Service page: queries, labels, what a request in each state allows, and the bodies of what the technician types. The server
// holds every rule (a finished unit only, stock drawn down, expiry); this checks the obvious mistakes first.

export const STATUS_LABEL = { OPEN: "Open", PLANNED: "Planned", IN_SERVICE: "In service", COMPLETED: "Completed", CANCELLED: "Cancelled" };
export const STATUS_TONE = { OPEN: "warn", PLANNED: "info", IN_SERVICE: "info", COMPLETED: "ok", CANCELLED: "muted" };
export const KIND_LABEL = { REPLACE: "Replace a part", ADD: "Add a part", REMOVE: "Remove a part", REPAIR: "Repair", INSPECT: "Inspect" };
export const KINDS = Object.keys(KIND_LABEL);

export function listQuery({ status = "", q = "", mine = false } = {}) {
  const p = new URLSearchParams();
  if (status) p.set("status", status);
  if (q.trim()) p.set("q", q.trim());
  if (mine) p.set("assigned", "me");
  const text = p.toString();
  return text ? `?${text}` : "";
}

/** What can be done to a request in this state. */
export function allowed(status) {
  return {
    plan: status === "OPEN" || status === "PLANNED",
    start: status === "OPEN" || status === "PLANNED",
    record: status === "IN_SERVICE",
    complete: status === "IN_SERVICE",
    cancel: status === "OPEN" || status === "PLANNED" || status === "IN_SERVICE",
  };
}

/** What a request is for, in a few words: the machine, or the unit's item and serial number. */
export function subjectText(r) {
  if (r?.machine) return `${r.machine.code} ${r.machine.name}`;
  if (r?.serial) return `${r.serial.item_number} serial ${r.serial.serial_number}`;
  return "";
}

export function buildRequestBody(form) {
  const errors = [];
  const forMachine = form.for === "machine";
  const item = String(form.item || "").trim();
  const serial = String(form.serial_number || "").trim();
  const machine = String(form.machine || "").trim();
  if (forMachine && !machine) errors.push("Choose the machine.");
  if (!forMachine && (!item || !serial)) errors.push("Give the unit: its item and serial number.");
  if (!String(form.title || "").trim()) errors.push("Give the request a title.");
  if (errors.length) return { errors };
  return {
    body: {
      ...(forMachine ? { machine } : { item, serial_number: serial }),
      title: form.title.trim(),
      description: String(form.description || "").trim(),
      customer_ref: String(form.customer_ref || "").trim(),
      priority: Number(form.priority) || 3,
    },
  };
}

/** A part typed as `LOT-or-SERIAL`: the form has a kind (lot or serial), an item and a number for each of the part taken off and the part put in. */
function part(form, prefix) {
  const number = String(form[`${prefix}_number`] || "").trim();
  if (!number) return null;
  const item = String(form[`${prefix}_item`] || form.item || "").trim();
  return form[`${prefix}_type`] === "serial" ? { item, serial: number } : { item, lot: number };
}

export function buildActionBody(form) {
  const errors = [];
  const kind = form.kind;
  const removed = part(form, "removed");
  const installed = part(form, "installed");
  const needsRemoved = kind === "REPLACE" || kind === "REMOVE";
  const needsInstalled = kind === "REPLACE" || kind === "ADD";
  if (needsRemoved && !removed) errors.push("Say which part was taken off (its item and lot or serial number).");
  if (needsInstalled && !installed) errors.push("Say which part was put in (its item and lot or serial number).");
  for (const [label, p] of [["taken off", removed], ["put in", installed]]) if (p && !p.item) errors.push(`Give the item of the part ${label}.`);
  const note = String(form.note || "").trim();
  if (!needsRemoved && !needsInstalled && note.length < 3) errors.push("Say what you found or did.");
  const quantity = form.quantity === "" || form.quantity === undefined ? 1 : Number(form.quantity);
  if (!(quantity > 0)) errors.push("Quantity must be above 0.");
  const minutes = form.minutes === "" || form.minutes === undefined ? 0 : Number(form.minutes);
  if (!(minutes >= 0)) errors.push("Minutes cannot be negative.");
  if (errors.length) return { errors: [...new Set(errors)] };
  const body = { kind, quantity, minutes, note, find_ref: String(form.find_ref || "").trim() };
  if (removed) {
    body.removed_item = removed.item;
    if (removed.lot) body.removed_lot = removed.lot;
    else body.removed_serial = removed.serial;
  }
  if (installed) {
    body.installed_item = installed.item;
    if (installed.lot) body.installed_lot = installed.lot;
    else body.installed_serial = installed.serial;
  }
  return { body };
}

export function buildPlanBody(form) {
  if (!form.planned_start) return { errors: ["Choose when the work is planned."] };
  const at = new Date(form.planned_start);
  if (Number.isNaN(at.getTime())) return { errors: ["That date is not valid."] };
  return { body: { planned_start: at.toISOString(), plan_note: String(form.plan_note || "").trim() } };
}

/** One line for a part: `ITEM lot L (x2)` or `ITEM serial S`. */
export function partText(p, quantity) {
  if (!p) return "";
  const id = p.lot_number ? `lot ${p.lot_number}` : p.serial_number ? `serial ${p.serial_number}` : "";
  return `${p.item_number || ""} ${id}${p.lot_number && quantity && quantity !== 1 ? ` (x${quantity})` : ""}`.trim();
}

export function reportRows(report) {
  if (!report) return [];
  return [
    ["Requests", report.requests],
    ["Completed", report.by_status?.COMPLETED ?? 0],
    ["In service now", report.by_status?.IN_SERVICE ?? 0],
    ["Average wait before work starts", report.average_wait_minutes == null ? "–" : `${report.average_wait_minutes} min`],
    ["Average time in service", report.average_service_minutes == null ? "–" : `${report.average_service_minutes} min`],
    ["Work recorded", `${report.work_minutes} min in ${report.actions} actions`],
    ...(report.machines?.length ? [["Machines maintained", report.machines.map((m) => `${m.code} (${m.requests})`).join(", ")]] : []),
  ];
}
