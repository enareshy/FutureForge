// Dispatch forms (D7): the layout of a customer's own delivery form, from the registry. A form is a definition of kind `form` (target `dispatch`) in the
// tenant's namespace: sections of fields, each field either taken from the dispatch list (its number, ship-to, the serials on it ...) or typed in (pallet
// labels, net weight, certificate number ...). The typed values live on the dispatch list by field key, so one record serves every customer's form:
// Customer A and Customer B show different fields of the same list, and switching a list's customer changes the form without a line of code.
// A required field that is empty is reported as missing so the screen can warn; it never blocks shipping (warnings, not blocks).
import { listOwnDefinitions } from "../registry/index.ts";
import { getList } from "./dispatch-lists.js";

type Db = any;
type Field = { key: string; label: string; source?: string; type?: string; required?: boolean };
type Section = { title: string; fields: Field[] };
export interface FormDefinition { key: string; name: string; title: string; customers: string[]; default: boolean; sections: Section[] }

const norm = (s: unknown) => String(s ?? "").trim().toLowerCase();

/** What a customer without a form of its own gets: the list as it is, nothing typed in. */
const GENERIC: FormDefinition = {
  key: "generic", name: "Delivery note", title: "Delivery note", customers: [], default: true,
  sections: [
    { title: "Delivery", fields: [{ key: "list_number", label: "Dispatch list", source: "list.number" }, { key: "customer", label: "Customer", source: "list.customer" }, { key: "customer_ref", label: "Customer reference", source: "list.customer_ref" }, { key: "ship_to", label: "Ship to", source: "list.ship_to" }, { key: "carrier", label: "Carrier", source: "list.carrier" }] },
    { title: "Goods", fields: [{ key: "serials", label: "Serial numbers", source: "lines.serials" }, { key: "lots", label: "Lots", source: "lines.lots" }] },
  ],
};

const toForm = (d: any): FormDefinition => ({
  key: d.key, name: d.name, title: String(d.body?.title || d.name), customers: Array.isArray(d.body?.customers) ? d.body.customers.map(String) : [], default: d.body?.default === true,
  sections: (Array.isArray(d.body?.sections) ? d.body.sections : []).map((s: any) => ({ title: String(s.title), fields: (Array.isArray(s.fields) ? s.fields : []).map((f: any) => ({ key: String(f.key), label: String(f.label), source: f.source, type: f.type, required: f.required === true })) })),
});

/** The dispatch forms this customer has published. */
export async function dispatchForms(db: Db, tenantId: number): Promise<FormDefinition[]> {
  const defs = await listOwnDefinitions(db, Number(tenantId), "live");
  return defs.filter((d) => d.kind === "form" && d.body?.target === "dispatch").map(toForm);
}

/** The form for a customer name: the one that names it, else the one marked default, else the plain delivery note. */
export function pickForm(forms: FormDefinition[], customer: string): FormDefinition {
  const want = norm(customer);
  return forms.find((f) => f.customers.some((c) => norm(c) === want)) ?? forms.find((f) => f.default) ?? GENERIC;
}

const asList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === "string" ? v.split(/\r?\n/).map((x) => x.trim()).filter(Boolean) : v == null ? [] : [String(v)]);

function sourceValue(list: any, source: string): unknown {
  const lines: any[] = list.lines ?? [];
  switch (source) {
    case "lines.serials": return lines.filter((l) => l.kind === "SERIAL").map((l) => `${l.item_number} ${l.serial_number}`);
    case "lines.lots": return lines.filter((l) => l.kind === "LOT").map((l) => `${l.item_number} ${l.lot_number} × ${l.quantity}`);
    case "lines.count": return lines.length;
    case "lines.quantity": return lines.reduce((n, l) => n + Number(l.quantity || 0), 0);
    default: return list[source.slice(5)] ?? null;
  }
}

/**
 * The form of one dispatch list, with every field's value. `customer` previews another customer's form on the same record without saving anything.
 * `missing` names the required fields still empty.
 */
export async function renderDispatchForm(db: Db, tenantId: number, ref: unknown, opts: { customer?: string } = {}) {
  const list = await getList(db, tenantId, ref);
  const forms = await dispatchForms(db, tenantId);
  const customer = opts.customer?.trim() ? opts.customer.trim() : list.customer;
  const form = pickForm(forms, customer);
  const typed: Record<string, unknown> = list.form_values ?? {};
  const missing: string[] = [];
  const sections = form.sections.map((s) => ({
    title: s.title,
    fields: s.fields.map((f) => {
      const source = f.source && f.source !== "value" ? f.source : "value";
      const type = f.type ?? (source.startsWith("lines.") && source !== "lines.count" && source !== "lines.quantity" ? "list" : "text");
      const raw = source === "value" ? typed[f.key] : sourceValue(list, source);
      const value = type === "list" ? asList(raw) : raw ?? null;
      const empty = value === null || value === "" || (Array.isArray(value) && !value.length);
      if (f.required && empty) missing.push(f.label);
      return { key: f.key, label: f.label, type, source, required: f.required === true, editable: source === "value", value };
    }),
  }));
  return {
    list: { id: list.id, number: list.number, customer: list.customer, status: list.status },
    previewing: customer !== list.customer ? customer : null,
    form: { key: form.key, name: form.name, title: form.title, customers: form.customers, generic: form === GENERIC },
    sections,
    missing,
    available: forms.map((f) => ({ key: f.key, name: f.name, customers: f.customers })),
  };
}
