// A calendar date written YYYY-MM-DD that exists (2027-02-31 does not; Date.parse alone would roll it over).
export function validDate(text) {
  const s = String(text ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
}
