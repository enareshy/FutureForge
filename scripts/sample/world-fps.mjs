// npm run world:fps [-- --url http://127.0.0.1:5173 --seconds 20 --site <id> --stress 50x100 --software]
//
// Opens the factory (/factory) in Live mode in a real browser, lets the living factory run, and logs the frame rate the page measures about itself
// (window.__fps, once a second), the draw calls of the last frame and the quality the view settled on. It prints the average, the slowest second and
// whether the 30 fps target is met. The sample company must be loaded (npm run sample:seed, npm run sample:live).
//   --stress 50x100   (development server only) copies the crowd and the machines up to 50 people and 100 machines: the D9 target
//   --software        draw with the CPU (SwiftShader) instead of the graphics chip, as a floor for machines without one
// Needs the "playwright" or "playwright-core" package and Chrome (or Playwright's Chromium). Without them it says how to read the same numbers by hand:
// open /factory?mode=live, then in the browser console run  window.__fpsLog.slice(-20)
// SAMPLE_USER / SAMPLE_PASSWORD sign in (default user: sample.planner).
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback; };
const url = arg("--url", "http://127.0.0.1:5173");
const seconds = Number(arg("--seconds", "20"));
const site = arg("--site", "");
const stress = arg("--stress", "");
const software = process.argv.includes("--software");
const user = process.env.SAMPLE_USER ?? "sample.planner";
const password = process.env.SAMPLE_PASSWORD ?? "";

let chromium;
for (const pkg of ["playwright", "playwright-core"]) {
  try { ({ chromium } = await import(pkg)); break; } catch { /* try the next */ }
}
if (!chromium) {
  console.error("This script needs the playwright (or playwright-core) package.\nBy hand: open /factory?mode=live, wait, then in the browser console run  window.__fpsLog.slice(-20)");
  process.exit(2);
}
if (!password) { console.error("Set SAMPLE_PASSWORD (and SAMPLE_USER if not sample.planner)."); process.exit(2); }

const args = software ? ["--use-gl=swiftshader", "--ignore-gpu-blocklist"] : ["--use-angle=default", "--enable-gpu", "--ignore-gpu-blocklist"];
const browser = await chromium.launch({ args, ...(software ? {} : { channel: "chrome" }) }).catch(() => chromium.launch({ args }));
const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
await page.goto(`${url}/login`);
await page.getByLabel(/user/i).first().fill(user);
await page.getByLabel(/password/i).first().fill(password);
await page.keyboard.press("Enter");
await page.waitForTimeout(1500);
await page.goto(`${url}/factory?mode=live${site ? `&site=${site}` : ""}${stress ? `&stress=${stress}` : ""}`);
await page.waitForFunction(() => window.__fps, null, { timeout: 120000 });
await page.waitForTimeout(seconds * 1000);
const log = await page.evaluate(() => window.__fpsLog.slice(-Math.max(5, Math.floor(window.__fpsLog.length / 2))));
const info = await page.evaluate(() => ({ stats: window.__factoryStats, people: (window.__people || []).length, renderer: (() => { const g = document.createElement("canvas").getContext("webgl2"); const d = g?.getExtension("WEBGL_debug_renderer_info"); return d ? g.getParameter(d.UNMASKED_RENDERER_WEBGL) : "unknown"; })() }));
await browser.close();
const fps = log.map((x) => x.fps);
const avg = fps.reduce((a, b) => a + b, 0) / Math.max(fps.length, 1);
console.log(`graphics: ${info.renderer}`);
console.log(`${fps.length} seconds measured (after the first half), ${info.people || "?"} people, ${info.stats?.calls ?? "?"} draw calls, quality "${info.stats?.quality ?? "?"}"${stress ? `, stress ${stress}` : ""}`);
console.log(`average ${avg.toFixed(1)} fps, slowest second ${Math.min(...fps)} fps`);
console.log(avg >= 30 ? "Meets the 30 fps target." : "Below the 30 fps target on this machine.");
if (software) console.log("(Software rendering is far slower than a laptop's graphics chip; treat this as a floor.)");
