// The M5 dock's pager (D14, The Dock Rule) as a browser lays it out, at a desktop's and a
// phone's width: what jsdom cannot show. Every card that waits is in the dock above the
// composer, one shown at a time: two or more page behind ‹ n／m › (44 px arrows on a phone, 36 px
// on a desktop, as desktop-01 and 02 draw them); a card from another conversation says where it
// is from and has 跳至該對話 (and, on a phone, × to fold it). On the scene "別的對話的待核准卡"
// (the reading club's card while the roasting conversation is open), cards are pushed to it:
// - one card: no pager, 待核准，來自「…」 and 跳至該對話 at the size of its width, × on a phone
//   only; the risk and the summary in sight, the focus on 拒絕（預設）; the body's fade only when
//   there is more below;
// - two: the arrows' size and order, ‹ off at 1／2 and › at 2／2, no wrapping; a card changed to
//   starts at its body's top, and a press where the last one's 允許一次 was is held 1000 ms, then
//   sent. Decided, the card stays shown, its buttons off, saying 等待結果…, and the focus on no
//   button; its result in, it leaves and the other takes its place, held 1000 ms as well. Before
//   M5 a decided card stayed in the pager with ×; in M5 it leaves and the thread keeps its line;
// - decided by Enter: the card's frame has its focus ring, whole on all four sides (the dock
//   clips nothing of it); an arrow off reads at 4.5:1 on the card, deny's words on deny at 4.5:1;
//   on a desktop an arrow on hover has a fill of its own and a press does not move it (M5 has no
//   pressed fill: the M4 check of one is gone);
// - eleven, a long script name: the pager row stays one line with 1／11 … 11／11 whole, and the
//   page is no wider than the screen (M5 has no script line nor 寫外部 tag in the pager);
// - three, the second reading only and the third writing outside: 允許一次 in the warning colour
//   only on the third, 高風險 said in words (M5 has no per-arrow counts);
// - a phone, one card whose 細節 is taller than its body: the body scrolls to its end, and the
//   pager and both buttons stay on the screen.
//   node tools/visual/pager.ts
// Needs Chromium (CHROMIUM, default /usr/bin/chromium). Writes to .visual/pager/.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { WireApproval } from "@tars/protocol";
import { type Browser, chromium, type Page } from "playwright-core";
import { resolveChromium } from "../chromium.ts";
import { buildTree, COLLECT, serve, takeStep, type Violation, zodProbe } from "./page.ts";
import { approval, NOW, SCENES } from "./scenes.ts";

const web = resolve(import.meta.dirname, "../..");
const dir = join(web, ".visual", "pager");
const shots = join(dir, "shots");
await buildTree(web, join(dir, "build"), true);
mkdirSync(shots, { recursive: true });
const { url, server } = await serve(join(dir, "build"));
const { isProbe } = zodProbe(join(dir, "build"), url);
const scene = SCENES.findIndex((s) => s.name === "別的對話的待核准卡") + 1;
if (scene === 0) throw new Error("no scene 別的對話的待核准卡");
/** The scene's own card: the first in the dock. */
const FIRST = (SCENES[scene - 1]?.pushes?.[0]?.p as { approval?: WireApproval })?.approval;
if (FIRST === undefined) throw new Error("the scene pushes no card");

const browser: Browser = await chromium.launch({
  executablePath: resolveChromium(),
  headless: true,
});
const WIDTHS = [
  { name: "desktop", viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false },
  { name: "phone", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
] as const;

/** The scene's card is the first; these come after it, in order. */
const EXTRA = {
  "c-other": { ...approval("c-other"), effects: "read", domains: [], secret: null },
  "c-fts": { ...approval("c-fts"), script: "fts-tokenize" },
};
/** A card of many arguments: 細節 opened, taller than the body's min(300px, 38dvh). */
const TALL = {
  ...approval("c-old"),
  argv: Array.from({ length: 40 }, (_, i) => `--arg-${i}=${"x".repeat(12)}`),
};

const DOCK = "section.dock";
const CARD = `${DOCK} .dock-page`;
const PREV = `${CARD} [aria-label="上一張"]`;
const NEXT = `${CARD} [aria-label="下一張"]`;
const NUM = `${CARD} .pager .num`;
const BODY = `${CARD} .cbody`;
const DENY = `${CARD} button.deny`;
const APPROVE = `${CARD} .split .act`;

const bad: string[] = [];
let checks = 0;
const check = (name: string, ok: boolean, got: unknown) => {
  checks += 1;
  if (!ok) bad.push(`${name}: ${JSON.stringify(got)}`);
  console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${JSON.stringify(got)}`);
};

const push = (page: Page, a: object & { conv: string }) =>
  page.evaluate((m) => (globalThis as { visualPush?: (m: unknown) => void }).visualPush?.(m), {
    kind: "approval.request",
    conv: a.conv,
    p: { approval: a },
  });

type Width = {
  name: string;
  viewport: { width: number; height: number };
  isMobile: boolean;
  hasTouch: boolean;
};
async function open(w: Width, more: (object & { conv: string })[]) {
  const context = await browser.newContext({
    viewport: w.viewport,
    deviceScaleFactor: 1,
    isMobile: w.isMobile,
    hasTouch: w.hasTouch,
    colorScheme: "dark",
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(`error: ${e.message}`));
  await page.addInitScript(COLLECT);
  await page.clock.install({ time: NOW });
  await page.clock.pauseAt(NOW + 1_000);
  await page.goto(`${url}/?scene=${scene}`, { waitUntil: "load" });
  await page.clock.runFor(400);
  // The roasting conversation, open (on a phone, through the drawer).
  const s = SCENES[scene - 1];
  for (const step of (w.hasTouch ? s?.phone : undefined) ?? s?.steps ?? []) {
    await takeStep(page, step);
    await page.clock.runFor(400);
  }
  for (const a of more) await push(page, a);
  await page.clock.runFor(300);
  return { context, page, problems };
}

const violations = async (page: Page) =>
  (
    (await page.evaluate(
      () => (globalThis as { cspSeen?: unknown[] }).cspSeen ?? [],
    )) as Violation[]
  )
    .filter((v) => !isProbe(v))
    .map((v) => `CSP: ${v.directive} ${v.blocked}`);

const box = async (page: Page, sel: string) => {
  const b = await page.locator(sel).first().boundingBox();
  if (b === null) throw new Error(`no ${sel}`);
  return b;
};
const num = (page: Page) => page.locator(NUM).textContent();
const off = (page: Page, sel: string) =>
  page.locator(sel).evaluate((e) => e.hasAttribute("data-disabled"));
/** What is under a point: a button's text and whether it is off, or nothing. */
const under = (page: Page, [x, y]: [number, number]) =>
  page.evaluate(
    ([x, y]) => {
      const b = document.elementFromPoint(x, y)?.closest("button");
      if (b == null) return "no button";
      const isOff = b.disabled || b.getAttribute("aria-disabled") === "true";
      return `${b.textContent?.trim()}${isOff ? " (off)" : ""}`;
    },
    [x, y] as [number, number],
  );
/** A screenshot's pixels, RGBA, decoded in a page of its own. */
async function pixels(png: Buffer) {
  const page = await browser.newPage();
  const got = await page.evaluate(async (b64) => {
    const i = new Image();
    i.src = `data:image/png;base64,${b64}`;
    await i.decode();
    const c = new OffscreenCanvas(i.width, i.height).getContext("2d");
    if (c === null) throw new Error("no canvas");
    c.drawImage(i, 0, 0);
    const d = c.getImageData(0, 0, i.width, i.height);
    return { width: d.width, height: d.height, data: [...d.data] };
  }, png.toString("base64"));
  await page.close();
  return got;
}
/** A corner of a screenshot, k times as big, pixel for pixel: a ring 2 px wide, to be seen. */
async function zoom(png: Buffer, at: Box, k: number, path: string) {
  const page = await browser.newPage();
  const out = await page.evaluate(
    async ([b64, at, k]) => {
      const i = new Image();
      i.src = `data:image/png;base64,${b64}`;
      await i.decode();
      const canvas = new OffscreenCanvas(at.width * k, at.height * k);
      const c = canvas.getContext("2d");
      if (c === null) throw new Error("no canvas");
      c.imageSmoothingEnabled = false;
      c.drawImage(i, at.x, at.y, at.width, at.height, 0, 0, at.width * k, at.height * k);
      const blob = await canvas.convertToBlob({ type: "image/png" });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let s = "";
      for (const b of bytes) s += String.fromCharCode(b);
      return btoa(s);
    },
    [png.toString("base64"), at, k] as const,
  );
  await page.close();
  writeFileSync(path, Buffer.from(out, "base64"));
}
/** WCAG contrast of two sRGB colours, 0–255 channels. */
const contrast = (a: number[], b: number[]) => {
  const lum = (c: number[]) => {
    const [r, g, bl] = c.map((v) => {
      const x = v / 255;
      return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};
/** An element's computed colour as sRGB, through a canvas (Chromium gives oklch as written). */
const colorOf = (page: Page, sel: string) =>
  page.locator(sel).evaluate((e) => {
    const c = new OffscreenCanvas(1, 1).getContext("2d");
    if (c === null) throw new Error("no canvas");
    c.fillStyle = getComputedStyle(e).color;
    c.fillRect(0, 0, 1, 1);
    return [...c.getImageData(0, 0, 1, 1).data].slice(0, 3);
  });
type Box = { x: number; y: number; width: number; height: number };
const sent = (page: Page) =>
  page.evaluate(() =>
    ((globalThis as { visualSent?: { kind: string; p: unknown }[] }).visualSent ?? [])
      .filter((m) => m.kind === "approval.decide")
      .map((m) => {
        const p = m.p as { approvalId: string; decision: string };
        return `${p.decision}@${p.approvalId}`;
      }),
  );

const pressAt = async (page: Page, touch: boolean, spot: [number, number]) => {
  if (touch) await page.touchscreen.tap(...spot);
  else await page.mouse.click(...spot);
};
const center = (b: Box): [number, number] => [b.x + b.width / 2, b.y + b.height / 2];
/** Whether a box is inside the viewport. */
const onScreen = (w: Width, b: Box | null) =>
  b !== null &&
  b.y >= 0 &&
  b.y + b.height <= w.viewport.height &&
  b.x >= 0 &&
  b.x + b.width <= w.viewport.width;

for (const w of WIDTHS) {
  const phone = w.hasTouch;
  // One card from another conversation: no pager, where it is from, 跳至該對話.
  {
    const { context, page, problems } = await open(w, []);
    const pager = await page.locator(NUM).count();
    const arrows = await page.locator(`${PREV}, ${NEXT}`).count();
    const origin = await page.locator(`${CARD} .label.from`).textContent();
    const jump = await box(page, `${CARD} button:has-text("跳至該對話")`);
    const foldAt = page.locator(`${CARD} [aria-label="收合為通知條"]`);
    const fold = (await foldAt.count()) === 0 ? null : await foldAt.boundingBox();
    check(
      `${w.name} one card: no pager, 待核准，來自「讀書會十二月選書」`,
      pager === 0 && arrows === 0 && origin === "待核准，來自「讀書會十二月選書」",
      { pager, arrows, origin },
    );
    check(
      `${w.name} one card: 跳至該對話 ${phone ? "44" : "36"} px tall, × ${phone ? "44×44" : "absent"}`,
      jump.height === (phone ? 44 : 36) &&
        (phone ? fold !== null && fold.width >= 44 && fold.height >= 44 : fold === null),
      { jump: jump.height, fold: fold === null ? null : [fold.width, fold.height] },
    );
    await page.screenshot({ path: join(shots, `${w.name}-1-one.png`) });
    for (const p of [...problems, ...(await violations(page))]) bad.push(`${w.name} one: ${p}`);
    await context.close();
  }

  // Changed to by ›, card 2 is held 1000 ms: pressed at once, nothing; 1000 ms on, it is sent.
  {
    const { context, page, problems } = await open(w, [EXTRA["c-other"]]);
    await page.locator(NEXT).click();
    await page.locator(APPROVE).scrollIntoViewIfNeeded();
    const at = center(await box(page, APPROVE));
    await pressAt(page, phone, at);
    const atOnce = await sent(page);
    await page.clock.runFor(1_000);
    await pressAt(page, phone, at);
    const later = await sent(page);
    const want = `approved@${EXTRA["c-other"].approvalId}`;
    check(
      `${w.name} changed to: 允許一次 at once is held, 1000 ms on it is sent`,
      atOnce.length === 0 && later.length === 1 && later[0] === want,
      { atOnce, later },
    );
    for (const p of [...problems, ...(await violations(page))]) bad.push(`${w.name} held: ${p}`);
    await context.close();
  }

  // Two cards.
  {
    const { context, page, problems } = await open(w, [EXTRA["c-other"]]);
    const [prev, next, n, jump] = await Promise.all(
      [PREV, NEXT, NUM, `${CARD} button:has-text("跳至該對話")`].map((sel) => box(page, sel)),
    );
    const size = phone ? 44 : 36;
    check(
      `${w.name} two: arrows ${size}×${size}`,
      [prev!, next!].every((b) => b.width === size && b.height === size),
      [prev!, next!].map((b) => [b.width, b.height]),
    );
    check(
      `${w.name} two: ‹, 1／2, › in a row, left of 跳至該對話`,
      prev!.x < n!.x &&
        n!.x < next!.x &&
        next!.x + next!.width <= jump!.x &&
        Math.abs(center(prev!)[1] - center(next!)[1]) < 1,
      { prev: prev!.x, num: n!.x, next: next!.x, jump: jump!.x },
    );
    const startOk =
      (await num(page)) === "1／2" && (await off(page, PREV)) && !(await off(page, NEXT));
    check(`${w.name} two: starts at 1／2, ‹ off and › on`, startOk, await num(page));
    await page.screenshot({ path: join(shots, `${w.name}-2-first.png`) });

    // ‹ at the first does nothing: no wrapping to the last. Forced: it is off.
    await page.locator(PREV).click({ force: true });
    check(`${w.name} two: ‹ at the first stays`, (await num(page)) === "1／2", await num(page));

    // 細節 opened and the body scrolled to its end, then changed: the second starts at its body's
    // top, and a press where the first's 允許一次 was is held.
    await page.locator(`${CARD} .toggle`).click();
    await page.locator(BODY).evaluate((e) => {
      e.scrollTop = e.scrollHeight;
    });
    await page.locator(APPROVE).scrollIntoViewIfNeeded();
    const spot = center(await box(page, APPROVE));
    await page.locator(NEXT).click();
    await page.clock.runFor(100);
    const top = await page.locator(BODY).evaluate((e) => e.scrollTop);
    check(`${w.name} two: changed to, the card starts at its body's top`, top === 0, top);
    await pressAt(page, phone, spot);
    const held = await sent(page);
    check(
      `${w.name} two: pressed where card 1's 允許一次 was, at once: nothing sent`,
      held.length === 0,
      { there: await under(page, spot), held },
    );
    check(
      `${w.name} two: at the last, › off`,
      (await num(page)) === "2／2" && (await off(page, NEXT)),
      { num: await num(page), next: await off(page, NEXT) },
    );
    await page.locator(NEXT).click({ force: true });
    check(`${w.name} two: › at the last stays`, (await num(page)) === "2／2", await num(page));
    await page.screenshot({ path: join(shots, `${w.name}-3-second.png`) });

    // Back to the first, decided at its 允許一次: it stays shown, waiting for its result.
    await page.locator(PREV).click();
    await page.clock.runFor(1_000);
    await page.locator(APPROVE).scrollIntoViewIfNeeded();
    const press = center(await box(page, APPROVE));
    await pressAt(page, phone, press);
    await page.clock.runFor(300);
    const waiting = {
      num: await num(page),
      status: await page.locator(`${CARD} .tags .tag`).textContent(),
      deny: await page.locator(DENY).isDisabled(),
      approve: await page.locator(APPROVE).isDisabled(),
      sent: await sent(page),
    };
    check(
      `${w.name} two: decided, it stays shown at 1／2, 等待結果…, both buttons off`,
      waiting.num === "1／2" &&
        waiting.status === "等待結果…" &&
        waiting.deny &&
        waiting.approve &&
        JSON.stringify(waiting.sent) === JSON.stringify([`approved@${FIRST.approvalId}`]),
      waiting,
    );
    const focus = await page.evaluate(() => {
      const a = document.activeElement;
      return a?.tagName === "BUTTON" ? `button ${a.textContent?.trim()}` : (a?.className ?? "");
    });
    check(`${w.name} two: decided, the focus is on no button`, !focus.startsWith("button"), focus);
    await page.screenshot({ path: join(shots, `${w.name}-4-decided.png`) });
    // Its result in: it leaves, the other is put in its place, and is held 1000 ms too.
    await page.evaluate(
      (m) => (globalThis as { visualPush?: (m: unknown) => void }).visualPush?.(m),
      {
        kind: "approval.resolved",
        p: { approvalId: FIRST.approvalId, state: "approved", via: "remote" },
      },
    );
    await page.clock.runFor(300);
    const left = {
      pager: await page.locator(NUM).count(),
      ids: await page.locator(`${CARD} .ids`).textContent(),
      under: await under(page, press),
    };
    await pressAt(page, phone, press);
    const after = await sent(page);
    check(
      `${w.name} two: its result in, the other alone in its place, a press there at once held`,
      left.pager === 0 &&
        left.ids?.includes(EXTRA["c-other"].approvalId.slice(-8)) === true &&
        after.length === 1,
      { ...left, sent: after },
    );
    await page.screenshot({ path: join(shots, `${w.name}-5-left.png`) });
    for (const p of [...problems, ...(await violations(page))]) bad.push(`${w.name} two: ${p}`);
    await context.close();
  }

  // The focus ring of the card's frame after a decision by keyboard, whole on its four sides; the
  // arrows' contrast when off, deny's words, and on a desktop the arrow's hover and press.
  {
    const { context, page, problems } = await open(w, [EXTRA["c-other"]]);
    await page.locator(APPROVE).focus();
    await page.keyboard.press("Enter");
    await page.clock.runFor(300);
    const visible = await page
      .locator(CARD)
      .evaluate((e) => document.activeElement === e && e.matches(":focus-visible"));
    check(`${w.name} ring: decided by Enter, the frame has :focus-visible`, visible, visible);
    // The ring is a 4 px box-shadow outside the frame: the frame and 4 px around it.
    const frame = await box(page, CARD);
    const clip = {
      x: frame.x - 4,
      y: frame.y - 4,
      width: frame.width + 8,
      height: frame.height + 8,
    };
    const on = await page.screenshot({ clip });
    const whole = await page.screenshot({ path: join(shots, `${w.name}-7-ring.png`) });
    await zoom(
      whole,
      { x: clip.x, y: clip.y, width: 96, height: 64 },
      4,
      join(shots, `${w.name}-7-ring-zoom.png`),
    );
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.clock.runFor(100);
    const offShot = await page.screenshot({ clip });
    const [a, b] = [await pixels(on), await pixels(offShot)];
    // Changed pixels in the 4 px band at each side, as a share of the side's length.
    const band = (side: "top" | "bottom" | "left" | "right") => {
      let n = 0;
      const across = side === "top" || side === "bottom";
      const len = across ? a.width : a.height;
      for (let i = 0; i < len; i++) {
        let hit = false;
        for (let d = 0; d < 4 && !hit; d++) {
          const [x, y] =
            side === "top"
              ? [i, d]
              : side === "bottom"
                ? [i, a.height - 1 - d]
                : side === "left"
                  ? [d, i]
                  : [a.width - 1 - d, i];
          const k = (y * a.width + x) * 4;
          const diff =
            Math.abs((a.data[k] ?? 0) - (b.data[k] ?? 0)) +
            Math.abs((a.data[k + 1] ?? 0) - (b.data[k + 1] ?? 0)) +
            Math.abs((a.data[k + 2] ?? 0) - (b.data[k + 2] ?? 0));
          hit = diff > 60;
        }
        if (hit) n++;
      }
      return Math.round((n / len) * 100);
    };
    const sides = {
      top: band("top"),
      bottom: band("bottom"),
      left: band("left"),
      right: band("right"),
    };
    const whole4 = Object.values(sides).every((v) => v >= 90);
    check(
      `${w.name} ring: the ring shows on all four sides of the frame (% of each side)`,
      whole4,
      sides,
    );
    // Off: ‹ at the first. The glyph's colour against the card under it.
    const arrowShot = await pixels(await page.locator(PREV).screenshot());
    const under0 = arrowShot.data.slice(
      (2 * arrowShot.width + 2) * 4,
      (2 * arrowShot.width + 2) * 4 + 3,
    );
    const glyph = await colorOf(page, PREV);
    const ratio = Math.round(contrast(glyph, under0) * 100) / 100;
    check(`${w.name} arrow off: glyph at least 4.5:1 on the card`, ratio >= 4.5, {
      ratio,
      glyph,
      card: under0,
    });
    // Deny's words on deny, read on its own fill (the first card is decided: the second's).
    await page.locator(NEXT).click();
    await page.clock.runFor(1_000);
    const denyFill = await page.locator(DENY).evaluate((e) => {
      const c = new OffscreenCanvas(1, 1).getContext("2d");
      if (c === null) throw new Error("no canvas");
      c.fillStyle = getComputedStyle(e).backgroundColor;
      c.fillRect(0, 0, 1, 1);
      return [...c.getImageData(0, 0, 1, 1).data].slice(0, 3);
    });
    const denyText = await colorOf(page, DENY);
    const denyRatio = Math.round(contrast(denyText, denyFill) * 100) / 100;
    check(`${w.name} deny: 拒絕（預設） at least 4.5:1 on its fill`, denyRatio >= 4.5, {
      denyRatio,
      text: denyText,
      fill: denyFill,
    });
    if (!phone) {
      await page
        .locator(PREV)
        .hover({ position: { x: 1, y: 1 } })
        .catch(() => {});
      await page.mouse.move(0, 0);
      const fill = () => page.locator(PREV).evaluate((e) => getComputedStyle(e).backgroundColor);
      const rest = await fill();
      const prev = await box(page, PREV);
      await page.mouse.move(...center(prev));
      const hover = await fill();
      await page.mouse.down();
      const still = await box(page, PREV);
      await page.mouse.up();
      check(
        `${w.name} arrow: a fill of its own on hover, not moved when pressed`,
        hover !== rest && JSON.stringify(still) === JSON.stringify(prev),
        { rest, hover, moved: JSON.stringify(still) !== JSON.stringify(prev) },
      );
    }
    for (const p of [...problems, ...(await violations(page))]) bad.push(`${w.name} ring: ${p}`);
    await context.close();
  }

  // Eleven, the script's name long: the pager row stays one line, 11／11 whole.
  {
    const many = Array.from({ length: 10 }, (_, i) => ({
      ...approval(`c-long-${i}`),
      approvalId: `ap-long-${i}`,
      script: "nightly-offsite-backup-with-a-long-name",
    }));
    const { context, page, problems } = await open(w, many);
    const first = await num(page);
    for (let i = 0; i < 10; i++) await page.locator(NEXT).click();
    const row = await box(page, `${CARD} .pager`);
    const n = await page
      .locator(NUM)
      .evaluate((e) => ({ text: e.textContent, cut: e.scrollWidth > e.clientWidth }));
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    check(
      `${w.name} long: 1／11 to 11／11, the pager one line, the page no wider than the screen`,
      first === "1／11" &&
        n.text === "11／11" &&
        !n.cut &&
        row.height <= (phone ? 44 : 36) &&
        wide <= 0,
      { first, num: n, row: row.height, wide },
    );
    await page.screenshot({ path: join(shots, `${w.name}-8-long.png`) });
    for (const p of [...problems, ...(await violations(page))]) bad.push(`${w.name} long: ${p}`);
    await context.close();
  }

  // Three: the second reads only, the third writes outside.
  {
    const { context, page, problems } = await open(w, [EXTRA["c-other"], EXTRA["c-fts"]]);
    const look = async () => ({
      num: await num(page),
      ext: await page.locator(`${CARD} .split.ext`).count(),
      risk: await page.locator(`${CARD} .risk`).textContent(),
      effect: await page.locator(`${CARD} .sum .tag`).first().textContent(),
    });
    await page.locator(NEXT).click();
    const second = await look();
    check(
      `${w.name} three: the second reads only, 允許一次 not in the warning colour`,
      second.num === "2／3" && second.ext === 0 && second.effect !== "寫外部",
      second,
    );
    await page.locator(NEXT).click();
    const third = await look();
    check(
      `${w.name} three: the third writes outside, 允許一次 in the warning colour, 高風險 in words`,
      third.num === "3／3" &&
        third.ext === 1 &&
        third.risk === "高風險" &&
        third.effect === "寫外部",
      third,
    );
    await page.screenshot({ path: join(shots, `${w.name}-6-three-external.png`) });
    for (const p of [...problems, ...(await violations(page))]) bad.push(`${w.name} three: ${p}`);
    await context.close();
  }
}

// A card from another conversation comes (one, so no pager): its risk and summary are in sight
// without scrolling, deny has the focus, and the body's fade shows only when there is more.
for (const w of [
  ...WIDTHS,
  { name: "phone320", viewport: { width: 320, height: 700 }, isMobile: true, hasTouch: true },
]) {
  // The scene's card decided elsewhere and gone, then another comes while the conversation is
  // read: the one that comes alone takes the focus.
  const { context, page, problems } = await open(w, []);
  await page.evaluate(
    (m) => (globalThis as { visualPush?: (m: unknown) => void }).visualPush?.(m),
    {
      kind: "approval.resolved",
      p: { approvalId: FIRST.approvalId, state: "approved", via: "remote" },
    },
  );
  await page.clock.runFor(300);
  const arrive: WireApproval = { ...FIRST, approvalId: "ap-arrive" };
  await push(page, arrive);
  await page.clock.runFor(300);
  const seen = await page.locator(BODY).evaluate((body) => {
    const d = body.getBoundingClientRect();
    const inside = (sel: string) => {
      const r = body.closest(".dock-page")?.querySelector(sel)?.getBoundingClientRect();
      return r !== undefined && r.height > 0 && r.top >= 0 && r.bottom <= innerHeight;
    };
    const sum = body.querySelector(".sum")?.getBoundingClientRect();
    return {
      badge: inside(".risk"),
      summary: sum !== undefined && sum.top >= d.top - 1 && sum.bottom <= d.bottom + 1,
      focus: document.activeElement?.textContent ?? "",
      more: body.scrollHeight - body.clientHeight > 1,
      fade: !body.classList.contains("at-end"),
    };
  });
  check(
    `${w.name} arrival: risk and summary in sight, deny has the focus`,
    seen.badge && seen.summary && seen.focus === "拒絕（預設）",
    seen,
  );
  check(
    `${w.name} arrival: the body's fade only when there is more below`,
    seen.fade === seen.more,
    { more: seen.more, fade: seen.fade },
  );
  await page.screenshot({ path: join(shots, `${w.name}-7-arrival.png`) });
  for (const p of [...problems, ...(await violations(page))]) bad.push(`${w.name} arrival: ${p}`);
  await context.close();
}

// A phone, 細節 taller than the card's body.
{
  const w = WIDTHS[1];
  const { context, page, problems } = await open(w, [TALL]);
  await page.locator(NEXT).click();
  await page.locator(`${CARD} .toggle`).click();
  await page.clock.runFor(100);
  const sizes = await page
    .locator(BODY)
    .evaluate((e) => ({ scroll: e.scrollHeight, client: e.clientHeight }));
  check(
    "phone tall: 細節 opened, the body is taller than it shows",
    sizes.scroll > sizes.client * 1.5,
    sizes,
  );
  const fadeBefore = await page.locator(BODY).evaluate((e) => !e.classList.contains("at-end"));
  await page.locator(BODY).evaluate((e) => {
    e.scrollTop = e.scrollHeight;
  });
  await page.clock.runFor(100);
  // The body learns it is at its end from its scroll event, which comes with a frame.
  await page
    .locator(`${BODY}.at-end`)
    .waitFor({ timeout: 2_000 })
    .catch(() => {});
  const head = await page.locator(`${CARD} .pager`).boundingBox();
  const deny = await page.locator(DENY).boundingBox();
  const approve = await page.locator(APPROVE).boundingBox();
  const atEnd = await page.locator(BODY).evaluate((e) => e.classList.contains("at-end"));
  check(
    "phone tall: the fade until its end; scrolled there, no fade, the pager on the screen",
    fadeBefore && atEnd && onScreen(w, head),
    { fadeBefore, atEnd, head },
  );
  check(
    "phone tall: both buttons on the screen to press",
    onScreen(w, deny) && onScreen(w, approve),
    {
      deny,
      approve,
    },
  );
  await page.screenshot({ path: join(shots, "phone-9-tall-scrolled.png") });
  for (const p of [...problems, ...(await violations(page))]) bad.push(`phone tall: ${p}`);
  await context.close();
}

await browser.close();
server.close();
console.log(`${checks - bad.length} ok, ${bad.length} failed`);
if (bad.length > 0) {
  console.log(`failed:\n- ${bad.join("\n- ")}`);
  process.exit(1);
}
