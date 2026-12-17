// Engineering data from another system (D11): Teamcenter or 3DEXPERIENCE parts arrive through the Standards & Exchange importer (the existing import path), into the
// PDM items. Each part is stamped with the system it came from (and "sample" when the file is sample data), so the engineering view can say where it came from.
// A live connector is a later step; today a customer exports from their system and imports the file here. Importing the same file again updates, it does not duplicate.
import { queryAllAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { Processor, Seed } from "../exchange/index.js";

type Db = any;
const json = (v: unknown, fallback: any = {}) => { if (v === null || v === undefined) return fallback; if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return fallback; } };

export interface ExportRecord { external_id?: string; item_number?: string; name?: string; description?: string; item_type?: string; revision?: string; status?: string; attributes?: Record<string, any> }

export async function importEngineeringExport(
  db: Db, tenant: number, body: { source_system?: string; sample?: boolean; records?: ExportRecord[]; dry_run?: boolean } = {}, actor: any = null, ip: string | null = null
) {
  const system = String(body.source_system ?? "").trim();
  if (!system) throw new HttpError(422, "Say which system the file comes from (for example Teamcenter or 3DEXPERIENCE)");
  const records = Array.isArray(body.records) ? body.records : [];
  if (!records.length) throw new HttpError(422, "The file has no parts to import");
  if (records.length > 5000) throw new HttpError(422, "A file may hold at most 5000 parts; split it");
  const numbers = records.map((r) => String(r.item_number ?? r.external_id ?? "").trim());
  if (numbers.some((n) => !n)) throw new HttpError(422, "Every part needs an item number");

  // a part that already exists keeps the attributes it has: the file adds to them
  const existing = new Map<string, any>();
  for (let i = 0; i < numbers.length; i += 200) {
    const chunk = numbers.slice(i, i + 200);
    for (const r of await queryAllAsync(db, `SELECT item_number, attributes_json FROM pdm_items WHERE tenant_id = ? AND item_number IN (${chunk.map(() => "?").join(",")})`, [tenant, ...chunk])) existing.set(String(r.item_number), json(r.attributes_json, {}));
  }
  const payload = {
    records: records.map((r, i) => ({
      external_id: numbers[i],
      name: r.name ?? numbers[i],
      description: r.description ?? "",
      attributes: {
        ...(existing.get(numbers[i]) ?? {}),
        ...(r.attributes ?? {}),
        item_number: numbers[i],
        item_type: r.item_type ?? existing.get(numbers[i])?.item_type ?? "PART",
        source_system: system,
        source_revision: r.revision ?? "",
        source_status: r.status ?? "",
        sample_data: body.sample === true,
      },
    })),
  };
  await Seed.ensureDefaultExchangeArtifactsAsync(db, tenant);
  const result = await Processor.executeAsync(
    db, tenant,
    { direction: "IMPORT", operation: body.dry_run ? "DRY_RUN" : "EXECUTE", definition_code: "JSON_PART_IMPORT", integration: "pdm", payload: JSON.stringify(payload), options: { duplicate_strategy: "UPDATE" } },
    actor, { ip }
  );
  return { status: result.status, transaction_ref: result.transaction_ref, counts: result.counts, source_system: system, sample: body.sample === true, dry_run: body.dry_run === true, message: `${result.counts?.records_created ?? 0} created, ${result.counts?.records_updated ?? 0} updated from ${system}.` };
}
