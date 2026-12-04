// What the Pi engine gets from its host. Types only: core/ does no I/O of its own.
import type { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import type { Env, TarsPaths } from "../../../core/paths.ts";
import type { Provider, SecretStore } from "../../../core/secrets.ts";
import type { McpHost } from "../../mcp/service.ts";
import type { WikiSpend } from "../../wiki/db.ts";
import type { ProviderConfig } from "../config.ts";
import type { Log } from "../log.ts";
import type { TarsDb } from "../store.ts";
import type { SandboxResult } from "../../../core/spawn.ts";
import type { ReadToolContext, ToolOutcome } from "../tools.ts";

/** Cancels a timer set with CoreDeps.setTimer. */
export type CancelTimer = () => void;

export interface RunTarsOptions {
  readonly signal: AbortSignal;
  /** TARS_IDEMPOTENCY_KEY for a script run. */
  readonly key?: string;
  onSpawn?(pid: number, start: string | null): void;
}

export interface CoreDeps {
  /** tars's tables, on tars's own connection. */
  readonly db: TarsDb;
  /** Pi's tables in the same file, opened with openPiStorage. */
  readonly storage: SqliteStorage;
  /** For file_read, skill_load and the boot files only. */
  readonly paths: TarsPaths;
  readonly env: Env;
  readonly secrets: SecretStore;
  approveCommand(name: string): string;
  readonly log: Log;
  /** Setup warnings: a cleared ANTHROPIC_* variable, a skill without front matter. */
  warn(message: string): void;
  /** What wiki sync spent with this provider; undefined when wiki.db cannot be read. */
  otherSpend(provider: Provider, cfg: ProviderConfig, now: Date): WikiSpend | undefined;
  /** Resolves after `ms`, or as soon as the signal fires. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  /** The tars tool's subprocess: tars itself with the canonical argv, in the sandbox. */
  runTars(argv: readonly string[], timeoutMs: number, opts: RunTarsOptions): Promise<SandboxResult>;
  /** skill_load and file_read. */
  readLocal(
    name: "skill_load" | "file_read",
    input: unknown,
    ctx: ReadToolContext,
  ): Promise<ToolOutcome>;
  /** The owner's MCP servers, for layer 2, the gate and the three MCP tools. */
  readonly mcp: McpHost;
  /** `<tars-time>` 的時區：tars 本機端的 IANA 名稱。 */
  readonly timeZone: string;
  /** The one clock: approval deadlines, budget days, Pi's sleeps, the start wait. */
  now(): Date;
  /** Timers for Pi and the engine; a test gives fake ones. */
  setTimer(ms: number, fire: () => void): CancelTimer;
}
