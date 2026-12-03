// The engine as tars chat and tars serve open it: Pi's storage after the lock and openDb, then
// start() before any input (contracts 8 and 9).
import type { Database } from "bun:sqlite";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Env, TarsPaths } from "../../core/paths.ts";
import type { SecretStore } from "../../core/secrets.ts";
import { sleepAbortable } from "../../core/sleep.ts";
import { createMcpService, type McpService } from "../mcp/service.ts";
import { keyringTokens } from "../mcp/tokens.ts";
import { removeStaleRuns } from "../script/sandbox.ts";
import { wikiSpend } from "../wiki/db.ts";
import { createEngine, type Engine, type FaultPoint, type StartReport } from "./core/engine.ts";
import type { Log } from "./log.ts";
import { openPiChecked } from "./pi-version.ts";
import { reconcileSummary } from "./reconcile.ts";
import { shortId } from "./store.ts";
import { runSelf } from "./tars-tool.ts";
import { runTool } from "./tools.ts";

export interface HostContext {
  readonly env: Env;
  readonly secrets: SecretStore;
  /** The tars tool's child: this tars. */
  readonly selfCommand: readonly string[];
  approveCommand(name: string): string;
  now(): Date;
}

export interface EngineHost {
  readonly engine: Engine;
  readonly report: StartReport;
  /** The owner's MCP servers: the engine's, and the Plugin page's through tars serve. */
  readonly mcp: McpService;
  close(): Promise<void>;
}

export interface McpOptions {
  /** [link] app_url as config.toml had it at start: a web sign-in's callback derives from it. */
  readonly appUrl?: string;
  /** After every change to the server list; tars serve pushes the list to every page. */
  readonly onChange?: () => void;
}

/** e2e only: the engine's fault point at which this process kills itself (T18, T23). */
export const E2E_FAULT_VAR = "TARS_E2E_FAULT";

/** Call with the lock held and `db` open: Pi's tables have one writer, the lock's holder. */
export async function openEngine(
  db: Database,
  paths: TarsPaths,
  ctx: HostContext,
  log: Log,
  warn: (message: string) => void,
  mcpOptions: McpOptions = {},
): Promise<EngineHost> {
  const { storage, backup } = await openPiChecked(db, paths.agentDb, ctx.now());
  if (backup !== undefined) warn(`Pi 的資料表換了版本，開啟前已備份到 ${backup}`);
  // A left child group's leader is the pid its run record names; its sandbox files go after.
  const dying = new Set<number>();
  const fault = ctx.env[E2E_FAULT_VAR];
  if (fault !== undefined && fault !== "") warn(`${E2E_FAULT_VAR} 生效：行程在 ${fault} 結束`);
  const mcp = createMcpService({
    db,
    tokens: keyringTokens(ctx.secrets),
    env: ctx.env,
    config: () => (mcpOptions.appUrl === undefined ? {} : { app_url: mcpOptions.appUrl }),
    now: () => ctx.now().getTime(),
    ...(mcpOptions.onChange === undefined ? {} : { onChange: mcpOptions.onChange }),
  });
  const engine = createEngine(
    {
      db,
      storage,
      paths,
      env: ctx.env,
      secrets: ctx.secrets,
      approveCommand: (name) => ctx.approveCommand(name),
      log,
      warn,
      otherSpend: (provider, cfg, now) => wikiSpend(paths, db, provider, cfg, now),
      sleep: sleepAbortable,
      runTars: (argv, timeoutMs, o) =>
        runSelf(argv, timeoutMs, {
          selfCommand: ctx.selfCommand,
          paths,
          env: ctx.env,
          signal: o.signal,
          ...(o.key === undefined ? {} : { key: o.key }),
          onSpawn: (pid, start) => o.onSpawn?.(pid, start),
        }),
      readLocal: (name, input, c) => runTool(name, input, c),
      mcp: mcp.host,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      now: () => ctx.now(),
      setTimer: (ms, fire) => {
        const handle = setTimeout(fire, ms);
        return () => clearTimeout(handle);
      },
    },
    {
      ...(fault === undefined || fault === ""
        ? {}
        : {
            faults: (at: FaultPoint) => {
              if (at === fault) process.kill(process.pid, "SIGKILL");
            },
          }),
      kill: (pid, signal) => {
        process.kill(pid, signal);
        dying.add(-pid);
      },
    },
  );
  const close = async () => {
    await engine.close();
    // After the engine: no call is sent any more; a refresh in flight still saves its token.
    await mcp.close();
    await storage.close(BG);
  };
  try {
    const report = await engine.start();
    await removeStaleRuns(paths.data, dying);
    return { engine, report, mcp, close };
  } catch (err) {
    await close();
    throw err;
  }
}

/** What start() settled, for stderr: the reconcile summary, and the conversations held back. */
export function startSummary(report: StartReport): string[] {
  const summary = reconcileSummary(report);
  return [
    ...(summary === undefined ? [] : [summary]),
    ...(report.quarantined.length === 0
      ? []
      : [
          `上次執行留下的 Pi 工作還沒停下，這些對話暫時不能送訊息：${report.quarantined.map(shortId).join("、")}`,
        ]),
  ];
}
