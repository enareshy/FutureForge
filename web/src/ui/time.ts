// Times from the server are UTC (2026-12-29 08:09:00, or with a T or a Z). People read them in their own time zone, as YYYY-MM-DD HH:MM; a plain date stays as it is.
export function localStamp(value: unknown): string {
  if (value === null || value === undefined || value === "") return "";
  const text = String(value).trim();
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}(:?\d{2})?)?$/.exec(text);
  if (!m) return text.replace("T", " ").slice(0, 16);
  const zone = m[5] ? (m[5] === "Z" ? "Z" : m[5].length === 3 ? `${m[5]}:00` : m[5].includes(":") ? m[5] : `${m[5].slice(0, 3)}:${m[5].slice(3)}`) : "Z";
  const t = new Date(`${m[1]}T${m[2]}${m[3] ?? ":00"}${zone}`);
  if (Number.isNaN(t.getTime())) return text.replace("T", " ").slice(0, 16);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`;
}
