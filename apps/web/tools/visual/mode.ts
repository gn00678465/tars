// The composer's bottom row and its menus (M5: desktop-01, mobile-07, 07b, 08; M5-D18) in
// Chromium, in the scenes 核准模式…, 推理強度選單 and the two Auto steps, at phone and desktop
// width, at 320 CSS px (WCAG's reflow), at 200% (desktop at half its CSS width, twice the pixels)
// and on a short phone (sheets that must scroll), with the system asking for dark and for light
// (the M5 page is dark either way):
//   left to right the mode pill, the model-and-effort pill, (room), the round send button; the
//   mode has its shield on a desktop and not on a phone, the model reads `Sonnet 5.5 · med` on a
//   desktop and `Sonnet · med` on a phone, its aria-label the whole name; each is on the screen,
//   the name whole but at 320 px, where the ring and microphone keep their room and it ends in an
//   ellipsis (said, as are the pill's widths there); send is round, 32 px on a desktop and 44 px
//   on a phone, at the row's right, the pills 44 px tall on a phone; the page is dark and no wider
//   than the screen; the row's widths are said;
//   the mode pill says Manual or Auto in words; its menu (a popover over it on a desktop, a sheet
//   on a phone) has Manual, Auto and 全面放行 with their rules, the one in use checked;
//   全面放行 asks first: the confirm's focus on 取消（預設）, which sends nothing, nor Esc; 開啟全面放行
//   sends one conv.access.set { full: true };
//   the model popover opens upward on a desktop, 340 px, with the effort slider and its levels,
//   its models off with BOUND_NOTE in a conversation with content; a phone gets a sheet whose
//   body scrolls to the slider (the prototype's 36 px track, 32 px thumb), and closes on Esc with
//   the focus back;
//   the step Auto let run has its record line, 已由自動核准（依 #…）執行 or 已由自動核准（唯讀子指令
//   …）執行, in words with its shield, on the screen (one line, an ellipsis when narrow, said), not
//   hidden from a reader, opening the call;
//   by keyboard: Tab from the text box reaches the mode, then the model, on to send; Enter on the
//   mode opens its menu with the focus on its 關閉 (every M5 panel's first control), Tab reaches
//   the mode in use, the arrows and Enter pick another, sent once; the slider moves by arrow keys
//   and says its level, and the model pill follows.
// It fails on any CSP violation or page error (zod's eval probe left out, as csp.ts).
//   node tools/visual/mode.ts [--out <dir>]
// Needs Chromium (CHROMIUM, default /usr/bin/chromium). Writes to .visual/mode/ or --out.
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium, type BrowserContextOptions, type Page } from "playwright-core";
import { resolveChromium } from "../chromium.ts";
import { conv, drawer, sceneOf, WIDTHS } from "./overlays.ts";
import { buildTree, COLLECT, serve, type Violation, zodProbe } from "./page.ts";
import { AUTO_BASIS, COMPOSER, LISTED_BASIS, MODE_BUTTON, MODEL_BUTTON, NOW } from "./scenes.ts";

const { values: args } = parseArgs({ options: { out: { type: "string" } } });
const web = resolve(import.meta.dirname, "../..");
const dir = join(web, ".visual", "mode");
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
const measured: string[] = [];
const check = (ok: boolean, what: string) => (ok ? results : failures).push(what);

/** The mode menu's options as RunSetupMenus.tsx words them (mobile-07). */
const MODES = [
  "Manual每次執行寫入／外部或須核准的動作都先問你",
  "Auto這個對話裡你核准過的相同動作，不再出卡",
  "全面放行這個對話一律直接執行，不出核准卡。危險操作仍會問你（例如 MCP 破壞性或定義變更、危險子指令）",
];
const BOUND_NOTE = "推理強度可隨時調整；已有內容的對話若要換模型，請點回覆下方的分叉鈕。";
const CAMP = "秋季露營裝備清單";
const SEND = ".composer .tools .send";
const SLIDER = '[aria-label="推理強度"]';

const LOOKS: Record<string, BrowserContextOptions> = {
  phone: WIDTHS.phone,
  desktop: WIDTHS.desktop,
  "desktop-200": { viewport: { width: 640, height: 400 }, deviceScaleFactor: 2 },
  "phone-320": { viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true },
  "phone-short": { viewport: { width: 375, height: 480 }, isMobile: true, hasTouch: true },
};
/** Under 768 CSS px the page lays out as on a phone: the list in a drawer, sheets for menus. */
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
const box = (page: Page, sel: string) =>
  page
    .locator(sel)
    .first()
    .evaluate((e) => {
      const r = e.getBoundingClientRect();
      return { l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width, h: r.height };
    });
/** Whether an element's text is cut by its own box (an ellipsis). */
const clipped = (page: Page, sel: string) =>
  page
    .locator(sel)
    .first()
    .evaluate((e) => e.scrollWidth > e.clientWidth + 1);
const focused = (page: Page) =>
  page.evaluate(
    () =>
      document.activeElement?.getAttribute("aria-label") ??
      document.activeElement?.textContent ??
      "",
  );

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

const openConv = async (page: Page, look: string, title = CAMP) => {
  if (phoneLike(look)) await page.locator(drawer).click();
  await page.locator(conv(title)).first().click();
  await page.waitForTimeout(300);
};
const violations = async (page: Page, where: string) => {
  const seen = (await page.evaluate(
    () => (globalThis as { cspSeen?: unknown[] }).cspSeen ?? [],
  )) as Violation[];
  for (const v of seen.filter((x) => !isProbe(x)))
    failures.push(`${where}: CSP ${JSON.stringify(v)}`);
};
const sent = (page: Page, kind: string) =>
  page.evaluate(
    (k) =>
      ((globalThis as { visualSent?: { kind: string; p: unknown }[] }).visualSent ?? [])
        .filter((m) => m.kind === k)
        .map((m) => JSON.stringify(m.p)),
    kind,
  );

/** The bottom row: order, whole, send round and at the right, nothing squeezed. */
async function row(page: Page, look: string, at: string) {
  const mode = await box(page, MODE_BUTTON);
  const model = await box(page, MODEL_BUTTON);
  const send = await box(page, SEND);
  const bar = await box(page, ".composer .tools");
  check(
    mode.r <= model.l && model.r <= send.l,
    `${at} 由左到右：核准（${Math.round(mode.l)}–${Math.round(mode.r)}）→ 模型（${Math.round(model.l)}–${Math.round(model.r)}）→ 送出（${Math.round(send.l)}–${Math.round(send.r)}）`,
  );
  check(bar.r - send.r <= 12, `${at} 送出鈕在最右（離列尾 ${Math.round(bar.r - send.r)}px）`);
  const size = phoneLike(look) ? 44 : 32;
  const radius = await page
    .locator(`${SEND} .disc`)
    .evaluate((e) => getComputedStyle(e).borderRadius);
  check(
    Math.round(send.w) === size && Math.round(send.h) === size && radius === "50%",
    `${at} 送出鈕 ${Math.round(send.w)}×${Math.round(send.h)}、圓形（要 ${size}；圓角 ${radius}）`,
  );
  // M5-D18: the shield on a desktop's mode pill, none on a phone's; the model's name shortened.
  const icons = await page.locator(`${MODE_BUTTON} svg`).count();
  check(
    icons === (phoneLike(look) ? 1 : 2),
    `${at} 核准鈕${phoneLike(look) ? "沒有" : "有"}盾牌（${icons} 個圖示）`,
  );
  const name = (await page.locator(`${MODEL_BUTTON} .ell`).textContent()) ?? "";
  check(
    name === (phoneLike(look) ? "Sonnet · med" : "Sonnet 5.5 · med"),
    `${at} 模型鈕寫「${name}」`,
  );
  // At 320 px the toolbar's ring and microphone keep their 80 px and the model's name gives way
  // with an ellipsis (composer.css .pill .ell); its aria-label still says it whole.
  const narrow = look === "phone-320";
  const named = narrow ? await clipped(page, `${MODEL_BUTTON} .ell`) : false;
  if (narrow)
    measured.push(`${at}：模型名稱${named ? "以刪節號截斷" : "完整"}（aria-label 有全名）`);
  else check(await whole(page, `${MODEL_BUTTON} .ell`), `${at} 模型名稱完整、在畫面內`);
  check(
    (await page.locator(MODEL_BUTTON).getAttribute("aria-label"))?.startsWith(
      `模型 ${phoneLike(look) ? "Sonnet" : "Sonnet 5.5"}，推理強度 med`,
    ) === true,
    `${at} 模型鈕的 aria-label 有全名`,
  );
  for (const [sel, what] of [
    [MODEL_BUTTON, "模型按鈕"],
    [MODE_BUTTON, "核准按鈕"],
    [SEND, "送出鈕"],
  ] as const)
    check(await whole(page, sel), `${at} ${what}完整、在畫面內`);
  if (phoneLike(look))
    check(
      Math.round(mode.h) >= 44 && Math.round(model.h) >= 44,
      `${at} 核准、模型鈕可按高度 ${Math.round(mode.h)}、${Math.round(model.h)}（≥44）`,
    );
  check((await wider(page)) <= 0, `${at} 頁面沒有比畫面寬（${await wider(page)}px）`);
  const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  check(bg === "rgb(22, 22, 22)", `${at} 底色是深色 --bg（${bg}）`);
  measured.push(
    `${at}：列寬 ${Math.round(bar.w)}，核准 ${Math.round(mode.w)}，模型 ${Math.round(model.w)}，送出 ${Math.round(send.w)}，模型到送出之間 ${Math.round(send.l - model.r)}`,
  );
  return { model: Math.round(model.w) };
}

/** The mode menu open: its options, the one in use checked, and where it opened. */
async function modeMenu(page: Page, look: string, at: string, using: number) {
  await page.locator(MODE_BUTTON).click();
  await page.waitForTimeout(400);
  const items = await page
    .locator(".mode-menu [role=radio]")
    .evaluateAll((bs) => bs.map((b) => `${b.textContent}:${b.getAttribute("aria-checked")}`));
  const want = MODES.map((m, i) => `${m}:${i === using}`);
  check(items.join("|") === want.join("|"), `${at} 核准選單 ${items.join("、")}`);
  if (phoneLike(look)) {
    const popup = await box(page, "[data-slot=drawer-popup]");
    const vh = LOOKS[look]?.viewport?.height ?? 0;
    check(
      popup.t >= 0 && popup.b <= vh + 1,
      `${at} 核准面板在畫面內（${Math.round(popup.t)}–${Math.round(popup.b)} / ${vh}）`,
    );
    check(await whole(page, ".mode-menu [role=radio]:nth-child(3)"), `${at} 全面放行一列完整`);
  } else {
    const menu = await box(page, "[data-slot=popover-content]");
    const button = await box(page, MODE_BUTTON);
    check(menu.b <= button.t, `${at} 核准選單往上展開`);
    check(menu.t >= 0, `${at} 核准選單頂端在畫面內（${Math.round(menu.t)}）`);
  }
}

for (const scheme of ["dark", "light"] as const) {
  for (const look of Object.keys(LOOKS)) {
    const at = `${scheme} ${look}`;
    let manualModel = -1;
    // Manual: the row, then the mode's menu; 全面放行 asks, cancelled, then confirmed.
    {
      const { context, page } = await opened("核准模式 Manual：選單", look, scheme);
      await openConv(page, look);
      check(
        (await page.locator(MODE_BUTTON).getAttribute("aria-label")) === "核准模式：Manual",
        `${at} Manual：核准鈕念「核准模式：Manual」`,
      );
      manualModel = (await row(page, look, `${at} Manual`)).model;
      await modeMenu(page, look, at, 0);
      await page.screenshot({ path: join(shots, `manual-menu-${scheme}-${look}.png`) });
      await page.locator('.mode-menu [role=radio]:has-text("全面放行")').click();
      await page.waitForTimeout(400);
      const title = page.locator("#full-access-title");
      check(
        (await title.isVisible()) && (await focused(page)) === "取消（預設）",
        `${at} 全面放行先問：確認視窗開著，焦點在「${await focused(page)}」`,
      );
      check(
        await whole(page, '.confirm-acts .btn:has-text("開啟全面放行")'),
        `${at} 確認視窗的「開啟全面放行」完整、在畫面內`,
      );
      await page.screenshot({ path: join(shots, `full-confirm-${scheme}-${look}.png`) });
      await page.keyboard.press("Enter");
      await page.waitForTimeout(300);
      check(
        !(await title.isVisible()) && (await sent(page, "conv.access.set")).length === 0,
        `${at} 取消（預設）：視窗關閉，沒有送出 conv.access.set`,
      );
      await page.locator(MODE_BUTTON).click();
      await page.waitForTimeout(300);
      await page.locator('.mode-menu [role=radio]:has-text("全面放行")').click();
      await page.waitForTimeout(300);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
      check(
        !(await title.isVisible()) && (await sent(page, "conv.access.set")).length === 0,
        `${at} Esc：視窗關閉，沒有送出 conv.access.set`,
      );
      await page.locator(MODE_BUTTON).click();
      await page.waitForTimeout(300);
      await page.locator('.mode-menu [role=radio]:has-text("全面放行")').click();
      await page.waitForTimeout(300);
      await page.locator('.confirm-acts .btn:has-text("開啟全面放行")').click();
      await page.waitForTimeout(300);
      const full = await sent(page, "conv.access.set");
      check(
        full.join() === '{"full":true}',
        `${at} 開啟全面放行：送出一次 conv.access.set ${full.join()}`,
      );
      await violations(page, `${at} Manual menu`);
      await context.close();
    }
    // Auto: the pill says it; the model pill is as wide as in Manual.
    {
      const { context, page } = await opened("核准模式 Auto：輸入列", look, scheme);
      await openConv(page, look);
      check(
        (await page.locator(MODE_BUTTON).textContent())?.includes("Auto") === true &&
          (await page.locator(MODE_BUTTON).getAttribute("aria-label")) === "核准模式：Auto",
        `${at} Auto：核准鈕寫著 Auto，念「核准模式：Auto」`,
      );
      const { model } = await row(page, look, `${at} Auto`);
      // At 320 px the name gives way to the wider Manual pill: said, not judged.
      if (look === "phone-320")
        measured.push(`${at} Auto：模型按鈕寬 ${model}，Manual 時 ${manualModel}`);
      else
        check(
          model === manualModel,
          `${at} Auto：模型按鈕寬度與 Manual 相同（${model} / ${manualModel}）`,
        );
      await modeMenu(page, look, `${at} Auto`, 1);
      await page.screenshot({ path: join(shots, `auto-row-${scheme}-${look}.png`) });
      await violations(page, `${at} Auto row`);
      await context.close();
    }
    // The model popover: upward on a desktop with the slider; a sheet on a phone.
    {
      const { context, page } = await opened("推理強度選單", look, scheme);
      await openConv(page, look);
      const label = await page.locator(MODEL_BUTTON).getAttribute("aria-label");
      check(label?.includes("，推理強度 ") === true, `${at} 模型鈕念「${label}」`);
      await page.locator(MODEL_BUTTON).click();
      await page.waitForTimeout(500);
      const slider = page.locator(SLIDER);
      check((await slider.count()) === 1, `${at} 面板裡有推理強度滑桿`);
      // The camping conversation has content: its model is fixed, the effort still set (D8 4).
      const models = await page.locator(".model-menu .item").count();
      const off = await page.locator(".model-menu .item:disabled").count();
      check(
        models > 0 &&
          off === models &&
          (await page.locator(".switch-banner").textContent()) === BOUND_NOTE,
        `${at} 已有內容的對話：${off}/${models} 個模型停用，底部寫換模型要分叉`,
      );
      check(
        (await page.locator(".effort .elabels").textContent()) === "lowmedhighxhigh",
        `${at} 滑桿下的等級「${await page.locator(".effort .elabels").textContent()}」`,
      );
      if (phoneLike(look)) {
        const popup = await box(page, "[data-slot=drawer-popup]");
        const vh = LOOKS[look]?.viewport?.height ?? 0;
        check(
          popup.t >= 0 && popup.b <= vh + 1,
          `${at} 模型面板在畫面內（${Math.round(popup.t)}–${Math.round(popup.b)} / ${vh}）`,
        );
        const body = page.locator("[data-slot=drawer-popup] .sheet-body");
        const scroll = await body.evaluate((e) => ({
          over: e.scrollHeight > e.clientHeight,
          y: getComputedStyle(e).overflowY,
        }));
        check(
          !scroll.over || scroll.y === "auto" || scroll.y === "scroll",
          `${at} 面板內容${scroll.over ? `比面板高，可捲動（overflow-y ${scroll.y}）` : "放得下"}`,
        );
        await page
          .locator("[data-slot=drawer-popup] .effort")
          .evaluate((e) => e.scrollIntoView({ block: "nearest" }));
        await page.waitForTimeout(200);
        const control = await box(page, "[data-slot=drawer-popup] .pslider");
        // The prototype's thick track (mobile-08): 36 px with a 32 px thumb. M5-D14's 44 px
        // list has no slider; it is past WCAG 2.5.8's 24 px.
        const thumb = await box(page, "[data-slot=drawer-popup] .pthumb");
        check(
          control.h >= 36 && thumb.h >= 32 && control.t >= popup.t && control.b <= popup.b + 1,
          `${at} 捲到滑桿：軌高 ${Math.round(control.h)}（≥36）、滑塊 ${Math.round(thumb.h)}（≥32），在面板內`,
        );
        // Past the sheet's last control Base UI passes its own guard (an aria-hidden span) and
        // wraps to the first: measured, not failed, as before M5.
        const behind: string[] = [];
        for (let i = 0; i < 25; i++) {
          await page.keyboard.press("Tab");
          const a = await page.evaluate(() => {
            const e = document.activeElement;
            if (e === null || e === document.body || e.closest("[data-slot=drawer-popup]") !== null)
              return undefined;
            return e.getAttribute("aria-hidden") === "true" && e.tagName === "SPAN"
              ? undefined
              : `${e.tagName}${e.getAttribute("aria-label") ?? e.textContent?.slice(0, 10) ?? ""}`;
          });
          if (a !== undefined) behind.push(a);
        }
        measured.push(`${at} 面板 Tab 25 次碰到面板後面的控制項 ${behind.length} 次`);
        await page.screenshot({ path: join(shots, `model-sheet-${scheme}-${look}.png`) });
        await page.keyboard.press("Escape");
        await page.waitForTimeout(400);
        check(
          (await page.locator("[data-slot=drawer-popup]").count()) === 0 &&
            (await page.evaluate(
              (s) => document.activeElement === document.querySelector(s),
              MODEL_BUTTON,
            )),
          `${at} Esc 關閉面板，焦點回到模型鈕`,
        );
      } else {
        const card = await box(page, "[data-slot=popover-content]");
        const button = await box(page, MODEL_BUTTON);
        check(
          card.b <= button.t && card.t >= 0 && Math.round(card.w) === 340,
          `${at} 模型 popover 往上展開、在畫面內、寬 ${Math.round(card.w)}（340）`,
        );
        const before = await slider.getAttribute("aria-valuetext");
        await slider.focus();
        await page.keyboard.press("ArrowLeft");
        await page.waitForTimeout(150);
        const after = await slider.getAttribute("aria-valuetext");
        const pill = (await page.locator(`${MODEL_BUTTON} .ell`).textContent()) ?? "";
        check(
          after !== null && after !== before && pill.endsWith(` · ${after}`),
          `${at} 方向鍵：滑桿 ${before} → ${after}，按鈕寫「${pill}」`,
        );
        await page.screenshot({ path: join(shots, `model-card-${scheme}-${look}.png`) });
        await page.keyboard.press("Escape");
        await page.waitForTimeout(300);
        check(
          (await page.locator("[data-slot=popover-content]").count()) === 0 &&
            (await page.evaluate(
              (s) => document.activeElement === document.querySelector(s),
              MODEL_BUTTON,
            )),
          `${at} Esc 關閉 popover，焦點回到模型鈕`,
        );
      }
      await violations(page, `${at} model card`);
      await context.close();
    }
    // The step Auto let run: its record line in the turn says so in words (M5: 已由…執行, the
    // timeline folded above it), whole, read by a screen reader; on an approval (#…) or on the
    // owner's list in config.toml. Opened, the step it was for.
    for (const [scene, title, said, shot] of [
      [
        "核准模式 Auto：自動核准的工具卡",
        "讀書會通知再送一次",
        `已由自動核准（依 #${AUTO_BASIS.slice(-8)}）執行`,
        "auto-step",
      ],
      [
        "核准模式 Auto：唯讀子指令自動核准的工具卡",
        "帳本餘額",
        `已由自動核准（唯讀子指令 ${LISTED_BASIS.slice("allowlist:".length)}）執行`,
        "listed-step",
      ],
    ] as const) {
      if (look === "phone-short") continue;
      const { context, page } = await opened(scene, look, scheme);
      await openConv(page, look, title);
      const line = page.locator(".record").filter({ hasText: said });
      check((await line.count()) === 1, `${at} 紀錄行：「${said}」`);
      await line.scrollIntoViewIfNeeded();
      check(
        (await line.locator("svg.lucide-shield-check").count()) === 1,
        `${at} 紀錄行：有盾牌圖示`,
      );
      // One line (thread.css .record .what): on a narrow screen it ends in an ellipsis, and its
      // words are all in the button for a reader; opened, the call says the rest.
      const what = line.locator(".what");
      const lb = await box(page, `.record:has-text("${said}")`);
      check(
        (await what.textContent()) === said &&
          lb.l >= 0 &&
          lb.r <= (await page.evaluate(() => document.documentElement.clientWidth)) + 1,
        `${at} 紀錄行：在畫面內，文字全在`,
      );
      measured.push(
        `${at} ${shot} 紀錄行${(await clipped(page, `.record:has-text("${said}") .what`)) ? "以刪節號截斷" : "一行放得下"}`,
      );
      check(
        await line.evaluate((e) => e.closest('[aria-hidden="true"], [inert]') === null),
        `${at} 紀錄行：不在 aria-hidden 或 inert 裡`,
      );
      check((await wider(page)) <= 0, `${at} 紀錄行：頁面沒有比畫面寬`);
      await line.click();
      await page.waitForTimeout(200);
      check(
        (await line.getAttribute("aria-expanded")) === "true" &&
          (await page
            .locator(".record-wrap pre, .record-wrap .tool-step-body, .record-wrap [id]")
            .count()) > 0,
        `${at} 紀錄行：按下展開那次呼叫`,
      );
      await page.screenshot({ path: join(shots, `${shot}-${scheme}-${look}.png`) });
      await violations(page, `${at} ${shot}`);
      await context.close();
    }
  }
}

// By keyboard, at desktop width: the text box, the mode, the model, on to send; the mode's menu.
{
  const { context, page } = await opened("核准模式 Auto：輸入列", "desktop", "dark");
  await openConv(page, "desktop");
  await page.locator(COMPOSER).fill("嗨");
  await page.locator(COMPOSER).focus();
  const order: string[] = [];
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press("Tab");
    order.push(await focused(page));
    if (order.at(-1) === "送出") break;
  }
  check(
    order[0] === "核准模式：Auto" &&
      order[1]?.startsWith("模型 ") === true &&
      order.at(-1) === "送出",
    `鍵盤：Tab 依序 ${order.join("、")}`,
  );
  await page.locator(MODE_BUTTON).focus();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(400);
  // Every M5 panel puts the focus on its first control, the head's 關閉 (Panel.tsx); the radio
  // group is one Tab stop, on the mode in use.
  check(
    (await focused(page)) === "關閉" &&
      (await page.evaluate(
        () => document.activeElement?.closest("[data-slot=popover-content]") !== null,
      )),
    `鍵盤：Enter 開核准選單，焦點在面板裡的「${await focused(page)}」`,
  );
  await page.keyboard.press("Tab");
  check(
    (await page.evaluate(() => document.activeElement?.getAttribute("aria-checked"))) === "true" &&
      (await page.evaluate(() => document.activeElement?.textContent ?? "")).startsWith("Auto"),
    `鍵盤：再按 Tab 到目前的 Auto（${await focused(page)}）`,
  );
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(200);
  const modes = await sent(page, "approval.mode");
  check(modes.join() === '{"mode":"manual"}', `鍵盤：選 Manual 送出 ${modes.join()}`);
  await page.screenshot({ path: join(shots, "keyboard-mode.png") });
  await violations(page, "keyboard");
  await context.close();
}

await browser.close();
server.close();
for (const r of results) console.log(`ok   ${r}`);
for (const m of measured) console.log(`寬度 ${m}`);
for (const f of failures) console.log(`FAIL ${f}`);
console.log(`${results.length} ok, ${failures.length} failed; screenshots in ${shots}`);
process.exitCode = failures.length === 0 ? 0 : 1;
