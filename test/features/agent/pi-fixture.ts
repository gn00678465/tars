// The Pi engine on a temp agent.db: real Pi 1.7.0, the fake API, a test clock and timers.
import type { Database } from "bun:sqlite";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { resolvePaths, type Env, type TarsPaths } from "../../../src/core/paths.ts";
import type { SecretName } from "../../../src/core/secrets.ts";
import type { ModelEntry } from "../../../src/features/agent/catalog.ts";
import { CONFIG_TEMPLATE } from "../../../src/features/agent/config.ts";
import type { CoreDeps, RunTarsOptions } from "../../../src/features/agent/core/deps.ts";
import type { Frontend } from "../../../src/features/agent/frontend.ts";
import type { QuestionRecord } from "../../../src/features/agent/questions.ts";
import {
  createEngine,
  type Engine,
  type EngineOptions,
  type TurnInput,
} from "../../../src/features/agent/core/engine.ts";
import { openPiStorage } from "../../../src/features/agent/core/harness.ts";
import { openDb } from "../../../src/features/agent/db.ts";
import type { FrontendEvent } from "../../../src/features/agent/frontend.ts";
import { createLog } from "../../../src/features/agent/log.ts";
import { E2E_BASE_URL_VAR } from "../../../src/features/agent/provider.ts";
import { runTool } from "../../../src/features/agent/tools.ts";
import type { ApprovalRecord, Item, NoticeCode } from "../../../src/features/agent/types.ts";
import type { WikiSpend } from "../../../src/features/wiki/db.ts";
import { createMcpService, type McpService } from "../../../src/features/mcp/service.ts";
import { memoryTokens, type MemoryTokens } from "../../../src/features/mcp/tokens.ts";
import type { SandboxResult } from "../../../src/core/spawn.ts";
import { startFakeAnthropic, type FakeAnthropic } from "../../fakes/anthropic.ts";
import type { ChildPlan } from "./pi-child.ts";
import { fakeSecrets, tempHome, TEST_NOW, type FakeSecrets } from "../../helpers.ts";
import { installSample, sampleScript } from "../script/sample.ts";
import { readItems } from "../../../src/features/agent/store.ts";

export const MODEL_ID = "model-a";
export const REPO = resolvePath(import.meta.dir, "../../..");

export const MODEL_ENTRY: ModelEntry = {
  provider: "anthropic",
  id: MODEL_ID,
  label: "Model A",
  status: "active",
  default: true,
  contextWindow: 200000,
  maxOutput: 32000,
  effortLevels: ["low", "medium", "high"],
  thinkingTypes: ["adaptive", "disabled"],
  price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  pricedAt: "2026-11-19",
  firstSeen: "2026-11-19",
  lastSeen: "2026-11-19",
};

/** config.toml text with some `key = value` lines of the template replaced. */
export function configWith(values: Readonly<Record<string, string | number | boolean>>): string {
  let text = CONFIG_TEMPLATE;
  for (const [key, value] of Object.entries(values)) {
    const line = new RegExp(`^${key} = .*$`, "m");
    if (!line.test(text)) throw new Error(`no ${key} in CONFIG_TEMPLATE`);
    text = text.replace(
      line,
      `${key} = ${typeof value === "string" ? JSON.stringify(value) : value}`,
    );
  }
  return text;
}

export function writeCatalog(paths: TarsPaths, models: readonly ModelEntry[]): void {
  mkdirSync(paths.config, { recursive: true });
  writeFileSync(paths.modelsFile, `${JSON.stringify({ version: 1, models }, null, 2)}\n`);
}

/** Timers below this run on real time: Pi paces its own progress commits with short ones. */
const REAL_BELOW_MS = 1000;

export interface TestTimers {
  /** Due times of the timers still waiting, relative to the clock. */
  pending(): number[];
  /** Moves the clock and fires every timer due by then, in order. */
  advance(ms: number): Promise<void>;
}

export interface TestClock {
  now(): Date;
  set(ms: number): void;
}

export interface PiFrontend extends Frontend {
  readonly events: FrontendEvent[];
  readonly shown: ApprovalRecord[];
  readonly pushed: ApprovalRecord[];
  notices(): NoticeCode[];
  items(): Item[];
  /** What showApproval does after recording the card; resolves by default. */
  show: (r: ApprovalRecord) => Promise<void>;
  /** What push does; resolves by default. */
  pushFn: (r: ApprovalRecord) => Promise<void>;
  /** ask_owner's cards as shown, and what showQuestion does after recording one. */
  readonly asked: QuestionRecord[];
  ask: (q: QuestionRecord) => Promise<void>;
}

export function piFrontend(via: "tty" | "remote" = "tty"): PiFrontend {
  const events: FrontendEvent[] = [];
  const fe: PiFrontend = {
    via,
    events,
    shown: [],
    pushed: [],
    notices: () => events.flatMap((e) => (e.type === "notice" ? [e.code] : [])),
    items: () =>
      events.flatMap((e) =>
        e.type === "item" ? [e.item] : e.type === "turn_start" ? [...e.items] : [],
      ),
    show: async () => {},
    pushFn: async () => {},
    asked: [],
    ask: async () => {},
    showQuestion: async (q) => {
      fe.asked.push(q);
      await fe.ask(q);
    },
    emit: (e) => void events.push(e),
    showApproval: async (r) => {
      fe.shown.push(r);
      await fe.show(r);
    },
    push: async (r) => {
      fe.pushed.push(r);
      await fe.pushFn(r);
    },
  };
  return fe;
}

export interface PiHarness {
  readonly paths: TarsPaths;
  readonly env: Env;
  readonly db: Database;
  readonly fake: FakeAnthropic;
  engine: Engine;
  readonly frontend: PiFrontend;
  readonly clock: TestClock;
  readonly timers: TestTimers;
  readonly secrets: FakeSecrets;
  readonly sleeps: number[];
  readonly warnings: string[];
  /** Every tars child run the tool asked for; answered by `runTars`. */
  readonly runs: { argv: readonly string[]; key?: string }[];
  runTars: (
    argv: readonly string[],
    timeoutMs: number,
    opts: RunTarsOptions,
  ) => Promise<SandboxResult>;
  otherSpend: WikiSpend | undefined;
  /** The MCP service the engine uses; a restart makes a new one, as a new process would. */
  mcp: McpService;
  /** Its keyring, kept across a restart. */
  readonly mcpTokens: MemoryTokens;
  /** Called on every change the service reports, as tars serve broadcasts it; a test sets it. */
  onMcpChange: () => void;
  /** The engine's log lines, parsed. */
  log(): { event: string; [k: string]: unknown }[];
  /** A turn with the default model; the text is the message. */
  turn(
    text: string,
    more?: Partial<TurnInput>,
    signal?: AbortSignal,
  ): ReturnType<Engine["runTurn"]>;
  /** Closes the engine and Pi's storage, and opens both again, as a restart of tars would. */
  restart(opts?: EngineOptions): Promise<Awaited<ReturnType<Engine["start"]>>>;
  stop(): Promise<void>;
  /** What start() said, when the harness started it. */
  startReport?: Awaited<ReturnType<Engine["start"]>>;
}

export interface PiHarnessOptions {
  readonly model?: Partial<ModelEntry>;
  readonly extraModels?: readonly ModelEntry[];
  readonly config?: string;
  readonly extraEnv?: Env;
  readonly extraSecrets?: Partial<Record<SecretName, string>>;
  readonly engine?: EngineOptions;
  /** false: start() is left to the test. */
  readonly start?: boolean;
  /** A HOME piHome made, as a second process sees it: no files are written. */
  readonly home?: string;
  /** Another harness's fake API; this one does not stop it. */
  readonly fake?: FakeAnthropic;
  /** CoreDeps.timeZone; Asia/Taipei by default. */
  readonly timeZone?: string;
  /** [link] app_url for the MCP service. */
  readonly appUrl?: string;
}

export interface PiHome {
  readonly home: string;
  readonly env: Env;
  readonly paths: TarsPaths;
}

const homeEnv = (home: string, url: string, extra: Env | undefined): Env => ({
  HOME: home,
  TARS_DATA_DIR: join(home, "data"),
  XDG_CONFIG_HOME: join(home, "config"),
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  [E2E_BASE_URL_VAR]: url,
  ...extra,
});

/** A temp HOME with config, catalog, a skill, SOUL.md and MEMORY.md. */
export function piHome(url: string, opts: PiHarnessOptions = {}): PiHome {
  const home = tempHome();
  const env = homeEnv(home, url, opts.extraEnv);
  const paths = resolvePaths(env);
  mkdirSync(paths.config, { recursive: true });
  writeFileSync(paths.configFile, opts.config ?? CONFIG_TEMPLATE);
  writeCatalog(paths, [{ ...MODEL_ENTRY, ...opts.model }, ...(opts.extraModels ?? [])]);
  mkdirSync(join(paths.skills, "demo"), { recursive: true });
  writeFileSync(
    join(paths.skills, "demo", "SKILL.md"),
    "---\nname: demo\ndescription: a demo skill\n---\n# Demo\nstep one\n",
  );
  writeFileSync(paths.soul, "# Soul\n");
  writeFileSync(paths.memory, "# Memory\n");
  return { home, env, paths };
}

export async function piHarness(opts: PiHarnessOptions = {}): Promise<PiHarness> {
  const fake = opts.fake ?? startFakeAnthropic();
  const { env, paths } =
    opts.home === undefined
      ? piHome(fake.url, opts)
      : (() => {
          const env = homeEnv(opts.home, fake.url, opts.extraEnv);
          return { env, paths: resolvePaths(env) };
        })();
  const db = await openDb(paths);

  let now = TEST_NOW;
  const clock: TestClock = { now: () => new Date(now), set: (ms) => void (now = ms) };
  const queue: { at: number; seq: number; fire: () => void; live: boolean }[] = [];
  let seq = 0;
  const setTimer = (ms: number, fire: () => void) => {
    if (ms < REAL_BELOW_MS) {
      const handle = setTimeout(fire, ms);
      return () => clearTimeout(handle);
    }
    const t = { at: now + ms, seq: seq++, fire, live: true };
    queue.push(t);
    return () => void (t.live = false);
  };
  const timers: TestTimers = {
    pending: () => queue.filter((t) => t.live).map((t) => t.at - now),
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = queue
          .filter((t) => t.live && t.at <= end)
          .toSorted((a, b) => a.at - b.at || a.seq - b.seq)[0];
        if (next === undefined) break;
        next.live = false;
        now = Math.max(now, next.at);
        next.fire();
        // Let what the timer started settle before the next one.
        for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 1));
      }
      now = end;
    },
  };

  const frontend = piFrontend();
  const secrets = fakeSecrets({ "llm:anthropic": "sk-test", ...opts.extraSecrets });
  const sleeps: number[] = [];
  const warnings: string[] = [];
  const runs: PiHarness["runs"] = [];
  const spend = {
    value: { period: 0, today: 0, rawToday: 0, rawMonth: 0 } as WikiSpend | undefined,
  };
  const log = createLog(paths.agentLog, () => clock.now());

  let storage = await openPiStorage(paths.agentDb);
  const mcpTokens = memoryTokens();
  const mcpService = () =>
    createMcpService({
      db,
      tokens: mcpTokens,
      env,
      config: () => (opts.appUrl === undefined ? {} : { app_url: opts.appUrl }),
      now: () => clock.now().getTime(),
      onChange: () => h.onMcpChange(),
    });
  const h: PiHarness = {
    paths,
    env,
    db,
    fake,
    engine: undefined as unknown as Engine,
    frontend,
    clock,
    timers,
    secrets,
    sleeps,
    warnings,
    runs,
    mcp: undefined as unknown as McpService,
    mcpTokens,
    onMcpChange: () => undefined,
    runTars: async () =>
      ({ exit: 0, stdout: "ok\n", stderr: "", truncated: false }) as SandboxResult,
    get otherSpend() {
      return spend.value;
    },
    set otherSpend(value) {
      spend.value = value;
    },
    log: () => {
      try {
        return readFileSync(paths.agentLog, "utf8")
          .split("\n")
          .filter((l) => l !== "")
          .map((l) => JSON.parse(l) as { event: string });
      } catch {
        return [];
      }
    },
    turn: (text, more = {}, signal = new AbortController().signal) => {
      const turn = h.engine.runTurn(
        { provider: "anthropic", model: MODEL_ID, effort: "low", text, ...more },
        frontend,
        signal,
      );
      // A test that fails before awaiting its turn leaves it to the teardown, which closes Pi
      // under it: that rejection is not the test's error (mutant-kit counts it as a broken file).
      turn.catch(() => undefined);
      return turn;
    },
    async restart(o) {
      await h.engine.close();
      await h.mcp.close();
      await storage.close(BG);
      storage = await openPiStorage(paths.agentDb);
      h.mcp = mcpService();
      h.engine = build(o ?? opts.engine ?? {});
      return h.engine.start();
    },
    async stop() {
      await h.engine.close();
      await h.mcp.close();
      await storage.close(BG);
      db.close();
      if (opts.fake === undefined) await fake.stop();
    },
  };
  const deps = (): CoreDeps => ({
    db,
    storage,
    paths,
    env,
    secrets,
    approveCommand: (name) => `tars script approve ${name}`,
    log,
    warn: (w) => void warnings.push(w),
    otherSpend: () => spend.value,
    sleep: async (ms) => void sleeps.push(ms),
    runTars: async (argv, timeoutMs, o) => {
      runs.push({ argv, ...(o.key === undefined ? {} : { key: o.key }) });
      return h.runTars(argv, timeoutMs, o);
    },
    readLocal: (name, input, ctx) => runTool(name, input, ctx),
    mcp: h.mcp.host,
    timeZone: opts.timeZone ?? "Asia/Taipei",
    now: () => clock.now(),
    setTimer,
  });
  const build = (o: EngineOptions) => createEngine(deps(), o);
  h.mcp = mcpService();
  h.engine = build(opts.engine ?? {});
  if (opts.start !== false) h.startReport = await h.engine.start();
  return h;
}

/** Rows of a table, for assertions. */
export const all = <T>(db: Database, sql: string, ...args: (string | number | null)[]) =>
  db.query(sql).all(...args) as T[];

const TABLES = ["conversations", "turns", "items", "usage", "tool_calls", "approvals"] as const;
export const counts = (db: Database) =>
  Object.fromEntries(
    TABLES.map((t) => [t, (db.query(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n]),
  );

export function ended(out: Awaited<ReturnType<Engine["runTurn"]>>) {
  if (out.kind !== "ended") throw new Error(`expected an ended turn, got ${JSON.stringify(out)}`);
  return out;
}

export const toolResults = (db: Database, convId: string) =>
  readItems(db, convId).flatMap((i) => (i.kind === "tool_result" ? [i.body] : []));

export const runArgv = (name: string) => ["script", "run", name, "--", "--city", "Taipei"];

/** A script in the library; `external-write` needs an approval. */
export function addScript(h: Pick<PiHarness, "paths">, name: string, effects: string): void {
  installSample(
    h.paths.scripts,
    name,
    sampleScript({
      name,
      tarsLines: [
        `name = "${name}"`,
        'summary = "查天氣"',
        'domains = ["api.example.com"]',
        `effects = "${effects}"`,
        'args = "--city <名稱>"',
        'outputs = "一行 JSON"',
        'exit = { 0 = "成功" }',
      ],
    }),
    "0123456789abcdef",
  );
}

/** Waits until `cond` holds, letting Pi and the engine run in between. */
export async function until(cond: () => boolean, what = "condition"): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const CHILD = join(import.meta.dir, "pi-child.ts");

/** Runs pi-child.ts on this HOME and fake API; resolves once it is dead. */
export async function runChild(
  home: PiHome,
  fake: FakeAnthropic,
  plan: Omit<ChildPlan, "home" | "url">,
): Promise<{ signal: string | null; code: number | null; stderr: string }> {
  const proc = Bun.spawn(
    ["bun", CHILD, JSON.stringify({ ...plan, home: home.home, url: fake.url })],
    {
      stdout: "ignore",
      stderr: "pipe",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    },
  );
  const stderr = await new Response(proc.stderr).text();
  await proc.exited;
  return {
    signal: proc.signalCode === null ? null : String(proc.signalCode),
    code: proc.exitCode,
    stderr,
  };
}
