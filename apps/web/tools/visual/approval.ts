// The approval card in the dock (M5: brief D14 14.1 5 and 9, mobile-03, mobile-05,
// desktop-01) in Chromium, at desktop width with a mouse and keyboard and at phone width with
// touch, on the scene "核准卡：等待中，寫外部加任意主機" (the club's push writing outside to any
// host, its own turn waiting). What a script runs on is decided here; each check counts the
// decisions the page sent the local end (approval.decide), not what the card shows.
//   the buttons: 36 px tall and at the row's right on a desktop, 44 px tall and sharing the row
//   in halves on a phone; deny 拒絕（預設） first; a press does not move them; the keyboard's
//   focus ring shows; off (offline) the split goes grey; a press at each one's middle lands on it;
//   the card that comes has the focus on deny, never on approve; Tab goes deny, 允許一次, then
//   the caret 展開更多允許選項; no single key decides;
//   writing outside: 允許一次 on the warning fill, ● 高風險, 寫外部 and 任意主機（*） in the
//   warning colour; a destructive MCP call is warned the same, one only not marked read-only is
//   not; a script's 危險子指令 is a warning tag;
//   an approve button that is off (a decision on its way; offline) is native disabled and sends
//   nothing to a mouse click, a tap, the focus and Enter or Space, nor a click from script;
//   細節 closed shows the summary line whole and hides the argv and the grid; opening and closing
//   it moves no button up to where it was pressed;
//   a phone: deny and approve both in reach, and a tap on deny sends one denial;
//   decided (approved, denied, expired, cancelled; here or elsewhere): the card leaves the dock,
//   no button of it is left, and the thread keeps its record line (mobile-05's words).
// It fails on any CSP violation or page error (zod's eval probe left out, as csp.ts).
//   node tools/visual/approval.ts
// Needs Chromium (CHROMIUM, default /usr/bin/chromium). Writes to .visual/approval/.
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright-core";
import { resolveChromium } from "../chromium.ts";
import { sceneOf, WIDTHS } from "./overlays.ts";
import { buildTree, COLLECT, serve, takeStep, type Violation, zodProbe } from "./page.ts";
import { NOW, SCENES } from "./scenes.ts";

const web = resolve(import.meta.dirname, "../..");
const dir = join(web, ".visual", "approval");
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

type Width = keyof typeof WIDTHS;
const SCENE = sceneOf("核准卡：等待中，寫外部加任意主機");
const CARD = ".dock .approval";
const ROW = `${CARD} .btns`;
const DENY = `${ROW} .deny`;
const SPLIT = `${ROW} .split`;
const APPROVE = `${SPLIT} .act`;
/** The scene's card: the club's push (scenes.ts CLUB_CARD, any host added). */
const FIRST = "8b2e6d14-0c7f-4a93-b5e2-71d9a3f04c68";
const CONV = "c-club";

/** The club's conversation open, its turn waiting on the external-write card in the dock. */
async function opened(width: Width) {
  const context = await browser.newContext({ ...WIDTHS[width], locale: "zh-TW" });
  await context.addInitScript(COLLECT);
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on("pageerror", (e) => failures.push(`${width}: page error: ${e.message}`));
  await page.clock.setFixedTime(NOW);
  await page.goto(`${url}/?scene=${SCENE}`, { waitUntil: "load" });
  await page.waitForTimeout(300);
  const s = SCENES[SCENE - 1];
  for (const step of (width === "phone" ? s?.phone : undefined) ?? s?.steps ?? [])
    await takeStep(page, step);
  await page.locator(CARD).waitFor();
  await page.waitForTimeout(300);
  return { context, page };
}

const decisions = (page: Page) =>
  page.evaluate(
    (first) =>
      (
        (
          globalThis as {
            visualSent?: { kind: string; p: { decision?: string; approvalId?: string } }[];
          }
        ).visualSent ?? []
      )
        .filter((m) => m.kind === "approval.decide")
        .map((m) => `${m.p.decision}${m.p.approvalId === first ? "" : `@${m.p.approvalId}`}`),
    FIRST,
  ) as Promise<string[]>;

const push = (page: Page, m: unknown) =>
  page.evaluate((x) => (globalThis as { visualPush?: (m: unknown) => void }).visualPush?.(x), m);

/** The scene's card decided on another device: the dock is empty for the cards pushed next. */
async function clearFirst(page: Page) {
  await push(page, {
    kind: "approval.resolved",
    conv: CONV,
    p: { approvalId: FIRST, state: "approved", via: "remote", source: "other_device", at: NOW },
  });
  await page.locator(CARD).waitFor({ state: "detached" });
}

const script = (approvalId: string, more: object = {}) => ({
  approvalId,
  conv: CONV,
  hash: "c".repeat(64),
  action: "run_script",
  script: `demo-${approvalId}`,
  version: "1",
  summary: "測試用的腳本",
  effects: "read-only",
  domains: [],
  secret: null,
  argv: [],
  expiresAt: NOW + 4 * 60_000,
  ...more,
});
const mcp = (approvalId: string, reasons: string[]) => ({
  approvalId,
  conv: CONV,
  hash: "d".repeat(64),
  action: "mcp_call",
  server: "family-calendar",
  serverUrl: "https://cal.example.com/mcp",
  tool: `tool-${approvalId}`,
  description: "",
  arguments: "{}",
  reasons,
  toolsSha256: "e".repeat(64),
  pinnedSha256: "e".repeat(64),
  expiresAt: NOW + 4 * 60_000,
});

async function violations(page: Page, where: string) {
  const seen = (await page.evaluate(
    () => (globalThis as { cspSeen?: unknown[] }).cspSeen ?? [],
  )) as Violation[];
  for (const v of seen.filter((v) => !isProbe(v)))
    failures.push(`${where}: CSP ${JSON.stringify(v)}`);
}

/** The middle of `selector`, scrolled into view; and whether a press there lands on it. */
async function reach(page: Page, selector: string) {
  await page.locator(selector).first().scrollIntoViewIfNeeded();
  return page.evaluate((s) => {
    const e = document.querySelector(s);
    const r = e?.getBoundingClientRect();
    if (e === null || r === undefined) return null;
    const x = (r.left + r.right) / 2;
    const y = (r.top + r.bottom) / 2;
    const at = document.elementFromPoint(x, y);
    return {
      x,
      y,
      on: at !== null && e.contains(at),
      inside: r.top >= 0 && r.bottom <= innerHeight,
    };
  }, selector);
}

/** A CSS colour of a token, as the page computes it. */
const token = (page: Page, name: string) =>
  page.evaluate((n) => {
    const probe = document.createElement("span");
    probe.style.setProperty("color", `var(${n})`);
    document.body.append(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    return c;
  }, name);

/** Every way to press an approve button that is off; the decisions sent before and after. */
async function pressOff(page: Page, width: Width, where: string, why: string) {
  const mine = async () => (await decisions(page)).filter((d) => !d.includes("@"));
  const before = await mine();
  const off = await page
    .locator(APPROVE)
    .first()
    .evaluate((b) => ({
      disabled: (b as HTMLButtonElement).disabled,
      aria: b.getAttribute("aria-disabled"),
    }));
  const at = await reach(page, APPROVE);
  if (at !== null) {
    await page.mouse.click(at.x, at.y);
    if (width === "phone") await page.touchscreen.tap(at.x, at.y);
  }
  await page
    .locator(APPROVE)
    .first()
    .evaluate((b) => (b as HTMLButtonElement).focus());
  const holder = await page.evaluate(() => {
    const a = document.activeElement;
    if (a === null || a === document.body) return "頁面本身";
    const name = a.textContent || a.getAttribute("aria-label") || a.className;
    return `「${name.length > 24 ? `${name.slice(0, 24)}…` : name}」`;
  });
  for (const key of ["Enter", " "]) await page.keyboard.press(key);
  await page
    .locator(APPROVE)
    .first()
    .evaluate((b) => {
      b.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      (b as HTMLButtonElement).click();
    });
  await page.waitForTimeout(200);
  const after = await mine();
  check(
    off.disabled &&
      off.aria === null &&
      after.length === before.length &&
      !holder.startsWith("「允許一次") &&
      !holder.startsWith("「等待"),
    `${where} ${why}：允許鈕是原生 disabled（${off.disabled}，aria-disabled ${off.aria}），拿不到焦點（焦點在 ${holder}）；滑鼠${width === "phone" ? "、觸控" : ""}、Enter／Space、程式送的 click 之後，這張卡送出的決定 ${before.length} → ${after.length} 個`,
  );
}

/** The buttons' size, place and looks (14.1 5: 36 px at the right; a phone's 44 px halves). */
async function looks(width: Width, where: string) {
  const { context, page } = await opened(width);
  const read = (selector: string) =>
    page
      .locator(selector)
      .first()
      .evaluate((b) => {
        const c = getComputedStyle(b);
        const r = b.getBoundingClientRect();
        return {
          height: Math.round(r.height),
          width: r.width,
          top: r.top,
          left: r.left,
          right: r.right,
          translate: c.translate,
          transform: c.transform,
          shadow: c.boxShadow,
          background: c.backgroundColor,
          color: c.color,
          cursor: c.cursor,
        };
      });
  const [row, deny, split, approve] = [
    await read(ROW),
    await read(DENY),
    await read(SPLIT),
    await read(APPROVE),
  ];
  const tall = width === "desktop" ? 36 : 44;
  check(
    deny.height === tall && split.height === tall && approve.height === tall,
    `${where} 按鈕高：拒絕 ${deny.height}、允許分段鈕 ${split.height}（允許一次 ${approve.height}）px，應為 ${tall}`,
  );
  const gap = split.left - deny.right;
  const place =
    width === "desktop"
      ? Math.abs(split.right - row.right) < 1 && deny.left > row.left + row.width / 2 - 1
      : Math.abs(deny.left - row.left) < 1 &&
        Math.abs(split.right - row.right) < 1 &&
        Math.abs(deny.width - split.width) < 1;
  check(
    place && Math.abs(deny.top - split.top) < 1 && Math.round(gap) === 8,
    `${where} 排列：${width === "desktop" ? "靠右" : "平分一列"}，列 ${Math.round(row.left)}–${Math.round(row.right)}，拒絕 ${Math.round(deny.left)}–${Math.round(deny.right)}，允許 ${Math.round(split.left)}–${Math.round(split.right)}，拒絕在左、相隔 ${gap.toFixed(1)}px`,
  );
  // Pressed: held down on deny, let go elsewhere so nothing is decided.
  const at = await reach(page, DENY);
  await page.mouse.move(at?.x ?? 0, at?.y ?? 0);
  await page.mouse.down();
  await page.waitForTimeout(250);
  const held = await read(DENY);
  await page.mouse.move(2, 2);
  await page.mouse.up();
  check(
    held.top === deny.top && held.translate === "none" && held.transform === "none",
    `${where} 按住拒絕不位移：top ${deny.top} → ${held.top}，translate ${held.translate}，transform ${held.transform}`,
  );
  // The keyboard's focus on each: Tab away and back.
  await page.locator(DENY).first().focus();
  await page.keyboard.press("Tab");
  const approveRing = await read(APPROVE);
  const approveVisible = await page.evaluate(() =>
    document.activeElement?.matches(":focus-visible"),
  );
  await page.keyboard.press("Shift+Tab");
  const denyRing = await read(DENY);
  const denyVisible = await page.evaluate(() => document.activeElement?.matches(":focus-visible"));
  check(
    denyVisible === true &&
      approveVisible === true &&
      denyRing.shadow !== "none" &&
      approveRing.shadow !== "none",
    `${where} 鍵盤焦點環：拒絕 ${denyRing.shadow}（focus-visible ${denyVisible}），允許一次 ${approveRing.shadow}（focus-visible ${approveVisible}）`,
  );
  const hit = await page.evaluate(
    ([d, a]) =>
      [d, a].map((sel) => {
        const b = document.querySelector(sel as string) as HTMLElement;
        const r = b.getBoundingClientRect();
        const at = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
        return at !== null && b.contains(at);
      }),
    [DENY, APPROVE],
  );
  check(
    hit.every(Boolean),
    `${where} 按在拒絕與允許的中間各自落在自己身上：${JSON.stringify(hit)}`,
  );
  // Off: offline, the split is grey, the cursor says no.
  await push(page, { kind: "relay.status", p: { online: false } });
  await page.waitForTimeout(300);
  const off = await read(SPLIT);
  const offAct = await read(APPROVE);
  const [raised, fg3] = [await token(page, "--raised"), await token(page, "--fg-3")];
  check(
    off.background === raised && off.color === fg3 && offAct.cursor === "not-allowed",
    `${where} 停用的允許鈕：底色 ${off.background}（--raised ${raised}），字色 ${off.color}（--fg-3 ${fg3}），游標 ${offAct.cursor}`,
  );
  const sent = await decisions(page);
  check(sent.length === 0, `${where} 量外觀時沒有送出決定：${JSON.stringify(sent)}`);
  await page.screenshot({ path: join(dir, `${width}-off.png`) });
  await violations(page, where);
  await context.close();
}

async function focusAndLook(width: Width, where: string) {
  const { context, page } = await opened(width);
  // A card that comes now, as the local end sends it: the dock shows it, and its deny takes the
  // focus. The scene's card goes first, decided elsewhere, so the new one is the one shown.
  await clearFirst(page);
  await page
    .locator(".thread")
    .first()
    .click({ position: { x: 4, y: 4 } });
  await push(page, {
    kind: "approval.request",
    conv: CONV,
    p: {
      approval: script("ap-second", {
        effects: "external-write",
        domains: ["notify.example.com", "*"],
        secret: "club-bot-token",
        argv: ["post", "--dry-run"],
        allowConversation: true,
      }),
    },
  });
  await page.locator(CARD).waitFor();
  await page.waitForTimeout(400);
  const focused = await page.evaluate(() => document.activeElement?.textContent ?? "");
  check(focused === "拒絕（預設）", `${where} 卡出現後焦點在「${focused}」，不是允許`);
  // Tab from there: approve next, then the caret; Shift+Tab twice back to deny.
  const tabs: string[] = [];
  for (let i = 0; i < 2; i++) {
    await page.keyboard.press("Tab");
    tabs.push(
      await page.evaluate(() => {
        const a = document.activeElement;
        return a?.closest(".approval") == null
          ? "（卡外）"
          : a.textContent || a.getAttribute("aria-label") || "";
      }),
    );
  }
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Shift+Tab");
  const back = await page.evaluate(() => document.activeElement?.textContent ?? "");
  check(
    tabs[0] === "允許一次" && tabs[1] === "展開更多允許選項" && back === "拒絕（預設）",
    `${where} Tab 順序：拒絕 → ${tabs.join(" → ")}；Shift+Tab 兩次回到「${back}」`,
  );
  // No single key decides: the keys pressed with the focus on the card's text.
  await page.locator(`${CARD} .sum`).first().click();
  for (const key of ["y", "n", "a", "d", "Enter", " "]) await page.keyboard.press(key);
  const keyed = await decisions(page);
  check(
    keyed.length === 0,
    `${where} 焦點在卡的文字上按 y n a d Enter Space：送出的決定 ${keyed.length} 個`,
  );
  await context.close();
}

/** Writing outside on the scene's card, then the other kinds of risk one by one. */
async function warns(width: Width, where: string) {
  const { context, page } = await opened(width);
  const warn = await token(page, "--warn");
  const look = () =>
    page.evaluate((card) => {
      const c = document.querySelector(card);
      const split = c?.querySelector(".btns .split");
      const act = split?.querySelector(".act");
      const risk = c?.querySelector(".risk");
      const tags = [...(c?.querySelectorAll(".sum .tag") ?? [])].map((t) => ({
        text: t.textContent,
        warn: t.classList.contains("w"),
        color: getComputedStyle(t).color,
      }));
      const any = c?.querySelector(".sum .target-pill.any");
      return {
        act: act?.textContent ?? "",
        ext: split?.classList.contains("ext") === true,
        fill: split === null || split === undefined ? "" : getComputedStyle(split).backgroundColor,
        risk: risk?.textContent ?? "",
        riskColor: risk === null || risk === undefined ? "" : getComputedStyle(risk).color,
        tags,
        any: any === null || any === undefined ? null : any.textContent,
        anyColor: any === null || any === undefined ? "" : getComputedStyle(any).borderColor,
      };
    }, CARD);
  const ext = await look();
  const effect = ext.tags.find((t) => t.text === "寫外部");
  check(
    ext.act === "允許一次" &&
      ext.ext &&
      ext.fill === warn &&
      ext.risk === "高風險" &&
      ext.riskColor === warn &&
      effect?.warn === true &&
      effect.color === warn &&
      ext.any === "任意主機（*）" &&
      ext.anyColor === warn,
    `${where} 寫外部：「${ext.act}」底色 ${ext.fill}（警告色 ${warn}），「${ext.risk}」${ext.riskColor}，影響「${effect?.text}」${effect?.color}，目標「${ext.any}」框 ${ext.anyColor}`,
  );
  await page.screenshot({ path: join(dir, `${width}-card.png`) });
  await clearFirst(page);
  const kinds: [string, unknown, (l: Awaited<ReturnType<typeof look>>) => boolean][] = [
    [
      "MCP 標示會刪改（destructive）：允許鈕警告色、高風險",
      mcp("ap-mcp-hi", ["destructive"]),
      (l) => l.ext && l.fill === warn && l.risk === "高風險",
    ],
    [
      "MCP 只是沒有標示唯讀：允許鈕不是警告色、中風險",
      mcp("ap-mcp-mid", ["not_read_only"]),
      (l) => !l.ext && l.fill !== warn && l.risk === "中風險",
    ],
    [
      "腳本的危險子指令：「危險子指令」是警告小標",
      script("ap-danger", { effects: "local-write", dangerous: true }),
      (l) => l.tags.some((t) => t.text === "危險子指令" && t.warn && t.color === warn),
    ],
  ];
  for (const [what, approval, ok] of kinds) {
    const id = (approval as { approvalId: string }).approvalId;
    await push(page, { kind: "approval.request", conv: CONV, p: { approval } });
    await page.locator(CARD).waitFor();
    await page.waitForTimeout(150);
    const l = await look();
    check(
      ok(l),
      `${where} ${what}：「${l.act}」底色 ${l.fill}，「${l.risk}」，小標 ${JSON.stringify(l.tags.map((t) => `${t.text}${t.warn ? "(w)" : ""}`))}`,
    );
    await push(page, {
      kind: "approval.resolved",
      conv: CONV,
      p: { approvalId: id, state: "cancelled", via: "abort", at: NOW },
    });
    await page.locator(CARD).waitFor({ state: "detached" });
  }
  check(
    (await decisions(page)).length === 0,
    `${where} 看警示時沒有送出決定：${JSON.stringify(await decisions(page))}`,
  );
  await violations(page, where);
  await context.close();
}

/** Approve once, then while it is on its way nothing sends a second; its result, a record. */
async function approve(width: Width, where: string) {
  const { context, page } = await opened(width);
  const reachDeny = await reach(page, DENY);
  const reachApprove = await reach(page, APPROVE);
  check(
    reachDeny?.on === true && reachApprove?.on === true && reachDeny.inside && reachApprove.inside,
    `${where} 拒絕與允許在畫面內按得到：拒絕 ${reachDeny?.on}、允許 ${reachApprove?.on}`,
  );
  await page.locator(APPROVE).first().click();
  await page.waitForTimeout(200);
  const first = await decisions(page);
  check(
    first.length === 1 && first[0] === "approved",
    `${where} 按一次允許一次：送出 ${JSON.stringify(first)}`,
  );
  await pressOff(page, width, where, "決定送出中");
  await push(page, {
    kind: "approval.resolved",
    conv: CONV,
    p: { approvalId: FIRST, state: "approved", via: "remote", source: "this", at: NOW },
  });
  await page.waitForTimeout(300);
  const left = await page.locator(CARD).count();
  const line = await page.locator(".thread .record").allTextContents();
  check(
    left === 0 && line.some((t) => t.includes("已核准並放行執行 · club-notify")),
    `${where} 核准的結果來了：Dock 的卡 ${left} 張，對話串的紀錄行 ${JSON.stringify(line)}`,
  );
  await violations(page, where);
  await context.close();
}

async function offline(width: Width, where: string) {
  const { context, page } = await opened(width);
  await push(page, { kind: "relay.status", p: { online: false } });
  await page.waitForTimeout(300);
  const reason = await page.locator(`${CARD} p.note[role="status"]`).first().textContent();
  check(reason !== null && reason !== "", `${where} 離線：卡上說明「${reason}」`);
  await pressOff(page, width, where, "離線");
  check((await decisions(page)).length === 0, `${where} 離線：整段沒有送出任何決定`);
  await violations(page, where);
  await context.close();
}

async function tapDeny(where: string) {
  const { context, page } = await opened("phone");
  const at = await reach(page, DENY);
  if (at !== null) await page.touchscreen.tap(at.x, at.y);
  await page.waitForTimeout(200);
  const sent = await decisions(page);
  check(
    at?.on === true && sent.length === 1 && sent[0] === "denied",
    `${where} 觸控點一下拒絕：送出 ${JSON.stringify(sent)}`,
  );
  await violations(page, where);
  await context.close();
}

/** Each way a card ends: it leaves the dock, no button of it is left, a record line stays. */
async function resolved(width: Width, where: string) {
  const { context, page } = await opened(width);
  await clearFirst(page);
  const ends = [
    ["approved", "remote", "other_device", "已由其他裝置核准執行 · demo-ap-done-0"],
    ["denied", "remote", "this", "已拒絕，未執行 demo-ap-done-1"],
    ["expired", "timeout", undefined, "分鐘內沒有回應，未執行"],
    ["cancelled", "abort", undefined, "回合已中止，未執行"],
  ] as const;
  const seen: string[] = [];
  let ok = true;
  for (const [i, [state, via, source, words]] of ends.entries()) {
    const approvalId = `ap-done-${i}`;
    await push(page, { kind: "approval.request", conv: CONV, p: { approval: script(approvalId) } });
    await page.locator(CARD).waitFor();
    await page.waitForTimeout(150);
    const waiting = await page.locator(`${CARD} .btns button`).count();
    await push(page, {
      kind: "approval.resolved",
      conv: CONV,
      p: { approvalId, state, via, at: NOW, ...(source === undefined ? {} : { source }) },
    });
    await page.waitForTimeout(200);
    const cards = await page.locator(CARD).count();
    const buttons = await page.locator(".dock button").count();
    const lines = await page.locator(".thread .record").allTextContents();
    const line = lines.find((t) => t.includes(words));
    ok &&= waiting >= 2 && cards === 0 && buttons === 0 && line !== undefined;
    seen.push(
      `${state}：等待時 ${waiting} 顆鈕 → Dock 卡 ${cards}、鈕 ${buttons}，紀錄「${line}」`,
    );
  }
  check(ok, `${where} 四種結束：${seen.join("；")}`);
  check(
    (await decisions(page)).length === 0,
    `${where} 別處決定的卡沒有從這頁送出決定：${JSON.stringify(await decisions(page))}`,
  );
  await violations(page, where);
  await context.close();
}

/**
 * 細節 closed: the summary says effect, hosts and secret in sight, the argv and the grid do not
 * show. Opening and closing it moves neither deciding button up to where it was pressed.
 */
async function details(width: Width, where: string) {
  const { context, page } = await opened(width);
  const rects = () =>
    page.evaluate(
      (sel) => {
        const r = (s: string) => {
          const b = document.querySelector(s)?.getBoundingClientRect();
          return b === undefined ? null : [b.left, b.top, b.width, b.height].map(Math.round);
        };
        return [r(sel.deny), r(sel.approve)];
      },
      { deny: DENY, approve: APPROVE },
    );
  const summary = page.locator(`${CARD} .sum`).first();
  const text = (await summary.isVisible()) ? ((await summary.textContent()) ?? "") : "";
  const whole = await summary.evaluate((e) => e.scrollWidth <= e.clientWidth + 1);
  const argv = await page.locator(`${CARD} ol.argv`).first().isVisible();
  const grid = await page.locator(`${CARD} dl.grid`).first().isVisible();
  check(
    text.includes("寫外部") &&
      text.includes("目標") &&
      text.includes("金鑰") &&
      whole &&
      !argv &&
      !grid,
    `${where} 細節收合時：摘要看得到且完整「${text}」（${whole}），argv 看得到 ${argv}，屬性格子看得到 ${grid}`,
  );
  const toggle = page.locator(`${CARD} button.toggle`).first();
  /** Presses 細節 where it is; then, is that point on a deciding button? */
  const press = async () => {
    const t = await toggle.boundingBox();
    const at = { x: (t?.x ?? 0) + (t?.width ?? 0) / 2, y: (t?.y ?? 0) + (t?.height ?? 0) / 2 };
    await page.mouse.click(at.x, at.y);
    await page.waitForTimeout(200);
    const r = await rects();
    const under = r.some(
      (b) =>
        b !== null && at.x >= b[0] && at.x <= b[0] + b[2] && at.y >= b[1] && at.y <= b[1] + b[3],
    );
    return { r, under };
  };
  const before = await rects();
  const opened_ = await press();
  const shown =
    (await page.locator(`${CARD} dl.grid`).first().isVisible()) &&
    (await page.locator(`${CARD} ol.argv`).first().isVisible());
  const note = await page.locator(`${CARD} .details .note`).first().textContent();
  const closed = await press();
  const trail = `${JSON.stringify(before)} → ${JSON.stringify(opened_.r)} → ${JSON.stringify(closed.r)}`;
  check(
    !opened_.under &&
      !closed.under &&
      shown &&
      note === "無單鍵快捷鍵 · 預設焦點在拒絕" &&
      before.every((r) => r !== null),
    `${where} 開關細節後，按下細節的那一點不在拒絕或允許上：${trail}；展開後 argv 與屬性格子看得到 ${shown}，「${note}」`,
  );
  const tops = [before, opened_.r, closed.r].map((r) => r.map((b) => b?.[1] ?? 0));
  check(
    tops[1]!.every((t, i) => t >= tops[0]![i]! - 1) &&
      tops[2]!.every((t, i) => t >= tops[0]![i]! - 1),
    `${where} 開關細節，拒絕與允許不往上移：${trail}`,
  );
  const sent = await decisions(page);
  check(sent.length === 0, `${where} 開關細節沒有送出決定：${JSON.stringify(sent)}`);
  await violations(page, where);
  await context.close();
}

for (const width of ["desktop", "phone"] as const) {
  const where = width === "desktop" ? "桌面" : "手機";
  for (const run of [looks, focusAndLook, warns, approve, offline, resolved, details]) {
    try {
      await run(width, where);
    } catch (e) {
      check(false, `${where} ${run.name}: ${(e as Error).message.split("\n")[0]}`);
    }
  }
}
try {
  await tapDeny("手機");
} catch (e) {
  check(false, `手機 tapDeny: ${(e as Error).message.split("\n")[0]}`);
}
await browser.close();
server.close();
for (const r of results) console.log(`ok   ${r}`);
for (const f of failures) console.log(`FAIL ${f}`);
console.log(`${results.length} ok, ${failures.length} failed`);
process.exitCode = failures.length === 0 ? 0 : 1;
