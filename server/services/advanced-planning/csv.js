// A forgiving CSV reader for demand files: byte-order mark, comma, semicolon or tab, quoted fields with commas, doubled quotes and line breaks, CRLF, blank rows.
import { HttpError } from "../../validation.js";

const MAX_ROWS = 20000;

function detectDelimiter(text) {
  const counts = { ",": 0, ";": 0, "\t": 0 };
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '"') quoted = !quoted;
    else if (!quoted && (c === "\n" || c === "\r")) break;
    else if (!quoted && c in counts) counts[c] += 1;
  }
  return [",", ";", "\t"].reduce((best, d) => (counts[d] > counts[best] ? d : best), ",");
}

/** @returns {{ rows: string[][], delimiter: string }} the rows (the first is the header) with blank rows left out. */
export function parseCsv(input) {
  const text = String(input ?? "").replace(/^﻿/, "");
  const delimiter = detectDelimiter(text);
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  let line = 1;
  let quoteLine = 1;
  const endField = () => { row.push(field); field = ""; };
  const endRow = () => { endField(); if (row.some((f) => f.trim() !== "")) rows.push(row); row = []; };
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i += 1; } else quoted = false; }
      else { if (c === "\n") line += 1; field += c; }
    } else if (c === '"' && field === "") { quoted = true; quoteLine = line; }
    else if (c === delimiter) endField();
    else if (c === "\r") { /* part of CRLF: the \n ends the row */ if (text[i + 1] !== "\n") { endRow(); line += 1; } }
    else if (c === "\n") { endRow(); line += 1; }
    else field += c;
    if (rows.length > MAX_ROWS + 1) throw new HttpError(422, `A file may have at most 20,000 rows (plus the header)`);
  }
  if (quoted) throw new HttpError(422, `A quoted field starting on line ${quoteLine} is never closed`);
  if (field !== "" || row.length) endRow();
  if (rows.length > MAX_ROWS + 1) throw new HttpError(422, `A file may have at most 20,000 rows (plus the header)`);
  return { rows, delimiter };
}
