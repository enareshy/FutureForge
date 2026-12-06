// Ranking the bids of a sourcing event across currencies. Every bid is converted into the customer's default currency with the
// exchange rate entered for the day asked (today by default), and the answer says which rate, from which date, was used. A bid whose
// currency has no rate is listed as "no rate" and is never ranked: nobody is told they are the cheapest on a guess.
import { queryAllAsync } from "../../db-async.js";
import { getSettings } from "./master.js";
import { rateFor } from "./rates.js";
import { roundMajor } from "./currency.js";

const today = () => new Date().toISOString().slice(0, 10);

export async function rankBids(db, tenantId, eventId, { rateDate = today() } = {}) {
  const tenant = Number(tenantId);
  const base = (await getSettings(db, tenant)).default_currency;
  const bids = await queryAllAsync(db, "SELECT b.id, b.currency, b.total, b.lead_time_days, b.technically_acceptable, v.code FROM mes_sourcing_bids b JOIN mes_vendors v ON v.id = b.vendor_id WHERE b.event_id = ? ORDER BY b.id", [Number(eventId)]);
  const rows = [];
  for (const b of bids) {
    const found = await rateFor(db, tenant, b.currency, base, rateDate);
    rows.push({
      vendor: b.code, bid_id: Number(b.id), currency: b.currency, total: roundMajor(b.total, b.currency), lead_time_days: b.lead_time_days == null ? null : Number(b.lead_time_days),
      technically_acceptable: b.technically_acceptable, rate: found ? found.rate : null, rate_effective_on: found ? found.effective_on : null, converted_total: found ? roundMajor(Number(b.total) * found.rate, base) : null,
    });
  }
  const ranked = rows.filter((r) => r.converted_total != null).sort((a, b) => a.converted_total - b.converted_total);
  const reviewed = ranked.filter((r) => r.technically_acceptable === true);
  const pool = reviewed.length ? reviewed : ranked.filter((r) => r.technically_acceptable !== false);
  const cheapest = pool[0]?.converted_total ?? null;
  const order = new Map(ranked.map((r, i) => [r.bid_id, i + 1]));
  return {
    default_currency: base, rate_date: rateDate, source: "Exchange rates entered under Procurement settings",
    lowest_vendor: pool[0]?.vendor ?? null,
    missing_rates: [...new Set(rows.filter((r) => r.converted_total == null).map((r) => `${r.currency}/${base}`))],
    items: rows.map((r) => ({ ...r, rank: order.get(r.bid_id) ?? null, over_lowest_percent: r.converted_total != null && cheapest ? Math.round(((r.converted_total - cheapest) / cheapest) * 1000) / 10 : null })),
  };
}
