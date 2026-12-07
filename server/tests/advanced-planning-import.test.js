process.env.FILE_STORAGE_PROVIDER = "memory";

// Demand import: a forgiving CSV reader, a dry run that saves nothing, and an import that is safe to repeat.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryOne, run } from "../db.js";
import { parseCsv } from "../services/advanced-planning/csv.js";
import { importDemand } from "../services/advanced-planning/import.js";
import { getDemand, listDemand } from "../services/advanced-planning/demand.js";
import { startAccessHarness } from "./access-harness.js";

const GRANTS = { "iam.advanced-planning.overview": ["read"], "iam.advanced-planning.demand": ["read", "create", "update", "delete"], "iam.pdm.items": ["read"] };
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

describe("Advanced Planning: demand import", () => {
  let h;
  const actor = () => ({ id: h.people.designer.id, username: "designer" });
  const imp = (text, extra = {}) => importDemand(h.db, h.tenant, { format: "csv", text, dryRun: false, ...extra }, actor(), null);
  const count = () => queryOne(h.db, "SELECT COUNT(*) AS c FROM ap_demand WHERE tenant_id = ?", [h.tenant]).c;
  before(async () => {
    h = await startAccessHarness({ prefix: "apimp", grants: GRANTS });
    for (const n of ["IM-A", "IM-B", "IM-C"]) run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, n, n]);
  });
  after(() => h?.close());

  test("the CSV reader handles a byte-order mark, semicolons, tabs, quoted commas and quotes, CRLF and blank rows", () => {
    assert.deepEqual(parseCsv("﻿item,qty\r\nIM-A,5\r\n\r\nIM-B,6\r\n").rows, [["item", "qty"], ["IM-A", "5"], ["IM-B", "6"]]);
    const semi = parseCsv("item;qty;note\nIM-A;5;plain");
    assert.deepEqual([semi.delimiter, semi.rows[1]], [";", ["IM-A", "5", "plain"]]);
    assert.equal(parseCsv("item\tqty\nIM-A\t5").delimiter, "\t");
    assert.deepEqual(parseCsv('a,b\n"x, y","say ""hi"""').rows[1], ["x, y", 'say "hi"']);
    assert.deepEqual(parseCsv('a,b\n"line one\nline two",z').rows[1], ["line one\nline two", "z"]);
    assert.throws(() => parseCsv('a,b\n"oops,1'), (e) => e.status === 422 && /line 2/i.test(e.message));
    assert.throws(() => parseCsv("a\n" + "x\n".repeat(20001)), (e) => e.status === 422 && /20,000/.test(e.message));
  });

  test("a dry run reports what would happen and saves nothing", async () => {
    const text = `item,qty,due_date,order,line\nIM-A,5,${day(10)},SO-1,1\nNOPE,5,${day(10)},SO-1,2\nIM-B,0,${day(10)},SO-1,3\nIM-C,7,not-a-date,SO-1,4`;
    const r = await imp(text, { dryRun: true });
    assert.deepEqual([r.dry_run, r.total, r.created, r.failed], [true, 4, 1, 3]);
    assert.deepEqual(r.rows.map((x) => [x.row, x.status]), [[2, "created"], [3, "failed"], [4, "failed"], [5, "failed"]]);
    assert.match(r.rows[1].message, /item/);
    assert.match(r.rows[2].message, /quantity/);
    assert.match(r.rows[3].message, /due_date/);
    assert.equal(await count(), 0);
  });

  test("a real run saves the good rows, reports each bad one with its field, and a repeat creates nothing", async () => {
    const text = `Item,Qty,Due,Sales Order,Line,Customer\nIM-A,5,${day(10)},SO-1,1,Acme\nNOPE,5,${day(10)},SO-1,2,Acme\nIM-B,8,${day(12)},SO-1,3,Acme`;
    const r = await imp(text);
    assert.deepEqual([r.created, r.failed, r.updated, r.unchanged], [2, 1, 0, 0]);
    assert.equal(await count(), 2);
    const a = (await listDemand(h.db, h.tenant, { q: "SO-1" })).items.find((d) => d.line_ref === "1");
    assert.deepEqual([a.source, a.customer, a.quantity, a.status], ["IMPORT", "Acme", 5, "OPEN"]);
    const again = await imp(text);
    assert.deepEqual([again.created, again.updated, again.unchanged, again.failed], [0, 0, 2, 1]);
    assert.equal(await count(), 2, "nothing was duplicated");
  });

  test("a changed quantity updates the line; the same key twice in one file fails the second row", async () => {
    const r = await imp(`item,qty,due_date,external_ref,line_ref\nIM-A,9,${day(10)},SO-1,1\nIM-C,3,${day(20)},SO-2,1\nIM-C,4,${day(20)},SO-2,1`);
    assert.deepEqual(r.rows.map((x) => x.status), ["updated", "created", "failed"]);
    assert.match(r.rows[2].message, /duplicate of row 3/);
    const a = (await listDemand(h.db, h.tenant, { q: "SO-1" })).items.find((d) => d.line_ref === "1");
    assert.equal(a.quantity, 9);
  });

  test("a line that is already planned is reported and not changed; a cancelled one is reported too", async () => {
    const planned = (await listDemand(h.db, h.tenant, { q: "SO-2" })).items[0];
    run(h.db, "UPDATE ap_demand SET status = 'PLANNED' WHERE id = ?", [planned.id]);
    const r = await imp(`item,qty,due_date,external_ref,line_ref\nIM-C,99,${day(20)},SO-2,1`);
    assert.deepEqual([r.rows[0].status, r.failed], ["failed", 1]);
    assert.match(r.rows[0].message, /already planned/i);
    assert.equal((await getDemand(h.db, h.tenant, planned.id)).quantity, 3);
  });

  test("a header mapping overrides the default column names, and JSON rows work the same", async () => {
    const r = await imp(`Part No,How many,Needed by,PO,PO line\nIM-B,2,${day(30)},PO-9,1`, { mapping: { item: "Part No", quantity: "How many", due_date: "Needed by", external_ref: "PO", line_ref: "PO line" } });
    assert.deepEqual([r.created, r.failed], [1, 0]);
    const j = await importDemand(h.db, h.tenant, { format: "json", rows: [{ item: "IM-A", quantity: 3, due_date: day(40), external_ref: "PO-10", line_ref: "1" }, { item: "IM-A", quantity: -1, due_date: day(40) }], dryRun: false }, actor(), null, { source: "API" });
    assert.deepEqual([j.created, j.failed], [1, 1]);
    assert.equal((await listDemand(h.db, h.tenant, { q: "PO-10" })).items[0].source, "API");
  });

  test("a file with no usable header, no rows or a missing required column is refused as a whole", async () => {
    await assert.rejects(() => imp(""), (e) => e.status === 422);
    await assert.rejects(() => imp("item,qty\n"), (e) => e.status === 422 && /no rows/i.test(e.message));
    await assert.rejects(() => imp("foo,bar\n1,2"), (e) => e.status === 422 && /item/.test(e.message));
    await assert.rejects(() => importDemand(h.db, h.tenant, { format: "xml", text: "x" }, actor(), null), (e) => e.status === 422);
  });

  test("a variant column is read, and changing it on a line sent again updates that line", async () => {
    const text = (variant) => `item,qty,due_date,external_ref,line_ref,variant
IM-A,5,${day(30)},SO-V,1,${variant}`;
    const first = await imp(text("EU"));
    assert.equal(first.created, 1);
    assert.equal((await imp(text("EU"))).unchanged, 1);
    assert.equal((await imp(text("US"))).updated, 1);
    const row = queryOne(h.db, "SELECT variant FROM ap_demand WHERE tenant_id = ? AND external_ref = 'SO-V'", [h.tenant]);
    assert.equal(row.variant, "US");
  });
});
