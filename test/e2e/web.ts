// Cross-platform local Web E2E suite (macOS + Linux, zero bwrap/unshare/dbus dependency).
// Builds apps/web into a temp dir, serves it on 127.0.0.1 with real CSP headers from headers.ts,
// connects it to a loopback @tars/protocol fake relay over /ws, and drives headless Chromium across
// Desktop (1280x800) and Mobile (390x844) user flows.
//
// Usage:
//   bun run e2e:web
//   bun run e2e:web -- --evidence ./e2e-evidence
//   TARS_E2E_EVIDENCE_DIR=./e2e-evidence bun run e2e:web
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { parseArgs } from "node:util";
import type { ServerWebSocket } from "bun";
import {
  PROTOCOL_VERSION,
  parseClient,
  serverMessage,
  type ClientMessage,
  type WireApproval,
  type WireConv,
  type WireItem,
} from "@tars/protocol";
import { headersFile } from "../../apps/web/headers.ts";
import {
  buildApp,
  launch,
  type Browser,
  type BrowserContextOptions,
  type Page,
} from "../../apps/web/tools/approve/browser.ts";
import { resolveChromium } from "../../apps/web/tools/chromium.ts";
import {
  FakeByok,
  KEYS,
  MCP_SERVER,
  MCP_TOOLS,
  PLUGINS,
  SKILLS,
} from "../../apps/web/tools/e2e/local-end.ts";

const APP_HOST = "app.example.test";
const EPOCH = "epoch-e2e-web";
const CONV_ID = "conv-e2e-1";
const APPROVAL_ID = "appr-e2e-1";
const APPROVAL_HASH = "a".repeat(64);
const NOW = Date.UTC(2026, 10, 23, 4, 0, 0);

const CSP = /Content-Security-Policy: (.+)/.exec(headersFile(APP_HOST))?.[1];
if (CSP === undefined || CSP === "") throw new Error("failed to extract CSP from headersFile");

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json",
};

const DESKTOP: BrowserContextOptions = {
  viewport: { width: 1280, height: 800 },
  locale: "zh-TW",
  timezoneId: "Asia/Taipei",
  reducedMotion: "reduce",
};

const MOBILE: BrowserContextOptions = {
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
  locale: "zh-TW",
  timezoneId: "Asia/Taipei",
  reducedMotion: "reduce",
};

type ServerBody = { readonly kind: string; readonly conv?: string; readonly p: unknown };

export interface FakeRelayController {
  readonly received: ClientMessage[];
  readonly byok: FakeByok;
  readonly push: (body: ServerBody) => void;
  readonly reset: () => void;
  readonly stop: () => void;
  readonly url: string;
}

export interface ScenarioContext {
  readonly page: Page;
  readonly relay: FakeRelayController;
  readonly url: string;
  readonly capture: (name: string) => Promise<void>;
}

export interface WebE2eScenario {
  readonly id: string;
  readonly name: string;
  readonly viewport: "desktop" | "mobile";
  readonly contextOptions: BrowserContextOptions;
  readonly run: (ctx: ScenarioContext) => Promise<string>;
}

export interface CheckReport {
  readonly id: string;
  readonly name: string;
  readonly viewport: "desktop" | "mobile";
  readonly pass: boolean;
  readonly evidence: string;
  readonly durationMs: number;
  readonly screenshots: readonly string[];
}

function makeEnvelope(seq: number, body: ServerBody, re?: string): string {
  const msg = {
    v: PROTOCOL_VERSION,
    id: `srv-${seq}`,
    ...(re === undefined ? {} : { re }),
    ...body,
  };
  const parsed = serverMessage.safeParse(msg);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(
      `fake relay produced invalid ${body.kind}: ${issue?.path.join(".") ?? ""} ${issue?.message ?? "unknown"}`,
    );
  }
  return JSON.stringify(parsed.data);
}

/** Carries spending figures, so that assertNoSpending has something to catch. */
const STATUS: ServerBody = {
  kind: "status",
  p: {
    now: NOW,
    providers: [
      {
        name: "anthropic",
        spentUsd: 0.42,
        quotaUsd: 20,
        warnUsd: 15,
        stopUsd: 20,
        stopped: false,
      },
    ],
    pricesWarn: false,
    pendingApprovals: 0,
    turnRunning: false,
    notify: "ok",
    approvalMode: "manual",
    access: true,
    archive: true,
    byok: true,
    scriptsAwaiting: 0,
    skills: SKILLS,
  },
};

/** Starts a loopback HTTP + WebSocket server serving built apps/web with real CSP headers. */
function startFakeRelayServer(webDir: string): FakeRelayController {
  const sockets = new Set<ServerWebSocket<undefined>>();
  const received: ClientMessage[] = [];
  const byok = new FakeByok();
  let seq = 0;
  let itemSeq = 2;
  let turnSeq = 0;

  const baseConvs = (): WireConv[] => [
    {
      id: CONV_ID,
      title: "範例對話：週報整理",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      updatedAt: NOW - 60_000,
    },
  ];

  const baseItems = (): WireItem[] => [
    {
      seq: 1,
      turn: "turn-init",
      at: NOW - 120_000,
      kind: "user",
      text: "幫我整理本週工作重點",
      truncated: false,
    },
    {
      seq: 2,
      turn: "turn-init",
      at: NOW - 115_000,
      kind: "assistant",
      text: "好的，以下是本週的工作重點摘要。",
      truncated: false,
      state: "complete",
    },
  ];

  let convs = baseConvs();
  let items = baseItems();

  const send = (ws: ServerWebSocket<undefined>, body: ServerBody, re?: string) => {
    ws.send(makeEnvelope(++seq, body, re));
  };

  const push = (body: ServerBody) => {
    const raw = makeEnvelope(++seq, body);
    for (const ws of sockets) ws.send(raw);
  };

  const handleClient = (ws: ServerWebSocket<undefined>, msg: ClientMessage) => {
    received.push(msg);
    switch (msg.kind) {
      case "hello":
        send(ws, { kind: "hello", p: { epoch: EPOCH, tars: "0.0.1-e2e" } }, msg.id);
        send(ws, { kind: "relay.status", p: { online: true, localSince: NOW - 300_000 } });
        send(ws, STATUS);
        return;

      case "status.get":
        send(ws, STATUS, msg.id);
        return;

      case "conv.list":
        send(ws, { kind: "conv.list.result", p: { convs } }, msg.id);
        return;

      case "models.get":
        send(
          ws,
          {
            kind: "models.result",
            p: {
              updatedAt: "2026-11-23",
              models: [
                {
                  provider: "anthropic",
                  id: "claude-sonnet-4-5",
                  label: "Sonnet 4.5",
                  window: 200_000,
                  isDefault: true,
                  effortLevels: ["low", "medium", "high"],
                  defaultEffort: "medium",
                },
              ],
            },
          },
          msg.id,
        );
        return;

      case "conv.open":
        send(
          ws,
          {
            kind: "conv.snapshot",
            conv: msg.conv,
            p: { epoch: EPOCH, items: msg.conv === CONV_ID ? items : [], more: false },
          },
          msg.id,
        );
        send(ws, {
          kind: "conv.context",
          conv: msg.conv,
          p: {
            contextUsed: 12_000,
            contextLimit: 200_000,
            warnRatio: 0.7,
            compactRatio: 0.85,
            autoCompact: true,
          },
        });
        return;

      case "turn.submit": {
        const conv = msg.conv ?? CONV_ID;
        const turnId = `turn-e2e-${++turnSeq}`;
        const userText = msg.p.text;
        const replyText = `收到你的訊息：「${userText}」— 這是來自 E2E fake relay 的回覆。`;
        const userItem: WireItem = {
          seq: ++itemSeq,
          turn: turnId,
          at: NOW,
          kind: "user",
          text: userText,
          truncated: false,
        };
        const assistantItem: WireItem = {
          seq: ++itemSeq,
          turn: turnId,
          at: NOW + 50,
          kind: "assistant",
          text: replyText,
          truncated: false,
          state: "complete",
        };
        if (userText.includes("401")) {
          const errorItem: WireItem = {
            seq: itemSeq,
            turn: turnId,
            at: NOW + 50,
            kind: "error",
            code: "auth",
            data: { provider: "anthropic" },
          };
          items = [...items, userItem, errorItem];
          const turn = { turn: turnId, requestId: msg.p.requestId };
          send(ws, { kind: "ack", conv, p: { turn: turnId } }, msg.id);
          send(ws, { kind: "turn", conv, p: { ...turn, state: "started", at: NOW } });
          send(ws, { kind: "item", conv, p: { item: userItem } });
          send(ws, { kind: "item", conv, p: { item: errorItem } });
          send(ws, {
            kind: "turn",
            conv,
            p: { ...turn, state: "failed", reason: "auth", at: NOW + 50 },
          });
          return;
        }
        items = [...items, userItem, assistantItem];

        send(ws, { kind: "ack", conv, p: { turn: turnId } }, msg.id);
        send(ws, {
          kind: "turn",
          conv,
          p: { turn: turnId, requestId: msg.p.requestId, state: "started", at: NOW },
        });
        send(ws, { kind: "item", conv, p: { item: userItem } });
        send(ws, { kind: "delta", conv, p: { turn: turnId, text: replyText } });
        send(ws, { kind: "item", conv, p: { item: assistantItem } });
        send(ws, {
          kind: "turn",
          conv,
          p: { turn: turnId, requestId: msg.p.requestId, state: "completed", at: NOW + 50 },
        });
        return;
      }

      case "approval.decide":
        send(ws, { kind: "ack", p: {} }, msg.id);
        send(ws, {
          kind: "approval.resolved",
          p: {
            approvalId: msg.p.approvalId,
            state: msg.p.decision,
            via: "remote",
            source: "this",
            at: NOW + 100,
          },
        });
        return;

      case "plugin.list":
        send(ws, { kind: "plugin.list.result", p: { plugins: PLUGINS } }, msg.id);
        return;

      case "mcp.list":
        send(ws, { kind: "mcp.list.result", p: { servers: [MCP_SERVER] } }, msg.id);
        return;

      case "mcp.tools":
        send(
          ws,
          {
            kind: "mcp.tools.result",
            p: { server: msg.p.server, tools: MCP_TOOLS, ownClient: false },
          },
          msg.id,
        );
        return;

      case "byok.get":
      case "byok.seal":
      case "byok.key.set":
      case "byok.key.delete":
      case "byok.provider.save":
      case "byok.models.refresh":
      case "byok.models.save":
        void byok.answer(msg).then((body) => send(ws, body, msg.id));
        return;

      case "wiki.status":
        send(
          ws,
          {
            kind: "wiki.status.result",
            p: {
              synced: true,
              counts: { people: 0, projects: 0, topics: 0, life: 0, learning: 0, investment: 0 },
              total: 0,
              examples: [],
            },
          },
          msg.id,
        );
        return;

      case "script.pending":
        send(ws, { kind: "script.pending.result", p: { scripts: [], broken: 0 } }, msg.id);
        return;

      default:
        return;
    }
  };

  const server = Bun.serve<undefined>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      const reqUrl = new URL(req.url);
      if (reqUrl.pathname === "/ws") {
        return srv.upgrade(req, { data: undefined })
          ? undefined
          : new Response("upgrade failed", { status: 400 });
      }
      const rel = normalize(reqUrl.pathname).replace(/^\/+/, "") || "index.html";
      const target = join(webDir, rel);
      const file = Bun.file(target);
      return file.exists().then((exists) => {
        const chosen = exists ? file : Bun.file(join(webDir, "index.html"));
        const ext = exists ? extname(target) : ".html";
        return new Response(chosen, {
          headers: {
            "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
            "Content-Security-Policy": CSP,
          },
        });
      });
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
      },
      close(ws) {
        sockets.delete(ws);
      },
      message(ws, data) {
        if (typeof data !== "string") return;
        if (data === "ping") {
          ws.send("pong");
          return;
        }
        const parsed = parseClient(data);
        if (!parsed.ok) return;
        handleClient(ws, parsed.value);
      },
    },
  });

  return {
    received,
    byok,
    push,
    reset() {
      received.length = 0;
      byok.reset();
      convs = baseConvs();
      items = baseItems();
      itemSeq = 2;
      turnSeq = 0;
    },
    stop() {
      server.stop(true);
    },
    url: `http://127.0.0.1:${server.port}`,
  };
}

const SAMPLE_APPROVAL: WireApproval = {
  approvalId: APPROVAL_ID,
  conv: CONV_ID,
  hash: APPROVAL_HASH,
  action: "run_script",
  script: "weekly-report",
  version: "1.0.0",
  summary: "產生本週摘要報表",
  effects: "read-only",
  domains: ["api.example.test"],
  secret: null,
  argv: ["--format", "markdown"],
  expiresAt: NOW + 600_000,
  allowConversation: true,
};

async function waitForOnline(page: Page, viewport: "desktop" | "mobile"): Promise<void> {
  if (viewport === "mobile") {
    await page.locator('.top-bar [role="img"][aria-label="本機在線"]').waitFor({
      state: "visible",
      timeout: 10_000,
    });
    return;
  }
  await page.locator('aside[aria-label="對話列表"]').getByText("本機在線").waitFor({
    state: "visible",
    timeout: 10_000,
  });
}

interface Violation {
  readonly directive: string;
  readonly blocked: string;
  readonly source: string;
  readonly line: number;
  readonly column: number;
}

const COLLECT_CSP_SCRIPT = `
(() => {
  const seen = [];
  globalThis.__tarsE2eCspSeen = seen;
  document.addEventListener("securitypolicyviolation", (e) => {
    seen.push({
      directive: e.effectiveDirective,
      blocked: e.blockedURI,
      source: e.sourceFile,
      line: e.lineNumber,
      column: e.columnNumber,
    });
  });
})();
`;

/** Matches zod 4's single expected eval probe in the first-load entry chunk (same rule as visual tools). */
const ZOD_PROBE_CODE = "try{return Function(``),!0}catch{return!1}";

function createZodProbeMatcher(dir: string, url: string): (v: Violation) => boolean {
  const html = readFileSync(join(dir, "index.html"), "utf8");
  const chunks = [
    ...html.matchAll(/<script type="module"[^>]*src="(\/assets\/[\w-]+\.js)"/g),
    ...html.matchAll(/<link rel="modulepreload"[^>]*href="(\/assets\/[\w-]+\.js)"/g),
  ].map((m) => m[1] as string);
  const found = chunks.flatMap((chunk) => {
    const code = readFileSync(join(dir, chunk), "utf8");
    const at = code.indexOf(ZOD_PROBE_CODE);
    if (at < 0) return [];
    return [{ chunk, code, at }];
  });
  const [hit] = found;
  if (found.length !== 1 || hit === undefined) return () => false;
  const { chunk: entry, code, at } = hit;
  const line = code.slice(0, at).split("\n").length;
  const column = at - code.lastIndexOf("\n", at - 1);
  return (v: Violation) =>
    v.directive === "script-src" &&
    v.blocked === "eval" &&
    new URL(v.source, url).pathname === entry &&
    v.line === line &&
    v.column >= column &&
    v.column < column + ZOD_PROBE_CODE.length;
}

async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const { scrollWidth, innerWidth } = (await page.evaluate(
    "({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth })",
  )) as { scrollWidth: number; innerWidth: number };
  if (scrollWidth > innerWidth) {
    throw new Error(
      `${label}: horizontal overflow (scrollWidth ${scrollWidth} > innerWidth ${innerWidth})`,
    );
  }
}

async function assertNoSpending(page: Page, label: string): Promise<void> {
  const text = await page.locator("body").innerText();
  const found = /花費|預算|單價|價目|USD|\$\d/.exec(text);
  if (found !== null) throw new Error(`${label}: the page says ${JSON.stringify(found[0])}`);
}

/** Every control in `root` is a finger's 44px high, and text the keyboard goes to is 16px. */
async function assertTouchSizes(page: Page, root: string, label: string): Promise<void> {
  const controls = page.locator(root).locator("button, a, select, summary, input");
  if ((await controls.count()) === 0) throw new Error(`${label}: nothing on the page to measure`);
  const small = (await page.evaluate(`
    [...document.querySelectorAll(${JSON.stringify(root)})].flatMap((r) =>
      [...r.querySelectorAll("button, a, select, summary, input")]
        .filter((el) => el.checkVisibility() && !el.matches(".sr-only"))
        .flatMap((el) => {
          // An ::after laid over more than the control takes the press too.
          const after = getComputedStyle(el, "::after");
          const height = Math.max(
            el.getBoundingClientRect().height,
            after.content !== "none" && after.position === "absolute" ? parseFloat(after.height) : 0,
          );
          const typed = el.matches("input, select") && parseFloat(getComputedStyle(el).fontSize) < 16;
          const name = el.getAttribute("aria-label") ?? el.textContent ?? el.placeholder;
          return height < 43.5 || typed ? [name.trim().slice(0, 30) + " " + height + "px"] : [];
        }))
  `)) as string[];
  if (small.length > 0) throw new Error(`${label}: too small to touch: ${small.join("; ")}`);
}

/** Fully slid in: Playwright calls the drawer visible from the first, still transparent, frame. */
async function openDrawer(page: Page) {
  const drawer = page.locator('aside[aria-label="對話列表"]');
  await page.locator('[aria-label="展開對話列表"]').click();
  await drawer.waitFor({ state: "visible", timeout: 5_000 });
  const settled = `(() => {
    const el = document.querySelector('aside[aria-label="對話列表"]');
    return el.getBoundingClientRect().left === 0 && getComputedStyle(el).opacity === "1";
  })()`;
  for (let i = 0; (await page.evaluate(settled)) !== true; i++) {
    if (i === 50) throw new Error("the drawer did not slide in");
    await page.waitForTimeout(100);
  }
  return drawer;
}

/** ← 模型 closes the details, and the keyboard is back on the row that opened them. */
async function backToModels(page: Page, model: string) {
  await page.getByRole("button", { name: "回到模型" }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden", timeout: 5_000 });
  const focused = await page.locator(".set-model-name:focus").allInnerTexts();
  if (!focused.join().startsWith(model))
    throw new Error(`← 模型 left the focus on ${JSON.stringify(focused)}, not ${model}`);
}

/** The list shows each model whole: none is cut by its edge or left to a scroll inside the page. */
async function assertModelsWhole(page: Page, label: string): Promise<void> {
  const cut = (await page.evaluate(`
    [...document.querySelectorAll(".set-models")].flatMap((list) => {
      const { top, bottom } = list.getBoundingClientRect();
      return [...list.children]
        .filter((li) => {
          const r = li.getBoundingClientRect();
          return r.top < top - 0.5 || r.bottom > bottom + 0.5;
        })
        .map((li) => li.textContent.trim());
    })
  `)) as string[];
  if ((await page.locator(".set-models > li").count()) === 0)
    throw new Error(`${label}: no models listed`);
  if (cut.length > 0) throw new Error(`${label}: cut by the list's edge: ${cut.join("; ")}`);
}

async function assertKeyNotLeaked(page: Page, relay: FakeRelayController): Promise<void> {
  const kept = (await page.evaluate(
    "document.documentElement.outerHTML + JSON.stringify([localStorage, sessionStorage])",
  )) as string;
  const all = kept + JSON.stringify(relay.received);
  for (const key of Object.values(KEYS))
    if (all.includes(key)) throw new Error("a typed key was found outside its field");
}

const expectText = (page: Page, text: string) =>
  page.getByText(text).first().waitFor({ state: "visible", timeout: 5_000 });
const settingsRow = (page: Page, name: string) =>
  page.locator("main.set-page .set-row", { has: page.getByText(name, { exact: true }) }).first();
const inDialog = (page: Page, name: string) =>
  page.getByRole("dialog").locator(".set-row", { has: page.getByText(name, { exact: true }) });

async function openSettings(page: Page, url: string, viewport: "desktop" | "mobile") {
  await page.goto(`${url}/`, { waitUntil: "load" });
  await waitForOnline(page, viewport);
  if (viewport === "mobile") await page.locator('[aria-label="展開對話列表"]').click();
  await page
    .locator('nav[aria-label="主要導覽"]')
    .getByRole("button", { name: "設定", exact: true })
    .click();
  await page.getByRole("heading", { name: "設定", level: 1 }).waitFor({ timeout: 5_000 });
}

async function toProviders(page: Page) {
  await settingsRow(page, "在此新增").click();
  await inDialog(page, "模型供應商").click();
  await page.getByRole("dialog").getByRole("heading", { name: "選擇模型供應商" }).waitFor();
}

async function toKeyForm(page: Page, provider: string) {
  await toProviders(page);
  await inDialog(page, provider).click();
  return page.getByLabel(`輸入 ${provider} API 金鑰`);
}

export const SCENARIOS: readonly WebE2eScenario[] = [
  {
    id: "desktop-app-shell",
    name: "App Shell loads cleanly on Desktop with online status bar",
    viewport: "desktop",
    contextOptions: DESKTOP,
    async run({ page, url, capture }) {
      await page.goto(`${url}/`, { waitUntil: "load" });
      await waitForOnline(page, "desktop");
      await assertNoHorizontalOverflow(page, "desktop initial");
      await assertNoSpending(page, "desktop initial");
      const nav = page.locator('nav[aria-label="主要導覽"] button > span:first-of-type');
      const items = await nav.allInnerTexts();
      if (items.join() !== "新對話,Knowledge,Plugin,待核可腳本,設定")
        throw new Error(`sidebar items: ${items.join()}`);
      await page
        .locator(".foot2")
        .getByText(/^本機在線 · 延遲 \d+ ms$/)
        .waitFor({ timeout: 5_000 });
      await capture("desktop-app-shell");
      await capture("desktop-foundation-and-sidebar");
      return "online status bar visible, zero overflow, zero errors/CSP violations";
    },
  },
  {
    id: "desktop-conversation-flow",
    name: "Conversation flow: send message -> receive reply / turn completion -> renders in thread",
    viewport: "desktop",
    contextOptions: DESKTOP,
    async run({ page, relay, url, capture }) {
      await page.goto(`${url}/`, { waitUntil: "load" });
      await waitForOnline(page, "desktop");
      const convButton = page.getByRole("button", { name: /範例對話：週報整理/ }).first();
      await convButton.click({ timeout: 5_000 });
      await page.getByText("好的，以下是本週的工作重點摘要。").waitFor({
        state: "visible",
        timeout: 5_000,
      });

      const prompt = "請補充下週行動項目";
      const composer = page.locator('textarea[aria-label="訊息"]');
      await composer.fill(prompt);
      await page.locator("button", { hasText: "送出" }).click();

      await page
        .getByRole("main", { name: "訊息" })
        .getByText(`收到你的訊息：「${prompt}」— 這是來自 E2E fake relay 的回覆。`)
        .waitFor({ state: "visible", timeout: 5_000 });

      const submitted = relay.received.filter((m) => m.kind === "turn.submit");
      if (submitted.length !== 1) {
        throw new Error(`expected 1 turn.submit, got ${submitted.length}`);
      }
      await capture("desktop-conversation-flow");
      return `turn.submit sent and assistant reply rendered in thread`;
    },
  },
  {
    id: "desktop-dock-approval-and-sidebar",
    name: "Dock approval flow and sidebar navigation (Settings, Plugin, Scripts)",
    viewport: "desktop",
    contextOptions: DESKTOP,
    async run({ page, relay, url, capture }) {
      await page.goto(`${url}/`, { waitUntil: "load" });
      await waitForOnline(page, "desktop");
      await page
        .getByRole("button", { name: /範例對話：週報整理/ })
        .first()
        .click({ timeout: 5_000 });

      // Push an approval card and approve it in the dock.
      relay.push({ kind: "approval.request", p: { approval: SAMPLE_APPROVAL } });
      const dock = page.locator("section.dock");
      await dock.waitFor({ state: "visible", timeout: 5_000 });
      await capture("desktop-dock-approval");

      await dock.locator(".split .act").first().click({ timeout: 5_000 });
      await dock.waitFor({ state: "hidden", timeout: 5_000 });

      const decided = relay.received.find((m) => m.kind === "approval.decide");
      if (decided === undefined || decided.p.decision !== "approved") {
        throw new Error(`expected approval.decide approved, got ${JSON.stringify(decided)}`);
      }

      const nav = page.locator('nav[aria-label="主要導覽"]');
      for (const label of ["設定", "Knowledge", "Plugin", "待核可腳本", "新對話"]) {
        const btn = nav.getByRole("button", { name: new RegExp(label) });
        await btn.first().click({ timeout: 5_000 });
        await page.waitForTimeout(150);
        await assertNoSpending(page, label);
      }
      await capture("desktop-sidebar-nav");
      return "dock approved & dismissed cleanly; sidebar navigation verified";
    },
  },
  {
    id: "desktop-conversation-no-spend-and-401-link",
    name: "A turn refused with 401 says no spending and its button opens the provider's settings",
    viewport: "desktop",
    contextOptions: DESKTOP,
    async run({ page, relay, url, capture }) {
      relay.byok.connectAnthropic();
      await page.goto(`${url}/`, { waitUntil: "load" });
      await waitForOnline(page, "desktop");
      await page
        .getByRole("button", { name: /範例對話：週報整理/ })
        .first()
        .click();
      await page.locator('textarea[aria-label="訊息"]').fill("測試 401");
      await page.locator("button", { hasText: "送出" }).click();
      await expectText(page, "供應商拒絕了 API 金鑰（401）");
      if ((await page.locator(".notice-fix details[open]").count()) > 0)
        throw new Error("the terminal command is not secondary");
      await assertNoSpending(page, "401 card");
      await capture("desktop-conversation-no-spend-and-401-link");
      await page.getByRole("button", { name: "前往 Anthropic 設定" }).click();
      await page.getByRole("heading", { name: "Anthropic 設定" }).waitFor({ timeout: 5_000 });
      await expectText(page, "已連線 · API 金鑰");
      return "401 card links to the Anthropic settings page; no spending words";
    },
  },
  {
    id: "desktop-settings-home-and-add-modal",
    name: "設定 lists preferences and items; 在此新增 searches them",
    viewport: "desktop",
    contextOptions: DESKTOP,
    async run({ page, relay, url, capture }) {
      relay.byok.connectAnthropic();
      await openSettings(page, url, "desktop");
      await settingsRow(page, "Anthropic").waitFor({ timeout: 5_000 });
      const rows = await page.locator("main.set-page .set-name").allInnerTexts();
      const expected = "主題設定,語音輸入,Anthropic,MCP,Skills,在此新增";
      if (rows.join() !== expected) throw new Error(`settings rows: ${rows.join()}`);
      await capture("desktop-settings-home");
      await settingsRow(page, "在此新增").click();
      await capture("desktop-settings-home-and-add-modal");
      await page.getByLabel("搜尋", { exact: true }).fill("mcp");
      if ((await page.getByRole("dialog").locator(".set-row").count()) !== 1)
        throw new Error("the search did not narrow the menu");
      await inDialog(page, "MCP 伺服器").click();
      await page.getByRole("heading", { name: "新增 Remote MCP 伺服器" }).waitFor();
      return "six rows in order; the add menu is searchable and leads to the MCP form";
    },
  },
  {
    id: "desktop-settings-theme-and-voice",
    name: "主題設定 and 語音輸入 keep their choice in this browser",
    viewport: "desktop",
    contextOptions: DESKTOP,
    async run({ page, url, capture }) {
      await openSettings(page, url, "desktop");
      await settingsRow(page, "主題設定").click();
      await page.locator(".fx-choice", { hasText: "霜影" }).click();
      await page.getByRole("button", { name: "預覽" }).click();
      if ((await page.locator(".fx-now").count()) !== 0) {
        throw new Error("theme page should not render preview counter bar");
      }
      await page.waitForTimeout(1_500);
      await capture("desktop-settings-theme-and-voice");
      await page.getByRole("button", { name: "回到設定" }).click();
      await settingsRow(page, "語音輸入").click();
      await page.locator(".fx-choice", { hasText: "逐字 VERBATIM" }).click();
      await capture("desktop-settings-voice");
      const stored = await page.evaluate("localStorage.getItem('tars.effects.v1')");
      if (stored !== '{"palette":"frost","origin":"bottom-arc","transcription":"VERBATIM"}')
        throw new Error(`stored: ${String(stored)}`);
      return "both choices stored under tars.effects.v1";
    },
  },
  {
    id: "desktop-settings-provider-add-and-jwe-key",
    name: "A provider is added with a sealed key, through all five key states",
    viewport: "desktop",
    contextOptions: DESKTOP,
    async run({ page, relay, url, capture }) {
      await openSettings(page, url, "desktop");
      await toProviders(page);
      const choices = await page.getByRole("dialog").locator(".set-row .set-name").allInnerTexts();
      if (choices.join() !== "Anthropic,Gemini,OpenAI,OpenRouter")
        throw new Error(`providers to add: ${choices.join()}`);
      if ((await page.getByText("需處理").count()) > 0) throw new Error("需處理 is shown");
      await capture("desktop-settings-provider-pick");
      await inDialog(page, "Anthropic").click();
      const field = page.getByLabel("輸入 Anthropic API 金鑰");
      const go = page.getByRole("button", { name: "繼續" });
      const states = [
        [KEYS.rejected, "金鑰遭拒絕（401），請確認金鑰是否正確或已停用。", true, "rejected"],
        [
          KEYS.unreachable,
          "連不上供應商，已清空金鑰，請檢查網路後重新貼上。",
          false,
          "unreachable",
        ],
        [KEYS.locked, "本機金鑰庫已鎖住，已保留輸入的金鑰，解鎖後可再試一次。", true, "locked"],
      ] as const;
      for (const [key, text, kept, name] of states) {
        await field.fill(key);
        await go.click();
        await expectText(page, "正在連線驗證金鑰…");
        if (name === "rejected") await capture("desktop-settings-key-checking");
        await expectText(page, text);
        if ((await field.inputValue()) !== (kept ? key : ""))
          throw new Error(`${name}: the field ${kept ? "lost" : "kept"} the key`);
        await capture(`desktop-settings-key-${name}`);
      }
      await field.fill(KEYS.good);
      await page.getByRole("button", { name: "顯示金鑰" }).click();
      await page.getByRole("button", { name: "返回上一步" }).click();
      await inDialog(page, "Gemini").click();
      const other = page.getByLabel("輸入 Gemini API 金鑰");
      if ((await other.inputValue()) !== "" || (await other.getAttribute("type")) !== "password")
        throw new Error("another provider's field kept the key or its reveal");
      await page.getByRole("button", { name: "返回上一步" }).click();
      await inDialog(page, "Anthropic").click();
      await page.getByLabel("輸入 Anthropic API 金鑰").fill(KEYS.good);
      await go.click();
      await expectText(page, "驗證通過，已偵測到可用模型，按「繼續」進入供應商設定頁。");
      await capture("desktop-settings-provider-add-and-jwe-key");
      const last = relay.byok.opened.at(-1);
      if (last?.key !== KEYS.good || last.provider !== "anthropic" || last.baseUrl !== null)
        throw new Error("the local end did not open the sealed key");
      await assertKeyNotLeaked(page, relay);
      await go.click();
      await expectText(page, "已驗證並新增 Anthropic，以下為已偵測的模型清單。");
      await assertNoHorizontalOverflow(page, "provider page");
      await capture("desktop-settings-provider-added");
      return "five key states; JWE opened by the local end's P-256 key; no key outside its field";
    },
  },
  {
    id: "desktop-settings-provider-models-and-detail",
    name: "Models are switched, guarded by their alias and edited; the endpoint is saved",
    viewport: "desktop",
    contextOptions: DESKTOP,
    async run({ page, relay, url, capture }) {
      relay.byok.connectAnthropic();
      await openSettings(page, url, "desktop");
      await settingsRow(page, "Anthropic").click();
      await capture("desktop-settings-provider");
      const haiku = page.getByRole("switch", { name: "啟用 Claude Haiku 4.5" });
      await haiku.click();
      await page
        .locator('[role="switch"][aria-label="啟用 Claude Haiku 4.5"][aria-checked="true"]')
        .waitFor();
      await page.getByLabel("搜尋模型").fill("sonnet");
      await page.getByRole("switch", { name: "啟用 Claude Sonnet 5.6" }).click();
      await expectText(page, "別名「sonnet-default」正指向此模型，停用前請先變更別名。");
      await capture("desktop-settings-provider-alias-guard");
      await page.getByRole("button", { name: "變更別名" }).click();
      await page.getByLabel("指向模型").selectOption("anthropic/claude-sonnet-5-5");
      await capture("desktop-settings-provider-alias");
      await page.getByRole("button", { name: "儲存別名" }).click();
      await expectText(page, "別名「sonnet-default」已指向 Claude Sonnet 5.5。");
      const row = page.locator(".set-model-name", { hasText: "Claude Sonnet 5.6" });
      await row.click();
      await backToModels(page, "Claude Sonnet 5.6");
      await row.click();
      await page.getByLabel("Context 視窗").fill("1M");
      await page.getByRole("switch", { name: "推理" }).click();
      await capture("desktop-settings-provider-models-and-detail");
      await page.getByRole("button", { name: "儲存變更" }).click();
      await expectText(page, "模型設定已儲存。");
      const saved = relay.received.filter((m) => m.kind === "byok.models.save").at(-1);
      const edit = saved?.p.models?.[0];
      if (edit?.contextWindow !== 1_000_000 || edit.reasoning !== false)
        throw new Error(`model edit: ${JSON.stringify(edit)}`);
      const endpoint = page.getByLabel("端點位址（僅支援 HTTPS）");
      await endpoint.fill("http://10.0.0.2/v1");
      await page.getByRole("button", { name: "儲存端點" }).click();
      await expectText(page, "只接受 https:// 端點，不支援明文連線。");
      await endpoint.fill("api.anthropic.com/proxy");
      await page.getByRole("button", { name: "儲存端點" }).click();
      await expectText(page, "端點已儲存。");
      await endpoint.fill("llm.example.test/v1");
      await expectText(page, "目前的金鑰不會送到新主機，儲存時會被刪除。");
      await page.getByText("端點已儲存。").waitFor({ state: "hidden", timeout: 10_000 });
      await capture("desktop-settings-provider-endpoint");
      await assertNoHorizontalOverflow(page, "provider page");
      return "switch, alias guard, alias, details and endpoint each reached the local end";
    },
  },
  {
    id: "desktop-settings-provider-key-and-delete",
    name: "The key is replaced from 連線 > 金鑰; 刪除 asks first, and 取消 deletes nothing",
    viewport: "desktop",
    contextOptions: DESKTOP,
    async run({ page, relay, url, capture }) {
      relay.byok.connectAnthropic();
      await openSettings(page, url, "desktop");
      await settingsRow(page, "Anthropic").click();
      await settingsRow(page, "金鑰").click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("heading", { name: "更新 Anthropic API 金鑰" }).waitFor();
      await capture("desktop-settings-provider-key-update");
      await page.getByLabel("輸入 Anthropic API 金鑰").fill(KEYS.good);
      await dialog.getByRole("button", { name: "驗證並儲存" }).click();
      await expectText(page, "Anthropic 金鑰已驗證並儲存。");
      if (relay.byok.opened.at(-1)?.key !== KEYS.good)
        throw new Error("the local end did not open the sealed key");
      await assertKeyNotLeaked(page, relay);
      await page
        .getByText("Anthropic 金鑰已驗證並儲存。")
        .waitFor({ state: "hidden", timeout: 10_000 });

      const deletes = () => relay.received.filter((m) => m.kind === "byok.key.delete").length;
      const ask = async () => {
        await settingsRow(page, "刪除").click();
        await dialog.getByRole("heading", { name: "刪除 Anthropic？" }).waitFor();
      };
      await page.evaluate("document.querySelector('main.set-page .mcp-scroll').scrollTo(0, 1e6)");
      await ask();
      await capture("desktop-settings-provider-delete-confirm");
      await dialog.getByRole("button", { name: "取消" }).click();
      await dialog.waitFor({ state: "hidden", timeout: 5_000 });
      await expectText(page, "已連線 · API 金鑰");
      if (deletes() !== 0) throw new Error("取消 deleted the provider");
      await ask();
      await dialog.getByRole("button", { name: "刪除" }).click();
      await page.getByRole("heading", { name: "設定", level: 1 }).waitFor({ timeout: 5_000 });
      await settingsRow(page, "Anthropic").waitFor({ state: "hidden", timeout: 5_000 });
      if (deletes() !== 1) throw new Error(`刪除 was sent ${deletes()} times`);
      return "key replaced inside a JWE; 取消 sent no delete, 刪除 sent one and left the page";
    },
  },
  {
    id: "desktop-settings-mcp-and-skills",
    name: "mcp and Skills under 設定, with their way back",
    viewport: "desktop",
    contextOptions: DESKTOP,
    async run({ page, url, capture }) {
      await openSettings(page, url, "desktop");
      await settingsRow(page, "MCP").click();
      await expectText(page, "● 已連線");
      await capture("desktop-settings-mcp");
      await page.getByRole("button", { name: "browser", exact: true }).click();
      await expectText(page, "4 項工具 · 會詢問 2 · 不詢問 2");
      await capture("desktop-settings-mcp-server");
      await page.getByRole("button", { name: "回到設定" }).click();
      await settingsRow(page, "Skills").click();
      await expectText(page, "共 6 項");
      await capture("desktop-settings-mcp-and-skills");
      const text = await page.locator("main.set-page").innerText();
      if (/內建|外部|複製指令/.test(text)) throw new Error("Skills shows a removed label");
      return "MCP list, server page and Skills opened from 設定 and left by ← 設定";
    },
  },
  {
    id: "mobile-settings-and-provider-drawer",
    name: "Mobile: settings, key form and provider page with touch sizes, drawer and no overflow",
    viewport: "mobile",
    contextOptions: MOBILE,
    async run({ page, relay, url, capture }) {
      await openSettings(page, url, "mobile");
      const drawer = page.locator('aside[aria-label="對話列表"]');
      await drawer.waitFor({ state: "hidden", timeout: 5_000 });
      const check = async (label: string, root = "main") => {
        await page.waitForTimeout(250);
        await assertNoHorizontalOverflow(page, label);
        await assertTouchSizes(page, root, label);
        await assertNoSpending(page, label);
        await capture(`mobile-${label}`);
      };
      await check("settings-home");
      const field = await toKeyForm(page, "Anthropic");
      await field.fill(KEYS.good);
      await check("settings-key", '[role="dialog"]');
      await page.getByRole("button", { name: "繼續" }).click();
      await expectText(page, "驗證通過");
      await page.getByRole("button", { name: "繼續" }).click();
      await expectText(page, "已驗證並新增 Anthropic");
      await assertKeyNotLeaked(page, relay);
      await assertModelsWhole(page, "provider page");
      await check("settings-and-provider-drawer");
      await page.locator(".set-model-name", { hasText: "Claude Fable 5.1" }).click();
      await page.getByRole("button", { name: "儲存變更" }).waitFor({ timeout: 5_000 });
      await check("settings-model-detail", '[role="dialog"]');
      const foot = await page.locator(".set-modal-foot").boundingBox();
      if (foot === null || Math.abs(foot.y + foot.height - 844) > 1)
        throw new Error(`the dialog's actions are not at the bottom: ${JSON.stringify(foot)}`);
      await backToModels(page, "Claude Fable 5.1");
      await openDrawer(page);
      await capture("mobile-settings-drawer-open");
      await drawer.locator('[aria-label="關閉選單"]').click();
      await drawer.waitFor({ state: "hidden", timeout: 5_000 });
      for (const [name, label, title] of [
        ["主題設定", "settings-theme", "主題設定"],
        ["語音輸入", "settings-voice", "語音輸入"],
        ["Skills", "settings-skills", "Skills"],
        ["MCP", "settings-mcp", "Remote MCP"],
      ] as const) {
        await page.getByRole("button", { name: "回到設定" }).click();
        await settingsRow(page, name).click();
        await page.getByRole("heading", { name: title, level: 1 }).waitFor({ timeout: 5_000 });
        await check(label);
      }
      await page.getByRole("button", { name: "browser", exact: true }).click();
      await expectText(page, "4 項工具 · 會詢問 2 · 不詢問 2");
      await check("settings-mcp-server");
      return "every settings page: 44px controls, 16px fields, no overflow; ☰ opens the drawer";
    },
  },
  {
    id: "mobile-drawer-and-overflow",
    name: "Mobile (390x844) drawer open/close and zero horizontal overflow",
    viewport: "mobile",
    contextOptions: MOBILE,
    async run({ page, url, capture }) {
      await page.goto(`${url}/`, { waitUntil: "load" });
      await waitForOnline(page, "mobile");
      await assertNoHorizontalOverflow(page, "mobile initial");
      await capture("mobile-app-shell");

      const drawer = await openDrawer(page);
      await assertNoHorizontalOverflow(page, "mobile drawer open");
      await capture("mobile-drawer-open");

      await drawer.locator('[aria-label="關閉選單"]').click({ timeout: 5_000 });
      await drawer.waitFor({ state: "hidden", timeout: 5_000 });
      await assertNoHorizontalOverflow(page, "mobile drawer closed");
      return "mobile drawer opened/closed cleanly with zero horizontal overflow";
    },
  },
];

async function runScenario(
  browser: Browser,
  relay: FakeRelayController,
  scenario: WebE2eScenario,
  isProbe: (v: Violation) => boolean,
  evidenceDir: string | undefined,
): Promise<CheckReport> {
  relay.reset();
  const started = performance.now();
  const screenshots: string[] = [];
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];

  const context = await browser.newContext(scenario.contextOptions);
  await context.addInitScript(COLLECT_CSP_SCRIPT);
  const page = await context.newPage();
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  const capture = async (name: string) => {
    if (evidenceDir === undefined) return;
    const filename = `${name}.png`;
    await page.screenshot({
      path: join(evidenceDir, filename),
      animations: "disabled",
      caret: "hide",
    });
    screenshots.push(filename);
  };

  let evidence = "";
  let pass = true;
  try {
    evidence = await scenario.run({ page, relay, url: relay.url, capture });
  } catch (err) {
    pass = false;
    evidence = err instanceof Error ? err.message : String(err);
    await capture(`${scenario.id}-failure`).catch(() => {});
  }

  // Collect CSP violations and filter out zod 4's single expected eval probe.
  const seen = (await page
    .evaluate("globalThis.__tarsE2eCspSeen ?? []")
    .catch(() => [])) as Violation[];
  const probes = seen.filter(isProbe).length;
  const realViolations = seen.filter((v) => !isProbe(v));

  let probeConsoleBudget = probes;
  const realConsoleErrors: string[] = [];
  for (const text of consoleErrors) {
    if (probeConsoleBudget > 0 && text.includes("'unsafe-eval'")) {
      probeConsoleBudget -= 1;
      continue;
    }
    realConsoleErrors.push(text.split("\n")[0] ?? text);
  }

  const runtimeProblems = [
    ...pageErrors.map((e) => `pageerror: ${e}`),
    ...realConsoleErrors.map((e) => `console.error: ${e}`),
    ...realViolations.map((v) => `CSP violation: ${v.directive} ${v.blocked}`),
    ...(probes > 1 ? [`zod eval probe fired ${probes} times`] : []),
  ];

  if (runtimeProblems.length > 0) {
    pass = false;
    evidence = [evidence, ...runtimeProblems].filter(Boolean).join("; ");
  }

  await context.close();
  return {
    id: scenario.id,
    name: scenario.name,
    viewport: scenario.viewport,
    pass,
    evidence,
    durationMs: Math.round(performance.now() - started),
    screenshots,
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      evidence: { type: "string" },
    },
    strict: true,
  });
  const evidenceDir = values.evidence ?? process.env.TARS_E2E_EVIDENCE_DIR;
  if (evidenceDir !== undefined && evidenceDir !== "") {
    mkdirSync(evidenceDir, { recursive: true });
  }

  const startedAt = new Date().toISOString();
  const startedMs = performance.now();
  const chromiumPath = resolveChromium();
  const buildDir = mkdtempSync(join(tmpdir(), "tars-e2e-web-build-"));
  const chromeHome = mkdtempSync(join(tmpdir(), "tars-e2e-web-home-"));

  let relay: FakeRelayController | undefined;
  let browser: Browser | undefined;
  const reports: CheckReport[] = [];

  try {
    await buildApp(buildDir);
    relay = startFakeRelayServer(buildDir);

    const isProbe = createZodProbeMatcher(buildDir, relay.url);

    browser = await launch(chromeHome);

    for (const scenario of SCENARIOS) {
      const report = await runScenario(
        browser,
        relay,
        scenario,
        isProbe,
        evidenceDir !== undefined && evidenceDir !== "" ? evidenceDir : undefined,
      );
      reports.push(report);
      console.log(
        `${report.pass ? "PASS" : "FAIL"}  ${report.id} (${report.durationMs}ms): ${report.evidence}`,
      );
    }
  } finally {
    await browser?.close().catch(() => {});
    relay?.stop();
    rmSync(buildDir, { recursive: true, force: true });
    rmSync(chromeHome, { recursive: true, force: true });
  }

  const passed = reports.filter((r) => r.pass).length;
  const failed = reports.length - passed;
  const summary = {
    startedAt,
    durationMs: Math.round(performance.now() - startedMs),
    chromium: chromiumPath,
    total: reports.length,
    passed,
    failed,
    checks: reports,
  };

  if (evidenceDir !== undefined && evidenceDir !== "") {
    writeFileSync(join(evidenceDir, "report.json"), `${JSON.stringify(summary, null, 2)}\n`);
    console.log(`evidence written to ${evidenceDir}`);
  }

  console.log(`\n${passed}/${reports.length} web e2e checks passed`);
  if (failed > 0) process.exit(1);
}

if (import.meta.main) {
  await main();
}
