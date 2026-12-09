// Screenshots the stock dashboard scene under the app's CSP at both widths, in both palettes and
// with 2330's detail open. It fails on a CSP violation (zod's eval probe aside), a page error or a
// chart not drawn.
//   node tools/visual/dashboard.ts
// Needs Chromium (CHROMIUM, default /usr/bin/chromium). Writes to .visual/dashboard/.
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { sceneOf, WIDTHS } from "./overlays.ts";
import { buildTree, COLLECT, serve, takeStep, type Violation, zodProbe } from "./page.ts";
import { NOW, SCENES } from "./scenes.ts";

const web = resolve(import.meta.dirname, "../..");
const dir = join(web, ".visual", "dashboard");
await buildTree(web, dir, true);
const { url, server } = await serve(dir);
const { isProbe } = zodProbe(dir, url);
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium",
  headless: true,
});
const SCENE = sceneOf("儀表板：持有與關注的股票");
const failures: string[] = [];
const check = (ok: boolean, what: string) => {
  if (!ok) failures.push(what);
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
};

for (const width of ["desktop", "phone"] as const) {
  const context = await browser.newContext({ ...WIDTHS[width], locale: "zh-TW" });
  await context.addInitScript(COLLECT);
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.on("pageerror", (e) => failures.push(`${width}: page error: ${e.message}`));
  await page.clock.setFixedTime(NOW);
  await page.goto(`${url}/?scene=${SCENE}`, { waitUntil: "load" });
  await page.waitForTimeout(300);
  const s = SCENES[SCENE - 1];
  for (const step of (width === "phone" ? s?.phone : undefined) ?? s?.steps ?? [])
    await takeStep(page, step);

  const dash = page.locator(".dash");
  await page.locator(".dash-card").nth(10).waitFor();
  await page.waitForFunction(() => document.querySelectorAll(".dash-spark svg").length === 11);
  check((await page.locator(".dash-card").count()) === 11, `${width}: 11 cards`);
  check((await page.locator(".dash-spark svg").count()) === 11, `${width}: 11 small charts`);
  // The thread scrolls inside the page, so a shot of the whole dashboard needs a viewport that
  // holds it: what lies outside the scroller's box is not painted.
  const tall = await dash.evaluate((e) => e.getBoundingClientRect().height);
  await page.setViewportSize({
    width: WIDTHS[width].viewport.width,
    height: Math.ceil(tall) + 400,
  });
  await dash.scrollIntoViewIfNeeded();
  await dash.screenshot({ path: join(dir, `${width}-tw.png`) });

  await page.getByRole("button", { name: "配色：台股（紅漲綠跌）" }).click();
  check(
    (await dash.getAttribute("class"))?.includes("palette-intl") === true,
    `${width}: international palette`,
  );
  await dash.screenshot({ path: join(dir, `${width}-intl.png`) });
  await page.getByRole("button", { name: "配色：國際（綠漲紅跌）" }).click();

  const head = page.locator(".dash-card-head").first();
  await head.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector(".dash-detail-chart svg") !== null);
  check((await head.getAttribute("aria-expanded")) === "true", `${width}: 2330 opened by Enter`);
  await page.locator(".dash-card.open").screenshot({ path: join(dir, `${width}-detail.png`) });

  const seen = (await page.evaluate(
    () => (globalThis as { cspSeen?: unknown[] }).cspSeen ?? [],
  )) as Violation[];
  const counted = seen.filter((v) => !isProbe(v));
  check(counted.length === 0, `${width}: no CSP violation (${JSON.stringify(counted)})`);
  await context.close();
}

await browser.close();
server.close();
if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log(`screenshots in ${dir}`);
