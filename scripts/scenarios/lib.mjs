// Scenario runner helpers: sign in as a person, call the API as the screens do, record Pass/Fail/Blocked per step.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
export const BASE = process.env.SCENARIO_API ?? "http://127.0.0.1:3002";
// Results land in scripts/scenarios/results (not committed).
export const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "results");
fs.mkdirSync(OUT, { recursive: true });
// The sample company's demo passwords (see server/seed.js and the README).
const PW = "Sample!Pass42";
const tokens = new Map();
export async function token(user) {
  if (tokens.has(user)) return tokens.get(user);
  const r = await fetch(`${BASE}/api/authentication/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: user, password: user === "admin" ? "HelixAdmin!42" : PW }) });
  const j = await r.json();
  if (!j.token) throw new Error(`sign-in failed for ${user}: ${JSON.stringify(j).slice(0, 120)}`);
  tokens.set(user, j.token);
  return j.token;
}
export function forget(user) { tokens.delete(user); }
export async function call(user, method, path, body) {
  const t = await token(user);
  const r = await fetch(`${BASE}${path}`, { method, headers: { Authorization: `Bearer ${t}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let data = text; try { data = text ? JSON.parse(text) : null; } catch { /* text */ }
  return { status: r.status, body: data, ok: r.ok };
}
export const get = (u, p) => call(u, "GET", p);
export const post = (u, p, b = {}) => call(u, "POST", p, b);
export const put = (u, p, b = {}) => call(u, "PUT", p, b);
export const patch = (u, p, b = {}) => call(u, "PATCH", p, b);
const short = (x) => (typeof x === "string" ? x : JSON.stringify(x)).slice(0, 220);
export const err = (r) => `${r.status} ${short(r.body?.error ?? r.body)}`;
export class Blocked extends Error {}
export function makeRun(name) {
  const results = [];
  const state = {};
  async function step(n, fn) {
    const t0 = Date.now();
    try {
      const out = await fn(state);
      const [result, note] = Array.isArray(out) ? out : ["Pass", out ?? ""];
      results.push({ step: n, result, note: String(note ?? "") });
    } catch (e) {
      results.push({ step: n, result: e instanceof Blocked ? "Blocked" : "Fail", note: String(e?.message ?? e).slice(0, 400) });
    }
    const r = results.at(-1);
    console.log(`${name} ${n}: ${r.result} (${Math.round((Date.now() - t0) / 100) / 10}s) ${r.note.slice(0, 200)}`);
  }
  const save = () => fs.writeFileSync(path.join(OUT, `results-${name}.json`), JSON.stringify(results, null, 1));
  return { step, save, state, results };
}
export const must = (cond, msg) => { if (!cond) throw new Error(msg); };
export const needs = (cond, msg) => { if (!cond) throw new Blocked(msg); };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const today = (d = 0) => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
export async function rawPost(user, path, buf, type) {
  const t = await token(user);
  const r = await fetch(`${BASE}${path}`, { method: "POST", headers: { Authorization: `Bearer ${t}`, "Content-Type": type }, body: buf });
  const text = await r.text(); let data = text; try { data = JSON.parse(text); } catch {}
  return { status: r.status, body: data, ok: r.ok };
}
export async function rawGet(user, path) {
  const t = await token(user);
  const r = await fetch(`${BASE}${path}`, { headers: { Authorization: `Bearer ${t}` } });
  const buf = Buffer.from(await r.arrayBuffer());
  return { status: r.status, ok: r.ok, type: r.headers.get("content-type"), size: buf.length, buf };
}
export const items = (b) => b?.items ?? b?.data ?? b?.results ?? (Array.isArray(b) ? b : []);
