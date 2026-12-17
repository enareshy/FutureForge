// npm run world:fps [-- --url http://127.0.0.1:5173 --seconds 20]
//
// Opens the plant world in Live mode in a real browser, lets it run, and logs the frame rate the page measures about itself (window.__fps, once a second).
// It prints the average, the lowest second and whether the 30 fps target is met. The sample layout must be loaded (npm run sample:seed, npm run sample:live).
// Needs the "playwright" package (npm i -D playwright); without it the script says so and shows how to read the same numbers by hand:
// open /world, then in the browser console run  window.__fpsLog.slice(-20)
// SAMPLE_USER / SAMPLE_PASSWORD sign in (default user: sample.planner).
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback; };
const url = arg("--url", "http://127.0.0.1:5173");
const seconds = Number(arg("--seconds", "20"));
const user = process.env.SAMPLE_USER ?? "sample.planner";
const password = process.env.SAMPLE_PASSWORD ?? "";

let chromium;
try { ({ chromium } = await import("playwright")); } catch {
  console.error("This script needs the playwright package (npm i -D playwright).\nBy hand: open /world, wait, then in the browser console run  window.__fpsLog.slice(-20)");
  process.exit(2);
}
if (!password) { console.error("Set SAMPLE_PASSWORD (and SAMPLE_USER if not sample.planner)."); process.exit(2); }

const browser = await chromium.launch({ args: ["--use-gl=swiftshader", "--ignore-gpu-blocklist"] });
const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
await page.goto(`${url}/login`);
await page.getByLabel(/user/i).first().fill(user);
await page.getByLabel(/password/i).first().fill(password);
await page.keyboard.press("Enter");
await page.goto(`${url}/world`);
await page.waitForFunction(() => window.__fps, null, { timeout: 60000 });
await page.waitForTimeout(seconds * 1000);
const log = await page.evaluate(() => window.__fpsLog.slice());
const people = await page.evaluate(() => document.querySelectorAll('[data-testid="person-label"]').length);
await browser.close();
const fps = log.map((x) => x.fps);
const avg = fps.reduce((a, b) => a + b, 0) / Math.max(fps.length, 1);
const low = Math.min(...log.map((x) => x.min));
console.log(`${log.length} seconds measured, ${people} names on screen`);
console.log(`average ${avg.toFixed(1)} fps, slowest second ${Math.min(...fps)} fps, lowest single frame ${low} fps`);
console.log(avg >= 30 ? "Meets the 30 fps target." : "Below the 30 fps target on this machine.");
console.log("(Headless software rendering is slower than a laptop's graphics chip; treat this as a floor.)");
