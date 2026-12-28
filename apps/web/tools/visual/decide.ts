// A double press on one approval card must decide that card only (p4_review.md 5, 6), in the
// M5 dock (D14): every card that waits, of this conversation or another, is above the composer,
// and two or more go one at a time behind its pager (‹ 1／2 ›). Two layouts of two cards waiting,
// each a scene with one card and a second pushed to it:
// - other, on "別的對話的待核准卡": a second card from another conversation;
// - own, on "核准卡：等待中，寫外部加任意主機" (its turn running, so the cards stay): a second card
//   of the conversation open. Before M5 the two stood one under the other in the thread, and a
//   decision could scroll the second's buttons to where the first's were; the dock now pages them
//   too, so the second is reached by 下一張 in both layouts.
// The first card's 允許一次 (and, in another page, 拒絕（預設）) takes a double click at the
// desktop's width, and two taps at the phone's, 0, 60, 150, 300, 700 and 900 ms apart, once more
// 1.35 s on, and five 330 ms apart; a focused deny takes Enter twice, and Enter held. Decided, the
// card stays in the dock with its buttons off (the fake local end acks and never sends a result),
// and the focus goes to its frame with focus({ preventScroll: true }). The count of
// approval.decide must be one, for the first card. Then, 1000 ms on, 下一張, and 1000 ms after
// the card changed to, its own press is sent: the presses held back took nothing with it.
//   node tools/visual/decide.ts
// Needs Chromium (CHROMIUM, default /usr/bin/chromium). Writes to .visual/decide/.
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { WireApproval } from "@tars/protocol";
import { chromium, type Page } from "playwright-core";
import { resolveChromium } from "../chromium.ts";
import { buildTree, COLLECT, serve, takeStep, type Violation, zodProbe } from "./page.ts";
import { approval, NOW, SCENES } from "./scenes.ts";

const web = resolve(import.meta.dirname, "../..");
const dir = join(web, ".visual", "decide");
const shots = join(dir, "shots");
await buildTree(web, join(dir, "build"), true);
mkdirSync(shots, { recursive: true });
const { url, server } = await serve(join(dir, "build"));
const { isProbe } = zodProbe(join(dir, "build"), url);
const sceneOf = (name: string) => {
  const n = SCENES.findIndex((s) => s.name === name) + 1;
  if (n === 0) throw new Error(`no scene ${name}`);
  return n;
};
const SCENE = {
  other: sceneOf("別的對話的待核准卡"),
  own: sceneOf("核准卡：等待中，寫外部加任意主機"),
};
type Layout = keyof typeof SCENE;
const LAYOUTS = ["other", "own"] as const;
/** The scene's own card, as it pushes it. */
const sceneCard = (layout: Layout) => {
  const p = SCENES[SCENE[layout] - 1]?.pushes?.[0]?.p as { approval?: WireApproval } | undefined;
  if (p?.approval === undefined) throw new Error(`${layout}: the scene pushes no card`);
  return p.approval;
};
const two = (layout: Layout): WireApproval[] => {
  const first = sceneCard(layout);
  return layout === "other"
    ? [first, approval("c-other")]
    : [first, { ...first, approvalId: "ap-own-2" }];
};

const browser = await chromium.launch({
  executablePath: resolveChromium(),
  headless: true,
});
const WIDTHS = [
  { name: "desktop", viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false },
  { name: "phone", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
] as const;
type Press = "approve" | "deny";
const GAPS = [0, 60, 150, 300, 700, 900];

const sent = (page: Page) =>
  page.evaluate(() =>
    ((globalThis as { visualSent?: { kind: string; p: unknown }[] }).visualSent ?? [])
      .filter((m) => m.kind === "approval.decide")
      .map((m) => {
        const p = m.p as { approvalId: string; decision: string };
        return `${p.decision}@${p.approvalId}`;
      }),
  );

/** The card the dock shows: only that one is in the page. */
const CARD = ".dock .dock-page";
const button = (page: Page, press: Press) =>
  page.locator(`${CARD} ${press === "deny" ? "button.deny" : ".split .act"}`);
const count = (page: Page) => page.locator(`${CARD} .pager .num`).textContent();
/** Shows the second card: 下一張, then the 1000 ms a card changed to is held. */
const second = async (page: Page) => {
  await page.locator(`${CARD} [aria-label="下一張"]`).click();
  await page.clock.runFor(1_000);
};

/** CSP violations other than zod's eval probe, as csp.ts counts them. */
const violations = async (page: Page) =>
  (
    (await page.evaluate(
      () => (globalThis as { cspSeen?: unknown[] }).cspSeen ?? [],
    )) as Violation[]
  )
    .filter((v) => !isProbe(v))
    .map((v) => `CSP: ${v.directive} ${v.blocked}`);

async function open(w: (typeof WIDTHS)[number], layout: Layout, problems: string[]) {
  const context = await browser.newContext({
    viewport: w.viewport,
    isMobile: w.isMobile,
    hasTouch: w.hasTouch,
    reducedMotion: "reduce",
    locale: "zh-TW",
    timezoneId: "Asia/Taipei",
  });
  const page = await context.newPage();
  page.on("pageerror", (e) => problems.push(`error: ${e.message}`));
  await page.addInitScript(COLLECT);
  // Stopped: only runFor moves the page's time, so a gap is what the run says, however slow the
  // machine (with install alone it went on with the wall clock; double_decide_review.md 3).
  await page.clock.install({ time: NOW });
  await page.clock.pauseAt(NOW + 1_000);
  await page.goto(`${url}/?scene=${SCENE[layout]}`, { waitUntil: "load" });
  await page.clock.runFor(400);
  // The scene opens its conversation (on a phone, through the drawer).
  const scene = SCENES[SCENE[layout] - 1];
  for (const step of (w.hasTouch ? scene?.phone : undefined) ?? scene?.steps ?? []) {
    await takeStep(page, step);
    await page.clock.runFor(400);
  }
  // The scene's own card is the first; the second comes here.
  for (const a of two(layout).slice(1))
    await page.evaluate(
      (m) => (globalThis as { visualPush?: (m: unknown) => void }).visualPush?.(m),
      { kind: "approval.request", conv: a.conv, p: { approval: a } },
    );
  await page.clock.runFor(300);
  const n = await count(page);
  if (n !== "1／2") throw new Error(`${w.name} ${layout}: the dock says ${n}, not 1／2`);
  return { context, page };
}

const bad: string[] = [];
let checks = 0;
const result = (name: string, got: string[], want: string[]) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  checks += 1;
  if (!ok) bad.push(`${name}: sent ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${got.length} decision(s) ${JSON.stringify(got)}`);
};
const check = (name: string, ok: boolean, got: unknown) => {
  checks += 1;
  if (!ok) bad.push(`${name}: ${JSON.stringify(got)}`);
  console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${JSON.stringify(got)}`);
};

/** The presses at one spot after the first: the gaps before each, in ms. */
const RUNS = [
  ...GAPS.map((gap) => ({ name: `×2, ${gap} ms`, gaps: [gap] })),
  { name: "again 1.35 s on", gaps: [1_350] },
  { name: "×5, 330 ms apart", gaps: [330, 330, 330, 330] },
];

for (const layout of LAYOUTS)
  for (const w of WIDTHS)
    for (const press of ["approve", "deny"] as const)
      for (const run of RUNS) {
        const problems: string[] = [];
        const { context, page } = await open(w, layout, problems);
        const [FIRST, SECOND] = two(layout).map((a) => a.approvalId);
        await button(page, press).scrollIntoViewIfNeeded();
        const box = await button(page, press).boundingBox();
        if (box === null) throw new Error(`${w.name}: no ${press} button`);
        const x = box.x + box.width / 2;
        const y = box.y + box.height / 2;
        // Presses at one spot, as a hand gives them: what is under it each time is whatever the
        // page has put there.
        for (const gap of [0, ...run.gaps]) {
          await page.clock.runFor(gap);
          if (w.hasTouch) await page.touchscreen.tap(x, y);
          else await page.mouse.click(x, y);
        }
        const decision = press === "approve" ? "approved" : "denied";
        const name = `${layout} ${w.name} ${press} ${run.name}`;
        result(name, await sent(page), [`${decision}@${FIRST}`]);
        await page.screenshot({
          path: join(shots, `${layout}-${w.name}-${press}-${run.name}.png`),
        });
        // 1000 ms after the last press, 下一張 and the card changed to's own press is sent.
        await page.clock.runFor(1_000);
        await second(page);
        if (await button(page, press).isEnabled()) {
          await button(page, press).click();
          result(`${name}, then the second card 1000 ms on`, await sent(page), [
            `${decision}@${FIRST}`,
            `${decision}@${SECOND}`,
          ]);
        } else check(`${name}: the second card can be decided`, false, "its button is off");
        for (const p of [...problems, ...(await violations(page))]) bad.push(`${name}: ${p}`);
        await context.close();
      }

// The keyboard: the focus on the first card's deny button, Enter twice, then Enter held for
// 1.5 s (a keydown each 33 ms, as auto-repeat sends them).
for (const layout of LAYOUTS)
  for (const w of WIDTHS)
    for (const held of [false, true]) {
      const problems: string[] = [];
      const { context, page } = await open(w, layout, problems);
      const [FIRST] = two(layout).map((a) => a.approvalId);
      await button(page, "deny").focus();
      const frame = page.locator(CARD);
      const before = (await frame.boundingBox())?.y;
      await page.keyboard.press("Enter");
      await page.clock.runFor(30);
      // Decided, the focus goes to the card's frame, not to a button, and nothing scrolls.
      const where = await page.evaluate(() => {
        const a = document.activeElement;
        return a?.matches(".dock-page") === true
          ? "the card's frame"
          : a?.tagName === "BUTTON"
            ? `button ${a.textContent?.trim()}`
            : (a?.className ?? "nothing");
      });
      const after = (await frame.boundingBox())?.y;
      if (held) {
        await page.keyboard.down("Enter");
        for (let i = 0; i < 45; i++) {
          await page.clock.runFor(33);
          await page.keyboard.down("Enter");
        }
        await page.keyboard.up("Enter");
      } else await page.keyboard.press("Enter");
      const name = `${layout} ${w.name} Enter ${held ? "held 1.5 s" : "×2"} on deny`;
      result(name, await sent(page), [`denied@${FIRST}`]);
      check(
        `${name}: the focus is on the card's frame, which did not move`,
        where === "the card's frame" && before !== undefined && before === after,
        { where, before, after },
      );
      for (const p of [...problems, ...(await violations(page))]) bad.push(`${name}: ${p}`);
      await context.close();
    }

// Not a check (double_decide_review.md, task A3): after the first card's result comes, what is
// under the spot the first press was made at.
const UNDER = ([x, y]: [number, number]) => {
  const b = document.elementFromPoint(x, y)?.closest("button");
  return b == null
    ? `no button (${document.elementFromPoint(x, y)?.className ?? "nothing"})`
    : `「${b.textContent}」${b.disabled ? " disabled" : ""}`;
};
for (const w of WIDTHS) {
  const problems: string[] = [];
  const { context, page } = await open(w, "other", problems);
  const [FIRST] = two("other").map((a) => a.approvalId);
  await button(page, "approve").scrollIntoViewIfNeeded();
  const box = await button(page, "approve").boundingBox();
  if (box === null) throw new Error(`${w.name}: no approve button`);
  const spot: [number, number] = [box.x + box.width / 2, box.y + box.height / 2];
  if (w.hasTouch) await page.touchscreen.tap(...spot);
  else await page.mouse.click(...spot);
  await page.clock.runFor(100);
  const pressed = await page.evaluate(UNDER, spot);
  await page.evaluate(
    (m) => (globalThis as { visualPush?: (m: unknown) => void }).visualPush?.(m),
    { kind: "approval.resolved", p: { approvalId: FIRST, state: "approved", via: "remote" } },
  );
  await page.clock.runFor(300);
  const left = await page.locator(CARD).count();
  const shownNow = (await page.locator(`${CARD} .ctitle`).textContent())?.slice(0, 30);
  const resolved = await page.evaluate(UNDER, spot);
  await page.screenshot({ path: join(shots, `${w.name}-after-result.png`) });
  console.log(
    `info ${w.name}: under the spot after the press: ${pressed}; after the result: ${resolved}; ${left} card(s) in the dock, showing 「${shownNow}」`,
  );
  for (const p of [...problems, ...(await violations(page))]) bad.push(`${w.name} info: ${p}`);
  await context.close();
}

await browser.close();
server.close();
console.log(`${checks - bad.length} ok, ${bad.length} failed`);
if (bad.length > 0) {
  console.log(`failed:\n- ${bad.join("\n- ")}`);
  process.exit(1);
}
