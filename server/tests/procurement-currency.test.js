process.env.FILE_STORAGE_PROVIDER = "memory";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { run } from "../db.js";
import { exponent, roundMajor, scaleMinor, toMajor, toMinor } from "../services/procurement/currency.js";
import { analyticsTable, csvCell, toCsv } from "../services/procurement/csv.js";
import { startAccessHarness } from "./access-harness.js";

const ALL = ["read", "create", "update", "delete"];
const GRANTS = { "iam.procurement.overview": ["read"], "iam.procurement.admin": ALL, "iam.procurement.vendors": ALL, "iam.procurement.agreements": ALL, "iam.procurement.orders": ALL, "iam.procurement.analytics": ["read"], "iam.mes-core.overview": ["read"], "iam.pdm.items": ["read"] };

describe("Procurement pending round: currencies with their own decimals, and exports", () => {
  test("a currency says how many decimals its minor unit has, and conversion scales by the difference", () => {
    assert.deepEqual(["INR", "USD", "JPY", "KRW", "KWD", "BHD", "xyz"].map(exponent), [2, 2, 0, 0, 3, 3, 2]);
    assert.equal(toMinor(12.5, "INR"), 1250);
    assert.equal(toMinor(300, "JPY"), 300);
    assert.equal(toMinor(1.234, "KWD"), 1234);
    assert.equal(toMajor(1250, "INR"), 12.5);
    assert.equal(toMajor(300, "JPY"), 300);
    // 1,000 yen at 0.55 rupees a yen is 550 rupees = 55,000 paise
    assert.equal(scaleMinor(1000, 0.55, "JPY", "INR"), 55000);
    // 100.00 rupees at 0.0018 dinar a rupee is 0.18 dinar = 180 fils
    assert.equal(scaleMinor(10000, 0.0018, "INR", "KWD"), 180);
    assert.equal(scaleMinor(10000, 2, "INR", "USD"), 20000, "equal decimals are unchanged");
  });

  test("bid totals keep the decimals of their own currency", () => {
    assert.equal(roundMajor(1.2346, "KWD"), 1.235);
    assert.equal(roundMajor(1234.5, "JPY"), 1235);
    assert.equal(roundMajor(10.005, "INR"), 10.01);
    assert.equal(roundMajor(10.0049, "USD"), 10);
  });

  test("a CSV cell that starts like a formula is neutralised, and numbers stay numbers", () => {
    assert.equal(csvCell("=HYPERLINK(\"http://evil\")"), `"'=HYPERLINK(""http://evil"")"`);
    assert.equal(csvCell("+1"), `"'+1"`);
    assert.equal(csvCell("@SUM(A1)"), `"'@SUM(A1)"`);
    assert.equal(csvCell("-2"), `"'-2"`);
    assert.equal(csvCell(-2), "-2");
    assert.equal(csvCell('say "hi"'), `"say ""hi"""`);
    assert.equal(csvCell(null), `""`);
    assert.equal(toCsv(["A", "B"], [["x", 1]]), `"A","B"\n"x",1`);
    const t = analyticsTable("spend", { currency: "JPY", items: [{ key: "V1", orders: 2, ordered_minor: 5000, received_minor: 0, invoiced_minor: 0, share_percent: 100 }] });
    assert.deepEqual(t.rows[0], ["V1", 2, 5000, 0, 0, 100], "yen have no minor unit to divide");
  });

  describe("through the API", () => {
    let h;
    const api = (who, method, path, body) => h.api(who, method, `/api/v1/procurement${path}`, body);
    before(async () => {
      h = await startAccessHarness({ prefix: "proccur", grants: GRANTS });
      assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/procurement`, { enabled: true, source: "contract" })).status, 200);
      assert.equal((await h.api("platform", "PUT", `/api/v1/deployment/tenants/${h.tenant}/modules/mes_core`, { enabled: true, source: "contract" })).status, 200);
      run(h.db, "INSERT INTO pdm_items (tenant_id, organization_id, item_number, name, item_type, status) VALUES (?, ?, 'CU-A', 'CU-A', 'PART', 'RELEASED')", [h.tenant, h.DESIGN]);
      assert.equal((await api("designer", "POST", "/vendors", { code: "CU-V1", name: "Yen vendor" })).status, 201);
    });
    after(() => h?.close());

    test("an order in yen keeps whole yen, totals them, and is converted to rupees with the right scale in the analytics", async () => {
      const made = await api("designer", "POST", "/orders", { vendor: "CU-V1", currency: "JPY", lines: [{ item: "CU-A", quantity: 10, unit_price_minor: 1000, due_date: "2999-01-01" }] });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      assert.equal(made.body.currency, "JPY");
      assert.equal(made.body.subtotal_minor, 10000, "10 x 1,000 yen is 10,000 yen");
      run(h.db, "UPDATE proc_orders SET approved_at = '2026-11-10 09:00:00', sent_at = '2026-11-11 09:00:00' WHERE number = ?", [made.body.number]);
      assert.equal((await api("designer", "POST", "/exchange-rates", { from_currency: "JPY", to_currency: "INR", rate: 0.55, effective_on: "2020-01-01" })).status, 201);
      const spend = (await api("designer", "GET", "/analytics/spend?from=2026-11-01&to=2026-11-30&group=vendor")).body;
      assert.equal(spend.items[0].ordered_minor, 550000, "10,000 yen is 5,500 rupees, 550,000 paise");
    });

    test("a price can be typed in major units and the order's own currency makes it minor units", async () => {
      const yen = await api("designer", "POST", "/orders", { vendor: "CU-V1", currency: "JPY", lines: [{ item: "CU-A", quantity: 2, unit_price: 1500, due_date: "2999-01-01" }] });
      assert.equal(yen.status, 201, JSON.stringify(yen.body));
      assert.deepEqual([yen.body.lines[0].unit_price_minor, yen.body.subtotal_minor], [1500, 3000], "1,500 yen is 1,500 minor units");
      const inr = await api("designer", "POST", "/orders", { vendor: "CU-V1", currency: "INR", lines: [{ item: "CU-A", quantity: 2, unit_price: 12.5, due_date: "2999-01-01" }] });
      assert.deepEqual([inr.body.lines[0].unit_price_minor, inr.body.subtotal_minor], [1250, 2500]);
      const kwd = await api("designer", "POST", "/orders", { vendor: "CU-V1", currency: "KWD", lines: [{ item: "CU-A", quantity: 1, unit_price: 1.234, due_date: "2999-01-01" }] });
      assert.equal(kwd.body.lines[0].unit_price_minor, 1234, "three decimals");
      assert.equal((await api("designer", "POST", "/orders", { vendor: "CU-V1", lines: [{ item: "CU-A", quantity: 1, unit_price: "abc", due_date: "2999-01-01" }] })).status, 422);
      const exact = await api("designer", "POST", "/orders", { vendor: "CU-V1", currency: "JPY", lines: [{ item: "CU-A", quantity: 1, unit_price_minor: 777, unit_price: 1, due_date: "2999-01-01" }] });
      assert.equal(exact.body.lines[0].unit_price_minor, 777, "the exact form wins");
    });

    test("the analytics download as CSV with amounts in major units, and a formula in a vendor name is neutralised", async () => {
      run(h.db, "UPDATE mes_vendors SET name = '=cmd|calc' WHERE code = 'CU-V1'");
      const res = await h.raw("GET", "/api/v1/procurement/analytics/vendors?from=2026-11-01&to=2026-11-30&format=csv", null, { Authorization: `Bearer ${h.staffToken.designer}` });
      assert.equal(res.status, 200);
      assert.ok(String(res.body).includes(`"'=cmd|calc"`), "the vendor name starts with an apostrophe in the file");
      assert.ok(!String(res.body).includes(`,"=cmd`), "and never as a formula");
      const spend = await new Promise((resolve, reject) => {
        import("node:http").then(({ default: http }) => {
          const req = http.request({ hostname: "127.0.0.1", port: h.port, path: "/api/v1/procurement/analytics/spend?from=2026-11-01&to=2026-11-30&group=vendor&format=csv", headers: { Authorization: `Bearer ${h.staffToken.designer}` } }, (r) => {
            const chunks = [];
            r.on("data", (c) => chunks.push(c));
            r.on("end", () => resolve({ status: r.statusCode, type: r.headers["content-type"], disposition: r.headers["content-disposition"], text: Buffer.concat(chunks).toString("utf8") }));
          });
          req.on("error", reject);
          req.end();
        });
      });
      assert.equal(spend.status, 200);
      assert.match(spend.type, /^text\/csv/);
      assert.match(spend.disposition, /procurement-spend\.csv/);
      assert.match(spend.text, /"Group","Orders","Ordered"/);
      assert.match(spend.text, /"CU-V1",1,5500,/, "5,500 rupees, not 550000");
    });
  });
});
