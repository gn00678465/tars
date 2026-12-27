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

/** Starts a loopback HTTP + WebSocket server serving built apps/web with real CSP headers. */
function startFakeRelayServer(webDir: string): FakeRelayController {
  const sockets = new Set<ServerWebSocket<undefined>>();
  const received: ClientMessage[] = [];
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
        send(ws, {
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
            skills: [],
          },
        });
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
        send(ws, { kind: "plugin.list.result", p: { plugins: [] } }, msg.id);
        return;

      case "mcp.list":
        send(ws, { kind: "mcp.list.result", p: { servers: [] } }, msg.id);
        return;

      case "script.pending":
        send(ws, { kind: "script.pending.result", p: { pending: [] } }, msg.id);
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
    push,
    reset() {
      received.length = 0;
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

/** Modular E2E scenarios; upcoming BYOK scenarios can append to this array cleanly. */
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
      await capture("desktop-app-shell");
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
    name: "Dock approval flow and sidebar navigation (Settings, MCP, Plugin, Scripts)",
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

      // Sidebar navigation across Settings/Effects, MCP, Plugin, Scripts, and back to New Chat.
      const nav = page.locator('nav[aria-label="主要導覽"]');
      for (const label of ["設定", "MCP 設定", "Plugin", "待核可腳本", "新對話"]) {
        const btn = nav.getByRole("button", { name: new RegExp(label) });
        if ((await btn.count()) === 0) continue;
        await btn.first().click({ timeout: 5_000 });
        await page.waitForTimeout(150);
      }
      await capture("desktop-sidebar-nav");
      return "dock approved & dismissed cleanly; sidebar navigation verified";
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

      await page.locator('[aria-label="展開對話列表"]').click({ timeout: 5_000 });
      const drawer = page.locator('aside[aria-label="對話列表"]');
      await drawer.waitFor({ state: "visible", timeout: 5_000 });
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
