// 入庫核可 from the remote page, end to end: a real submission through gates 1 and 2, the real
// tars serve, the page built from this tree in headless Chromium, and a relay on 127.0.0.1 that
// plays the Worker and its Durable Object (it signs each browser's Access JWT as Access would).
// Run with `bun scripts/build.ts && bun test/e2e/web-approve.ts [<screenshot dir>]`.
// Not part of `bun test`. Skips (77) without the sandbox tools, openssl or Chromium.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import type { ServerWebSocket } from "bun";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { MESSAGE_BYTES, PROTOCOL_VERSION } from "@tars/protocol";
import {
  INVESTOR_GROUPS,
  institutionalResult,
  institutionalScreen,
  playbookBql,
  stockResult,
  stockScreen,
} from "../../apps/web/src/components/view/screens.sample.ts";
import legacyChart from "../../apps/web/src/components/institutional-chart.sample.json";
import legacyDashboard from "../../apps/web/src/components/stock-dashboard.sample.json";
import { resolvePaths } from "../../src/core/paths.ts";
import { openDb } from "../../src/features/agent/db.ts";
import * as store from "../../src/features/agent/store.ts";
import { buildApp, launch, watch } from "../../apps/web/tools/approve/browser.ts";
import { E2E_BASE_URL_VAR } from "../../src/features/agent/provider.ts";
import { E2E_ACCESS_CERTS_URL_VAR, E2E_LINK_URL_VAR } from "../../src/features/serve/command.ts";
import { capabilities, startFakeAnthropic, tarsCall, text, toolUse } from "../fakes/anthropic.ts";
import { runDialog } from "./pty.ts";
import {
  EXIT_SKIP,
  finishChecks,
  printChecks,
  spawnStep,
  type Check,
  type Running,
} from "./sandbox.ts";
import { enterScriptNetns, lastJson, scriptHost } from "./script-host.ts";

const INNER = "TARS_E2E_WEB_APPROVE_INNER";
const WEB_DIR = "TARS_E2E_WEB_APPROVE_WEB";
const SHOTS_DIR = "TARS_E2E_WEB_APPROVE_SHOTS";
const MODEL = "model-e2e";
const TEAM = "team.example.test";
const AUD = "aud-e2e";
const OWNER = "owner@example.test";
const CHROMIUM = process.env.CHROMIUM ?? "/usr/bin/chromium";

const LINK = `
[link]
url = "wss://link.example.test/link"
access_team_domain = "${TEAM}"
access_aud = "${AUD}"
owner_email = "${OWNER}"
app_url = "https://app.example.test"
`;

const PROBE = `# /// script
# requires-python = ">=3.12"
# dependencies = []
#
# [tool.tars]
# name = "probe"
# summary = "e2e probe for the page's approval"
# effects = "read-only"
# args = "<words>"
# outputs = "one line"
# exit = { 0 = "ok" }
# ///
import sys
print("PROBE " + " ".join(sys.argv[1:]))
`;

/** A script whose review is far over one message: every line has CJK, quotes and a backslash. */
const bigScript = (name: string) => `# /// script
# requires-python = ">=3.12"
# dependencies = []
#
# [tool.tars]
# name = "${name}"
# summary = "e2e: a review longer than one message"
# effects = "read-only"
# args = "<words>"
# outputs = "one line"
# exit = { 0 = "ok" }
# ///
LINES = [
${Array.from({ length: 7_000 }, (_, i) => `    "第 ${i} 行：審查資料 \\"引號\\" 與反斜線 \\\\ 都要原樣顯示",`).join("\n")}
]
print("${name.toUpperCase()}", len(LINES))
`;
/** 24 stocks with a year of closes; the quote run adds a range, a calendar and news to each. */
const STOCKS = { stocks: 24, points: 260, news: 3 };
const MARKET_DATA = stockResult(
  STOCKS,
  playbookBql(
    await Bun.file(
      join(import.meta.dir, "../../tars-skills/tars-mode/playbooks/stock-dashboard.md"),
    ).text(),
  ),
);
/**
 * A stand-in for finmind-market and a quote script, printing what they print: `query --dataset
 * price` and `query --dataset institutional` as finmind-market does, `quotes` a quote script's.
 */
const MARKET = `# /// script
# requires-python = ">=3.12"
# dependencies = []
#
# [tool.tars]
# name = "market"
# summary = "e2e: market data in finmind-market's formats"
# effects = "read-only"
# args = "query --dataset price | query --dataset institutional | quotes | holdings; e2e is the trial"
# outputs = "one line of JSON, in finmind-market's formats for query"
# exit = { 0 = "ok", 2 = "usage" }
# ///
import json, sys
DATA = json.loads(${JSON.stringify(
  JSON.stringify({
    price: MARKET_DATA.price,
    institutional: institutionalResult(),
    quotes: MARKET_DATA.quotes,
    holdings: MARKET_DATA.ledger,
  }),
)})
args = sys.argv[1:]
if args[:2] == ["query", "--dataset"] and len(args) == 3 and args[2] in ("price", "institutional"):
    print(json.dumps(DATA[args[2]], ensure_ascii=False))
elif args in (["quotes"], ["holdings"]):
    print(json.dumps(DATA[args[0]], ensure_ascii=False))
elif args == ["e2e"]:
    print("trial: price, institutional and quotes ready")
else:
    print("usage: query --dataset price|institutional, or quotes", file=sys.stderr)
    sys.exit(2)
`;
const utf8 = (s: string) => new TextEncoder().encode(s).length;

type Frame = Record<string, unknown>;
interface Side {
  readonly side: "link" | "browser";
  readonly conn?: string;
  readonly jwt?: string;
}
type Msg = { kind: string; id: string; re?: string; p: Record<string, unknown> };
const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json",
};

/**
 * The Worker and the DO on one port: the built page, the browsers' /ws, and the local end's
 * link. Each browser gets a connection id and an open frame with the JWT `jwt()` signs; frames
 * between the two sides pass as the DO passes them. `frames` keeps what the local end sent,
 * `fromBrowsers` what the pages sent. `cut` drops a page's connection as a network would;
 * `loseDecided` keeps the next script.decide.result from its page and cuts that page instead;
 * `hold` turns pages away until it is let go, as a network that stays down; `cutParts` cuts the
 * page that the next long text's second part goes to, in place of passing it, and keeps the
 * page's connection in `partCuts`.
 */
function startRelay(web: string, jwt: () => Promise<string>) {
  let link: ServerWebSocket<Side> | undefined;
  const browsers = new Map<string, ServerWebSocket<Side>>();
  const frames: Frame[] = [];
  const opened: string[] = [];
  const closes: { conn: string; code: number }[] = [];
  const fromBrowsers: Msg[] = [];
  let loseDecided = false;
  let held = false;
  let cutParts = false;
  const partCuts: string[] = [];
  const cut = (conn: string) => browsers.get(conn)?.close(1012, "");
  const toLink = (f: Frame) => link?.send(JSON.stringify(f));
  const server = Bun.serve<Side>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      // The local end's link: tars takes only ws://127.0.0.1:<port>, so it is the root's upgrade.
      if (url.pathname === "/" && req.headers.get("upgrade") === "websocket")
        return srv.upgrade(req, { data: { side: "link" } satisfies Side })
          ? undefined
          : new Response("", { status: 400 });
      if (url.pathname === "/ws" && held) return new Response("", { status: 503 });
      // Signed before the upgrade: the open frame must reach the local end before the page's hello.
      if (url.pathname === "/ws")
        return jwt().then((token) =>
          srv.upgrade(req, {
            data: { side: "browser", conn: crypto.randomUUID(), jwt: token } satisfies Side,
          })
            ? undefined
            : new Response("", { status: 400 }),
        );
      const path = normalize(url.pathname).replace(/^\/+/, "") || "index.html";
      const file = Bun.file(join(web, path));
      return file.exists().then((ok) =>
        ok
          ? new Response(file, {
              headers: { "content-type": TYPES[extname(path)] ?? "text/plain" },
            })
          : new Response(Bun.file(join(web, "index.html")), {
              headers: { "content-type": "text/html" },
            }),
      );
    },
    websocket: {
      open(ws) {
        const d = ws.data;
        if (d.side === "link") {
          link = ws;
          return;
        }
        const conn = d.conn as string;
        browsers.set(conn, ws);
        opened.push(conn);
        ws.send(
          JSON.stringify({
            v: PROTOCOL_VERSION,
            id: crypto.randomUUID(),
            kind: "relay.status",
            p: { online: link !== undefined, localSince: Date.now() },
          }),
        );
        toLink({ t: "open", conn, jwt: d.jwt, country: "TW", ua: "e2e-chromium" });
      },
      message(ws, data) {
        if (typeof data !== "string") return;
        const d = ws.data;
        if (d.side === "browser") {
          if (data === "ping") return void ws.send("pong");
          try {
            const m = JSON.parse(data) as Msg;
            fromBrowsers.push(m);
            toLink({ t: "msg", conn: d.conn, m });
          } catch {
            // A page sends JSON only.
          }
          return;
        }
        if (data === "ping") return void ws.send("pong");
        const f = JSON.parse(data) as Frame;
        frames.push(f);
        if (f.t === "msg" && loseDecided && (f.m as Msg).kind === "script.decide.result") {
          loseDecided = false;
          return cut(f.to as string);
        }
        if (
          f.t === "msg" &&
          cutParts &&
          (f.m as Msg).kind === "text.part" &&
          (f.m as Msg).p.index === 1
        ) {
          cutParts = false;
          partCuts.push(f.to as string);
          return cut(f.to as string);
        }
        if (f.t === "msg") browsers.get(f.to as string)?.send(JSON.stringify(f.m));
        if (f.t === "drop") {
          closes.push({ conn: f.conn as string, code: f.code as number });
          browsers.get(f.conn as string)?.close(f.code as number, "");
        }
      },
      close(ws) {
        const d = ws.data;
        if (d.side === "link") link = undefined;
        else if (d.conn !== undefined && browsers.delete(d.conn))
          toLink({ t: "close", conn: d.conn });
      },
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    linkUrl: `ws://127.0.0.1:${server.port}`,
    frames,
    opened,
    closes,
    fromBrowsers,
    cut,
    loseDecided: () => void (loseDecided = true),
    hold: (on: boolean) => void (held = on),
    cutParts: () => void (cutParts = true),
    partCuts,
    toLink,
    linked: () => link !== undefined,
    stop: () => server.stop(true),
  };
}

async function until<T>(what: string, probe: () => T | undefined | false, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = probe();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

async function inner(): Promise<number> {
  const openssl = Bun.which("openssl");
  if (openssl === null || !(await Bun.file(CHROMIUM).exists())) {
    console.error("e2e:web-approve SKIP, missing: openssl or Chromium");
    return EXIT_SKIP;
  }
  const web = process.env[WEB_DIR] as string;
  const shots = process.env[SHOTS_DIR] as string;
  mkdirSync(shots, { recursive: true });
  const { host, step } = scriptHost("tars-e2e-web-approve-");
  const fake = startFakeAnthropic();
  fake.models = [
    {
      id: MODEL,
      display_name: "Model E2E",
      max_input_tokens: 200000,
      max_tokens: 32000,
      capabilities: capabilities(["low", "medium", "high"]),
    },
  ];
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid: "e2e-1", alg: "RS256" };
  const certs = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) =>
      new URL(req.url).pathname === "/cdn-cgi/access/certs"
        ? Response.json({ keys: [jwk] })
        : new Response("no", { status: 404 }),
  });
  /** Whose login the relay vouches for next: the owner's, or someone Access let in by mistake. */
  let email = OWNER;
  const jwt = () => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ email })
      .setProtectedHeader({ alg: "RS256", kid: "e2e-1" })
      .setIssuer(`https://${TEAM}`)
      .setAudience(AUD)
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(privateKey);
  };
  const relay = startRelay(web, jwt);
  const data = join(host.home, ".local/share");
  const env = {
    [E2E_BASE_URL_VAR]: fake.url,
    [E2E_LINK_URL_VAR]: relay.linkUrl,
    [E2E_ACCESS_CERTS_URL_VAR]: `http://127.0.0.1:${certs.port}`,
    XDG_CONFIG_HOME: join(host.home, ".config"),
    XDG_DATA_HOME: data,
  };
  const run = (name: string, command: string) => step(name, command, env);
  const checks: Check[] = [];
  const check = (id: string, claim: string, pass: boolean, evidence: string) => {
    checks.push({ id, claim, pass, evidence });
    console.log(`${pass ? "PASS" : "FAIL"} ${id}: ${evidence.slice(0, 600)}`);
  };
  const brief = (r: { exitCode: number | null; stdout: string; stderr: string }) =>
    `exit ${r.exitCode}; stdout ${JSON.stringify(r.stdout.slice(0, 400))}; stderr ${JSON.stringify(r.stderr.slice(-400))}`;
  const library = join(host.fakeHome, ".local/share/tars/scripts/library/probe");
  const inLibrary = () => Bun.file(join(library, "current", "script.py")).exists();

  let serving: Running | undefined;
  const chromeHome = mkdtempSync(join(tmpdir(), "tars-e2e-chromium-"));
  const browser = await launch(chromeHome);

  try {
    // --- Setup: install, a model and its key, [link] and the client certificate.
    const fixtures = join(host.work, "fixtures");
    mkdirSync(fixtures, { recursive: true });
    writeFileSync(join(fixtures, "SOUL.md"), "# Soul\n");
    writeFileSync(join(fixtures, "MEMORY.md"), "# Memory\n");
    const setup = await run(
      "setup",
      `tars install --soul ${fixtures}/SOUL.md --memory ${fixtures}/MEMORY.md --no-modify-path && tars config init`,
    );
    if (setup.exitCode !== 0) throw new Error(`setup failed: ${brief(setup)}`);
    const key = await runDialog(host, {
      name: "llm-key-set",
      command: "tars llm key set anthropic",
      tty: true,
      env,
      turns: [{ expect: "API 金鑰：", send: "sk-e2e-fake-key\n" }],
    });
    if (key.exitCode !== 0) throw new Error(`llm key set failed: ${brief(key)}`);
    const models = await run(
      "models",
      `tars models refresh && tars models set anthropic/${MODEL} --input 3 --output 15 --cache-read 0.3 --cache-write 3.75 && tars models enable anthropic/${MODEL} && tars models default anthropic/${MODEL}`,
    );
    if (models.exitCode !== 0) throw new Error(`models failed: ${brief(models)}`);
    const configFile = join(host.fakeHome, ".config/tars/config.toml");
    writeFileSync(configFile, readFileSync(configFile, "utf8") + LINK);
    const made = Bun.spawnSync(
      [
        openssl,
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        join(host.work, "client.key"),
        "-out",
        join(host.work, "client.pem"),
        "-days",
        "30",
        "-subj",
        "/CN=tars-e2e",
      ],
      { stderr: "pipe" },
    );
    if (made.exitCode !== 0) throw new Error(`openssl failed: ${made.stderr.toString()}`);
    const linkSetup = await runDialog(host, {
      name: "link-setup",
      command: `tars link setup --cert ${host.work}/client.pem --key ${host.work}/client.key`,
      tty: true,
      env,
      turns: [{ expect: "確定？輸入 yes 或 no：", send: "yes\n" }],
    });
    if (linkSetup.exitCode !== 0) throw new Error(`link setup failed: ${brief(linkSetup)}`);

    // --- A real submission: gate 1 (submit), gate 2 (a trial and the report).
    const draft = join(host.fakeHome, ".local/share/tars/workspace/drafts/probe");
    mkdirSync(draft, { recursive: true });
    writeFileSync(join(draft, "script.py"), PROBE);
    writeFileSync(
      join(host.work, "review.md"),
      "Read every line: prints its arguments, no network.\n",
    );
    writeFileSync(
      join(host.work, "review-2.md"),
      "A second report, attached after the page showed the first.\n",
    );
    const gates = await run(
      "gates-1-2",
      [
        "tars script submit ~/.local/share/tars/workspace/drafts/probe",
        "tars script trial probe -- e2e",
        `tars script review probe --report ${host.work}/review.md`,
        "tars script list --json",
      ].join(" && "),
    );
    const listed = lastJson(gates.stdout) as unknown as {
      name: string;
      state: string;
      version: string;
    }[];
    const pending = Array.isArray(listed) ? listed.find((s) => s.name === "probe") : undefined;
    check(
      "gates-1-2",
      "submit passes gate 1, a trial and a report complete gate 2: probe awaits approval",
      gates.exitCode === 0 && pending?.state === "awaiting-approve",
      brief(gates),
    );
    const version = pending?.version ?? "";

    // --- Only the owner's own terminal runs approve; inside a tars session it is refused.
    const inSession = await step("approve-in-session", "tars script approve probe </dev/null", {
      ...env,
      TARS_IN_SESSION: "1",
    });
    check(
      "in-session",
      "tars script approve inside a tars session exits 1 without approving",
      inSession.exitCode === 1 &&
        inSession.stderr.includes("outside the tars session") &&
        !(await inLibrary()),
      brief(inSession),
    );

    // --- A conversation from before this stage: a chart_show and a dashboard_show, each done.
    const legacyConv = await seedLegacy(host.fakeHome);

    // --- tars serve on the relay.
    serving = spawnStep(host, {
      name: "serve",
      argv: ["sh", "-c", "exec tars serve"],
      cwd: host.home,
      env,
      timeoutMs: 600_000,
    });
    await until("tars serve's link", () => relay.linked(), 30_000);

    // --- A model that asks for the approval gets the allowlist's refusal (a test connection).
    const T = "77777777-7777-4777-8777-777777777777";
    relay.toLink({ t: "open", conn: T, jwt: await jwt(), country: "TW", ua: "e2e" });
    const sent = (id: string, kind: string, p: unknown) =>
      relay.toLink({ t: "msg", conn: T, m: { v: PROTOCOL_VERSION, id, kind, p } });
    const reply = (to: string, re: string) =>
      until(
        `reply to ${re}`,
        () =>
          relay.frames.find((f) => f.t === "msg" && f.to === to && (f.m as Msg).re === re)?.m as
            | Msg
            | undefined,
      );
    sent("t-hello", "hello", {});
    await reply(T, "t-hello");
    fake.reply(tarsCall("tu1", ["script", "approve", "probe"]), text("核可不了"));
    sent("t-turn", "turn.submit", { requestId: "r-model", text: "幫我核可 probe" });
    await until(
      "the model's turn to end",
      () =>
        relay.frames.find(
          (f) =>
            f.t === "msg" &&
            f.to === T &&
            (f.m as Msg).kind === "turn" &&
            (f.m as Msg).p.requestId === "r-model" &&
            (f.m as Msg).p.state !== "started",
        ),
      60_000,
    );
    const toolResult = JSON.stringify(fake.messages()[1]?.body ?? {});
    check(
      "model-refused",
      "a model's tars tool call `script approve probe` is refused by the allowlist; nothing is installed",
      toolResult.includes("白名單") && !(await inLibrary()),
      toolResult.slice(toolResult.indexOf("tool_result"), toolResult.indexOf("tool_result") + 300),
    );

    // --- A connection tars serve never checked: script.decide gets not_allowed and a drop.
    const reviewT = "t-review";
    sent(reviewT, "script.review", { name: "probe" });
    const digest = String(((await reply(T, reviewT)).p.review as { digest?: string }).digest);
    const S = "88888888-8888-4888-8888-888888888888";
    relay.toLink({
      t: "msg",
      conn: S,
      m: {
        v: PROTOCOL_VERSION,
        id: "s-decide",
        kind: "script.decide",
        p: { decision: "approve", name: "probe", digest, typed: "probe" },
      },
    });
    const stranger = await reply(S, "s-decide");
    await until("the stranger's drop", () =>
      relay.frames.find((f) => f.t === "drop" && f.conn === S),
    );
    check(
      "unverified-conn",
      "script.decide from a connection that never passed the Access check: not_allowed, dropped, nothing installed",
      stranger.kind === "nack" && stranger.p.reason === "not_allowed" && !(await inLibrary()),
      JSON.stringify(stranger),
    );
    // The test connection's showing is not the page's: it goes away with T.
    relay.toLink({ t: "close", conn: T });

    // --- A browser whose Access login is not the owner's: dropped 4003, no entry.
    email = "someone-else@example.test";
    const intruder = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    watch(intruder, "intruder");
    const intruderOpened = relay.opened.length;
    await intruder.goto(relay.url);
    const intruderConn = await until(
      "the intruder's connection",
      () => relay.opened[intruderOpened],
    );
    await until("the intruder's drop", () => relay.closes.find((c) => c.conn === intruderConn));
    await intruder.waitForTimeout(500);
    await intruder.screenshot({ path: join(shots, "1-not-owner.png") });
    check(
      "not-owner",
      "a page whose Access JWT is not the owner's is dropped with 4003 and shows no 待核可腳本",
      relay.closes.some((c) => c.conn === intruderConn && c.code === 4003) &&
        (await intruder.getByRole("button", { name: /待核可腳本/ }).count()) === 0,
      JSON.stringify(relay.closes),
    );
    await intruder.close();
    email = OWNER;

    // --- The owner's page: the entry, the list, the review.
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    watch(page, "owner");
    const pageOpened = relay.opened.length;
    await page.goto(relay.url);
    const pageConn = await until("the page's connection", () => relay.opened[pageOpened]);
    const entry = page.getByRole("button", { name: /待核可腳本/ });
    await entry.waitFor({ timeout: 30_000 });
    await page.screenshot({ path: join(shots, "2-entry.png") });
    check(
      "entry",
      "the sidebar shows 待核可腳本 with the count of submissions waiting",
      ((await entry.textContent()) ?? "").includes("1"),
      `${await entry.textContent()}`,
    );
    await entry.click();
    await page.locator("main.mcp-page").getByRole("button", { name: /probe/ }).click();
    const pre = page.locator("pre.script-review");
    await pre.waitFor({ timeout: 30_000 });
    const shown = (await pre.textContent()) ?? "";
    await page.screenshot({ path: join(shots, "3-review.png"), fullPage: true });
    check(
      "review-shown",
      "the page shows the terminal's review text: the new script, gate 1's hashes, the trial and the report",
      shown.includes('  | print("PROBE " + " ".join(sys.argv[1:]))') &&
        shown.includes("== gate 1 ==") &&
        shown.includes(`version id     ${version}`) &&
        shown.includes("trial 1:") &&
        shown.includes("Read every line"),
      shown.slice(0, 600),
    );

    // --- Changed after it was shown: a new report replaces the old one.
    const swap = await run(
      "review-again",
      `tars script review probe --report ${host.work}/review-2.md`,
    );
    const typed = page.getByLabel(/輸入腳本名稱 probe/);
    await typed.fill("probe");
    await page.getByRole("button", { name: "核可入庫" }).click();
    const changedNote = page.getByText("內容或相關資料有變，沒有核可");
    await changedNote.waitFor({ timeout: 60_000 });
    await page.getByText("A second report").waitFor({ timeout: 30_000 });
    await page.screenshot({ path: join(shots, "4-changed.png"), fullPage: true });
    check(
      "changed",
      "a report attached after the page showed the review: the approval is refused as changed, nothing installed, the new text is shown",
      swap.exitCode === 0 && !(await inLibrary()),
      brief(swap),
    );

    // --- The connection drops while the review is shown: the local end forgot that showing, so
    // the page reads the review again on its new connection instead of offering the old one.
    const reviews = () => relay.fromBrowsers.filter((m) => m.kind === "script.review").length;
    const reviewsBefore = reviews();
    const cutOpened = relay.opened.length;
    relay.cut(pageConn);
    const secondConn = await until("the page's reconnect", () => relay.opened[cutOpened], 60_000);
    await until("the review read again", () => reviews() > reviewsBefore, 60_000);
    await pre.waitFor({ timeout: 30_000 });
    await page.screenshot({ path: join(shots, "r2-1-review-after-reconnect.png"), fullPage: true });
    check(
      "reconnect-review",
      "after a reconnect the page reads the review again on the new connection",
      secondConn !== pageConn && reviews() === reviewsBefore + 1,
      `review requests ${reviewsBefore} -> ${reviews()}; connections ${pageConn} -> ${secondConn}`,
    );

    // --- Approved from the page, and the answer lost: the connection drops before it arrives.
    // On the next connection the page asks what became of probe and says it is in the library.
    relay.loseDecided();
    const decidedOpened = relay.opened.length;
    await typed.fill("probe");
    await page.getByRole("button", { name: "核可入庫" }).click();
    await until("the cut after the approval", () => relay.opened[decidedOpened], 120_000);
    const approvedNote = page.getByText(`已核可入庫：probe（版本 ${version}）`);
    await approvedNote.waitFor({ timeout: 120_000 });
    await page.screenshot({
      path: join(shots, "r2-2-approved-after-reconnect.png"),
      fullPage: true,
    });
    await page.screenshot({ path: join(shots, "5-approved.png"), fullPage: true });
    const decides = relay.fromBrowsers.filter((m) => m.kind === "script.decide");
    const asked = relay.fromBrowsers.filter((m) => m.kind === "script.state");
    const lost = relay.frames
      .filter((f) => f.t === "msg" && f.to === secondConn)
      .map((f) => f.m as Msg)
      .filter((m) => m.kind === "script.decide.result");
    check(
      "lost-answer",
      "the approval's answer lost to a dropped connection: the page asks the script's state, says it is in the library, offers no form, and sent the approval once",
      lost.length === 1 &&
        (lost[0]?.p.outcome as { kind?: string } | undefined)?.kind === "approved" &&
        asked.length >= 1 &&
        decides.length === 2 &&
        (await page.locator("form.script-confirm").count()) === 0,
      `decide sent ${decides.length}; state asked ${asked.length}; lost ${JSON.stringify(lost[0])}`,
    );
    const show = await run("show", "tars script show probe --json && tars script list --json");
    const shownJson = JSON.parse(show.stdout.trim().split("\n")[0] ?? "{}") as { version?: string };
    const afterList = lastJson(show.stdout) as unknown as { name: string; state: string }[];
    const record = JSON.parse(
      readFileSync(join(library, "versions", version, "approval.json"), "utf8"),
    ) as { gate3: { via: Record<string, unknown> }; gate2: { review: { report: string } } };
    check(
      "approved",
      "tars script show has the new version, list says approved, and approval.json records the page's connection",
      show.exitCode === 0 &&
        shownJson.version === version &&
        afterList.find((s) => s.name === "probe")?.state === "approved" &&
        record.gate3.via.kind === "web" &&
        record.gate3.via.conn === secondConn &&
        record.gate2.review.report.startsWith("A second report"),
      `${brief(show)}; via ${JSON.stringify(record.gate3.via)}`,
    );
    const ran = await run("run", "tars script run probe -- from the page");
    check(
      "run",
      "tars script run runs the version approved from the page",
      ran.exitCode === 0 && ran.stdout.includes("PROBE from the page"),
      brief(ran),
    );
    await page.getByRole("button", { name: /待核可腳本\s*0/ }).waitFor({ timeout: 30_000 });
    check("entry-cleared", "after approving, the entry counts 0", true, "待核可腳本 0");

    // --- The page's decision is asked about by its action. Each scenario below approves a new
    // version from the page, keeps the answer from it and keeps it offline while things happen.
    const submitAs = async (word: string) => {
      writeFileSync(join(draft, "script.py"), PROBE.replace('"PROBE "', `"${word} "`));
      const r = await run(
        `submit-${word}`,
        [
          "tars script submit ~/.local/share/tars/workspace/drafts/probe",
          "tars script trial probe -- e2e",
          `tars script review probe --report ${host.work}/review.md`,
          "tars script list --json",
        ].join(" && "),
      );
      const rows = lastJson(r.stdout) as unknown as { name: string; version: string }[];
      const v = Array.isArray(rows) ? rows.find((x) => x.name === "probe")?.version : undefined;
      if (r.exitCode !== 0 || v === undefined) throw new Error(`submit ${word}: ${brief(r)}`);
      return v;
    };
    const current = async (name: string) => {
      const r = await run(name, "tars script show probe --json");
      return (JSON.parse(r.stdout.trim().split("\n")[0] ?? "{}") as { version?: string }).version;
    };
    /** Approves the submission from the page; the answer is lost and the page stays offline. */
    const approveOffline = async () => {
      // A fresh load reads the list the new submission is in.
      await page.reload();
      await page.getByRole("button", { name: /待核可腳本\s*1/ }).click({ timeout: 30_000 });
      await page.locator("main.mcp-page").getByRole("button", { name: /probe/ }).click();
      await pre.waitFor({ timeout: 30_000 });
      const before = relay.frames.length;
      relay.hold(true);
      relay.loseDecided();
      await typed.fill("probe");
      await page.getByRole("button", { name: "核可入庫" }).click();
      const answered = await until(
        "the approval's lost answer",
        () =>
          relay.frames
            .slice(before)
            .map((f) => f.m as Msg | undefined)
            .find((m) => m?.kind === "script.decide.result"),
        120_000,
      );
      const action = relay.fromBrowsers.findLast((m) => m.kind === "script.decide")?.p.action;
      return { answered, action: String(action) };
    };
    const reconnected = async () => {
      const opened = relay.opened.length;
      relay.hold(false);
      return until("the page's reconnect", () => relay.opened[opened], 60_000);
    };

    // tars serve stops after the approval finished and starts again: the page asks the new one.
    const A = await submitAs("PROBE-A");
    const restartLost = await approveOffline();
    serving.child.kill("SIGTERM");
    await serving.result;
    await until("the link to go away", () => !relay.linked(), 30_000);
    serving = spawnStep(host, {
      name: "serve-again",
      argv: ["sh", "-c", "exec tars serve"],
      cwd: host.home,
      env,
      timeoutMs: 600_000,
    });
    await until("tars serve's link again", () => relay.linked(), 30_000);
    const restartConn = await reconnected();
    await page.getByText(`已核可入庫：probe（版本 ${A}）。`).waitFor({ timeout: 120_000 });
    await page.screenshot({ path: join(shots, "r4-1-restart-approved.png"), fullPage: true });
    const restartAsked = relay.fromBrowsers.filter(
      (m) => m.kind === "script.state" && m.p.action === restartLost.action,
    );
    const restartDecision = JSON.parse(
      readFileSync(
        join(host.fakeHome, ".local/share/tars/scripts/decisions", `${restartLost.action}.json`),
        "utf8",
      ),
    ) as { kind?: string; version?: string };
    check(
      "restart-recorded",
      "the approval finished, its answer was lost, tars serve started again: the reconnected page asks by the decision's action and says it is installed",
      (restartLost.answered.p.outcome as { kind?: string }).kind === "approved" &&
        restartAsked.length >= 1 &&
        restartDecision.kind === "approved" &&
        restartDecision.version === A &&
        (await current("show-a")) === A &&
        (await page.locator("form.script-confirm").count()) === 0,
      `action ${restartLost.action}; asked ${restartAsked.length}; decision ${JSON.stringify(restartDecision)}; conn ${restartConn}`,
    );

    // #385: the approval of C finished and its answer was lost; meanwhile the owner approves D in
    // the terminal and submits C again. The page asks about its own decision: C was installed.
    const C = await submitAs("PROBE-C");
    const lostC = await approveOffline();
    const D = await submitAs("PROBE-D");
    const terminal = await runDialog(host, {
      name: "approve-d-terminal",
      command: "tars script approve probe",
      tty: true,
      env,
      turns: [
        { expect: "Run it once for real before deciding? [y/N] ", send: "n\n" },
        { expect: "Type probe to approve it", send: "probe\n" },
      ],
    });
    const again = await submitAs("PROBE-C");
    const decidesBefore = relay.fromBrowsers.filter((m) => m.kind === "script.decide").length;
    await reconnected();
    const note = page.getByText(`已核可入庫：probe（版本 ${C}），目前版本已是 ${D}。`);
    await note.waitFor({ timeout: 120_000 });
    await page.screenshot({ path: join(shots, "r4-2-issue-385.png"), fullPage: true });
    const status = (await page.locator("main.mcp-page [role=status]").textContent()) ?? "";
    const listed385 = lastJson(
      (await run("list-385", "tars script list --json")).stdout,
    ) as unknown as {
      name: string;
      state: string;
      version: string;
    }[];
    check(
      "issue-385",
      "C approved from the page with the answer lost, D approved in the terminal, C submitted again: on reconnect the page says C was installed and D is current, not 未核可",
      (lostC.answered.p.outcome as { kind?: string }).kind === "approved" &&
        terminal.exitCode === 0 &&
        again === C &&
        (await current("show-d")) === D &&
        listed385.find((x) => x.name === "probe")?.version === C &&
        !status.includes("未核可") &&
        relay.fromBrowsers.filter((m) => m.kind === "script.decide").length === decidesBefore &&
        relay.fromBrowsers.some((m) => m.kind === "script.state" && m.p.action === lostC.action),
      `C ${C}; D ${D}; terminal exit ${terminal.exitCode} missed ${terminal.missed}; status ${JSON.stringify(status)}`,
    );

    // --- Reviews far over one message come in parts: the page shows all of it and approves it.
    const submitBig = async (name: string, script = bigScript(name)) => {
      const dir = join(host.fakeHome, ".local/share/tars/workspace/drafts", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "script.py"), script);
      const r = await run(
        `submit-${name}`,
        [
          `tars script submit ~/.local/share/tars/workspace/drafts/${name}`,
          `tars script trial ${name} -- e2e`,
          `tars script review ${name} --report ${host.work}/review.md`,
          "tars script list --json",
        ].join(" && "),
      );
      const rows = lastJson(r.stdout) as unknown as { name: string; version: string }[];
      const v = Array.isArray(rows) ? rows.find((x) => x.name === name)?.version : undefined;
      if (r.exitCode !== 0 || v === undefined) throw new Error(`submit ${name}: ${brief(r)}`);
      return v;
    };
    /** What the local end sent the page for one script.review: its header and its parts. */
    const sentReview = (conn: string) => {
      const asked = relay.fromBrowsers.findLast((m) => m.kind === "script.review");
      const toPage = relay.frames
        .filter((f) => f.t === "msg" && f.to === conn)
        .map((f) => f.m as Msg)
        .filter((m) => m.re === asked?.id);
      const parts = toPage.filter((m) => m.kind === "text.part");
      return {
        head: toPage.find((m) => m.kind === "script.review.result")?.p.review as
          | { kind?: string; parts?: number }
          | undefined,
        parts: parts.length,
        text: parts.map((m) => String(m.p.text)).join(""),
        largest: Math.max(...parts.map((m) => utf8(JSON.stringify(m)))),
      };
    };
    const openScript = async (name: string) => {
      await page.reload();
      await page.getByRole("button", { name: /待核可腳本/ }).click({ timeout: 30_000 });
      await page
        .locator("main.mcp-page")
        .getByRole("button", { name: new RegExp(name) })
        .click();
    };
    const toEnd = () =>
      pre.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
        el.scrollIntoView({ block: "end" });
      });
    const approveFromPage = async (name: string, version: string) => {
      await page.getByLabel(new RegExp(`輸入腳本名稱 ${name}`)).fill(name);
      await page.getByRole("button", { name: "核可入庫" }).click();
      await page
        .getByText(`已核可 ${name}（版本 ${version}）並放進腳本庫`)
        .waitFor({ timeout: 120_000 });
      const r = await run(`show-${name}`, `tars script show ${name} --json`);
      return {
        r,
        version: (JSON.parse(r.stdout.trim().split("\n")[0] ?? "{}") as { version?: string })
          .version,
      };
    };

    const BIG = await submitBig("bigprobe");
    await openScript("bigprobe");
    await pre.waitFor({ timeout: 60_000 });
    const bigShown = (await pre.textContent()) ?? "";
    const bigSent = sentReview(relay.opened.at(-1) as string);
    await pre.evaluate((el) => {
      el.scrollTop = 0;
      el.scrollIntoView({ block: "start" });
    });
    await page.screenshot({ path: join(shots, "r5-1-big-review-start.png") });
    await toEnd();
    await page.screenshot({ path: join(shots, "r5-2-big-review-end.png") });
    check(
      "big-review-shown",
      "a review over 400 KB once JSON-encoded comes in parts, each within one message, and the page shows every character of it from the first line of script.py to the report",
      utf8(JSON.stringify(bigSent.text)) >= 400_000 &&
        bigSent.head?.kind === "ready" &&
        bigSent.head.parts === bigSent.parts &&
        bigSent.parts > 1 &&
        bigSent.largest <= MESSAGE_BYTES &&
        bigShown === bigSent.text &&
        bigShown.includes("  | # /// script") &&
        bigShown.includes('  |     "第 0 行：審查資料 \\"引號\\" 與反斜線 \\\\ 都要原樣顯示",') &&
        bigShown.includes(
          '  |     "第 6999 行：審查資料 \\"引號\\" 與反斜線 \\\\ 都要原樣顯示",',
        ) &&
        bigShown.includes('  | print("BIGPROBE", len(LINES))') &&
        bigShown.includes(`version id     ${BIG}`) &&
        bigShown.includes("Read every line"),
      `JSON ${utf8(JSON.stringify(bigSent.text))} bytes in ${bigSent.parts} parts, largest message ${bigSent.largest}; shown ${bigShown.length} chars, equal ${bigShown === bigSent.text}`,
    );
    const bigApproved = await approveFromPage("bigprobe", BIG);
    await page.screenshot({ path: join(shots, "r5-3-big-approved.png") });
    check(
      "big-approved",
      "the owner types the name under the long review: approved from the page, and tars script show has that version",
      bigApproved.r.exitCode === 0 && bigApproved.version === BIG,
      brief(bigApproved.r),
    );

    // --- The connection drops after the first part: the page reads the review again on the new
    // connection, shows it whole and approves it.
    const CUT = await submitBig("bigcut");
    relay.cutParts();
    await openScript("bigcut");
    const cutConn = await until("the cut after the first part", () => relay.partCuts[0], 60_000);
    const asks = () =>
      relay.fromBrowsers.filter((m) => m.kind === "script.review" && m.p.name === "bigcut").length;
    const afterCut = await until(
      "the page's reconnect",
      () => relay.opened[relay.opened.indexOf(cutConn) + 1],
      60_000,
    );
    await until("bigcut's review asked again", () => asks() === 2, 60_000);
    await pre.waitFor({ timeout: 60_000 });
    const cutShown = (await pre.textContent()) ?? "";
    const cutSent = sentReview(afterCut);
    await toEnd();
    await page.screenshot({ path: join(shots, "r5-4-big-after-cut.png") });
    const cutApproved = await approveFromPage("bigcut", CUT);
    check(
      "big-cut-reconnect",
      "cut after the first part of a long review: the page reads it again on the new connection, shows it whole and approves it",
      afterCut !== cutConn &&
        cutSent.parts > 1 &&
        cutShown === cutSent.text &&
        cutShown.includes('  | print("BIGCUT", len(LINES))') &&
        cutApproved.r.exitCode === 0 &&
        cutApproved.version === CUT,
      `connection ${cutConn} cut at its second part, then ${afterCut}; parts ${cutSent.parts}; shown ${cutShown.length} chars; ${brief(cutApproved.r)}`,
    );

    // --- Two screens composed from the catalog, every number named from a tool result in the
    // format its script prints. The stock board joins finmind-market's price run, which the
    // model sees cut at tool_result_bytes, and a quote run by id; the other pivots finmind-market's
    // institutional rows.
    const HELD = await submitBig("market", MARKET);
    await openScript("market");
    await pre.waitFor({ timeout: 60_000 });
    const holdingsApproved = await approveFromPage("market", HELD);
    const terminalRun = await run("market-run", "tars script run market -- query --dataset price");
    const printed = JSON.parse(terminalRun.stdout.trim()) as typeof MARKET_DATA.price;
    const screen = stockScreen(
      { price: "scr-p", quotes: "scr-q", ledger: "scr-l" },
      MARKET_DATA.picks,
    );
    fake.keepMaxTokens = true;
    const asksBeforeScreen = fake.messages().length;
    fake.reply(
      tarsCall("scr-p", ["script", "run", "market", "--", "query", "--dataset", "price"]),
      tarsCall("scr-q", ["script", "run", "market", "--", "quotes"]),
      tarsCall("scr-l", ["script", "run", "market", "--", "holdings"]),
      toolUse("scr-1", "ui_show", screen),
      text("畫好了"),
    );
    // Each of the model's runs waits on its action approval in the dock, as any script run does.
    // The dock shows the next run's card in the place of the one decided and holds a press on it
    // for OTHER_CARD_MS, restarting on each press: each answer is counted, and the button pressed
    // again, slower than that, until it is sent.
    const runsAsked = () =>
      new Set(
        relay.frames
          .filter((f) => f.t === "msg" && (f.m as Msg).kind === "approval.request")
          .map((f) => (f.m as Msg).p.approval as { approvalId: string })
          .map((a) => a.approvalId),
      );
    const decided = () => relay.fromBrowsers.filter((m) => m.kind === "approval.decide").length;
    const before = { asked: runsAsked().size, decided: decided() };
    let allowed = 0;
    const allow = async () => {
      allowed++;
      await until("the run's approval", () => runsAsked().size >= before.asked + allowed, 120_000);
      const end = Date.now() + 60_000;
      while (decided() < before.decided + allowed) {
        if (Date.now() > end) {
          await chat.screenshot({ path: join(shots, "s0-approval-stuck.png") });
          const dock = await chat
            .locator(".dock")
            .innerText()
            .catch(() => "");
          throw new Error(`timed out waiting for the approval sent; dock: ${dock}`);
        }
        await chat
          .locator(".dock .approval .btns .split .act")
          .click({ timeout: 5_000 })
          .catch(() => undefined);
        await Bun.sleep(1_500);
      }
    };
    const chat = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    watch(chat, "screen");
    await chat.goto(relay.url);
    await chat.locator("#composer-input").fill("幫我做一份股票儀表板");
    await chat.locator('.composer button.send[type="submit"]').click();
    await allow();
    await allow();
    await allow();
    const cards = chat.locator(".dash-card");
    await cards.nth(STOCKS.stocks - 1).waitFor({ timeout: 120_000 });
    await chat.locator(".dash-spark .dash-vega svg").first().waitFor({ timeout: 60_000 });
    const drawn = await cards.count();
    const links = chat.locator(".dash-news a");
    const linkRel = await links.first().getAttribute("rel");
    const linkHost = (await chat.locator(".dash-news .dash-source").first().textContent()) ?? "";
    const inputAsks = () => relay.fromBrowsers.filter((m) => m.kind === "tool.input").length;
    const asksBefore = inputAsks();
    const dash = chat.locator(".dash");
    const full = async (name: string, width = 1280) => {
      const tall = await dash.evaluate((e) => e.getBoundingClientRect().height);
      await chat.setViewportSize({ width, height: Math.ceil(tall) + 400 });
      await dash.scrollIntoViewIfNeeded();
      await chat.screenshot({ path: join(shots, name) });
      await chat.setViewportSize({ width: 1280, height: 900 });
    };
    await full("s1-1-stock-screen.png");

    await chat.getByRole("radio", { name: /^美股/ }).check();
    const us = await cards.count();
    await chat.locator(".dash-sort select").selectOption("m1:desc");
    const firstAfterSort = (await cards.first().locator(".dash-sym").textContent()) ?? "";
    await full("s1-2-stock-us-sorted.png");
    await chat.getByRole("radio", { name: /^全部/ }).first().check();
    await chat.locator(".dash-palette").click();
    const intl = await chat.locator(".dash.palette-intl").count();
    const expandedId = (await cards.first().locator(".dash-sym").textContent()) ?? "";
    await cards.first().locator(".dash-card-head").click();
    await chat
      .locator(".dash-detail .dash-detail-chart .dash-vega svg")
      .waitFor({ timeout: 60_000 });
    const detailTable = await chat.locator(".dash-detail table.sr-only tbody tr").count();
    const holdingFact =
      (await chat.locator(".dash-detail .dash-facts dd").nth(1).textContent()) ?? "";
    const ledgerRow = MARKET_DATA.held.find(
      (row) => row[1] === (/^\d/.test(expandedId) ? `TW${expandedId}` : expandedId),
    );
    const wantHolding =
      ledgerRow === undefined
        ? "帳本沒有持股（關注）"
        : `${ledgerRow[2]} 股，平均成本 ${/^\d/.test(expandedId) ? "NT$" : "US$"} ${ledgerRow[3].toLocaleString("zh-TW", { maximumFractionDigits: 4 })}（帳本 ${ledgerRow[0]}）`;
    await full("s1-3-stock-expanded-intl.png");
    await chat.setViewportSize({ width: 390, height: 844 });
    await chat.screenshot({ path: join(shots, "s1-4-stock-mobile.png") });
    const overflow = await dash.evaluate((e) => e.scrollWidth > e.clientWidth);
    await chat.setViewportSize({ width: 1280, height: 900 });

    await chat.reload();
    await cards.nth(STOCKS.stocks - 1).waitFor({ timeout: 120_000 });
    const redrawn = await cards.count();
    const linksAfter = await links.count();
    await chat.screenshot({ path: join(shots, "s1-5-stock-reloaded.png") });
    const toPages = relay.frames.filter((f) => f.t === "msg").map((f) => f.m as Msg);
    const lastAsk = relay.fromBrowsers.findLast((m) => m.kind === "tool.input");
    const whole = toPages
      .filter((m) => m.kind === "text.part" && m.re === lastAsk?.id)
      .map((m) => String(m.p.text))
      .join("");
    const sentStocks =
      (
        JSON.parse(whole === "" ? "{}" : whole) as {
          dataModel?: { stocks?: { p: { id: string; closes: number[] } }[] };
        }
      ).dataModel?.stocks ?? [];
    const requests = fake.messages().slice(asksBeforeScreen);
    const sawCut = requests.some((r) =>
      JSON.stringify(r.body.messages ?? []).includes("（已截斷，完整輸出共"),
    );
    const callTokens = Math.ceil(utf8(JSON.stringify(screen)) / 2);
    const wantUs = printed.stocks.filter((x) => x.market === "us").length;
    check(
      "screen-stocks",
      "finmind-market's price output for 24 stocks × 260 closes and a quote run's news; the model sees the price run cut and composes a ui_show screen joining both runs by id; the page draws 24 cards with sparklines and news links, filters, sorts, expands and switches palette in the page, and draws all 24 again after a reload",
      holdingsApproved.version === HELD &&
        terminalRun.exitCode === 0 &&
        sawCut &&
        requests.every((r) => r.body.max_tokens === 16_000) &&
        callTokens < 16_000 &&
        drawn === STOCKS.stocks &&
        redrawn === STOCKS.stocks &&
        us === wantUs &&
        firstAfterSort !== "" &&
        intl === 1 &&
        detailTable === STOCKS.points &&
        ledgerRow !== undefined &&
        holdingFact === wantHolding &&
        linkRel === "noopener noreferrer" &&
        linkHost.includes("news.example.com") &&
        linksAfter >= STOCKS.stocks &&
        !overflow &&
        asksBefore >= 1 &&
        inputAsks() > asksBefore &&
        JSON.stringify(sentStocks.map((x) => [x.p.id, x.p.closes])) ===
          JSON.stringify(printed.stocks.map((x) => [x.id, x.closes])) &&
        toPages
          .filter((m) => m.kind === "text.part")
          .every((m) => utf8(JSON.stringify(m)) <= MESSAGE_BYTES),
      `script stdout ${utf8(terminalRun.stdout)} bytes; ui_show input ${utf8(JSON.stringify(screen))} bytes ≈ ${callTokens} tokens, max_tokens ${JSON.stringify(requests.map((r) => r.body.max_tokens))}; cards ${drawn}, US ${us}/${wantUs}, first after sort ${firstAfterSort}, intl ${intl}, detail rows ${detailTable}, expanded ${expandedId} holding "${holdingFact}", rel ${linkRel}, source "${linkHost}", mobile overflow ${overflow}; after reload ${redrawn} cards ${linksAfter} links; tool.input asked ${asksBefore} then ${inputAsks()}; drawn ${sentStocks.length} stocks`,
    );

    const flows = institutionalResult();
    const other = institutionalScreen("scr-f");
    fake.reply(
      tarsCall("scr-f", ["script", "run", "market", "--", "query", "--dataset", "institutional"]),
      toolUse("scr-2", "ui_show", other),
      text("畫好了"),
    );
    await chat.locator("#composer-input").fill("畫出近期三大法人的買賣超");
    await chat.locator('.composer button.send[type="submit"]').click();
    await allow();
    const figure = chat.locator("section.ui-view figure.chart-card");
    await figure.waitFor({ timeout: 120_000 });
    const rows = await chat.locator("section.ui-view .ui-table tbody tr").count();
    const metrics = await chat.locator("section.ui-view .ui-metric").allTextContents();
    const bars = await figure.locator("svg rect").count();
    await chat.locator("section.ui-view").scrollIntoViewIfNeeded();
    await chat.screenshot({ path: join(shots, "s2-1-institutional-screen.png") });
    await chat.reload();
    await chat.locator("section.ui-view figure.chart-card").waitFor({ timeout: 120_000 });
    const rowsAfter = await chat.locator("section.ui-view .ui-table tbody tr").count();
    await chat.locator("section.ui-view").scrollIntoViewIfNeeded();
    await chat.screenshot({ path: join(shots, "s2-2-institutional-reloaded.png") });
    const days = new Set(flows.rows.map((r) => r[0])).size;
    const sum = flows.rows.reduce(
      (t, r) => t + (INVESTOR_GROUPS.foreign.includes(String(r[1])) ? Number(r[5]) : 0),
      0,
    );
    check(
      "screen-institutional",
      "a screen that is no stock board: finmind-market's institutional rows, one per day and investor kind, pivoted into days; three sums, a bar chart and a table, again after a reload",
      rows === days &&
        rowsAfter === days &&
        bars > 0 &&
        metrics.length === 3 &&
        (metrics[0] ?? "").includes(sum.toLocaleString("zh-TW")),
      `result rows ${flows.rows.length} for ${days} days; ui_show input ${utf8(JSON.stringify(other))} bytes; table rows ${rows}, after reload ${rowsAfter}; bars ${bars}; metrics ${JSON.stringify(metrics)}; foreign sum ${sum}`,
    );

    await chat.locator("button.conv", { hasText: "舊版圖表與儀表板" }).click();
    const legacy = chat.locator("section.ui-legacy");
    await legacy.nth(1).waitFor({ timeout: 60_000 });
    const legacyText = (await legacy.allTextContents()).join("\n");
    const legacyRows = await legacy.locator("tbody tr").count();
    await legacy.first().scrollIntoViewIfNeeded();
    await chat.screenshot({ path: join(shots, "s3-1-legacy-items.png"), fullPage: true });
    check(
      "screen-legacy",
      "a conversation from before: its chart_show and dashboard_show calls show as tables, no error and no blank",
      legacyText.includes("三大法人買賣超") &&
        legacyText.includes("台積電") &&
        legacyRows > 11 &&
        !legacyText.includes("畫面沒有顯示"),
      `legacy cards ${await legacy.count()}, rows ${legacyRows}, conversation ${legacyConv}`,
    );
    await chat.close();
  } catch (err) {
    check("run", "the suite ran to the end", false, String(err));
  } finally {
    await browser.close();
    serving?.child.kill("SIGKILL");
    const last = await serving?.result;
    if (last !== undefined && checks.some((c) => !c.pass))
      console.log(`tars serve stderr:\n${last.stderr.slice(-3000)}`);
    await relay.stop();
    await certs.stop(true);
    await fake.stop();
  }
  printChecks(checks);
  return finishChecks(checks, host.work);
}

/** Writes, before tars serve takes the lock, a conversation as stage 21 left it. */
async function seedLegacy(fakeHome: string): Promise<string> {
  const paths = resolvePaths({
    HOME: fakeHome,
    XDG_CONFIG_HOME: join(fakeHome, ".config"),
    XDG_DATA_HOME: join(fakeHome, ".local/share"),
  });
  const db = await openDb(paths);
  const now = Date.now();
  const convId = store.newId();
  const said = "舊版圖表與儀表板";
  store.createConversation(db, {
    id: convId,
    text: said,
    provider: "anthropic",
    model: MODEL,
    effort: "medium",
    now,
  });
  const turnId = store.newId();
  store.beginTurn(db, { id: turnId, convId, kind: "chat", effort: "medium", now });
  const insert = db.prepare(
    `INSERT INTO items (conv_id, seq, turn_id, step, kind, body, created_at)
     VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM items WHERE conv_id = ?), ?, ?, ?, ?, ?)`,
  );
  const item = (step: number, kind: string, body: unknown) =>
    insert.run(convId, convId, turnId, step, kind, JSON.stringify(body), now);
  item(0, "user", { text: said });
  for (const [id, name, input, done] of [
    [
      "legacy-chart",
      "chart_show",
      legacyChart,
      "已在網頁顯示圖表「三大法人買賣超（近 20 個交易日）」。",
    ],
    ["legacy-dash", "dashboard_show", legacyDashboard, "已在網頁顯示儀表板，共 11 檔。"],
  ] as const) {
    item(1, "tool_call", { callId: `${turnId}:${id}`, providerCallId: id, name, input });
    item(1, "tool_result", {
      callId: `${turnId}:${id}`,
      status: "done",
      text: done,
      truncated: false,
    });
  }
  store.finishTurn(db, { id: turnId, convId, state: "completed", now });
  db.close();
  return convId;
}

/** Outside the netns: the page is built here, where vite can read this tree. */
async function outer(): Promise<number> {
  const web = mkdtempSync(join(tmpdir(), "tars-e2e-web-"));
  await buildApp(web);
  const shots = process.argv[2] ?? join(web, "screenshots");
  process.env[WEB_DIR] = web;
  process.env[SHOTS_DIR] = shots;
  return enterScriptNetns(import.meta.path, INNER, "e2e:web-approve");
}

if (import.meta.main) process.exitCode = process.env[INNER] ? await inner() : await outer();
