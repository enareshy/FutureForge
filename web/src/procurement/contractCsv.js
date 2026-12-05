// A contract's lines as typed or pasted: one per row, "item, unit price, minimum, maximum, breaks", where breaks are "from:price" pairs
// separated by semicolons (100:9;500:8). Blank cells are left out. Returns { rows, problems } so the screen can show every problem at once.
export function parseContractLines(text) {
  const rows = [];
  const problems = [];
  String(text || "").split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || /^item\b/i.test(line)) return;
    const cells = line.split(",").map((c) => c.trim());
    const [item, price, min, max, breaks] = cells;
    const at = `Row ${i + 1}`;
    if (!item) return problems.push(`${at}: the item is missing`);
    if (price === undefined || price === "" || !Number.isFinite(Number(price))) return problems.push(`${at}: ${item} needs a unit price`);
    const row = { item, unit_price: Number(price) };
    if (min) row.min_quantity = Number(min);
    if (max) row.max_quantity = Number(max);
    if (breaks) {
      row.breaks = [];
      for (const pair of breaks.split(";")) {
        const [from, p] = pair.split(":").map((x) => x.trim());
        if (!Number.isFinite(Number(from)) || !Number.isFinite(Number(p)) || from === "" || p === "") return problems.push(`${at}: the break "${pair}" must look like 100:9`);
        row.breaks.push({ from_quantity: Number(from), unit_price: Number(p) });
      }
    }
    rows.push(row);
  });
  return { rows, problems };
}
