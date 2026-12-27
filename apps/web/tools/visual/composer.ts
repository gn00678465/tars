// The composer in Chromium (M5: brief D14, mobile-02, mobile-06, desktop-02), at desktop width
// with a mouse and at phone width with touch:
//   its text box is field-sizing: content: empty it is one line (24 px at least), it grows a
//   line's height with each line typed (two lines, four), up to 180 px (composer.css), then
//   scrolls inside;
//   a keyboard taking the bottom 40% of the screen (the viewport made shorter, as Chromium
//   cannot raise a real one) leaves the box and its send button on screen and pressable;
//   with no turn running, 送出 sends (turn.submit) and the box empties;
//   a turn of its own running, the send place is 停止 and 送出 is gone; the model button still
//   opens its menu there (D8 4): every model is off, the note says why, the effort slider is
//   there, and nothing is sent;
//   the / menu over a card in the dock, the open conversation's or another's: the selected row
//   is on top; the dock's buttons it covers are counted (the dock and the menu both sit above
//   the box, so it is told, not judged); Esc closes it, the focus stays in the box, and the
//   card's deny and approve are on top again.
// It fails on any CSP violation or page error (zod's eval probe left out, as csp.ts).
//   node tools/visual/composer.ts
// Needs Chromium (CHROMIUM, default /usr/bin/chromium). Writes to .visual/composer/.
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright-core";
import { resolveChromium } from "../chromium.ts";
import { sceneOf, WIDTHS } from "./overlays.ts";
import { buildTree, COLLECT, serve, takeStep, type Violation, zodProbe } from "./page.ts";
import { MODEL_BUTTON, NOW, SCENES } from "./scenes.ts";

const web = resolve(import.meta.dirname, "../..");
const dir = join(web, ".visual", "composer");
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
const round = (n: number) => Math.round(n * 10) / 10;

type Width = keyof typeof WIDTHS;
const BOX = ".composer .box";
const AREA = "#composer-input";
const SEND = '.composer button.send[type="submit"]';
const STOP = '.composer button.send[type="button"]';
const MENU = "#slash-menu";
const DOCK_BUTTONS = ".dock .approval .btns button";

/** The scene by its name's start, its own steps taken: the conversation open. */
async function opened(width: Width, name: string) {
  const n = sceneOf(name);
  const context = await browser.newContext({ ...WIDTHS[width], locale: "zh-TW" });
  await context.addInitScript(COLLECT);
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on("pageerror", (e) => failures.push(`${width}: page error: ${e.message}`));
  await page.clock.setFixedTime(NOW);
  await page.goto(`${url}/?scene=${n}`, { waitUntil: "load" });
  await page.waitForTimeout(300);
  const s = SCENES[n - 1];
  for (const step of (width === "phone" ? s?.phone : undefined) ?? s?.steps ?? [])
    await takeStep(page, step);
  await page.locator(AREA).waitFor();
  await page.waitForTimeout(300);
  return { context, page };
}

async function violations(page: Page, where: string) {
  const seen = (await page.evaluate(
    () => (globalThis as { cspSeen?: unknown[] }).cspSeen ?? [],
  )) as Violation[];
  for (const v of seen.filter((v) => !isProbe(v)))
    failures.push(`${where}: CSP ${JSON.stringify(v)}`);
}

const sent = (page: Page, kind: string) =>
  page.evaluate(
    (k) =>
      ((globalThis as { visualSent?: { kind: string }[] }).visualSent ?? []).filter(
        (m) => m.kind === k,
      ).length,
    kind,
  );

const box = (page: Page, selector: string) =>
  page.evaluate((s) => {
    const r = document.querySelector(s)?.getBoundingClientRect();
    return r === undefined ? null : { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
  }, selector);
type Box = NonNullable<Awaited<ReturnType<typeof box>>>;
const apart = (a: Box, b: Box) =>
  a.bottom <= b.top || b.bottom <= a.top || a.right <= b.left || b.right <= a.left;

/** Whether the middle of `selector` is the element itself, not something drawn over it. */
const onTop = (page: Page, selector: string) =>
  page.evaluate((s) => {
    const e = document.querySelector(s);
    const r = e?.getBoundingClientRect();
    if (e === null || r === undefined) return false;
    const at = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
    return at !== null && e.contains(at);
  }, selector);

async function grows(width: Width, where: string) {
  const { context, page } = await opened(width, "對話進行中");
  const area = page.locator(AREA);
  const read = () =>
    area.evaluate((e) => {
      const c = getComputedStyle(e);
      return {
        height: e.getBoundingClientRect().height,
        sizing: c.getPropertyValue("field-sizing"),
        max: c.maxHeight,
        line: Number.parseFloat(c.lineHeight),
        scrolls: e.scrollHeight > e.clientHeight,
      };
    });
  const empty = await read();
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `第 ${i + 1} 行`).join("\n");
  const at: number[] = [];
  for (const n of [2, 4, 12]) {
    await area.fill(lines(n));
    await page.waitForTimeout(100);
    at.push((await read()).height);
  }
  const full = await read();
  const [two, four, twelve] = at as [number, number, number];
  check(
    empty.sizing === "content" &&
      empty.max === "180px" &&
      Math.abs(empty.height - empty.line) <= 2 &&
      Math.abs(two - 2 * empty.line) <= 1 &&
      Math.abs(four - 4 * empty.line) <= 1 &&
      Math.abs(twelve - 180) <= 1 &&
      full.scrolls,
    `${where} 輸入框隨行數長高（field-sizing ${empty.sizing}，上限 ${empty.max}，行高 ${round(empty.line)}）：空白 ${round(empty.height)} px，2 行 ${round(two)}、4 行 ${round(four)}、12 行 ${round(twelve)} px，超過時在框內捲動：${full.scrolls}`,
  );
  await page.screenshot({ path: join(dir, `${width}-grow.png`) });

  // The keyboard: the bottom 40% of the screen gone.
  const v = WIDTHS[width].viewport;
  const short = Math.round(v.height * 0.6);
  await page.setViewportSize({ width: v.width, height: short });
  await page.waitForTimeout(300);
  await area.focus();
  const [b, send] = [await box(page, BOX), await box(page, SEND)];
  const seen = await onTop(page, SEND);
  check(
    b !== null && send !== null && b.top >= 0 && b.bottom <= short && send.bottom <= short && seen,
    `${where} 鍵盤佔掉下方 40%（視窗高 ${short} px）：輸入框 ${round(b?.top ?? -1)}–${round(b?.bottom ?? -1)} px，送出鈕底 ${round(send?.bottom ?? -1)} px，按得到：${seen}`,
  );
  await page.screenshot({ path: join(dir, `${width}-keyboard.png`) });
  await page.setViewportSize(v);

  // 送出 sends: the box empties.
  await area.fill("試送一則");
  await page.locator(SEND).click();
  await page.waitForTimeout(200);
  const after = await area.inputValue();
  const submits = await sent(page, "turn.submit");
  check(
    submits === 1 && after === "",
    `${where} 沒有回合在跑：送出鈕送出（turn.submit ${submits} 則），框清空：${after === ""}`,
  );
  await violations(page, where);
  await context.close();
}

/** The / menu open over the dock's card; then Esc. */
async function slashOverDock(page: Page, where: string, whose: string, file: string) {
  await page.locator(`${DOCK_BUTTONS} >> nth=0`).waitFor();
  await page.locator(AREA).fill("/");
  await page.locator(MENU).waitFor();
  const menu = await box(page, MENU);
  const shown = await onTop(page, `${MENU} .item.sel`);
  const buttons = await page.evaluate(
    (sel) =>
      [...document.querySelectorAll(sel)]
        .map((b) => b.getBoundingClientRect())
        .filter((r) => r.height > 0)
        .map((r) => ({ top: r.top, bottom: r.bottom, left: r.left, right: r.right })),
    DOCK_BUTTONS,
  );
  const card = await box(page, ".dock .approval");
  const covered = menu === null ? -1 : buttons.filter((r) => !apart(r, menu)).length;
  check(
    menu !== null && shown && card !== null,
    `${where} ${whose}的卡在 Dock 時開 / 選單：選單 ${round(menu?.top ?? -1)}–${round(menu?.bottom ?? -1)} px、卡 ${round(card?.top ?? -1)}–${round(card?.bottom ?? -1)} px，選取的那列在最上層：${shown}；被選單蓋住的卡上按鈕 ${covered}／${buttons.length} 個（選單是暫時的，Esc 就關）`,
  );
  await page.screenshot({ path: join(dir, `${file}-slash.png`) });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);
  const focus = await page.evaluate(() => document.activeElement?.id === "composer-input");
  const back = [
    await onTop(page, ".dock .approval .btns .deny"),
    await onTop(page, ".dock .approval .btns .act"),
  ];
  check(
    (await page.locator(MENU).count()) === 0 && focus && back.every(Boolean),
    `${where} Esc 關掉選單：焦點留在輸入框 ${focus}；卡的拒絕、允許又在最上層 ${JSON.stringify(back)}`,
  );
}

async function stops(width: Width, where: string) {
  const { context, page } = await opened(width, "回合狀態：等待核准");
  const names = await page
    .locator(".composer .tools button.send")
    .evaluateAll((bs) => bs.map((b) => b.textContent));
  const submit = await page.locator(SEND).count();
  const stop = await onTop(page, STOP);
  check(
    names.length === 1 && names[0] === "停止" && submit === 0 && stop,
    `${where} 自己的回合在跑：送出的位置是 ${JSON.stringify(names)}，送出鈕 ${submit} 顆，停止鈕按得到：${stop}`,
  );

  // The model menu opens while the turn runs: models off, the note, the slider (D8 4).
  await page.locator(MODEL_BUTTON).filter({ visible: true }).first().click();
  const menu = page.locator(".model-menu").filter({ visible: true }).first();
  await menu.waitFor();
  const items = await menu
    .locator("button.item")
    .evaluateAll((bs) => bs.map((b) => (b as HTMLButtonElement).disabled));
  // The note is the panel's foot, under the menu's body.
  const note = page.locator(".switch-banner").filter({ visible: true });
  const text = (await note.count()) === 0 ? "" : ((await note.first().textContent()) ?? "");
  const slider = await menu.locator('[aria-label="推理強度"]').count();
  check(
    items.length > 0 &&
      items.every(Boolean) &&
      text.includes("推理強度可隨時調整；已有內容的對話若要換模型，請點回覆下方的分叉鈕。") &&
      slider > 0,
    `${where} 回合進行中開模型選單：模型 ${items.length} 個全停用 ${items.every(Boolean)}，D8 第 4 點的說明 ${text.includes("推理強度可隨時調整")}，推理強度滑桿 ${slider}`,
  );
  await page.screenshot({ path: join(dir, `${width}-model-busy.png`) });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  check(
    (await sent(page, "turn.submit")) === 0,
    `${where} 開關模型選單沒有送出 turn.submit：${await sent(page, "turn.submit")}`,
  );

  await slashOverDock(page, where, "這個對話", `${width}-own`);
  await violations(page, where);
  await context.close();
}

/** Another conversation's card in the dock, the / menu opened under it. */
async function pinned(width: Width, where: string) {
  const { context, page } = await opened(width, "別的對話的待核准卡");
  const from = await page.locator(".dock .label.from").first().textContent();
  check(from?.startsWith("待核准，來自「") === true, `${where} 別的對話的卡在 Dock：「${from}」`);
  await slashOverDock(page, where, "別的對話", `${width}-other`);
  await violations(page, where);
  await context.close();
}

for (const width of ["desktop", "phone"] as const) {
  const where = width === "desktop" ? "桌面" : "手機";
  for (const run of [grows, stops, pinned]) {
    try {
      await run(width, where);
    } catch (e) {
      check(false, `${where} ${run.name}: ${(e as Error).message.split("\n")[0]}`);
    }
  }
}
await browser.close();
server.close();
for (const r of results) console.log(`ok   ${r}`);
for (const f of failures) console.log(`FAIL ${f}`);
console.log(`${results.length} ok, ${failures.length} failed`);
process.exitCode = failures.length === 0 ? 0 : 1;
