// The dock of other conversations' approvals (其他對話的核准) is there only while one of them
// waits (owner's report, 2026-11-26). The owner's steps, at a desktop's and a phone's width, on
// the scene "核准卡：等待中，寫外部加任意主機" (a card in its own conversation's thread):
// - approve it there, the result comes, then a new conversation, or another one: no dock, not
//   even for a frame;
// - a card from another conversation comes: the dock, with the one decided before as context;
// - that one decided: the dock stays while it waits for its result, and goes with it;
// - back in the first conversation, its card in the thread says it was approved.
//   node tools/visual/dock.ts      (runs alone; exit 0 = every check passed, 1 = one failed)
// Needs Chromium (CHROMIUM, default /usr/bin/chromium). Writes to .visual/dock/.
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright-core";
import { buildTree, COLLECT, serve, type Violation, zodProbe } from "./page.ts";
import { approval, NOW, SCENES } from "./scenes.ts";

const web = resolve(import.meta.dirname, "../..");
const dir = join(web, ".visual", "dock");
const shots = join(dir, "shots");
await buildTree(web, join(dir, "build"), true);
mkdirSync(shots, { recursive: true });
const { url, server } = await serve(join(dir, "build"));
const { isProbe } = zodProbe(join(dir, "build"), url);
const scene = SCENES.findIndex((s) => s.name === "核准卡：等待中，寫外部加任意主機") + 1;
if (scene === 0) throw new Error("no scene 核准卡：等待中，寫外部加任意主機");

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium",
  headless: true,
});
const WIDTHS = [
  { name: "desktop", viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false },
  { name: "phone", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
] as const;
const DOCK = ".pinned-approvals";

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
/** Its ack, then its result, as the local end sends them. */
const settle = async (page: Page, approvalId: string, before?: () => Promise<void>) => {
  const re = await decideId(page, approvalId);
  if (re === undefined) throw new Error(`no approval.decide for ${approvalId}`);
  await push(page, { kind: "ack", re, p: {} });
  await page.clock.runFor(200);
  await before?.();
  await push(page, {
    kind: "approval.resolved",
    p: { approvalId, state: "approved", via: "remote" },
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

const OTHER = { ...approval("c-ledger"), effects: "read", domains: [], secret: null };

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
    for (const step of (w.hasTouch ? steps?.phone : undefined) ?? steps?.steps ?? [])
      if ("click" in step) {
        await page.click(step.click);
        await page.clock.runFor(400);
      }
    // The card in its own thread: approved there, then its ack and result.
    const own = approval("c-backup", "call-1").approvalId;
    await page.locator(".thread-scroll .approval-card .approval-actions button").nth(1).click();
    await page.clock.runFor(100);
    await settle(page, own);
    check(`${name}: decided in its own conversation, no dock`, (await count(page)) === 0, {
      dock: await count(page),
    });
    // Away from it: the decided card is from another conversation now.
    await watch(page);
    if (w.hasTouch) {
      await page.click('[aria-label="展開對話列表"]');
      await page.clock.runFor(400);
    }
    await page.click(
      to === "新對話" ? 'button:has-text("新對話")' : ".conv-list >> text=記一筆晚餐",
    );
    for (let i = 0; i < 5; i++) await page.clock.runFor(100);
    await page.screenshot({ path: join(shots, `${w.name}-${to}-nothing-waits.png`) });
    check(`${name}: nothing waits, no dock, not even for a frame`, !(await seen(page)), {
      dock: await count(page),
      seen: await seen(page),
    });
    // One from another conversation comes: the dock, the one decided before beside it.
    const from = to === "新對話" ? OTHER : { ...OTHER, conv: "c-fts", approvalId: "ap-c-fts" };
    await push(page, { kind: "approval.request", conv: from.conv, p: { approval: from } });
    await page.clock.runFor(300);
    const head = await page.locator(`${DOCK} .pinned-head`).textContent();
    await page.screenshot({ path: join(shots, `${w.name}-${to}-one-waits.png`) });
    check(
      `${name}: one waits, the dock with the decided one as context`,
      (await count(page)) === 1,
      {
        head,
      },
    );
    check(`${name}: the head counts the one waiting`, head?.includes("共 1 張待核准") === true, {
      head,
    });
    // Decided: it stays while its result is awaited, and goes with it.
    // Behind the pager, the one shown is the one to decide.
    const meta = await page.locator(".pager-meta").textContent();
    check(`${name}: the pager shows the one waiting`, meta?.includes("2/2· 待核准") === true, {
      meta,
    });
    await page.locator(`${DOCK} .approval-card .approval-actions button`).nth(1).click();
    await page.clock.runFor(100);
    let waited = -1;
    await settle(page, from.approvalId, async () => {
      waited = await count(page);
    });
    check(`${name}: decided, the dock stays until its result`, waited === 1, { dock: waited });
    await page.screenshot({ path: join(shots, `${w.name}-${to}-decided.png`) });
    check(`${name}: its result in, nothing waits, no dock`, (await count(page)) === 0, {
      dock: await count(page),
    });
    // Back in the first conversation, its card in the thread still says what was decided.
    if (w.hasTouch) {
      await page.click('[aria-label="展開對話列表"]');
      await page.clock.runFor(400);
    }
    await page.click(".conv-list >> text=整理 NAS 備份腳本");
    await page.clock.runFor(400);
    const there = await page.locator(".thread-scroll .approval-card").first().textContent();
    check(`${name}: back there, its card says 已核准`, there?.includes("已核准") === true, {
      card: there?.slice(0, 40),
    });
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
