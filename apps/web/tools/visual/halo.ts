// 設定 and the shockwave halo in Chromium, under the app's CSP, with the system asking for dark
// and for light (the page is dark either way: html.dark is fixed).
// It fails on any CSP violation or page error (zod's eval probe left out, as csp.ts).
//   node tools/visual/halo.ts [--out <dir>]
// Needs Chromium (CHROMIUM, default /usr/bin/chromium). Writes to .visual/halo/ or --out.
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type BrowserContextOptions, chromium, type Page } from "playwright-core";
import { resolveChromium } from "../chromium.ts";
import { drawer, WIDTHS } from "./overlays.ts";
import { buildTree, COLLECT, serve, type Violation, zodProbe } from "./page.ts";
import { NOW } from "./scenes.ts";

const { values: args } = parseArgs({ options: { out: { type: "string" } } });
const web = resolve(import.meta.dirname, "../..");
const dir = join(web, ".visual", "halo");
const shots = args.out ?? dir;
mkdirSync(shots, { recursive: true });
await buildTree(web, dir, true);
const { url, server } = await serve(dir);
const { isProbe } = zodProbe(dir, url);
const browser = await chromium.launch({
  executablePath: resolveChromium(),
  headless: true,
});
const failures: string[] = [];
const results: string[] = [];
const check = (ok: boolean, what: string) => (ok ? results : failures).push(what);

/** Below 1024px the sidebar is a drawer; from 768px the page keeps its desktop layout. */
const LOOKS = {
  ...WIDTHS,
  tablet: { viewport: { width: 900, height: 1180 }, isMobile: true, hasTouch: true },
};

const ENTRY = 'nav[aria-label="主要導覽"] button:has(> span:text-is("設定"))';
const row = (name: string) => `main.set-page .set-row:has(.set-name:text-is("${name}"))`;
const BACK = 'main.set-page [aria-label="回到設定"]';
const THEME = "main.set-page:has(.fx-domain)";
const NEW_CHAT = 'nav[aria-label="主要導覽"] button:has-text("新對話")';
const PREVIEW = 'main.set-page button:has-text("預覽")';
const choice = (name: string) => `label.fx-choice:has(.fx-name:text-is("${name}"))`;

async function opened(
  scheme: "dark" | "light",
  look: keyof typeof LOOKS | BrowserContextOptions,
  reduced: "reduce" | "no-preference" = "no-preference",
) {
  const options = typeof look === "string" ? LOOKS[look] : look;
  const width = options.viewport?.width ?? 0;
  const where = typeof look === "string" ? look : `${width}px`;
  const context = await browser.newContext({
    ...options,
    colorScheme: scheme,
    reducedMotion: reduced,
    locale: "zh-TW",
    timezoneId: "Asia/Taipei",
  });
  await context.addInitScript(COLLECT);
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on("pageerror", (e) => failures.push(`${scheme} ${where}: page error: ${e.message}`));
  await page.clock.setFixedTime(NOW);
  await page.goto(`${url}/?scene=1`, { waitUntil: "load" });
  await page.waitForTimeout(400);
  if (width < 1024) await page.locator(drawer).click();
  await page.locator(ENTRY).click();
  await page.locator(row("主題設定")).click();
  await page.locator(THEME).waitFor();
  return { context, page };
}

const violations = async (page: Page, where: string) => {
  const seen = (await page.evaluate(
    () => (globalThis as { cspSeen?: unknown[] }).cspSeen ?? [],
  )) as Violation[];
  for (const v of seen.filter((v) => !isProbe(v)))
    failures.push(`${where}: CSP ${JSON.stringify(v)}`);
};

const canvases = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLCanvasElement>(".app-shell > canvas.halo-canvas")].map(
      (c) => ({
        hidden: c.hidden,
        ariaHidden: c.getAttribute("aria-hidden"),
        pointer: getComputedStyle(c).pointerEvents,
        size: `${c.width}x${c.height}`,
      }),
    ),
  );

async function sweep(page: Page, ms: number) {
  await page.locator(PREVIEW).click();
  await page.waitForFunction(() =>
    [...document.querySelectorAll<HTMLCanvasElement>("canvas.halo-canvas")].some((c) => !c.hidden),
  );
  await page.waitForTimeout(ms);
}

for (const scheme of ["dark", "light"] as const) {
  {
    const at = `${scheme} desktop`;
    const { context, page } = await opened(scheme, "desktop");
    check(
      (await page.locator(ENTRY).getAttribute("aria-current")) === "page",
      `${at} 設定 是目前頁面`,
    );
    await page.screenshot({ path: join(shots, `settings-${scheme}-desktop.png`) });
    await sweep(page, 160);
    const shown = await canvases(page);
    const live = shown.filter((c) => !c.hidden);
    check(live.length === 1, `${at} 播放中只顯示一個 canvas（${JSON.stringify(shown)}）`);
    check(
      live.every((c) => c.ariaHidden === "true" && c.pointer === "none"),
      `${at} canvas 對讀屏隱藏、不接指標`,
    );
    check(
      await page.evaluate(() => document.querySelector(".app-shell.halo-active") !== null),
      `${at} 播放中邊框閃光開著`,
    );
    await page.screenshot({ path: join(shots, `halo-${scheme}-aurora-bottom-arc.png`) });
    await page.locator(choice("霜影")).click();
    check(
      await page.locator(`${choice("霜影")} input`).isChecked(),
      `${at} 播放中仍能點選底下的選項`,
    );
    await page.waitForTimeout(1200);
    const after = await canvases(page);
    check(
      after.every((c) => c.hidden),
      `${at} 播完兩個 canvas 都隱藏`,
    );
    check(
      await page.evaluate(
        () =>
          document.querySelector(".halo-active") === null &&
          [...document.querySelectorAll<HTMLElement>("[data-halo-border]")].every(
            (el) => el.style.getPropertyValue("--halo-glint") === "",
          ),
      ),
      `${at} 播完沒有殘留的閃光`,
    );
    await violations(page, at);
    await context.close();
  }
  {
    const { context, page } = await opened(scheme, "desktop");
    for (const [name, id] of [
      ["日暈", "halo"],
      ["星芒", "spark"],
      ["霜影", "frost"],
    ] as const) {
      await page.locator(choice(name)).click();
      await sweep(page, 200);
      await page.screenshot({ path: join(shots, `halo-${scheme}-${id}-bottom-arc.png`) });
      await page.waitForTimeout(1100);
    }
    await page.locator(choice("麥克風擴散")).click();
    await page.locator(choice("極光")).click();
    await sweep(page, 220);
    await page.screenshot({ path: join(shots, `halo-${scheme}-aurora-mic-radial.png`) });
    await page.waitForTimeout(1100);
    await page.reload({ waitUntil: "load" });
    await page.waitForTimeout(300);
    await page.locator(ENTRY).click();
    await page.locator(row("主題設定")).click();
    check(
      (await page.locator(`${choice("麥克風擴散")} input`).isChecked()) &&
        (await page.locator(`${choice("極光")} input`).isChecked()),
      `${scheme} 重新載入後仍是極光、麥克風擴散`,
    );
    await violations(page, `${scheme} palettes`);
    await context.close();
  }
}

{
  const { context, page } = await opened("dark", "phone");
  await page.screenshot({ path: join(shots, "settings-dark-phone.png"), fullPage: true });
  await sweep(page, 160);
  await page.screenshot({ path: join(shots, "halo-dark-phone.png") });
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  check(wide <= 0, `phone 頁面不比螢幕寬（${wide}px）`);
  await violations(page, "phone");
  await context.close();
}

{
  const { context, page } = await opened("dark", "tablet");
  await page.screenshot({ path: join(shots, "settings-dark-tablet.png") });
  await page.locator(BACK).click();
  check(await page.locator(row("主題設定")).isVisible(), "tablet 主題設定的 ← 設定回到設定");
  await page.locator(drawer).click();
  await page.locator(NEW_CHAT).click();
  check((await page.locator("main.set-page").count()) === 0, "tablet 從抽屜選新對話回到對話");
  await violations(page, "tablet");
  await context.close();
}

{
  const { context, page } = await opened("dark", "desktop");
  await page.locator('[aria-label="收合側邊欄"]').click();
  const unfold = page.locator('main.set-page [aria-label="展開對話列表"]');
  await unfold.waitFor();
  await page.screenshot({ path: join(shots, "settings-dark-folded.png") });
  await unfold.click();
  await page.locator(NEW_CHAT).click();
  check(
    (await page.locator("main.set-page").count()) === 0,
    "desktop 側欄收合後，設定頁的展開對話列表打開側欄，選新對話回到對話",
  );
  await violations(page, "desktop folded");
  await context.close();
}

{
  const { context, page } = await opened("dark", "desktop", "reduce");
  await sweep(page, 150);
  await page.screenshot({ path: join(shots, "halo-dark-reduced.png") });
  await page.waitForTimeout(600);
  check(
    (await canvases(page)).every((c) => c.hidden),
    "減少動態效果：600 ms 內播完",
  );
  await violations(page, "reduced");
  await context.close();
}

for (const width of [375, 767, 768, 1023, 1024, 1440]) {
  const at = `${width}px`;
  const drawn = width < 1024;
  const { context, page } = await opened("dark", {
    viewport: { width, height: 900 },
    isMobile: drawn,
    hasTouch: drawn,
  });
  await page.screenshot({ path: join(shots, `settings-dark-${width}.png`), fullPage: true });
  const rules = await page.evaluate(() =>
    [...document.querySelectorAll("main.set-page h2.fx-divider")].flatMap((h) =>
      ["::before", "::after"].map((pseudo) => {
        const s = getComputedStyle(h, pseudo);
        return s.borderTopStyle === "solid" && Number.parseFloat(s.width) >= 8;
      }),
    ),
  );
  check(rules.length === 2 && rules.every(Boolean), `${at} 光環特效標題兩側都有分隔線`);
  const tree = await page.locator(THEME).ariaSnapshot();
  const levels = [1, 2, 3].map((n) =>
    tree.match(new RegExp(`heading "[^"]*" \\[level=${n}\\]`, "g")),
  );
  check(
    levels.map((l) => l?.length ?? 0).join() === "1,1,2" &&
      tree.includes('heading "主題設定" [level=1]') &&
      tree.includes('heading "光環特效" [level=2]'),
    `${at} 讀屏看到一個 h1、一個 h2、兩個 h3，分隔線不念`,
  );
  const wide = await page.evaluate(() => {
    const scroll = document.querySelector("main.set-page .mcp-scroll") as HTMLElement;
    return Math.max(
      document.documentElement.scrollWidth - innerWidth,
      scroll.scrollWidth - scroll.clientWidth,
    );
  });
  check(wide <= 0, `${at} 不橫向溢位（${wide}px）`);
  if (drawn) {
    await page.locator(drawer).click();
    await page.locator(NEW_CHAT).click();
  } else {
    await page.locator('[aria-label="收合側邊欄"]').click();
    await page.locator('main.set-page [aria-label="展開對話列表"]').click();
    await page.locator(NEW_CHAT).click();
  }
  check(
    (await page.locator("main.set-page").count()) === 0,
    `${at} 從抽屜或展開對話列表能回到對話`,
  );
  await violations(page, at);
  await context.close();
}

{
  const { context, page } = await opened("dark", "desktop");
  await page.locator(PREVIEW).focus();
  const stops: string[] = [];
  for (let i = 0; i < 2; i++) {
    await page.keyboard.press("Tab");
    stops.push(
      await page.evaluate(() => {
        const el = document.activeElement;
        const domain = el?.closest("section")?.querySelector("h2")?.textContent;
        const group = el?.closest(".mcp-section")?.querySelector("h3")?.textContent;
        return `${domain}/${group}`;
      }),
    );
  }
  check(stops.join() === "光環特效/配色,光環特效/光環起點", `Tab 依序經過 ${stops.join("、")}`);
  await page.locator(`${choice("極光")} input`).focus();
  await page.keyboard.press("ArrowRight");
  check(await page.locator(`${choice("日暈")} input`).isChecked(), "配色組內方向鍵移到日暈");
  await violations(page, "keyboard");
  await context.close();
}

await browser.close();
server.close();
console.log(results.map((r) => `ok   ${r}`).join("\n"));
if (failures.length > 0) {
  console.log(failures.map((f) => `FAIL ${f}`).join("\n"));
  process.exit(1);
}
console.log(`shots in ${shots}`);
