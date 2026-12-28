// Which fonts a page fetches and draws with (M5-D19): the build serves JetBrains Mono only, in
// two woff2 (latin, latin-ext); Chinese comes from the system's fonts in the stack, never a
// served one. Each page opens in a fresh context, so nothing is cached. The woff2 responses are
// held until the page has drawn with the fallback, then let go: the boxes of the text before and
// after, and the layout shifts after, are the swap's.
// For the empty home page, a conversation, the knowledge base, an approval card and the MCP
// settings page (the Plugin chunk's CSS), at desktop and phone width, it reads:
// - the woff2 requests and bytes: only the build's jetbrains-mono-*.woff2, none of a Chinese font;
// - a Latin line and a Chinese line, each with the fonts Chromium drew it with (CDP's platform
//   fonts): the Latin in JetBrains Mono as served, the Chinese in a system font, no served one;
// - the computed font-family of both lines and of --font-sans: the stack of styles.css;
// - the layout shifts with the fonts held (none: the page has settled) and the swap's after;
// - CSP violations other than zod's eval probe, and page errors.
// It fails when the build's assets hold any other woff2, a page fetches another font or more
// than the two, a line is not drawn as above, the stack differs, the layout shifts while the
// fonts are held, the swap shifts it by more than SHIFT_LIMIT, or on a violation or an error. This machine's Chinese is Noto Sans CJK TC; an Apple
// device's PingFang TC and Windows' Microsoft JhengHei sit at the same place in the stack, not
// measured here.
//   node tools/visual/font.ts
// Needs Chromium (CHROMIUM, default /usr/bin/chromium). Writes to .visual/font/.
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { resolveChromium } from "../chromium.ts";
import { buildTree, COLLECT, serve, takeStep, type Violation, zodProbe } from "./page.ts";
import { NOW, SCENES } from "./scenes.ts";

const web = resolve(import.meta.dirname, "../..");
const dir = join(web, ".visual", "font", "build");
await buildTree(web, dir, true);

/** styles.css's --mono (M5-D19 2), which --font-sans and --font-mono name. */
const STACK =
  '"JetBrains Mono", "Noto Sans CJK TC", "Noto Sans TC", "PingFang TC", "Microsoft JhengHei", ui-monospace, monospace';
const SERVED = /^jetbrains-mono-latin(-ext)?-[\w-]+\.woff2$/;
/**
 * The swap's shift at worst, the font arriving after the page drew (a first visit on a slow
 * link; nothing preloads it): font-display: swap (M5-D19) moves the Latin text by design, so
 * this is a ceiling, CLS's "poor" line, not "good". Measured 0–0.03, and 0.13 on the phone's
 * knowledge page (its source pills and paths rewrap).
 */
const SHIFT_LIMIT = 0.25;

const problems: string[] = [];
const woff2s = readdirSync(join(dir, "assets")).filter((f) => f.endsWith(".woff2"));
if (woff2s.length !== 2 || !woff2s.every((f) => SERVED.test(f)))
  problems.push(`build: the assets' woff2 are ${JSON.stringify(woff2s)}, not JetBrains Mono's two`);

const scene = (start: string) => {
  const n = SCENES.findIndex((s) => s.name.startsWith(start)) + 1;
  if (n === 0) throw new Error(`no scene "${start}"`);
  return n;
};
const PAGES = [
  { name: "空狀態（首頁）", desktop: scene("空狀態"), phone: scene("空狀態") },
  { name: "對話", desktop: scene("對話進行中"), phone: scene("對話進行中") },
  { name: "知識庫", desktop: scene("知識庫的一頁"), phone: scene("知識庫的一頁") },
  { name: "核准卡", desktop: scene("核准卡：等待中"), phone: scene("核准卡：等待中") },
  {
    name: "Remote MCP（Plugin CSS）",
    desktop: scene("desktop-03-mcp-settings"),
    phone: scene("mobile-14-mcp-settings"),
  },
];
const WIDTHS = [
  { name: "desktop", viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false },
  { name: "phone", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
] as const;

/**
 * The first visible element whose own text is a line to read, marked so CDP can find it: Chinese
 * (four CJK in a row) or Latin (four letters, no CJK). Inside `within` when the page has it (the
 * MCP page's own CSS).
 */
const MARK = ([kind, within]: [string, string]) => {
  const root = document.querySelector(within) ?? document.body;
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const fits = (t: string) =>
    kind === "zh" ? /[一-鿿]{4}/.test(t) : /[A-Za-z]{4}/.test(t) && !/[一-鿿]/.test(t);
  for (let n = walk.nextNode(); n !== null; n = walk.nextNode()) {
    const e = n.parentElement;
    const t = n.textContent ?? "";
    if (e === null || !fits(t)) continue;
    const b = e.getBoundingClientRect();
    if (b.width === 0 || b.height === 0 || e.closest("[aria-hidden='true'], script, style"))
      continue;
    e.setAttribute(`data-font-probe-${kind}`, "");
    return { text: t.trim().slice(0, 16), family: getComputedStyle(e).fontFamily };
  }
  return undefined;
};
/** The layout shifts since a time, summed. */
const SHIFT = (since: number) =>
  new Promise<number>((ok) => {
    let sum = 0;
    new PerformanceObserver((l) => {
      for (const e of l.getEntries())
        if (e.startTime >= since) sum += (e as unknown as { value: number }).value;
    }).observe({ type: "layout-shift", buffered: true });
    setTimeout(() => ok(sum), 50);
  });
/** Each visible text block's box, by its place in the page. */
const BOXES = () =>
  [...document.querySelectorAll<HTMLElement>("body *")]
    .filter((e) =>
      [...e.childNodes].some((n) => n.nodeType === 3 && /\S/.test(n.textContent ?? "")),
    )
    .map((e) => e.getBoundingClientRect())
    .filter((b) => b.width > 0 && b.height > 0)
    .map((b) => [b.x, b.y, b.width, b.height].map(Math.round));

interface Drawn {
  text: string;
  family: string;
  fonts: { familyName: string; isCustomFont: boolean; glyphCount: number }[];
}
const said = (d: Drawn | undefined) =>
  d === undefined
    ? "none found"
    : `${d.text} → ${d.fonts.map((f) => `${f.familyName}${f.isCustomFont ? " (web)" : ""} ×${f.glyphCount}`).join(", ")}`;

async function measure(browser: Browser) {
  const { url, server } = await serve(dir);
  const { isProbe } = zodProbe(dir, url);
  for (const w of WIDTHS)
    for (const p of PAGES) {
      const where = `${w.name} ${p.name}`;
      const n = p[w.name];
      const context = await browser.newContext({
        viewport: w.viewport,
        isMobile: w.isMobile,
        hasTouch: w.hasTouch,
        reducedMotion: "reduce",
        locale: "zh-TW",
        timezoneId: "Asia/Taipei",
      });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.addInitScript(COLLECT);
      await page.clock.setFixedTime(NOW);
      const woff2: { file: string; bytes: number }[] = [];
      let release = () => {};
      const held = new Promise<void>((ok) => (release = ok));
      await page.route("**/*.woff2", async (r) => {
        await held;
        await r.continue();
      });
      page.on("response", async (r) => {
        if (r.url().endsWith(".woff2"))
          woff2.push({
            file: new URL(r.url()).pathname.split("/").pop() ?? "",
            bytes: (await r.body()).length,
          });
      });
      await page.goto(`${url}/?scene=${n}`, { waitUntil: "load" });
      await page.waitForTimeout(400);
      const s = SCENES[n - 1];
      for (const step of (w.isMobile ? s?.phone : undefined) ?? s?.steps ?? []) {
        await takeStep(page, step);
        await page.waitForTimeout(150);
      }
      await page.waitForTimeout(600);
      // Drawn with the fallback, the page is still: a shift now is not the font's.
      const settled = await page.evaluate(() => performance.now());
      await page.waitForTimeout(500);
      const still = Math.round((await page.evaluate(SHIFT, settled)) * 10_000) / 10_000;
      const before = await page.evaluate(BOXES);
      const early = await page.evaluate(
        () => [...document.fonts].filter((f) => f.status === "loaded").length,
      );
      const since = await page.evaluate(() => performance.now());
      release();
      await page.waitForLoadState("networkidle");
      await page.evaluate(() => document.fonts.ready);
      await page.waitForLoadState("networkidle");
      await page.waitForTimeout(300);
      const within = p.name.startsWith("MCP") ? ".mcp-page" : "body";
      const cdp = await context.newCDPSession(page);
      await cdp.send("DOM.enable");
      await cdp.send("CSS.enable");
      const drawn: Partial<Record<"zh" | "latin", Drawn>> = {};
      for (const kind of ["zh", "latin"] as const) {
        const mark = await page.evaluate(MARK, [kind, within] as [string, string]);
        if (mark === undefined) continue;
        const { root } = (await cdp.send("DOM.getDocument")) as { root: { nodeId: number } };
        const { nodeId } = (await cdp.send("DOM.querySelector", {
          nodeId: root.nodeId,
          selector: `[data-font-probe-${kind}]`,
        })) as { nodeId: number };
        const { fonts } = (await cdp.send("CSS.getPlatformFontsForNode", { nodeId })) as {
          fonts: Drawn["fonts"];
        };
        drawn[kind] = { ...mark, fonts };
      }
      const sans = await page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue("--font-sans").trim(),
      );
      const loaded = await page.evaluate(
        () => [...document.fonts].filter((f) => f.status === "loaded").length,
      );
      const shift = Math.round((await page.evaluate(SHIFT, since)) * 10_000) / 10_000;
      const after = await page.evaluate(BOXES);
      const changed = after.filter((b, i) => before[i]?.join() !== b.join());
      const seen = (
        (await page.evaluate(
          () => (globalThis as { cspSeen?: unknown[] }).cspSeen ?? [],
        )) as Violation[]
      ).filter((v) => !isProbe(v));
      await context.close();

      console.log(
        `${where} | woff2 ${woff2.length} (${woff2.map((f) => f.file).join(", ")}), ${woff2.reduce((a, f) => a + f.bytes, 0)} B | faces loaded ${loaded} (${early} while held) | shift while held ${still}, swap shift ${shift}, ${changed.length}/${after.length} boxes moved | CSP ${seen.length}`,
      );
      console.log(`  中文: ${said(drawn.zh)}`);
      console.log(`  Latin: ${said(drawn.latin)}`);

      const bad = (t: string) => problems.push(`${where}: ${t}`);
      if (woff2.some((f) => !SERVED.test(f.file)) || woff2.length > 2)
        bad(`fetched ${JSON.stringify(woff2.map((f) => f.file))}`);
      if (sans !== STACK) bad(`--font-sans is ${sans}`);
      const zh = drawn.zh;
      if (zh === undefined) bad("no Chinese line");
      else {
        if (zh.family !== STACK) bad(`the Chinese line's font-family is ${zh.family}`);
        // Its CJK glyphs from a font of the system, and nothing served but JetBrains Mono.
        if (!zh.fonts.some((f) => !f.isCustomFont && f.glyphCount >= 4))
          bad(`the Chinese line is not drawn in a system font: ${said(zh)}`);
        if (zh.fonts.some((f) => f.isCustomFont && f.familyName !== "JetBrains Mono"))
          bad(`the Chinese line draws with a served font: ${said(zh)}`);
      }
      const latin = drawn.latin;
      if (latin === undefined) bad("no Latin line");
      else {
        if (latin.family !== STACK) bad(`the Latin line's font-family is ${latin.family}`);
        const first = latin.fonts[0];
        if (
          latin.fonts.length !== 1 ||
          first?.familyName !== "JetBrains Mono" ||
          !first.isCustomFont
        )
          bad(`the Latin line is not drawn in the served JetBrains Mono: ${said(latin)}`);
      }
      if (still > 0) bad(`the layout shifts by ${still} with the fonts held`);
      if (shift > SHIFT_LIMIT) bad(`the swap shifts the layout by ${shift}`);
      for (const v of seen) bad(`CSP ${v.directive} ${v.blocked} at ${v.source}:${v.line}`);
      for (const e of errors) bad(`page error ${e}`);
    }
  server.close();
}

const browser = await chromium.launch({
  executablePath: resolveChromium(),
  headless: true,
});
await measure(browser);
await browser.close();
if (problems.length > 0) {
  console.log(`failed:\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
console.log(
  `fonts ok: only ${woff2s.join(", ")} served; Latin in JetBrains Mono, Chinese in the system's; no shift while held, the swap's ≤ ${SHIFT_LIMIT}; CSP clean`,
);
