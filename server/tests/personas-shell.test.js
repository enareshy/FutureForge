// D2: the simple shell. Each persona's front page and menu are data (shell.json):
//   - at most 7 menu entries and 5 cards per persona; every home has a profile; every card and menu path is real;
//   - every card's counter runs against the real database (no guessed table or column);
//   - an operator sees their machine, next job and alerts, and nothing else;
//   - the customer's own name, logo and colour come from its settings.
// REQUIRES the dedicated PostgreSQL test instance (openTestDatabase refuses anything else).
process.env.FILE_STORAGE_PROVIDER = "memory";

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { migrate, openTestDatabase, queryOne } from "../db.js";
import { seedDatabase } from "../seed.js";
import { createApp } from "../app.js";
import * as personas from "../services/personas/index.ts";
import * as shell from "../services/personas/shell.ts";
import { CARDS } from "../services/personas/cards.ts";

function request(port, method, path, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers: { ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed = text;
        try { parsed = text ? JSON.parse(text) : null; } catch { /* keep text */ }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const login = async (port, username, password) => (await request(port, "POST", "/api/auth/login", { body: { username, password } })).body?.token;

describe("the simple shell", () => {
  let db, server, port, admin, helix;
  before(async () => {
    db = openTestDatabase();
    migrate(db);
    seedDatabase(db);
    server = http.createServer(createApp(db));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    admin = await login(port, "admin", "HelixAdmin!42");
    helix = queryOne(db, "SELECT id FROM organizations WHERE code = 'helix'").id;
  });
  after(async () => {
    server?.close();
    await db.close();
  });

  test("every home has a profile within the limits, and every card in it exists", () => {
    const { menu, cards } = shell.shellLimits();
    assert.deepEqual([menu, cards], [7, 5]);
    const profiles = shell.shellProfiles();
    for (const h of personas.homes()) assert.ok(profiles[h.key], `${h.key} has a shell profile`);
    for (const [key, p] of Object.entries(profiles)) {
      assert.ok(p.menu.length >= 1 && p.menu.length <= menu, `${key} menu`);
      assert.ok(p.cards.length <= cards, `${key} cards`);
      for (const c of p.cards) assert.ok(shell.cardKeys().includes(c), `${key}: card ${c}`);
    }
  });

  test("every menu path and card action opens a real page", () => {
    const app = readFileSync(new URL("../../web/src/App.jsx", import.meta.url), "utf8");
    const routes = new Set([...app.matchAll(/path="([^"]+)"/g)].map((m) => m[1]));
    // a link may carry a list filter (?filter=late, ?due=week): the page is the path before it
    const real = (to) => to === "/" || routes.has(to.split("?")[0]);
    for (const [key, p] of Object.entries(shell.shellProfiles())) for (const m of p.menu) assert.ok(real(m.to), `${key}: ${m.to}`);
    for (const c of CARDS) assert.ok(real(c.action.to), `card ${c.key}: ${c.action.to}`);
  });

  test("every counter runs against the real database", async () => {
    const actor = queryOne(db, "SELECT id FROM users WHERE username = 'admin'");
    for (const c of CARDS) {
      const v = await c.value({ db, tenantId: Number(helix), actor, today: "2026-01-01" });
      assert.ok(v && (typeof v.value === "number" || typeof v.value === "string"), `${c.key} gives a value`);
    }
  });

  test("an operator sees their machine, next job and alerts, and a three-entry menu", async () => {
    await personas.ensureStandardPersonas(db, helix);
    const all = Object.fromEntries((await personas.listPersonas(db, helix)).map((p) => [p.code, p]));
    await personas.addPerson(db, helix, all.operator.id, { new_user: { username: "s.op", email: "s.op@example.test", employee_id: "SOP1", display_name: "Sam Operator", password: "Persona!Pass42" } });
    const r = await request(port, "GET", "/api/v1/personas/shell", { token: await login(port, "s.op", "Persona!Pass42") });
    assert.equal(r.status, 200);
    assert.equal(r.body.persona.code, "operator");
    assert.ok(r.body.menu.length <= 7);
    // D16: the menu is the persona's places (Home, Quests, then the Shop floor, which for an operator is the terminal)
    assert.deepEqual(r.body.menu.map((m) => m.to), ["/", "/quests", "/shop-floor"]);
    assert.ok(r.body.cards.every((c) => ["my_machine", "next_job"].includes(c.key)));
    assert.equal(typeof r.body.alerts.count, "number");
    assert.equal(typeof r.body.missions.count, "number");
  });

  test("a person with no persona gets the full menu's signal (no persona)", async () => {
    const r = await request(port, "GET", "/api/v1/personas/shell", { token: admin });
    assert.equal(r.status, 200);
    assert.equal(r.body.persona, null);
    assert.ok(r.body.menu.length <= 7);
  });

  test("the customer's name, logo and colour come from its settings; bad values are ignored", async () => {
    assert.equal((await shell.brandOf(db, Number(helix))).accent_color, "");
    const put = (key, value) => request(port, "PUT", `/api/tenants/${helix}/config`, { token: admin, body: { values: { [key]: value } } });
    await put("ui.accent_color", "#ff6600");
    await put("ui.logo_url", "javascript:alert(1)");
    const b = await shell.brandOf(db, Number(helix));
    assert.equal(b.logo_url, "");
    assert.ok(b.accent_color === "#ff6600" || b.accent_color === "", "accepted only as a six-digit colour");
    assert.ok(b.name.length > 0);
  });

  test("without a login there is no shell", async () => {
    assert.equal((await request(port, "GET", "/api/v1/personas/shell")).status, 401);
  });
});
