process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.mes-core.overview": ["read"],
  "iam.mes-core.tracking": ["read", "update"],
  "iam.mes-core.identities": ALL,
  "iam.mes-core.inventory": ALL,
  "iam.mes-core.material-requests": ALL,
  "iam.pdm.items": ["read"],
};

describe("MES core: identity at stock", () => {
  let h;
  const base = "/api/v1/mes-core";
  const api = (who, method, path, body) => h.api(who, method, `${base}${path}`, body);
  let pumpId, nutId;

  const item = (number) => Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, number, number]).lastInsertId);
  const serial = (number, status) => Number(run(h.db, "INSERT INTO mes_serials (tenant_id, organization_id, item_id, serial_number, status) VALUES (?, ?, ?, ?, ?)", [h.tenant, h.DESIGN, pumpId, number, status]).lastInsertId);
  const lot = async (number, quantity, extra = {}) => {
    const made = await api("designer", "POST", "/lots", { item: "NUT", lot_number: number, quantity, ...extra });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    return made.body;
  };
  const stockOf = async (query) => (await api("designer", "GET", `/stock?${query}`)).body.items.map((r) => [r.lot_number ?? r.serial_number, r.location, r.quantity]);

  before(async () => {
    h = await startAccessHarness({ prefix: "messtid", grants: GRANTS });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    pumpId = item("PUMP");
    nutId = item("NUT");
    assert.equal((await api("designer", "PUT", "/items/PUMP/tracking", { mode: "SERIAL" })).status, 200);
    assert.equal((await api("designer", "PUT", "/items/NUT/tracking", { mode: "LOT" })).status, 200);
    assert.equal((await api("designer", "POST", "/stock/locations", { code: "STORES", name: "Stores" })).status, 201);
    assert.equal((await api("designer", "POST", "/stock/locations", { code: "LINE-A", name: "Line A" })).status, 201);
    assert.ok(nutId);
  });
  after(() => h?.close());

  test("a finished unit can be renumbered; the old number is kept and still finds it", async () => {
    const finished = serial("SN-1", "FINISHED");
    const building = serial("SN-2", "IN_PROCESS");
    const renumber = (id, body, who = "designer") => api(who, "POST", `/serials/${id}/renumber`, body);
    assert.equal((await renumber(building, { serial_number: "SN-2-NEW", reason: "customer label" })).status, 409); // not finished
    assert.equal((await renumber(finished, { serial_number: "SN-1-R" })).status, 422); // a reason
    assert.equal((await renumber(finished, { serial_number: "bad%", reason: "customer label" })).status, 422);
    assert.equal((await renumber(finished, { serial_number: "SN-1", reason: "customer label" })).status, 422); // the same
    assert.equal((await renumber(finished, { serial_number: "sn-2", reason: "customer label" })).status, 409); // used by another unit
    assert.equal((await renumber(999999, { serial_number: "X", reason: "customer label" })).status, 404);
    assert.equal((await renumber(finished, { serial_number: "SN-1-R", reason: "x" }, "nobody")).status, 403);
    const done = await renumber(finished, { serial_number: "sn-1-r", reason: "Customer label requires their numbering" });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.serial_number, "SN-1-R");
    assert.equal(done.body.previous_numbers[0].serial_number, "SN-1");
    assert.equal(done.body.previous_numbers[0].reason, "Customer label requires their numbering");
    // The old number cannot be reused for the item, and still finds the unit.
    assert.equal((await renumber(building, { serial_number: "SN-1", reason: "reuse" })).status, 409);
    const found = (await api("designer", "GET", "/serials?q=SN-1&item=PUMP")).body.items;
    assert.deepEqual(found.map((s) => s.serial_number), ["SN-1-R"]);
    assert.equal((await api("designer", "GET", "/trace/serials/SN-1?item=PUMP")).body.serial_number, "SN-1-R");
    assert.equal((await api("designer", "GET", "/trace/serials/SN-1-R?item=PUMP")).body.id, finished);
    // It can be renumbered again; every earlier number is kept.
    const again = await renumber(finished, { serial_number: "SN-1-R2", reason: "Second correction" });
    assert.deepEqual(again.body.previous_numbers.map((p) => p.serial_number), ["SN-1", "SN-1-R"]);
  });

  test("a lot is split in two; stock moves with the part split off and a recall of the parent includes it", async () => {
    await lot("RCV", 100);
    assert.equal((await api("designer", "POST", "/stock/receipts", { item: "NUT", lot_number: "RCV", quantity: 100, location: "STORES" })).status, 201);
    const parent = (await api("designer", "GET", "/lots?q=RCV")).body.items[0];
    const split = (body) => api("designer", "POST", `/lots/${parent.id}/split`, body);
    assert.equal((await split({ lot_number: "RCV-A", quantity: 30 })).status, 422); // stock is placed: which location?
    assert.equal((await split({ lot_number: "RCV-A", quantity: 30, location: "LINE-A" })).status, 409); // nothing there
    assert.equal((await split({ lot_number: "RCV-A", quantity: 100, location: "STORES" })).status, 409); // not all of it
    assert.equal((await split({ lot_number: "RCV-A", quantity: 0, location: "STORES" })).status, 422);
    assert.equal((await split({ lot_number: "RCV", quantity: 10, location: "STORES" })).status, 409); // number taken
    const done = await split({ lot_number: "rcv-a", quantity: 30, location: "STORES" });
    assert.equal(done.status, 201, JSON.stringify(done.body));
    assert.deepEqual([done.body.source.quantity_initial, done.body.source.quantity_remaining], [70, 70]);
    assert.deepEqual([done.body.created.lot_number, done.body.created.quantity_initial, done.body.created.source], ["RCV-A", 30, "RECEIVED"]);
    assert.deepEqual((await stockOf("item=NUT")).sort(), [["RCV", "STORES", 70], ["RCV-A", "STORES", 30]]);
    // Both directions of the trace cross the split.
    const up = (await api("designer", "GET", `/trace/lots/${done.body.created.id}`)).body;
    assert.deepEqual(up.split_from, { id: parent.id, lot_number: "RCV" });
    const down = (await api("designer", "GET", `/trace/lots/${parent.id}`)).body;
    assert.deepEqual(down.split_into.map((l) => [l.lot_number, l.quantity_initial]), [["RCV-A", 30]]);
    // A lot with no stock in any location splits without one.
    const plain = await lot("PLAIN", 10);
    const quick = await api("designer", "POST", `/lots/${plain.id}/split`, { lot_number: "PLAIN-2", quantity: 4 });
    assert.equal(quick.status, 201, JSON.stringify(quick.body));
    assert.equal(quick.body.source.quantity_remaining, 6);
    // A scrapped lot is closed.
    await api("designer", "PATCH", `/lots/${plain.id}`, { status: "SCRAPPED" });
    assert.equal((await api("designer", "POST", `/lots/${plain.id}/split`, { lot_number: "PLAIN-3", quantity: 1 })).status, 409);
  });

  test("a scan resolves what a label carries, flags an expired lot and rejects what it does not know", async () => {
    const label = (await api("designer", "GET", "/lots?q=RCV-A")).body.items[0];
    const code = (await api("designer", "GET", `/lots/${label.id}/label`)).body;
    assert.equal(code.code, "LOT:NUT:RCV-A");
    const hit = await api("designer", "POST", "/scan", { code: code.code });
    assert.equal(hit.status, 200, JSON.stringify(hit.body));
    assert.deepEqual([hit.body.type, hit.body.lot_number, hit.body.expired, hit.body.on_hand], ["lot", "RCV-A", false, [{ location: "STORES", quantity: 30 }]]);
    const old = await lot("OLD", 5, { expires_on: "2020-01-01" });
    const flagged = (await api("designer", "POST", "/scan", { code: `LOT:NUT:${old.lot_number}` })).body;
    assert.equal(flagged.expired, true);
    assert.deepEqual(flagged.warnings, ["expired on 2020-01-01"]);
    // A serial, by its current number or a previous one; a location; an item.
    const unit = (await api("designer", "GET", "/serials?q=SN-1-R2")).body.items[0];
    assert.equal((await api("designer", "GET", `/serials/${unit.id}/label`)).body.code, "SER:PUMP:SN-1-R2");
    const viaOld = (await api("designer", "POST", "/scan", { code: "SER:PUMP:SN-1" })).body;
    assert.deepEqual([viaOld.serial_number, viaOld.renumbered_from], ["SN-1-R2", "SN-1"]);
    assert.equal((await api("designer", "POST", "/scan", { code: "LOC:STORES" })).body.type, "location");
    assert.deepEqual((await api("designer", "POST", "/scan", { code: "ITM:NUT" })).body.on_hand, [{ location: "STORES", quantity: 100 }]);
    // Unknown codes are rejected, not ignored.
    for (const bad of ["", "hello", "LOT:NUT:NOPE", "LOT:NOPE:RCV", "SER:PUMP:NOPE", "LOC:NOWHERE", "LOT:NUT", "ITM:NOPE"]) {
      const res = await api("designer", "POST", "/scan", { code: bad });
      assert.ok([404, 422].includes(res.status), `${bad} -> ${res.status}`);
    }
    assert.equal((await api("nobody", "POST", "/scan", { code: "LOC:STORES" })).status, 403);
  });

  test("a scan can confirm a put-away, and a lot or serial is placed no more than it exists", async () => {
    const fresh = await lot("PUT", 20);
    const put = await api("designer", "POST", "/scan", { code: `LOT:NUT:${fresh.lot_number}`, action: "receive", location: "LOC:LINE-A", quantity: 20 });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.deepEqual([put.body.movement.kind, put.body.movement.quantity, put.body.movement.location], ["RECEIPT", 20, "LINE-A"]);
    assert.equal((await api("designer", "POST", "/scan", { code: `LOT:NUT:${fresh.lot_number}`, action: "receive", location: "LINE-A", quantity: 1 })).status, 409);
    const unit = (await api("designer", "GET", "/serials?q=SN-1-R2")).body.items[0];
    const placed = await api("designer", "POST", "/scan", { code: "SER:PUMP:SN-1", action: "receive", location: "STORES" });
    assert.equal(placed.status, 200, JSON.stringify(placed.body));
    assert.equal(placed.body.movement.serial_number, unit.serial_number);
    assert.equal((await api("designer", "POST", "/scan", { code: "SER:PUMP:SN-1", action: "receive", location: "STORES" })).status, 409); // one unit, once
    assert.equal((await api("designer", "POST", "/scan", { code: "LOC:STORES", action: "receive", location: "STORES" })).status, 422);
    assert.deepEqual((await stockOf("lot=PUT")), [["PUT", "LINE-A", 20]]);
  });
});
