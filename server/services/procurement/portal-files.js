// Files vendors send through the portal (docs/PROCUREMENT_PENDING_ROUND.md): bid attachments, certificates, shipping documents, invoice copies.
// They are kept in the database (one bounded size, a short list of document types, content checked against the type, scanned by the platform's scan provider),
// never executed or served inline: a download is always an attachment with a fixed type. Other records refer to a file as "portal-file:<id>". A vendor
// sees only its own files; the buyer sees every vendor's through the Supplier portal screen.
import { createHash } from "node:crypto";
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { writeAuditAsync } from "../audit.js";
import { resolveScanProvider } from "../file-storage/scanning.js";
import { invalidProcurement, procurementNotFound } from "../mes-core/errors.js";
import { vendorRow } from "../mes-core/procurement.js";

const bad = (message) => invalidProcurement(message);
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_FILES_PER_VENDOR = 1000;
const PURPOSES = ["BID", "DOCUMENT", "SHIPPING", "INVOICE", "OTHER"];
const TYPES = {
  pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", txt: "text/plain", csv: "text/csv",
  doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  dxf: "application/dxf", dwg: "application/acad", step: "model/step", stp: "model/step",
};
const SIGNATURES = { pdf: [0x25, 0x50, 0x44, 0x46], png: [0x89, 0x50, 0x4e, 0x47], jpg: [0xff, 0xd8, 0xff], jpeg: [0xff, 0xd8, 0xff], docx: [0x50, 0x4b], xlsx: [0x50, 0x4b] };

const fileOut = (r) => ({ id: Number(r.id), reference: `portal-file:${r.id}`, name: r.name, size_bytes: Number(r.size_bytes), sha256: r.sha256, purpose: r.purpose, record_ref: r.record_ref, uploaded_by: r.uploader || "", created_at: r.created_at });
const SELECT = "SELECT f.id, f.name, f.size_bytes, f.sha256, f.purpose, f.record_ref, f.created_at, u.display_name AS uploader FROM proc_portal_files f LEFT JOIN proc_vendor_users u ON u.id = f.vendor_user_id";

export async function uploadFile(db, ctx, { name, purpose = "OTHER", ref = "", buffer }, ip = null) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw bad("The file is empty: send the file's bytes as the request body");
  if (buffer.length > MAX_FILE_BYTES) throw new HttpError(413, `The file is larger than ${MAX_FILE_BYTES / 1048576} MB`);
  const clean = String(name ?? "").replace(/[\\/\u0000-\u001f]/g, "_").trim().slice(0, 200);
  if (!clean) throw bad("name is required (the file's name, with its extension)");
  const ext = clean.includes(".") ? clean.split(".").pop().toLowerCase() : "";
  if (!TYPES[ext]) throw bad(`A .${ext || "?"} file cannot be sent here; allowed: ${Object.keys(TYPES).join(", ")}`);
  const sig = SIGNATURES[ext];
  if (sig && !sig.every((b, i) => buffer[i] === b)) throw bad(`The content does not look like a ${ext} file`);
  const why = String(purpose).toUpperCase();
  if (!PURPOSES.includes(why)) throw bad(`purpose must be one of ${PURPOSES.join(", ")}`);
  if (Number((await queryOneAsync(db, "SELECT COUNT(*) AS c FROM proc_portal_files WHERE vendor_id = ?", [ctx.vendorId])).c) >= MAX_FILES_PER_VENDOR) throw bad(`At most ${MAX_FILES_PER_VENDOR} files per vendor`);
  const scan = await resolveScanProvider(process.env.FILE_SCAN_PROVIDER || "heuristic").scan({ buffer, size: buffer.length, mimeType: TYPES[ext], extension: ext });
  if (scan.status !== "clean" && scan.status !== "skipped") throw bad(`The file was refused by the virus scan (${scan.signature || scan.detail || scan.status})`);
  const sha = createHash("sha256").update(buffer).digest("hex");
  const made = await runAsync(db, "INSERT INTO proc_portal_files (tenant_id, vendor_id, vendor_user_id, name, mime, size_bytes, sha256, purpose, record_ref, scan_status, content) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [ctx.tenantId, ctx.vendorId, ctx.user.id, clean, TYPES[ext], buffer.length, sha, why, String(ref).slice(0, 100), scan.status, buffer]);
  await writeAuditAsync(db, { actor: { id: null, username: `vendor:${ctx.vendorCode}/${ctx.user.display_name}` }, action: "procurement.portal.file.upload", resourceType: "mes_vendor", resourceId: ctx.vendorId, ip, details: { name: clean, size: buffer.length, purpose: why } });
  return fileOut(await queryOneAsync(db, `${SELECT} WHERE f.id = ?`, [Number(made.lastInsertId)]));
}

export async function listFiles(db, ctx) {
  return { items: (await queryAllAsync(db, `${SELECT} WHERE f.tenant_id = ? AND f.vendor_id = ? ORDER BY f.id DESC LIMIT 500`, [ctx.tenantId, ctx.vendorId])).map(fileOut) };
}

/** A file reference ("portal-file:<id>" or a bare id) of this vendor, or null; throws if it is not this vendor's. */
export async function ownedReference(db, ctx, ref) {
  const id = Number(String(ref ?? "").replace(/^portal-file:/, ""));
  if (!Number.isInteger(id) || id <= 0) throw bad(`${ref} is not a file reference`);
  const row = await queryOneAsync(db, "SELECT id FROM proc_portal_files WHERE id = ? AND tenant_id = ? AND vendor_id = ?", [id, ctx.tenantId, ctx.vendorId]);
  if (!row) throw procurementNotFound("File", ref);
  return `portal-file:${id}`;
}

async function download(db, where, params) {
  const row = await queryOneAsync(db, `SELECT name, mime, content, sha256 FROM proc_portal_files WHERE ${where}`, params);
  if (!row) throw procurementNotFound("File", params[0]);
  return { name: row.name, content: Buffer.from(row.content), sha256: row.sha256 };
}
export const downloadOwn = (db, ctx, id) => download(db, "id = ? AND tenant_id = ? AND vendor_id = ?", [Number(id), ctx.tenantId, ctx.vendorId]);
export const downloadForBuyer = (db, tenantId, id) => download(db, "id = ? AND tenant_id = ?", [Number(id), Number(tenantId)]);

export async function listVendorFiles(db, tenantId, vendorRef) {
  const vendor = await vendorRow(db, tenantId, vendorRef);
  return { items: (await queryAllAsync(db, `${SELECT} WHERE f.tenant_id = ? AND f.vendor_id = ? ORDER BY f.id DESC LIMIT 500`, [Number(tenantId), vendor.id])).map(fileOut) };
}

/** Sends the bytes as a download only: a fixed type, never shown in the page. */
export function sendDownload(res, file) {
  res.setHeader("Content-Type", "application/octet-stream");
  res.setHeader("Content-Disposition", `attachment; filename="${file.name.replace(/[^\w.\- ]/g, "_")}"`);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-File-Sha256", file.sha256);
  res.send(file.content);
}
