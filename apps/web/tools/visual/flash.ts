// The run setup's cards and sheets (M5: the model popover and sheet with its effort slider, the
// approval mode's popover and sheet, /effort's sheet), opened once after a reload with the
// menus' chunk already fetched: from its first frame each is whole and where it stays, with no
// growth nor jump after
// (the desktop model card once showed only its note for ~330 ms, then the list at the wrong place,
// then moved). Each frame of the first 1.2 s is kept: the popup's place, height and rows.
//   node tools/visual/flash.ts [--out <dir>]
// Needs Chromium (CHROMIUM, default /usr/bin/chromium). Writes to .visual/flash/ or --out.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium, type Page } from "playwright-core";
import { resolveChromium } from "../chromium.ts";
import { conv, drawer, sceneOf, WIDTHS } from "./overlays.ts";
import { buildTree, serve } from "./page.ts";
import { COMPOSER, MODE_BUTTON, MODEL_BUTTON, NOW } from "./scenes.ts";

const { values: args } = parseArgs({ options: { out: { type: "string" } } });
const web = resolve(import.meta.dirname, "../..");
const dir = join(web, ".visual", "flash");
const out = args.out ?? dir;
mkdirSync(out, { recursive: true });
await buildTree(web, dir, true);
const { url, server } = await serve(dir);
const browser = await chromium.launch({
  executablePath: resolveChromium(),
  headless: true,
});
const failures: string[] = [];
const results: string[] = [];
const frames: string[] = [];

interface Case {
  name: string;
  look: keyof typeof WIDTHS;
  scene: string;
  before: string[];
  open: (page: Page) => Promise<void>;
  /** The popup whose frames are kept, and what in it counts as its rows. */
  popup: string;
  rows: string;
}
/** The M5 menus' rows: the model menu's models and effort slider, the mode menu's modes. */
const MODEL_ROWS = ".model-menu .item, .effort";
const MODE_ROWS = '.mode-menu [role="radio"]';
const CAMP = "秋季露營裝備清單";
const CASES: Case[] = [
  {
    name: "桌面模型卡",
    look: "desktop",
    scene: "新對話與模型選單",
    before: ['button:has-text("新對話")'],
    open: (p) => p.locator(MODEL_BUTTON).click(),
    popup: '[data-slot="popover-content"]',
    rows: MODEL_ROWS,
  },
  {
    name: "桌面核准模式選單",
    look: "desktop",
    scene: "核准模式 Manual：選單",
    before: [conv(CAMP)],
    open: (p) => p.locator(MODE_BUTTON).click(),
    popup: '[data-slot="popover-content"]',
    rows: MODE_ROWS,
  },
  {
    name: "手機模型 sheet",
    look: "phone",
    scene: "新對話與模型選單",
    before: [],
    open: (p) => p.locator(MODEL_BUTTON).click(),
    popup: '[data-slot="drawer-popup"]',
    rows: MODEL_ROWS,
  },
  {
    name: "手機核准模式 sheet",
    look: "phone",
    scene: "核准模式 Manual：選單",
    before: [drawer, conv(CAMP)],
    open: (p) => p.locator(MODE_BUTTON).click(),
    popup: '[data-slot="drawer-popup"]',
    rows: MODE_ROWS,
  },
  {
    name: "手機推理強度 sheet（/effort）",
    look: "phone",
    scene: "核准模式 Manual：選單",
    before: [drawer, conv(CAMP)],
    open: async (p) => {
      // The slash menu closed first: Enter then sends the bare command, which opens the sheet.
      const input = p.locator(COMPOSER);
      await input.fill("/effort ");
      await input.press("Escape");
      await input.press("Enter");
    },
    popup: '[data-slot="drawer-popup"]',
    rows: ".effort",
  },
];

for (const c of CASES) {
  const context = await browser.newContext({
    ...WIDTHS[c.look],
    colorScheme: "dark",
    reducedMotion: "reduce",
    locale: "zh-TW",
    timezoneId: "Asia/Taipei",
  });
  const page = await context.newPage();
  // From the network, not the page: the clock below replaces the page's performance object.
  let chunk = false;
  page.on("response", (r) => {
    if (/\/RunSetupMenus-[^/]*\.js$/.test(r.url()) && r.ok()) chunk = true;
  });
  page.setDefaultTimeout(10_000);
  page.on("pageerror", (e) => failures.push(`${c.name}: page error: ${e.message}`));
  await page.clock.setFixedTime(NOW);
  await page.goto(`${url}/?scene=${sceneOf(c.scene)}`, { waitUntil: "load" });
  for (const sel of c.before) {
    await page.locator(sel).first().click();
    await page.waitForTimeout(300);
  }
  // As the owner did: long past the page's fetch of the menus' chunk.
  await page.waitForTimeout(3000);
  check(chunk, `${c.name}：點開前選單的 chunk 已下載`);
  const first = await record(page, c);
  await page.screenshot({ path: join(out, `${c.name}.png`) });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(600);
  const second = await record(page, c);
  frames.push(`${c.name}，第一次（${first.length} 幀）`, ...runs(first));
  frames.push(`${c.name}，第二次（${second.length} 幀）`, ...runs(second));
  const last = first.at(-1);
  const again = second[0];
  if (last === undefined || again === undefined) {
    failures.push(`${c.name}：沒有開啟`);
    await context.close();
    continue;
  }
  check(last.rows > 0, `${c.name}：最後有 ${last.rows} 列`);
  const moved = first.filter(
    (f) => f.x !== last.x || f.y !== last.y || f.h !== last.h || f.rows !== last.rows,
  );
  check(
    moved.length === 0,
    `${c.name}：從第一幀起就是最後的樣子（${moved.length} 幀不同${moved.length === 0 ? "" : `，至 ${moved.at(-1)?.t} ms`}）`,
  );
  // A sheet that is all lazy does not grow: it comes late, as a whole.
  const late = (first[0]?.t ?? 0) - again.t;
  check(
    late <= 50,
    `${c.name}：第一次開啟的第一幀不比第二次晚超過 50 ms（第一次 ${first[0]?.t} ms、第二次 ${again.t} ms）`,
  );
  await context.close();
}

interface Frame {
  t: number;
  x: number;
  y: number;
  h: number;
  rows: number;
}

/** Opens the case's popup and keeps each frame for about 1.2 s, timed from the press. */
async function record(page: Page, c: Case): Promise<Frame[]> {
  await page.evaluate(
    ({ popup, rows }) => {
      const kept: unknown[] = [];
      (globalThis as { flashFrames?: unknown[] }).flashFrames = kept;
      // From the press the page gets, not from Playwright's call: its click takes a varying while.
      const start = performance.now();
      let t0 = start;
      const pressed = (e: Event) => {
        if (e instanceof KeyboardEvent && e.key !== "Enter") return;
        t0 = performance.now();
        removeEventListener("click", pressed, true);
        removeEventListener("keydown", pressed, true);
      };
      addEventListener("click", pressed, true);
      addEventListener("keydown", pressed, true);
      const tick = () => {
        const e = document.querySelector<HTMLElement>(popup);
        if (e !== null) {
          // The layout's place: the positioner around the popup, which the entrance (a 100 ms
          // zoom on the popup, kept under reduced motion) does not move, and the popup's height.
          const r = (e.parentElement ?? e).getBoundingClientRect();
          kept.push({
            t: Math.round(performance.now() - t0),
            x: Math.round(r.left),
            y: Math.round(r.top),
            h: e.offsetHeight,
            rows: e.querySelectorAll(rows).length,
          });
        }
        if (performance.now() - start < 1400) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    },
    { popup: c.popup, rows: c.rows },
  );
  await c.open(page);
  await page.waitForTimeout(1400);
  return (await page.evaluate(
    () => (globalThis as { flashFrames?: unknown[] }).flashFrames ?? [],
  )) as Frame[];
}

/** Runs of the same frame, so the table says when anything changed. */
function runs(kept: Frame[]) {
  return kept
    .filter((f, i) => {
      const p = kept[i - 1];
      return p === undefined || p.x !== f.x || p.y !== f.y || p.h !== f.h || p.rows !== f.rows;
    })
    .map((f) => `  ${f.t} ms：(${f.x}, ${f.y}) 高 ${f.h}，${f.rows} 列`);
}

function check(ok: boolean, what: string) {
  (ok ? results : failures).push(what);
}

await browser.close();
server.close();
writeFileSync(join(out, "frames.txt"), `${frames.join("\n")}\n`);
console.log(frames.join("\n"));
for (const r of results) console.log(`ok   ${r}`);
for (const f of failures) console.log(`FAIL ${f}`);
console.log(`${results.length} ok, ${failures.length} failed; ${out}`);
process.exit(failures.length === 0 ? 0 : 1);
