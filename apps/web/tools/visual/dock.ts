// The M5 dock above the composer (D14, The Dock Rule) is there only while something waits for the
// owner (owner's report, 2026-11-26, kept through M5): every approval of any conversation, and the
// open conversation's questions. Decided, a card leaves the dock once its result comes; the thread
// keeps a record line. The owner's steps, at a desktop's and a phone's width, on the scene
// "核准卡：等待中，寫外部加任意主機" (the club conversation's own card, in the dock):
// - approve it there, the result comes: no dock; then a new conversation, or another one: no
//   dock, not even for a frame;
// - a card from another conversation comes: the dock with that one card, no pager, saying where
//   it is from (待核准，來自「…」) with 跳至該對話. Before M5 the dock kept the card decided before
//   as context (2/2); now a decided card is not in the dock;
// - that one decided: the dock stays, the card saying 等待結果…, until its result, and goes with it;
// - back in the first conversation, its record line in the thread says it was approved.
//   node tools/visual/dock.ts      (runs alone; exit 0 = every check passed, 1 = one failed)
// Needs Chromium (CHROMIUM, default /usr/bin/chromium). Writes to .visual/dock/.
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright-core";
import { resolveChromium } from "../chromium.ts";
import { buildTree, COLLECT, serve, takeStep, type Violation, zodProbe } from "./page.ts";
import { approval, convIn, DRAWER, NOW, SCENES } from "./scenes.ts";

const web = resolve(import.meta.dirname, "../..");
const dir = join(web, ".visual", "dock");
const shots = join(dir, "shots");
await buildTree(web, join(dir, "build"), true);
mkdirSync(shots, { recursive: true });
const { url, server } = await serve(join(dir, "build"));
const { isProbe } = zodProbe(join(dir, "build"), url);
const scene = SCENES.findIndex((s) => s.name === "核准卡：等待中，寫外部加任意主機") + 1;
if (scene === 0) throw new Error("no scene 核准卡：等待中，寫外部加任意主機");
const ownCard = (SCENES[scene - 1]?.pushes?.[0]?.p as { approval?: { approvalId: string } })
  ?.approval;
if (ownCard === undefined) throw new Error("the scene pushes no card");
/** The scene's conversation, and the one gone to (a conversation with no card). */
const OWN = "讀書會十二月選書";
const ANOTHER = "咖啡烘焙紀錄整理";

const browser = await chromium.launch({
  executablePath: resolveChromium(),
  headless: true,
});
const WIDTHS = [
  { name: "desktop", viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false },
  { name: "phone", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
] as const;
const DOCK = "section.dock";
const APPROVE = `${DOCK} .split .act`;

const bad: string[] = [];
let checks = 0;
const check = (name: string, ok: boolean, got: unknown) => {
  checks += 1;
  if (!ok) bad.push(`${name}: ${JSON.stringify(got)}`);
  console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${JSON.stringify(got)}`);
};

const push = (page: Page, m: object) =>
  page.evaluate((m) => (globalThis as { visualPush?: (m: unknown) => void }).visualPush?.(m), m);
/** The id of the last approval.decide the page sent for `approvalId`. */
const decideId = (page: Page, approvalId: string) =>
  page.evaluate(
    (a) =>
      ((globalThis as { visualSent?: { id: string; kind: string; p: unknown }[] }).visualSent ?? [])
        .filter(
          (m) => m.kind === "approval.decide" && (m.p as { approvalId: string }).approvalId === a,
        )
        .at(-1)?.id,
    approvalId,
  );
/** Its result, as the local end sends it after the ack (the scene's fake end acks by itself). */
const settle = async (page: Page, approvalId: string, before?: () => Promise<void>) => {
  if ((await decideId(page, approvalId)) === undefined)
    throw new Error(`no approval.decide for ${approvalId}`);
  await page.clock.runFor(200);
  await before?.();
  await push(page, {
    kind: "approval.resolved",
    p: { approvalId, state: "approved", via: "remote", at: NOW },
  });
  await page.clock.runFor(300);
};
/** From now on, whether the dock was ever in the page: one frame of it counts. */
const watch = (page: Page) =>
  page.evaluate((sel) => {
    const g = globalThis as { dockSeen?: boolean };
    g.dockSeen = document.querySelector(sel) !== null;
    new MutationObserver(() => {
      if (document.querySelector(sel) !== null) g.dockSeen = true;
    }).observe(document.body, { childList: true, subtree: true });
  }, DOCK);
const seen = (page: Page) =>
  page.evaluate(() => (globalThis as { dockSeen?: boolean }).dockSeen === true);
const count = (page: Page) => page.locator(DOCK).count();
const violations = async (page: Page) =>
  (
    (await page.evaluate(
      () => (globalThis as { cspSeen?: unknown[] }).cspSeen ?? [],
    )) as Violation[]
  )
    .filter((v) => !isProbe(v))
    .map((v) => `CSP: ${v.directive} ${v.blocked}`);
/** A click in the side panel: on a phone, its drawer first. */
const side = async (page: Page, touch: boolean, click: string) => {
  if (touch) {
    await takeStep(page, { click: DRAWER });
    await page.clock.runFor(400);
  }
  await takeStep(page, { click });
};

/** A card from another conversation that only reads. */
const other = (conv: string) => ({
  ...approval(conv),
  effects: "read",
  domains: [],
  secret: null,
});

for (const w of WIDTHS)
  for (const to of ["新對話", "另一個對話"] as const) {
    const name = `${w.name} → ${to}`;
    const context = await browser.newContext({
      viewport: w.viewport,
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
    const steps = SCENES[scene - 1];
    for (const step of (w.hasTouch ? steps?.phone : undefined) ?? steps?.steps ?? []) {
      await takeStep(page, step);
      await page.clock.runFor(400);
    }
    // The card of its own conversation, in the dock (no 來自): approved there, then its result.
    const before = {
      dock: await count(page),
      from: await page.locator(`${DOCK} .label.from`).count(),
    };
    check(
      `${name}: its own card in the dock, not said to be from elsewhere`,
      before.dock === 1 && before.from === 0,
      before,
    );
    await page.locator(APPROVE).click();
    await page.clock.runFor(100);
    await settle(page, ownCard.approvalId);
    check(`${name}: decided in its own conversation, no dock`, (await count(page)) === 0, {
      dock: await count(page),
    });
    // Away from it: nothing waits anywhere.
    await watch(page);
    await side(page, w.hasTouch, to === "新對話" ? 'button:has-text("新對話")' : convIn(ANOTHER));
    for (let i = 0; i < 5; i++) await page.clock.runFor(100);
    await page.screenshot({ path: join(shots, `${w.name}-${to}-nothing-waits.png`) });
    check(`${name}: nothing waits, no dock, not even for a frame`, !(await seen(page)), {
      dock: await count(page),
      seen: await seen(page),
    });
    // One from another conversation comes: the dock, that card alone, saying where it is from.
    const from = other(to === "新對話" ? "c-garden" : "c-cal");
    const title = to === "新對話" ? "陽台菜園澆水排程" : "家人行事曆同步";
    await push(page, { kind: "approval.request", conv: from.conv, p: { approval: from } });
    await page.clock.runFor(300);
    const origin = await page.locator(`${DOCK} .label.from`).textContent();
    const pager = await page.locator(`${DOCK} .pager .num`).count();
    const jump = await page.locator(`${DOCK} button:has-text("跳至該對話")`).count();
    await page.screenshot({ path: join(shots, `${w.name}-${to}-one-waits.png`) });
    check(
      `${name}: one waits, the dock with that card alone (no pager)`,
      (await count(page)) === 1 &&
        (await page.locator(`${DOCK} .dock-page`).count()) === 1 &&
        pager === 0,
      { dock: await count(page), pager },
    );
    check(
      `${name}: it says where it is from, with 跳至該對話`,
      origin === `待核准，來自「${title}」` && jump === 1,
      { origin, jump },
    );
    // Decided after reading it: it stays while its result is awaited, and goes with it.
    await page.clock.runFor(1_000);
    await page.locator(APPROVE).click();
    await page.clock.runFor(100);
    let waited: { dock: number; status: string | null } = { dock: -1, status: null };
    await settle(page, from.approvalId, async () => {
      waited = {
        dock: await count(page),
        status: await page.locator(`${DOCK} .tags .tag`).textContent(),
      };
    });
    check(
      `${name}: decided, the dock stays until its result, saying 等待結果…`,
      waited.dock === 1 && waited.status === "等待結果…",
      waited,
    );
    await page.screenshot({ path: join(shots, `${w.name}-${to}-decided.png`) });
    check(`${name}: its result in, nothing waits, no dock`, (await count(page)) === 0, {
      dock: await count(page),
    });
    // Back in the first conversation, its record line in the thread says it was approved.
    await side(page, w.hasTouch, convIn(OWN));
    await page.clock.runFor(400);
    const records = await page.locator(".record").allTextContents();
    check(
      `${name}: back there, its record line says 已核准`,
      records.some((r) => r.includes("已核准並放行執行 · club-notify")),
      records,
    );
    for (const p of [...problems, ...(await violations(page))]) bad.push(`${name}: ${p}`);
    await context.close();
  }

await browser.close();
server.close();
console.log(`${checks - bad.length} ok, ${bad.length} failed`);
if (bad.length > 0) {
  console.log(`failed:\n- ${bad.join("\n- ")}`);
  process.exit(1);
}
