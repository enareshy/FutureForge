// Exchange rates: entered or imported by a finance user, never fetched from a live service. A rate says how many units of the "to"
// currency one unit of the "from" currency buys, from its effective date until a newer rate for the pair replaces it.
// Amounts everywhere in procurement are integer minor units (paise, cents) of their own currency.
import { scaleMinor } from "./currency.js";
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { invalidProcurement } from "../mes-core/errors.js";
import * as v from "../mes-core/validation.js";

const bad = (message, details) => invalidProcurement(message, details);
const CURRENCY = /^[A-Z]{3}$/;
const today = () => new Date().toISOString().slice(0, 10);

const publicRate = (r) => ({ id: Number(r.id), from_currency: r.from_currency, to_currency: r.to_currency, rate: Number(r.rate), effective_on: r.effective_on, source: r.source || "", created_at: r.created_at });

function cleanRate(body) {
  const from = v.text(body.from_currency, { max: 3, label: "from_currency", required: true, fail: bad }).toUpperCase();
  const to = v.text(body.to_currency, { max: 3, label: "to_currency", required: true, fail: bad }).toUpperCase();
  if (!CURRENCY.test(from) || !CURRENCY.test(to)) throw bad("Currencies are three-letter codes such as INR or USD");
  if (from === to) throw bad("A rate needs two different currencies");
  const rate = Number(body.rate);
  if (!Number.isFinite(rate) || rate <= 0) throw bad("rate must be a number above zero");
  const on = v.dateText(body.effective_on || today(), { label: "effective_on", fail: bad });
  return { from, to, rate, on, source: v.text(body.source, { max: 200, label: "source", fail: bad }) };
}

export async function listRates(db, tenantId, { from, to } = {}) {
  const clauses = ["tenant_id = ?"];
  const params = [Number(tenantId)];
  if (from) { clauses.push("from_currency = ?"); params.push(String(from).toUpperCase()); }
  if (to) { clauses.push("to_currency = ?"); params.push(String(to).toUpperCase()); }
  const rows = await queryAllAsync(db, `SELECT * FROM proc_exchange_rates WHERE ${clauses.join(" AND ")} ORDER BY from_currency, to_currency, effective_on DESC LIMIT 1000`, params);
  return { items: rows.map(publicRate) };
}

/** Enter a rate; entering one for the same pair and day replaces it. */
export async function saveRate(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const r = cleanRate(body);
  await runAsync(
    db,
    `INSERT INTO proc_exchange_rates (tenant_id, from_currency, to_currency, rate, effective_on, source, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (tenant_id, from_currency, to_currency, effective_on) DO UPDATE SET rate = EXCLUDED.rate, source = EXCLUDED.source, created_by = EXCLUDED.created_by, created_at = EXCLUDED.created_at`,
    [tenant, r.from, r.to, r.rate, r.on, r.source, actor?.id ?? null, nowIso()]
  );
  await writeAuditAsync(db, { actor, action: "procurement.rate.save", resourceType: "proc_exchange_rate", resourceId: `${r.from}/${r.to}`, ip, details: { rate: r.rate, effective_on: r.on } });
  return publicRate(await queryOneAsync(db, "SELECT * FROM proc_exchange_rates WHERE tenant_id = ? AND from_currency = ? AND to_currency = ? AND effective_on = ?", [tenant, r.from, r.to, r.on]));
}

/** Import many rates at once: all are checked first, and none is saved when one is wrong. */
export async function importRates(db, tenantId, body = {}, actor = null, ip = null) {
  const rows = Array.isArray(body.rates) ? body.rates : [];
  if (!rows.length) throw bad("rates must be a list of { from_currency, to_currency, rate, effective_on }");
  if (rows.length > 1000) throw bad("Import at most 1000 rates at a time");
  rows.forEach((row, i) => {
    try { cleanRate(row); } catch (error) { throw bad(`Rate ${i + 1}: ${error.message}`, { row: i + 1 }); }
  });
  for (const row of rows) await saveRate(db, tenantId, { ...row, source: row.source || body.source || "import" }, actor, ip);
  return { imported: rows.length };
}

/** The rate converting `from` into `to` on a day: the newest on or before it, or the inverse of the opposite pair. Null when none exists. */
export async function rateFor(db, tenantId, from, to, on = today()) {
  if (from === to) return { rate: 1, effective_on: on, inverse: false };
  const direct = await queryOneAsync(db, "SELECT rate, effective_on FROM proc_exchange_rates WHERE tenant_id = ? AND from_currency = ? AND to_currency = ? AND effective_on <= ? ORDER BY effective_on DESC LIMIT 1", [Number(tenantId), from, to, on]);
  if (direct) return { rate: Number(direct.rate), effective_on: direct.effective_on, inverse: false };
  const back = await queryOneAsync(db, "SELECT rate, effective_on FROM proc_exchange_rates WHERE tenant_id = ? AND from_currency = ? AND to_currency = ? AND effective_on <= ? ORDER BY effective_on DESC LIMIT 1", [Number(tenantId), to, from, on]);
  if (back) return { rate: 1 / Number(back.rate), effective_on: back.effective_on, inverse: true };
  return null;
}

// Minor units of one currency at a rate into minor units of another; the currencies are needed when their decimals differ (yen to rupees).
export const convertMinor = (amountMinor, rate, from = null, to = null) => (from && to ? scaleMinor(amountMinor, rate, from, to) : Math.round(Number(amountMinor) * Number(rate)));
