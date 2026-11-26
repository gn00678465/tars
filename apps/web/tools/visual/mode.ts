// The approval mode (M5 story 3) in Chromium: the status sheet's switch and the composer's mark,
// in the scenes 核准模式…, at phone and desktop width, in the dark and the light scheme, and at
// 200% (desktop at half its CSS width, twice the pixels; a phone at 320 CSS px, WCAG's reflow).
//   Auto is said in words (核准模式：Auto), whole and on the screen; Manual has no mark;
//   the switch's aria-pressed follows status; the rule is said whole;
//   the tool step Auto let run says 自動核准（依 #…） in words, whole, not hidden from a reader;
//   the mark takes no width from the toolbar: the model's button is as wide as in Manual;
//   by keyboard: Shift+Tab from the text box reaches the mark (a line above the box), Enter opens the sheet with the focus in
//   it, Tab reaches Manual before Auto, and Space on Manual sends approval.mode manual.
// It fails on any CSP violation or page error (zod's eval probe left out, as csp.ts).
//   node tools/visual/mode.ts [--out <dir>]
// Needs Chromium (CHROMIUM, default /usr/bin/chromium). Writes to .visual/mode/ or --out.
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium, type BrowserContextOptions, type Page } from "playwright-core";
import { conv, drawer, sceneOf, STATUS_PHONE, WIDTHS } from "./overlays.ts";
import { buildTree, COLLECT, serve, type Violation, zodProbe } from "./page.ts";
import { AUTO_BASIS, NOW } from "./scenes.ts";

const { values: args } = parseArgs({ options: { out: { type: "string" } } });
const web = resolve(import.meta.dirname, "../..");
const dir = join(web, ".visual", "mode");
const shots = args.out ?? dir;
mkdirSync(shots, { recursive: true });
await buildTree(web, dir, true);
const { url, server } = await serve(dir);
const { isProbe } = zodProbe(dir, url);
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium",
  headless: true,
});
const failures: string[] = [];
const results: string[] = [];
const check = (ok: boolean, what: string) => (ok ? results : failures).push(what);

const RULE = "Auto：同一對話內已核准過的相同動作不再詢問；寫到外部或使用金鑰的動作仍會詢問";
const MARK = ".composer-mode";
const SWITCH = ".approval-mode button";
const DESKTOP_STATUS = "header .sg-btn.desktop-only";

const LOOKS: Record<string, BrowserContextOptions> = {
  phone: WIDTHS.phone,
  desktop: WIDTHS.desktop,
  "desktop-200": { viewport: { width: 640, height: 400 }, deviceScaleFactor: 2 },
  "phone-320": { viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true },
};
/** Under 768 CSS px the page lays out as on a phone: the list in a drawer, the short button. */
const phoneLike = (look: string) => look !== "desktop";

/** Whether an element is shown whole: not clipped by its own box nor past the screen's edge. */
const whole = (page: Page, sel: string) =>
  page
    .locator(sel)
    .first()
    .evaluate((e) => {
      const r = e.getBoundingClientRect();
      return (
        e.scrollWidth <= e.clientWidth + 1 &&
        r.left >= 0 &&
        r.right <= document.documentElement.clientWidth + 1 &&
        r.width > 0
      );
    });
const wider = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

async function opened(scene: string, look: string, scheme: "dark" | "light") {
  const context = await browser.newContext({
    ...LOOKS[look],
    colorScheme: scheme,
    reducedMotion: "reduce",
    locale: "zh-TW",
    timezoneId: "Asia/Taipei",
  });
  await context.addInitScript(COLLECT);
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on("pageerror", (e) => failures.push(`${scene} ${look}: page error: ${e.message}`));
  await page.clock.setFixedTime(NOW);
  await page.goto(`${url}/?scene=${sceneOf(scene)}`, { waitUntil: "load" });
  await page.waitForTimeout(400);
  return { context, page };
}

const openBackup = async (page: Page, look: string) => {
  if (phoneLike(look)) await page.locator(drawer).click();
  await page.locator(conv("整理 NAS 備份腳本")).first().click();
  await page.waitForTimeout(300);
};
const openSheet = async (page: Page, look: string) => {
  await page
    .locator(phoneLike(look) ? STATUS_PHONE : DESKTOP_STATUS)
    .first()
    .click();
  await page.waitForTimeout(500);
};
const pressed = (page: Page) =>
  page
    .locator(SWITCH)
    .evaluateAll((bs) => bs.map((b) => `${b.textContent}:${b.getAttribute("aria-pressed")}`));
const violations = async (page: Page, where: string) => {
  const seen = (await page.evaluate(
    () => (globalThis as { cspSeen?: unknown[] }).cspSeen ?? [],
  )) as Violation[];
  for (const v of seen.filter((x) => !isProbe(x)))
    failures.push(`${where}: CSP ${JSON.stringify(v)}`);
};

/** The model button's width beside the send button, in CSS px. */
const modelWidth = (page: Page) =>
  page
    .locator(".composer-toolbar-right .run-seg")
    .first()
    .evaluate((e) => Math.round(e.getBoundingClientRect().width));

for (const scheme of ["dark", "light"] as const) {
  for (const look of Object.keys(LOOKS)) {
    const at = `${scheme} ${look}`;
    let manualModel = -1;
    {
      const { context, page } = await opened("核准模式 Manual", look, scheme);
      await openBackup(page, look);
      check((await page.locator(MARK).count()) === 0, `${at} Manual：輸入列沒有標示`);
      check(
        (await page.locator(".tool-step-auto").count()) === 0,
        `${at} Manual：工具卡沒有自動核准標示`,
      );
      manualModel = await modelWidth(page);
      await openSheet(page, look);
      check(
        (await pressed(page)).join(",") === "Manual:true,Auto:false",
        `${at} Manual：開關 ${(await pressed(page)).join("、")}`,
      );
      await page.locator(".approval-mode").scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(shots, `manual-sheet-${scheme}-${look}.png`) });
      await violations(page, `${at} Manual sheet`);
      await context.close();
    }
    // The composer: Auto's mark, on a line of its own.
    {
      const { context, page } = await opened("核准模式 Auto：輸入列", look, scheme);
      await openBackup(page, look);
      const mark = page.locator(MARK);
      check(
        (await mark.textContent()) === "核准模式：Auto",
        `${at} Auto：輸入列有文字「${await mark.textContent()}」`,
      );
      check(await whole(page, MARK), `${at} Auto：標示完整、在畫面內`);
      const autoModel = await modelWidth(page);
      check(
        autoModel === manualModel,
        `${at} Auto：模型按鈕寬度與 Manual 相同（${autoModel} / ${manualModel}）`,
      );
      check((await wider(page)) <= 0, `${at} Auto：頁面沒有比畫面寬（${await wider(page)}px）`);
      await page.screenshot({ path: join(shots, `auto-composer-${scheme}-${look}.png`) });
      await violations(page, `${at} Auto composer`);
      await context.close();
    }
    // The tool step Auto let run: said in words, whole, read by a screen reader.
    {
      const { context, page } = await opened("核准模式 Auto：自動核准的工具卡", look, scheme);
      if (phoneLike(look)) await page.locator(drawer).click();
      await page.locator(conv("NAS 備份正式跑")).first().click();
      await page.waitForTimeout(400);
      const step = page.locator(".tool-step-auto");
      await step.scrollIntoViewIfNeeded();
      check(
        (await step.textContent()) === `自動核准（依 #${AUTO_BASIS.slice(-8)}）`,
        `${at} 工具卡：「${await step.textContent()}」`,
      );
      check(await whole(page, ".tool-step-auto"), `${at} 工具卡：標示完整、在畫面內`);
      check(
        await step.evaluate((e) => e.closest('[aria-hidden="true"], [inert]') === null),
        `${at} 工具卡：標示不在 aria-hidden 或 inert 裡`,
      );
      check(
        (await page.locator(".tool-step").count()) === 2 &&
          (await page.locator(".tool-step-auto").count()) === 1,
        `${at} 工具卡：只有自動放行的那一張有標示`,
      );
      check((await wider(page)) <= 0, `${at} 工具卡：頁面沒有比畫面寬`);
      await page.screenshot({ path: join(shots, `auto-step-${scheme}-${look}.png`) });
      await violations(page, `${at} Auto step`);
      await context.close();
    }
    {
      const { context, page } = await opened("核准模式 Auto：狀態面板", look, scheme);
      if (!phoneLike(look)) await openBackup(page, look);
      await openSheet(page, look);
      check(
        (await pressed(page)).join(",") === "Manual:false,Auto:true",
        `${at} Auto：開關 ${(await pressed(page)).join("、")}`,
      );
      const rule = page.locator(".approval-mode-note", { hasText: "Auto：" });
      check((await rule.textContent()) === RULE, `${at} Auto：說明句完整`);
      check(await whole(page, ".approval-mode-note"), `${at} 說明句沒有被截斷`);
      for (const n of [1, 2])
        check(await whole(page, `${SWITCH}:nth-child(${n})`), `${at} 開關第 ${n} 顆完整`);
      await page.locator(".approval-mode").scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(shots, `auto-sheet-${scheme}-${look}.png`) });
      await violations(page, `${at} Auto sheet`);
      await context.close();
    }
  }
}

// By keyboard, at desktop width: from the text box to the mark, into the sheet, to the switch.
{
  const { context, page } = await opened("核准模式 Auto：輸入列", "desktop", "dark");
  await openBackup(page, "desktop");
  await page.locator("#composer-input").focus();
  await page.keyboard.press("Shift+Tab");
  const onMark = await page.evaluate(() => document.activeElement?.className ?? "");
  check(onMark.includes("composer-mode"), `鍵盤：輸入框之前一個是標示（${onMark}）`);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(500);
  const inSheet = await page.evaluate(
    () => document.activeElement?.closest('[role="dialog"]') != null,
  );
  check(inSheet, "鍵盤：Enter 開啟狀態面板，焦點在面板裡");
  const order: string[] = [];
  for (let i = 0; i < 30 && order.length < 2; i++) {
    const t = await page.evaluate(() => {
      const a = document.activeElement;
      return a?.closest(".approval-mode") == null ? undefined : (a.textContent ?? "");
    });
    if (t !== undefined && !order.includes(t)) order.push(t);
    if (order.length < 2) await page.keyboard.press("Tab");
  }
  check(order.join(",") === "Manual,Auto", `鍵盤：Tab 依序到 ${order.join("、")}`);
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Space");
  await page.waitForTimeout(200);
  const sent = await page.evaluate(() =>
    ((globalThis as { visualSent?: { kind: string; p: unknown }[] }).visualSent ?? [])
      .filter((m) => m.kind === "approval.mode")
      .map((m) => JSON.stringify(m.p)),
  );
  check(sent.join() === '{"mode":"manual"}', `鍵盤：在 Manual 按空白鍵送出 ${sent.join()}`);
  await page.screenshot({ path: join(shots, "keyboard-focus-manual.png") });
  await violations(page, "keyboard");
  await context.close();
}

await browser.close();
server.close();
for (const r of results) console.log(`ok   ${r}`);
for (const f of failures) console.log(`FAIL ${f}`);
console.log(`${results.length} ok, ${failures.length} failed; screenshots in ${shots}`);
process.exitCode = failures.length === 0 ? 0 : 1;
