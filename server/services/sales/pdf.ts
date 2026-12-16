// The printable quote (D3): a small PDF writer (A4, the standard Helvetica fonts, no outside library) and the layout of a quote from the customer's template
// (title, introduction, terms, footer, whether the promised date is shown), which is a setting the customer edits.
import type { QuoteTemplate } from "./settings.ts";

const W = 595;
const H = 842;
const M = 50;
const esc = (s: string) => s.replace(/[^\x20-\x7E -ÿ]/g, "?").replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
// Helvetica is about half an em wide on average; capitals and wide letters a little more. Good enough to wrap text inside a column.
const width = (s: string, size: number, bold = false) => [...s].reduce((t, c) => t + size * (/[A-Z0-9MW@%]/.test(c) ? 0.68 : /[ilj.,:;'|!tfr ]/.test(c) ? 0.3 : 0.54) * (bold ? 1.06 : 1), 0);

export function wrap(text: string, max: number, size: number, bold = false): string[] {
  const out: string[] = [];
  for (const para of String(text).split("\n")) {
    let line = "";
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (line && width(next, size, bold) > max) { out.push(line); line = word; } else line = next;
    }
    out.push(line);
  }
  return out;
}

class Pdf {
  pages: string[][] = [[]];
  y = H - M;
  private add(op: string) { this.pages[this.pages.length - 1].push(op); }
  newPage() { this.pages.push([]); this.y = H - M; }
  ensure(h: number) { if (this.y - h < M + 30) this.newPage(); }
  text(x: number, s: string, size = 10, bold = false, align: "l" | "r" = "l") {
    const w = width(s, size, bold);
    this.add(`BT /${bold ? "F2" : "F1"} ${size} Tf ${(align === "r" ? x - w : x).toFixed(2)} ${this.y.toFixed(2)} Td (${esc(s)}) Tj ET`);
  }
  rule(gray = 0.7) { this.add(`${gray} G 0.5 w ${M} ${this.y.toFixed(2)} m ${W - M} ${this.y.toFixed(2)} l S`); }
  gap(h: number) { this.y -= h; }
  build(): Buffer {
    const objs: string[] = [];
    const n = this.pages.length;
    objs.push("<< /Type /Catalog /Pages 2 0 R >>");
    objs.push(`<< /Type /Pages /Kids [${this.pages.map((_, i) => `${5 + i * 2} 0 R`).join(" ")}] /Count ${n} >>`);
    objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
    objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
    this.pages.forEach((ops, i) => {
      const body = ops.join("\n");
      objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${6 + i * 2} 0 R >>`);
      objs.push(`<< /Length ${Buffer.byteLength(body, "latin1")} >>\nstream\n${body}\nendstream`);
    });
    let out = "%PDF-1.4\n";
    const offsets: number[] = [];
    objs.forEach((o, i) => { offsets.push(Buffer.byteLength(out, "latin1")); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
    const xref = Buffer.byteLength(out, "latin1");
    out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(out, "latin1");
  }
}

const fmt = (n: number) => (Math.round(n * 100) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export interface PrintQuote { number: string; customer: string; currency: string; valid_until: string | null; created_at?: string | null; notes: string; total_price: number; lines: Array<{ line_no: number; model_name: string; model: string; options: Record<string, string>; selection?: Array<{ group_name: string; name: string }>; quantity: number; unit_price: number; line_total: number; promise_date: string | null }> }

/** The quote as a PDF. `optionNames` maps group/option codes to their names for the description of each line. */
export function renderQuotePdf(quote: PrintQuote, template: QuoteTemplate, brandName: string, optionNames: Map<string, string> = new Map()): Buffer {
  const p = new Pdf();
  p.text(M, brandName || "", 18, true); p.gap(24);
  p.text(M, template.title, 13, true);
  p.text(W - M, `No. ${quote.number}`, 11, true, "r"); p.gap(16);
  p.text(M, `Customer: ${quote.customer}`, 10);
  p.text(W - M, `Date: ${(quote.created_at ?? new Date().toISOString()).slice(0, 10)}`, 10, false, "r"); p.gap(13);
  if (quote.valid_until) { p.text(W - M, `Valid until: ${quote.valid_until}`, 10, false, "r"); p.gap(13); }
  p.gap(6); p.rule(); p.gap(14);
  for (const l of wrap(template.intro, W - 2 * M, 10)) { p.ensure(14); p.text(M, l, 10); p.gap(13); }
  p.gap(8);

  const cols = { n: M, desc: M + 22, qty: 370, price: 440, total: W - M, due: 0 };
  const showDue = template.show_promise;
  const descWidth = (showDue ? 255 : 300) - 22;
  const header = () => {
    p.ensure(40);
    p.text(cols.n, "#", 9, true); p.text(cols.desc, "Description", 9, true); p.text(cols.qty + 20, "Qty", 9, true, "r");
    p.text(cols.price + 20, `Unit price`, 9, true, "r"); p.text(cols.total, `Total (${quote.currency})`, 9, true, "r"); p.gap(6); p.rule(0.4); p.gap(13);
  };
  header();
  for (const l of quote.lines) {
    const options = l.selection?.length ? l.selection.map((x) => x.name).join(", ") : Object.entries(l.options).map(([g, o]) => optionNames.get(`${g}/${o}`) ?? `${g}: ${o}`).join(", ");
    const desc = wrap(`${l.model_name}${options ? ` - ${options}` : ""}`, descWidth, 10);
    const due = showDue && l.promise_date ? `Delivery ${l.promise_date}` : "";
    p.ensure(14 * (desc.length + (due ? 1 : 0)) + 8);
    p.text(cols.n, String(l.line_no), 10);
    p.text(cols.qty + 20, String(l.quantity), 10, false, "r");
    p.text(cols.price + 20, fmt(l.unit_price), 10, false, "r");
    p.text(cols.total, fmt(l.line_total), 10, false, "r");
    for (const d of desc) { p.text(cols.desc, d, 10); p.gap(13); }
    if (due) { p.text(cols.desc, due, 9); p.gap(13); }
    p.gap(4);
  }
  p.rule(0.4); p.gap(15);
  p.ensure(30);
  p.text(cols.price + 20, "Total", 11, true, "r"); p.text(cols.total, `${quote.currency} ${fmt(quote.total_price)}`, 11, true, "r"); p.gap(26);
  if (quote.notes) { for (const l of wrap(quote.notes, W - 2 * M, 10)) { p.ensure(14); p.text(M, l, 10); p.gap(13); } p.gap(8); }
  if (template.terms.length) { p.ensure(30); p.text(M, "Terms", 10, true); p.gap(14); for (const t of template.terms) for (const [i, l] of wrap(t, W - 2 * M - 12, 9).entries()) { p.ensure(13); p.text(M + (i ? 12 : 0), i ? l : `- ${l}`, 9); p.gap(12); } }
  if (template.footer) { p.gap(10); for (const l of wrap(template.footer, W - 2 * M, 9)) { p.ensure(13); p.text(M, l, 9); p.gap(12); } }
  return p.build();
}
