process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { queryAll, run } from "../db.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = {
  "iam.procurement.overview": ["read"],
  "iam.procurement.admin": ALL,
  "iam.procurement.vendors": ALL,
  "iam.procurement.sourcing": ALL,
  "iam.procurement.agreements": ALL,
  "iam.mes-core.inventory": ALL,
  "iam.mes-core.identities": ALL,
  "iam.mes-core.tracking": ["read", "update"],
  "iam.pdm.items": ["read"],
};

describe("Procurement phase 3: sourcing files, questions, addenda, rounds, ranking, split awards, contracts and the catalogue", () => {
  let h;
  const api = (who, method, path, body) => h.api(who, method, `/api/v1/procurement${path}`, body);
  const item = (number) => Number(run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, ?, ?, 'PART', 'RELEASED')", [h.tenant, h.DESIGN, number, number]).lastInsertId);
  const vendor = async (code) => {
    assert.equal((await api("designer", "POST", "/vendors", { code, name: `Vendor ${code}` })).status, 201);
    assert.equal((await api("englead", "POST", `/vendors/${code}/status`, { status: "QUALIFIED" })).status, 200);
    return code;
  };
  /** An RFP with the given vendors invited and issued; returns its number. */
  const issued = async (title, lines, vendors) => {
    const created = await api("designer", "POST", "/sourcing", { title, scope: "Supply parts to the plant", lines });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const n = created.body.number;
    for (const code of vendors) assert.equal((await api("designer", "POST", `/sourcing/${n}/bidders`, { vendor: code })).status, 201);
    assert.equal((await api("designer", "PATCH", `/sourcing/${n}`, { bids_due: "2999-12-31T10:00:00Z" })).status, 200);
    assert.equal((await api("designer", "POST", `/sourcing/${n}/issue`)).status, 200);
    return n;
  };
  const bid = (n, code, prices, extra = {}) => api("designer", "POST", `/sourcing/${n}/bids`, { vendor: code, lead_time_days: 10, lines: Object.entries(prices).map(([it, unit_price]) => ({ item: it, unit_price })), ...extra });
  const review = async (n, codes) => {
    assert.equal((await api("designer", "POST", `/sourcing/${n}/close-bidding`)).status, 200);
    for (const code of codes) {
      assert.equal((await api("designer", "POST", `/sourcing/${n}/technical-review`, { vendor: code, acceptable: true, score: 80 })).status, 200);
      assert.equal((await api("designer", "POST", `/sourcing/${n}/commercial-review`, { vendor: code, note: "ok" })).status, 200);
    }
  };
  const approved = async (n, recommended) => {
    assert.equal((await api("designer", "POST", `/sourcing/${n}/recommend`, { vendor: recommended, recommendation: "Best overall" })).status, 200);
    assert.equal((await api("englead", "POST", `/sourcing/${n}/approve`, { note: "ok" })).status, 200);
  };

  before(async () => {
    h = await startAccessHarness({ prefix: "procs", grants: GRANTS, supervisorGrants: { "iam.procurement.vendor-approval": ["execute"], "iam.procurement.sourcing-approval": ["execute"] } });
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
    assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
    for (const n of ["PS-A", "PS-B", "PS-C"]) item(n);
    for (const n of ["PS-A", "PS-B", "PS-C"]) assert.equal((await h.api("designer", "PUT", `/api/v1/mes-core/items/${n}/tracking`, { mode: "LOT", stock_controlled: true })).status, 200);
    for (const code of ["PS-V1", "PS-V2", "PS-V3"]) await vendor(code);
  });
  after(() => h?.close());

  test("files go on the event and on a bid; only a vendor with a bid can have one attached", async () => {
    const n = await issued("Files", [{ item: "PS-A", quantity: 10 }], ["PS-V1", "PS-V2"]);
    assert.equal((await api("designer", "POST", `/sourcing/${n}/files`, { title: "Drawing", file_reference: "files/dwg-1.pdf" })).status, 201);
    assert.equal((await api("designer", "POST", `/sourcing/${n}/files`, { title: "No such bid", file_reference: "files/x.pdf", vendor: "PS-V1" })).status, 409);
    assert.equal((await bid(n, "PS-V1", { "PS-A": 10 })).status, 201);
    const both = await api("designer", "POST", `/sourcing/${n}/files`, { title: "Quotation", file_reference: "files/q.pdf", vendor: "PS-V1" });
    assert.equal(both.status, 201, JSON.stringify(both.body));
    assert.deepEqual(both.body.items.map((f) => [f.kind, f.vendor]), [["event", null], ["bid", "PS-V1"]]);
    assert.equal((await api("designer", "POST", `/sourcing/${n}/files`, { title: "empty" })).status, 422);
    assert.equal((await api("designer", "DELETE", `/sourcing/${n}/files/${both.body.items[1].id}`)).body.items.length, 1);
    assert.equal((await api("designer", "DELETE", `/sourcing/${n}/files/999999`)).status, 404);
  });

  test("questions come from invited vendors during bidding, and an answer is shared with everyone unless it is private", async () => {
    const n = await issued("Questions", [{ item: "PS-A", quantity: 10 }], ["PS-V1"]);
    assert.equal((await api("designer", "POST", `/sourcing/${n}/questions`, { vendor: "PS-V2", question: "Not invited" })).status, 409);
    const asked = await api("designer", "POST", `/sourcing/${n}/questions`, { vendor: "PS-V1", question: "Is the surface finish Ra 1.6?" });
    assert.equal(asked.status, 201, JSON.stringify(asked.body));
    assert.equal(asked.body.items[0].answer, null);
    const answered = await api("designer", "POST", `/sourcing/${n}/questions/${asked.body.items[0].id}/answer`, { answer: "Yes, Ra 1.6 on all faces." });
    assert.equal(answered.status, 200);
    assert.equal(answered.body.items[0].shared, true);
    assert.equal((await api("designer", "POST", `/sourcing/${n}/questions/999999/answer`, { answer: "x" })).status, 404);
    await bid(n, "PS-V1", { "PS-A": 5 });
    await review(n, ["PS-V1"]);
    assert.equal((await api("designer", "POST", `/sourcing/${n}/questions`, { question: "Too late" })).status, 409, "bidding is closed");
  });

  test("an addendum can move the deadline later, and it lists the bids that were made before it", async () => {
    const n = await issued("Addenda", [{ item: "PS-A", quantity: 10 }], ["PS-V1", "PS-V2"]);
    await bid(n, "PS-V1", { "PS-A": 9 });
    assert.equal((await api("designer", "POST", `/sourcing/${n}/addenda`, { text: "Drawing revision B", bids_due: "2001-01-01T00:00:00Z" })).status, 422, "in the past");
    assert.equal((await api("designer", "POST", `/sourcing/${n}/addenda`, { text: "Earlier", bids_due: "2900-01-01T00:00:00Z" })).status, 422, "earlier than now allowed");
    const ok = await api("designer", "POST", `/sourcing/${n}/addenda`, { text: "Drawing revision B", bids_due: "2999-12-31T12:00:00Z" });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.items[0].addendum_no, 1);
    assert.deepEqual(ok.body.bids_before_latest_addendum, ["PS-V1"]);
    assert.equal((await api("designer", "POST", `/sourcing/${n}/addenda`, { text: "" })).status, 422);
    const second = await api("designer", "POST", `/sourcing/${n}/addenda`, { text: "Quantity unchanged, wording fixed" });
    assert.equal(second.body.items.length, 2);
  });

  test("a round asks for a better offer: the earlier offers are kept, the reviews start again, and the change is shown", async () => {
    const n = await issued("Rounds", [{ item: "PS-A", quantity: 10 }], ["PS-V1", "PS-V2"]);
    await bid(n, "PS-V1", { "PS-A": 100 });
    await bid(n, "PS-V2", { "PS-A": 120 });
    assert.equal((await api("designer", "POST", `/sourcing/${n}/rounds`, { note: "Sharpen", bids_due: "2999-12-31T10:00:00Z" })).status, 409, "bidding is not closed");
    await review(n, ["PS-V1", "PS-V2"]);
    assert.equal((await api("designer", "POST", `/sourcing/${n}/rounds`, { note: "", bids_due: "2999-12-31T10:00:00Z" })).status, 422);
    assert.equal((await api("designer", "POST", `/sourcing/${n}/rounds`, { note: "Sharpen", bids_due: "2001-01-01T00:00:00Z" })).status, 422);
    const started = await api("designer", "POST", `/sourcing/${n}/rounds`, { note: "Please sharpen your price", bids_due: "2999-12-31T10:00:00Z" });
    assert.equal(started.status, 201, JSON.stringify(started.body));
    assert.equal(started.body.current_round, 2);
    const event = (await api("designer", "GET", `/sourcing/${n}`)).body;
    assert.equal(event.status, "RFP_ISSUED");
    assert.equal(event.bids.every((b) => b.technical.acceptable === null && b.commercial.reviewed === false), true, "reviews start again");
    assert.equal((await bid(n, "PS-V1", { "PS-A": 90 })).status, 201);
    const rounds = (await api("designer", "GET", `/sourcing/${n}/rounds`)).body;
    const v1 = rounds.vendors.find((x) => x.vendor === "PS-V1");
    assert.deepEqual(v1.offers.map((o) => [o.round, o.total]), [[1, 1000], [2, 900]]);
    assert.equal(v1.change_percent, -10);
    const v2 = rounds.vendors.find((x) => x.vendor === "PS-V2");
    assert.deepEqual(v2.offers.map((o) => [o.round, o.total]), [[1, 1200], [2, 1200]], "no answer keeps the earlier offer");
  });

  test("bids in different currencies are ranked in the default currency with the rate and its date, and a missing rate is said, not guessed", async () => {
    const n = await issued("Ranking", [{ item: "PS-A", quantity: 10 }], ["PS-V1", "PS-V2", "PS-V3"]);
    await bid(n, "PS-V1", { "PS-A": 1000 }); // 10 000 INR
    await bid(n, "PS-V2", { "PS-A": 11 }, { currency: "USD" }); // 110 USD
    await bid(n, "PS-V3", { "PS-A": 10 }, { currency: "EUR" }); // no rate
    const before = (await api("designer", "GET", `/sourcing/${n}/ranking`)).body;
    assert.deepEqual(before.missing_rates, ["USD/INR", "EUR/INR"]);
    assert.equal(before.items.find((i) => i.vendor === "PS-V1").rank, 1);
    assert.equal(before.items.find((i) => i.vendor === "PS-V2").rank, null);
    assert.equal((await api("designer", "POST", "/exchange-rates", { from_currency: "USD", to_currency: "INR", rate: 80, effective_on: "2020-01-01" })).status, 201);
    const now = (await api("designer", "GET", `/sourcing/${n}/ranking`)).body;
    assert.deepEqual(now.missing_rates, ["EUR/INR"]);
    const usd = now.items.find((i) => i.vendor === "PS-V2");
    assert.equal(usd.converted_total, 8800);
    assert.equal(usd.rate, 80);
    assert.equal(usd.rate_effective_on, "2020-01-01");
    assert.equal(usd.rank, 1, "110 USD at 80 is 8 800, below 10 000");
    assert.equal(now.items.find((i) => i.vendor === "PS-V1").over_lowest_percent, 13.6);
    assert.match(now.source, /entered/i);
    const comparison = (await api("designer", "GET", `/sourcing/${n}/comparison`)).body;
    assert.equal(comparison.ranking.lowest_vendor, "PS-V2");
    assert.equal((await api("designer", "GET", `/sourcing/${n}/ranking?rate_date=nonsense`)).status, 422);
  });

  test("an award that is not to the lowest bid needs a reason, which is kept; the agreement carries its own lines", async () => {
    const n = await issued("Award reason", [{ item: "PS-A", quantity: 10 }, { item: "PS-B", quantity: 20 }], ["PS-V1", "PS-V2"]);
    await bid(n, "PS-V1", { "PS-A": 10, "PS-B": 10 }); // 300
    await bid(n, "PS-V2", { "PS-A": 9, "PS-B": 9 }); // 270, cheaper
    await review(n, ["PS-V1", "PS-V2"]);
    await approved(n, "PS-V1");
    const refused = await api("englead", "POST", `/sourcing/${n}/award`, { terms: "Net 30" });
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(refused.body.error, /not to the lowest acceptable bid \(PS-V2/);
    const done = await api("englead", "POST", `/sourcing/${n}/award`, { terms: "Net 30", reason: "Only PS-V1 holds the required certificate" });
    assert.equal(done.status, 201, JSON.stringify(done.body));
    assert.equal(done.body.agreements.length, 1);
    const pa = done.body.agreement;
    assert.deepEqual(pa.lines.map((l) => [l.item_number, l.quantity, l.unit_price]), [["PS-A", 10, 10], ["PS-B", 20, 10]]);
    assert.equal(pa.kind, "AWARD");
    const shares = queryAll(h.db, "SELECT lowest, reason FROM proc_award_shares WHERE agreement_id = ?", [pa.id]);
    assert.equal(shares.length, 2);
    assert.equal(shares.every((s) => s.lowest === false), true);
    assert.equal(queryAll(h.db, "SELECT award_reason FROM mes_sourcing_events WHERE number = ?", [n])[0].award_reason, "Only PS-V1 holds the required certificate");
  });

  test("a split award shares each item between the vendors that bid, one agreement per vendor; goods are received against each one's own share", async () => {
    const n = await issued("Split", [{ item: "PS-A", quantity: 10 }, { item: "PS-B", quantity: 20 }], ["PS-V1", "PS-V2"]);
    await bid(n, "PS-V1", { "PS-A": 10, "PS-B": 12 });
    await bid(n, "PS-V2", { "PS-A": 11, "PS-B": 9 });
    await review(n, ["PS-V1", "PS-V2"]);
    await approved(n, "PS-V1");
    const split = (rows, extra = {}) => api("englead", "POST", `/sourcing/${n}/award`, { terms: "Net 45", reason: "Each item to the cheaper bidder", splits: rows, ...extra });
    assert.equal((await split([{ item: "PS-A", vendor: "PS-V1", quantity: 10 }, { item: "PS-B", vendor: "PS-V2", quantity: 19 }])).status, 422, "shares must add up");
    assert.equal((await split([{ item: "PS-A", vendor: "PS-V2", quantity: 10 }, { item: "PS-B", vendor: "PS-V2", quantity: 20 }])).status, 422, "PS-V2 is not the lowest for PS-A: a reason is needed");
    assert.equal((await split([{ item: "PS-A", vendor: "PS-V1", quantity: 10 }, { item: "PS-B", vendor: "PS-V2", quantity: 20 }], { reason: "" })).status, 422, "a split needs a reason");
    assert.equal((await api("designer", "POST", `/sourcing/${n}/award`, { splits: [{ item: "PS-A", vendor: "PS-V1", quantity: 10 }, { item: "PS-B", vendor: "PS-V2", quantity: 20 }], reason: "x y z" })).status, 409, "needs the approval permission");
    const done = await split([{ item: "PS-A", vendor: "PS-V1", quantity: 10 }, { item: "PS-B", vendor: "PS-V2", quantity: 20 }]);
    assert.equal(done.status, 201, JSON.stringify(done.body));
    assert.equal(done.body.agreements.length, 2);
    const byVendor = Object.fromEntries(done.body.agreements.map((a) => [a.vendor.code, a]));
    assert.deepEqual(byVendor["PS-V1"].lines.map((l) => [l.item_number, l.quantity]), [["PS-A", 10]]);
    assert.equal(byVendor["PS-V1"].total, 100);
    assert.equal(byVendor["PS-V2"].total, 180);
    assert.equal((await api("designer", "GET", `/sourcing/${n}`)).body.status, "AWARDED");
    // goods against V2's agreement: only its own item and quantity
    const v2 = byVendor["PS-V2"].number;
    assert.equal((await api("designer", "POST", `/purchase-agreements/${v2}/send`)).status, 200);
    assert.equal((await api("designer", "POST", `/purchase-agreements/${v2}/confirm`, { erp_reference: "PO-1" })).status, 200);
    const wrongItem = await api("designer", "POST", `/purchase-agreements/${v2}/receipts`, { item: "PS-A", lot_number: "L1", quantity: 1 });
    assert.equal(wrongItem.status, 422, "PS-A is V1's");
    assert.equal((await api("designer", "POST", `/purchase-agreements/${v2}/receipts`, { item: "PS-B", lot_number: "L2", quantity: 25 })).status, 409, "more than its share");
    const got = await api("designer", "POST", `/purchase-agreements/${v2}/receipts`, { item: "PS-B", lot_number: "L3", quantity: 20 });
    assert.equal(got.status, 201, JSON.stringify(got.body));
    assert.equal(got.body.receipt_status, "COMPLETE");
  });

  test("a contract is made directly, with quantity breaks that never cost more, and prices are looked up for a quantity", async () => {
    const contract = (extra = {}) => ({ vendor: "PS-V1", title: "Annual fasteners", valid_from: "2020-01-01", valid_to: "2999-12-31", currency: "INR", terms: "Net 30", lines: [{ item: "PS-A", unit_price: 10, min_quantity: 5, max_quantity: 1000, breaks: [{ from_quantity: 100, unit_price: 9 }, { from_quantity: 500, unit_price: 8 }] }], ...extra });
    assert.equal((await api("designer", "POST", "/contracts", contract({ valid_to: "2019-01-01" }))).status, 422, "ends before it starts");
    assert.equal((await api("designer", "POST", "/contracts", contract({ currency: "rupees" }))).status, 422);
    assert.equal((await api("designer", "POST", "/contracts", contract({ lines: [{ item: "PS-A", unit_price: 10, breaks: [{ from_quantity: 100, unit_price: 11 }] }] }))).status, 422, "a break cannot cost more");
    assert.equal((await api("designer", "POST", "/contracts", contract({ lines: [{ item: "PS-A", unit_price: 10, min_quantity: 9, max_quantity: 3 }] }))).status, 422);
    assert.equal((await api("designer", "POST", "/contracts", contract({ lines: [{ item: "PS-A", unit_price: 10 }, { item: "PS-A", unit_price: 9 }] }))).status, 422, "an item once");
    assert.equal((await api("designer", "POST", "/contracts", contract({ vendor: "NO-SUCH" }))).status, 404);
    const made = await api("designer", "POST", "/contracts", contract());
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.match(made.body.number, /^PC-/);
    assert.equal(made.body.kind, "CONTRACT");
    assert.equal(made.body.event, null);
    assert.deepEqual(made.body.lines[0].breaks.map((b) => [b.from_quantity, b.unit_price]), [[100, 9], [500, 8]]);
    const price = (q) => api("designer", "GET", `/agreements/${made.body.number}/price?item=PS-A&quantity=${q}`);
    assert.equal((await price(50)).body.unit_price, 10);
    assert.equal((await price(100)).body.unit_price, 9);
    assert.equal((await price(750)).body.unit_price, 8);
    assert.equal((await price(750)).body.break_from, 500);
    const small = (await price(2)).body;
    assert.equal(small.allowed, false);
    assert.ok(small.warnings.some((w) => /minimum quantity 5/.test(w)));
    assert.ok((await price(50)).body.warnings.some((w) => /draft, not executed/.test(w)));
    assert.equal((await api("designer", "GET", `/agreements/${made.body.number}/price?item=PS-B&quantity=1`)).status, 404);
    // editing: allowed in draft only
    const edited = await api("designer", "PATCH", `/contracts/${made.body.number}`, { title: "Annual fasteners 2027", terms: "Net 45" });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.lines.length, 1, "lines are kept when not sent");
    const contractsListed = (await api("designer", "GET", "/contracts")).body.items;
    assert.ok(contractsListed.some((c) => c.number === made.body.number && c.kind === "CONTRACT"));
    assert.ok(!(await api("designer", "GET", "/contracts")).body.items.some((c) => c.kind === "AWARD"));
    // a vendor that is not qualified cannot get a contract
    assert.equal((await api("designer", "POST", "/vendors", { code: "PS-NEW", name: "New" })).status, 201);
    assert.equal((await api("designer", "POST", "/contracts", contract({ vendor: "PS-NEW" }))).status, 409);
  });

  test("lines can be loaded from a file; a bad row loads nothing; an executed contract is in the catalogue until it expires", async () => {
    const made = await api("designer", "POST", "/contracts", { vendor: "PS-V2", title: "Catalogue load", valid_from: "2020-01-01", valid_to: "2999-12-31", currency: "INR", lines: [{ item: "PS-B", unit_price: 20 }] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const n = made.body.number;
    const failed = await api("designer", "POST", `/contracts/${n}/lines/import`, { rows: [{ item: "PS-C", unit_price: 5 }, { item: "NOPE", unit_price: 1 }] });
    assert.equal(failed.status, 404, JSON.stringify(failed.body));
    assert.equal((await api("designer", "GET", `/contracts/${n}`)).body.lines.length, 1, "nothing was loaded");
    const loaded = await api("designer", "POST", `/contracts/${n}/lines/import`, { rows: [{ item: "PS-C", unit_price: 5, breaks: [{ from_quantity: 10, unit_price: 4 }] }, { item: "PS-B", unit_price: 18 }] });
    assert.equal(loaded.status, 200, JSON.stringify(loaded.body));
    assert.deepEqual(loaded.body.lines.map((l) => [l.item_number, l.unit_price]).sort(), [["PS-B", 18], ["PS-C", 5]], "PS-B was replaced, PS-C added");
    // not in the catalogue until executed
    assert.equal((await api("designer", "GET", "/catalogue?q=PS-C")).body.items.some((c) => c.agreement === n), false);
    assert.equal((await api("designer", "POST", `/purchase-agreements/${n}/send`)).status, 200);
    assert.equal((await api("designer", "POST", `/contracts/${n}/lines/import`, { rows: [{ item: "PS-C", unit_price: 1 }] })).status, 409, "sent contracts are not edited");
    assert.equal((await api("designer", "POST", `/purchase-agreements/${n}/confirm`, { erp_reference: "BPA-7" })).status, 200);
    const cat = (await api("designer", "GET", "/catalogue?q=PS-C&quantity=20")).body.items.find((c) => c.agreement === n);
    assert.ok(cat, "executed and valid: offered");
    assert.equal(cat.unit_price, 4, "the break at 20");
    assert.equal(cat.base_price, 5);
    assert.equal(cat.vendor, "PS-V2");
    assert.equal((await api("designer", "GET", "/catalogue?vendor=PS-V1&q=PS-C")).body.items.some((c) => c.agreement === n), false);
    // goods against a contract with no quantity cap
    const got = await api("designer", "POST", `/purchase-agreements/${n}/receipts`, { item: "PS-C", lot_number: "C-1", quantity: 5000 });
    assert.equal(got.status, 201, JSON.stringify(got.body));
    assert.equal(got.body.items.find((i) => i.item_number === "PS-C").open, null);
    // expiry: a contract whose end date has passed leaves the catalogue and is flagged
    run(h.db, "UPDATE mes_purchase_agreements SET valid_to = '2021-01-01' WHERE number = ?", [n]);
    assert.equal((await api("designer", "GET", "/catalogue?q=PS-C")).body.items.some((c) => c.agreement === n), false);
    const flagged = (await api("designer", "GET", `/contracts/${n}`)).body;
    assert.equal(flagged.expired, true);
    assert.ok(flagged.days_left < 0);
    assert.ok((await api("designer", "GET", `/agreements/${n}/price?item=PS-C&quantity=1`)).body.warnings.some((w) => /Expired on 2021-01-01/.test(w)));
  });

  test("contracts that end soon are listed for follow-up", async () => {
    const soon = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
    const made = await api("designer", "POST", "/contracts", { vendor: "PS-V3", title: "Ends soon", valid_from: "2020-01-01", valid_to: soon, currency: "INR", lines: [{ item: "PS-A", unit_price: 3 }] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    await api("designer", "POST", `/purchase-agreements/${made.body.number}/send`);
    await api("designer", "POST", `/purchase-agreements/${made.body.number}/confirm`, { erp_reference: "BPA-9" });
    const within = (days) => api("designer", "GET", `/contracts?expiring_within=${days}`);
    assert.ok((await within(30)).body.items.some((c) => c.number === made.body.number && c.days_left === 10));
    assert.equal((await within(5)).body.items.some((c) => c.number === made.body.number), false);
    assert.equal((await within("soon")).status, 422);
  });

  test("the old paths keep working and the department rules still apply to contracts", async () => {
    const legacy = await h.api("designer", "GET", "/api/v1/mes-core/purchase-agreements");
    assert.equal(legacy.status, 200);
    assert.ok(legacy.body.items.every((a) => "kind" in a), "the list now says what kind each agreement is");
    const made = await api("designer", "POST", "/contracts", { vendor: "PS-V1", title: "Private", valid_from: "2020-01-01", valid_to: "2999-12-31", currency: "INR", lines: [{ item: "PS-A", unit_price: 1 }] });
    assert.equal(made.status, 201);
    assert.equal((await api("mfg", "GET", `/contracts/${made.body.number}`)).status, 404, "the manufacturing department does not see engineering's contract");
    assert.equal((await api("nobody", "GET", "/contracts")).status, 403);
  });
});
