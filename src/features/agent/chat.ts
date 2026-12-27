import type { Database } from "bun:sqlite";
import { InvalidArgumentError, Option, type Command } from "commander";
import { EXIT, TarsError } from "../../core/exit.ts";
import { inSession, resolvePaths, type TarsPaths } from "../../core/paths.ts";
import type { Provider } from "../../core/secrets.ts";
import type { Terminal } from "../../core/terminal.ts";
import { SLUG } from "../script/metadata.ts";
import { activeModels, findModel, loadCatalog, type ResolvedModel } from "./catalog.ts";
import { parseModelName, type AgentCommandContext, type ModelRef } from "./cli.ts";
import { modelNamed, usableModel } from "./start.ts";
import { loadConfig, type TarsConfig } from "./config.ts";
import { budgetStatuses, statusLine, wikiLine, withReadDb } from "./cost-command.ts";
import { archiveCommand, assertArchiveUsage, isArchiveCommand } from "./archive-command.ts";
import { acquireLock, openDb } from "./db.ts";
import { deleteCommand } from "./delete-command.ts";
import { assertSelectable, EFFORTS, effectiveEffort, parseEffort } from "./effort.ts";
import type { Engine, TurnOutcome } from "./core/engine.ts";
import { openEngine, startSummary, type EngineHost } from "./host.ts";
import { usageCost } from "./ledger.ts";
import { createLog, type Log } from "./log.ts";
import { reconcileAfterTurn } from "./openrouter-key.ts";
import {
  LOCAL_ONLY_SKILLS,
  loadSkillIndex,
  skillInvocationText,
  type SkillEntry,
} from "./prompt.ts";
import * as store from "./store.ts";
import { chatWikiLines } from "../wiki/command.ts";
import { TtyFrontend } from "./tty-frontend.ts";
import type { Effort, Item, RejectReason } from "./types.ts";

type Signal = "SIGINT" | "SIGTERM";

export interface ChatContext extends AgentCommandContext {
  readonly selfCommand: readonly string[];
  approveCommand(name: string): string;
  /** Where SIGINT and SIGTERM arrive: the process, or a test's emitter. */
  readonly signals: {
    on(signal: Signal, handler: () => void): unknown;
    off(signal: Signal, handler: () => void): unknown;
  };
}

interface ChatOptions {
  model?: ModelRef;
  effort?: Effort;
  resume?: string;
  list?: boolean;
  archived?: boolean;
  archive?: string;
  unarchive?: string;
  archiveOlderThan?: number;
  deleteArchived?: boolean;
  vacuum?: boolean;
  yes?: boolean;
  dryRun?: boolean;
  message?: string;
  fork?: ForkRef;
}

/** `--fork <conv>[:<entry>]`: the conversation as typed, and a Pi entry id when given. */
interface ForkRef {
  readonly conv: string;
  readonly entry?: number;
}

/** A fork waiting for the next message, which opens the new conversation (contract 10). */
interface PendingFork {
  readonly from: string;
  readonly entry?: number;
}

const EXIT_SIGTERM = 143;
const RESUME_ITEMS = 10;
const LINE_CHARS = 80;

export const BUILTINS = [
  "new",
  "effort",
  "compact",
  "model",
  "cost",
  "wiki",
  "quit",
  "help",
] as const;
type Builtin = (typeof BUILTINS)[number];

export type Slash =
  | { readonly kind: "message"; readonly text: string }
  | { readonly kind: "builtin"; readonly name: Builtin; readonly arg: string }
  | { readonly kind: "skill"; readonly skill: SkillEntry; readonly content: string }
  | { readonly kind: "local_only"; readonly skill: SkillEntry }
  | { readonly kind: "unknown"; readonly name: string };

/** A line typed at the prompt: a message, or a command that is not sent to the model. */
export function parseSlash(line: string, skills: readonly SkillEntry[]): Slash {
  if (!line.startsWith("/")) return { kind: "message", text: line };
  if (line.startsWith("//")) return { kind: "message", text: line.slice(1) };
  const [, name = "", rest = ""] = /^\/(\S*)\s*([\s\S]*)$/.exec(line) ?? [];
  const arg = rest.trim();
  if ((BUILTINS as readonly string[]).includes(name))
    return { kind: "builtin", name: name as Builtin, arg };
  const skill = SLUG.test(name) ? skills.find((s) => s.name === name) : undefined;
  if (skill === undefined) return { kind: "unknown", name };
  return skill.localOnly ? { kind: "local_only", skill } : { kind: "skill", skill, content: arg };
}

const parseForkRef = (value: string): ForkRef => {
  const m = /^([^:\s]+)(?::(\d+))?$/.exec(value);
  if (m === null) throw new InvalidArgumentError("use <conversation> or <conversation>:<entry>.");
  return { conv: m[1] as string, ...(m[2] === undefined ? {} : { entry: Number(m[2]) }) };
};

const parseDays = (value: string): number => {
  if (!/^\d+$/.test(value) || Number(value) <= 0)
    throw new InvalidArgumentError("use a whole number of days above 0.");
  return Number(value);
};

const parseEffortArg = (value: string): Effort => {
  const effort = parseEffort(value);
  if (effort === undefined) throw new InvalidArgumentError(`use one of ${EFFORTS.join(", ")}.`);
  return effort;
};

export function registerChat(
  program: Command,
  ctx: ChatContext,
  exitWith: (code: number) => void,
): void {
  program
    .command("chat")
    .description("Talk with tars through its own loop and the provider's API.")
    .addOption(
      new Option("--model <provider/id>", "model, or an alias of one, for a new conversation")
        .argParser(parseModelName)
        .conflicts("resume"),
    )
    .addOption(
      new Option("--effort <level>", `reasoning effort: ${EFFORTS.join(" | ")}`).argParser(
        parseEffortArg,
      ),
    )
    .option("--resume <id>", "continue a conversation: its full id, or a tail of 4+ characters")
    .addOption(
      new Option(
        "--fork <id>[:<entry>]",
        "open a new conversation with --model from one of this one's replies (default: its last complete one)",
      )
        .argParser(parseForkRef)
        .conflicts("resume"),
    )
    .addOption(
      new Option("--list", "list conversations and exit (read-only)").conflicts([
        "model",
        "effort",
        "resume",
        "message",
        "fork",
      ]),
    )
    .option("--archived", "with --list: only the archived conversations")
    .option("--archive <id>", "archive a conversation: it leaves the list; no data is deleted")
    .option("--unarchive <id>", "take a conversation back from the archive")
    .addOption(
      new Option(
        "--archive-older-than <days>",
        "archive the conversations not updated for this many days; shows them first",
      ).argParser(parseDays),
    )
    .option(
      "--delete-archived",
      "delete the content of conversations archived longer than [chat] delete_archived_after_days; their spend stays",
    )
    .option(
      "--no-vacuum",
      "with --delete-archived: do not rewrite the database after (older copies of the deleted text can stay in its free space)",
    )
    .option("--yes", "with --archive-older-than or --delete-archived: go ahead without asking")
    .option(
      "--dry-run",
      "with --archive-older-than or --delete-archived: only show what would be done",
    )
    .option("--message <text>", "send this one message, print the reply on stdout, and exit")
    .addHelpText(
      "after",
      `
Without --message it is interactive: type a message, or a command (/help lists them; //text
sends text that starts with "/"). Ctrl-C stops the running turn; Ctrl-D or /quit leaves.
The API key is only for your own terminal: refused inside a tars session.

An archived conversation leaves the list and the web page, and cannot be resumed, forked from or
sent to until --unarchive; its data, spend and the knowledge base's reading stay as they are.
--archive, --unarchive and --archive-older-than write the conversation database, which tars serve
holds while it runs: stop tars serve first (Ctrl-C), or use the web page's Undo within 60 seconds.
--list, --list --archived and --archive-older-than --dry-run only read and work while it runs.

--delete-archived is off until config.toml's [chat] has delete_archived_after_days = <days>, and
cannot be undone. For each conversation archived longer than that:
  table           kept                                           cleared
  conversations   the row: id, model, times, forked-from         title
  turns           every row                                      -
  items           -                                              every row: the messages
  tool_calls      the row: name, state, times                    input
  approvals       the row: hash, state, times, how decided       fields: the command and args
  usage           every row: tars cost and the caps do not move  -
It skips a conversation with an unarchived continuation, one a fork with content came from, a
running turn or a pending approval, and one tars wiki sync has still to read (without a wiki.db,
or one never synced, nothing waits for it); the knowledge base is not touched. Each run is
recorded in the database (when, which ids, how many rows; no text). Then it rewrites the file (VACUUM):
older copies of the deleted text left in the file's free space go too, and the file shrinks. It
needs free disk space of about twice the file's size, checked before anything is deleted, and
takes time in proportion to it. --no-vacuum skips the rewrite and leaves those copies until later
writes cover them. The upgrade backups beside the database (agent.db.bak-*) are full copies
from before an upgrade and still hold the deleted text: it lists them and leaves them; delete
them yourself once you do not need them. --dry-run only reads.

Exit codes: 0 done; 1 config, key, lock or model problem, or a --message turn that did not
complete; 2 usage error; 143 SIGTERM.

Examples:
  tars chat
  tars chat --model anthropic/<id> --effort high
  tars chat --resume 3f2a9c1d
  tars chat --fork 3f2a9c1d --model gemini/<id>
  tars chat --list
  tars chat --list --archived
  tars chat --archive 3f2a9c1d
  tars chat --unarchive 3f2a9c1d
  tars chat --archive-older-than 30 --dry-run
  tars chat --delete-archived --dry-run
  tars chat --delete-archived --no-vacuum
  tars chat --message "今天有什麼行程？" > reply.txt`,
    )
    .action(async (opts: ChatOptions) => exitWith(await chat(opts, ctx)));
}

async function chat(opts: ChatOptions, ctx: ChatContext): Promise<number> {
  if (opts.fork !== undefined && opts.model === undefined)
    throw new TarsError("--fork 要和 --model 一起給：分叉後的對話用這個模型", EXIT.usage);
  // r63: the key pays for requests; a session's agent must not be able to spend it.
  if (inSession(ctx.env)) throw new TarsError("這把 API 金鑰只給你自己終端的 tars chat 用");
  const paths = resolvePaths(ctx.env);
  assertArchiveUsage(opts);
  if (isArchiveCommand(opts) || opts.list === true) {
    const others = [opts.model, opts.effort, opts.resume, opts.fork, opts.message];
    if (others.some((o) => o !== undefined))
      throw new TarsError("--list 與封存的選項不能和對話用的選項一起用", EXIT.usage);
    return opts.deleteArchived === true
      ? deleteCommand(opts, ctx, paths)
      : archiveCommand(opts, ctx, paths);
  }
  const { config, warnings } = await loadConfig(paths);
  warnings.forEach((w) => ctx.io.err(`warning: ${w}`));
  const start = await startingPoint(opts, config, paths, ctx);

  const lock = await acquireLock(paths, ctx.now());
  let db: Database | undefined;
  let host: EngineHost | undefined;
  try {
    db = await openDb(paths, { notice: (l) => ctx.io.err(l) });
    const log = createLog(paths.agentLog, () => ctx.now());
    host = await openEngine(db, paths, ctx, log, (w) => ctx.io.err(`warning: ${w}`));
    for (const line of startSummary(host.report)) ctx.io.err(line);
    if (start.conv !== undefined) {
      if (opts.effort !== undefined) store.setConversationEffort(db, start.conv.id, start.effort);
      printRecent(db, { ...start, conv: start.conv }, ctx);
    }
    const session = new ChatSession(ctx, paths, db, host.engine, log, start);
    if (start.pending !== undefined) session.announceFork();
    try {
      return opts.message === undefined
        ? await session.interactive()
        : await session.once(opts.message);
    } finally {
      session.dispose();
    }
  } finally {
    await host?.close();
    db?.close();
    lock.release();
  }
}

interface Start {
  readonly provider: Provider;
  readonly model: string;
  readonly effort: Effort;
  readonly conv?: store.Conversation;
  readonly pending?: PendingFork;
}

/** Config, key, then the model; all checked before the lock and the database are touched. */
async function startingPoint(
  opts: ChatOptions,
  config: TarsConfig,
  paths: TarsPaths,
  ctx: ChatContext,
): Promise<Start> {
  const find = (id: string, as: string) =>
    withReadDb(paths, (db) => {
      if (db === undefined) throw new TarsError("還沒有任何對話；列出：tars chat --list");
      const found = store.findConversation(db, id);
      if (found.archivedAt !== undefined)
        throw new TarsError(
          `對話 ${store.shortId(found.id)} 已封存，不能${as}；先執行：tars chat --unarchive ${store.shortId(found.id)}`,
        );
      return found;
    });
  const conv = opts.resume === undefined ? undefined : find(opts.resume, "接續");
  const from = opts.fork === undefined ? undefined : find(opts.fork.conv, "當分叉的來源");
  const named = opts.model === undefined ? undefined : await modelNamed(paths, opts.model);
  const provider = conv?.provider ?? named?.provider ?? config.chat.provider;
  const { model, resolved } = await usableModel(
    provider,
    conv?.model ?? named?.id,
    config,
    paths,
    ctx,
  );
  if (opts.effort !== undefined) assertSelectable(resolved, opts.effort);
  const effort = opts.effort ?? conv?.effort ?? from?.effort ?? config.chat.effort;
  return {
    provider,
    model,
    effort,
    ...(conv === undefined ? {} : { conv }),
    ...(from === undefined
      ? {}
      : {
          pending: {
            from: from.id,
            ...(opts.fork?.entry === undefined ? {} : { entry: opts.fork.entry }),
          },
        }),
  };
}

const firstLine = (text: string) => {
  const line = text.split("\n")[0] ?? "";
  return line.length > LINE_CHARS ? `${line.slice(0, LINE_CHARS)}…` : line;
};

function itemLine(item: Item): string | undefined {
  switch (item.kind) {
    case "user":
      return `你：${firstLine(item.body.text)}`;
    case "assistant":
      return item.body.text === "" ? undefined : `tars：${firstLine(item.body.text)}`;
    case "tool_call":
      return `→ ${item.body.name}`;
    case "tool_result":
      return `← ${item.body.status}`;
    case "error":
      return `錯誤：${item.body.message}`;
    case "compaction":
      return "（這之前的內容已壓縮成摘要）";
    case "usage":
    case "wiki_index":
      return undefined;
  }
}

function printRecent(
  db: Database,
  start: Start & { conv: store.Conversation },
  ctx: ChatContext,
): void {
  const { conv } = start;
  const lines = store.readItems(db, conv.id).flatMap((i) => itemLine(i) ?? []);
  ctx.io.err(
    `接續對話 ${conv.id}（${conv.title}），${conv.provider}/${conv.model}，推理強度 ${start.effort}`,
  );
  for (const line of lines.slice(-RESUME_ITEMS)) ctx.io.err(line);
}

/**
 * One tars chat process: the conversation it is on, the signals, and the commands typed at the
 * prompt. SIGINT stops what runs (a turn, a compaction, or the prompt); SIGTERM does the same
 * and then ends the process.
 */
class ChatSession {
  private readonly frontend: TtyFrontend;
  private convId: string | undefined;
  /** The model the next message goes to; /model changes it. */
  private model: { provider: Provider; id: string };
  private pending: PendingFork | undefined;
  private effort: Effort;
  private controller = new AbortController();
  private terminated = false;
  private terminal: Terminal | undefined;
  private readonly onInt = () => this.controller.abort();
  private readonly onTerm = () => {
    this.terminated = true;
    this.controller.abort();
  };

  constructor(
    private readonly ctx: ChatContext,
    private readonly paths: TarsPaths,
    private readonly db: Database,
    private readonly engine: Engine,
    private readonly log: Log,
    start: Start,
  ) {
    this.convId = start.conv?.id;
    this.model = { provider: start.provider, id: start.model };
    this.pending = start.pending;
    this.effort = start.effort;
    // The prompt and the approval card share one terminal once interactive mode opened it.
    this.frontend = new TtyFrontend(
      ctx.io,
      () => this.terminal ?? ctx.openTerminal(),
      (id) => usageCost(db, id),
      (d) => engine.decide(d),
    );
    ctx.signals.on("SIGINT", this.onInt);
    ctx.signals.on("SIGTERM", this.onTerm);
  }

  dispose(): void {
    this.ctx.signals.off("SIGINT", this.onInt);
    this.ctx.signals.off("SIGTERM", this.onTerm);
    // In interactive mode the frontend borrowed this terminal; otherwise it may have its own.
    if (this.terminal === undefined) this.frontend.close();
    else this.terminal.close();
  }

  /** A fresh signal for the next thing that can be stopped; SIGTERM keeps stopping everything. */
  private begin(): AbortSignal {
    this.controller = new AbortController();
    if (this.terminated) this.controller.abort();
    return this.controller.signal;
  }

  async once(text: string): Promise<number> {
    const out = await this.send(text);
    if (this.terminated) return EXIT_SIGTERM;
    return out.kind === "ended" && out.state === "completed" ? 0 : 1;
  }

  async interactive(): Promise<number> {
    this.terminal = this.ctx.openTerminal();
    for (;;) {
      let line: string | undefined;
      try {
        line = await this.terminal.askAbortable("> ", this.begin());
      } catch (err) {
        if (err instanceof TarsError && err.message === "cancelled")
          return this.terminated ? EXIT_SIGTERM : 0;
        throw err;
      }
      if (line === undefined) return 0;
      if (line.trim() === "") continue;
      if ((await this.handle(line)) === "quit") return 0;
      if (this.terminated) return EXIT_SIGTERM;
    }
  }

  private async handle(line: string): Promise<"quit" | undefined> {
    const { skills } = await loadSkillIndex(this.paths);
    const slash = parseSlash(line, skills);
    const { io } = this.ctx;
    switch (slash.kind) {
      case "message":
        await this.send(slash.text);
        return undefined;
      case "unknown":
        io.err(`不認得的指令 /${slash.name}。輸入 /help 看可用的指令`);
        return undefined;
      case "local_only":
        io.err(
          `${slash.skill.name} 要在 tars claude 裡用（${LOCAL_ONLY_SKILLS[slash.skill.name]}），這裡不送出`,
        );
        return undefined;
      case "skill":
        io.err(`使用 skill：${slash.skill.name} — ${slash.skill.description}`);
        await this.send(skillInvocationText(slash.skill.name, slash.content));
        return undefined;
      case "builtin":
        return this.builtin(slash.name, slash.arg, skills);
    }
  }

  private async send(text: string): Promise<TurnOutcome> {
    const forking = this.convId === undefined ? this.pending : undefined;
    const out = await this.engine.runTurn(
      {
        ...(this.convId === undefined ? {} : { convId: this.convId }),
        ...(forking === undefined
          ? {}
          : {
              fork: {
                convId: forking.from,
                ...(forking.entry === undefined ? {} : { entry: forking.entry }),
              },
            }),
        provider: this.model.provider,
        model: this.model.id,
        effort: this.effort,
        text,
      },
      this.frontend,
      this.begin(),
    );
    // A rejected message created nothing: a fork stays pending for the next one.
    if (out.kind === "rejected")
      this.ctx.io.err(`沒有送出：${out.message}${this.hint(out.reason)}`);
    else {
      this.convId = out.convId;
      this.pending = undefined;
    }
    await this.reconcile();
    return out;
  }

  /** How to fork to another model, for the rejections one can get past. */
  private hint(reason: RejectReason): string {
    // Every later message forks from the same point: only /new gets past it.
    if (
      reason === "fork_point_invalid" &&
      this.terminal !== undefined &&
      this.pending !== undefined
    )
      return "\n用 /new 改開一個沒有歷史的新對話";
    if (reason !== "unknown_model") return "";
    if (this.terminal !== undefined) return "\n用 /model <provider>/<id> 以另一個模型分叉";
    const from = this.convId ?? this.pending?.from;
    return from === undefined
      ? ""
      : `\n用 tars chat --fork ${store.shortId(from)} --model <provider>/<id> 以另一個模型分叉`;
  }

  /** Awaited before the next prompt and before --message exits, so the row is written. */
  private reconcile(): Promise<void> {
    const { ctx } = this;
    return reconcileAfterTurn(
      {
        db: this.db,
        paths: this.paths,
        env: ctx.env,
        secrets: ctx.secrets,
        now: () => ctx.now(),
        warn: (w) => ctx.io.err(`warning: ${w}`),
        log: this.log,
      },
      { provider: this.model.provider },
    );
  }

  private async builtin(
    name: Builtin,
    arg: string,
    skills: readonly SkillEntry[],
  ): Promise<"quit" | undefined> {
    const { io } = this.ctx;
    switch (name) {
      case "quit":
        return "quit";
      case "new":
        this.convId = undefined;
        this.pending = undefined;
        io.err("下一則訊息開新對話");
        return undefined;
      case "effort":
        await this.setEffort(arg);
        return undefined;
      case "compact":
        await this.compact(arg);
        return undefined;
      case "model":
        await (arg === "" ? this.showModel() : this.switchModel(arg));
        return undefined;
      case "cost": {
        const { config } = await loadConfig(this.paths);
        try {
          for (const s of budgetStatuses(config, this.db, this.ctx.now(), this.paths)) {
            io.err(statusLine(s));
            if (s.wiki !== null) io.err(wikiLine(s.wiki, config.wiki));
          }
        } catch (err) {
          if (!(err instanceof TarsError)) throw err;
          io.err(err.message);
        }
        return undefined;
      }
      case "wiki":
        for (const line of chatWikiLines(this.paths, this.db, arg)) io.err(line);
        return undefined;
      case "help":
        io.err(HELP);
        io.err(`skills：${skills.map((s) => s.name).join("、") || "（沒有）"}`);
        return undefined;
    }
  }

  private async currentEntry() {
    return findModel(await loadCatalog(this.paths), this.model.provider, this.model.id);
  }

  private async setEffort(arg: string): Promise<void> {
    const { io } = this.ctx;
    const entry = await this.currentEntry();
    if (arg === "") {
      const levels = entry?.effortLevels ?? [];
      io.err(
        `推理強度：${this.effort}；這個模型支援：${levels.length === 0 ? "（不支援）" : levels.join(", ")}`,
      );
      return;
    }
    const effort = parseEffort(arg);
    if (effort === undefined) return io.err(`推理強度是 ${EFFORTS.join(" | ")} 之一`);
    try {
      assertSelectable(entry ?? { id: this.model.id }, effort);
    } catch (err) {
      return io.err((err as Error).message);
    }
    this.effort = effort;
    if (this.convId !== undefined) store.setConversationEffort(this.db, this.convId, effort);
    io.err(`推理強度改成 ${effort}，下一則訊息起生效`);
  }

  private async compact(focus: string): Promise<void> {
    const { io } = this.ctx;
    if (this.convId === undefined)
      return io.err(this.pending === undefined ? "還沒有對話" : "還沒有訊息");
    const r = await this.engine.compact(
      this.convId,
      { trigger: "manual", ...(focus === "" ? {} : { focus }) },
      this.frontend,
      this.begin(),
    );
    await this.reconcile();
    // A compaction that happened was already shown by the frontend's compaction item.
    if (r.kind === "skipped") io.err("上下文太短，沒有可以壓縮的部分");
    if (r.kind === "aborted") io.err("已取消");
    if (r.kind === "failed")
      io.err(`壓縮失敗：${r.message}${r.detail === undefined ? "" : `\n${r.detail}`}`);
  }

  private async showModel(): Promise<void> {
    const catalog = await loadCatalog(this.paths);
    const active = activeModels(catalog).map((m) => `  ${m.provider}/${m.id}  ${m.label}`);
    this.ctx.io.err(
      [
        `目前的模型：${this.model.provider}/${this.model.id}`,
        "清單上 active 的模型：",
        ...(active.length === 0 ? ["  （沒有）"] : active),
        "換模型：/model <provider>/<id>",
      ].join("\n"),
    );
  }

  /**
   * /model <provider>/<id>. Checked like a start; a failed check changes nothing. With messages
   * in the conversation (or a fork already pending), the next message forks from its last
   * complete reply into a new conversation (contract 10).
   */
  private async switchModel(arg: string): Promise<void> {
    const { io } = this.ctx;
    let name: ModelRef | string;
    try {
      name = parseModelName(arg.trim());
    } catch {
      return io.err("用法：/model <provider>/<id>，或別名");
    }
    const { config } = await loadConfig(this.paths);
    let ref: ModelRef;
    let resolved: ResolvedModel;
    try {
      ref = await modelNamed(this.paths, name);
      ({ resolved } = await usableModel(ref.provider, ref.id, config, this.paths, this.ctx));
    } catch (err) {
      if (!(err instanceof TarsError)) throw err;
      return io.err(`沒有換模型：${err.message}`);
    }
    this.model = { provider: ref.provider, id: ref.id };
    const from = this.convId ?? this.pending?.from;
    if (from === undefined) io.err(`下一則訊息用 ${ref.provider}/${ref.id} 開新對話`);
    else {
      this.convId = undefined;
      this.pending = { from };
      this.announceFork();
    }
    this.effortNote(resolved);
  }

  /** What the next message does with a pending fork. */
  announceFork(): void {
    if (this.pending === undefined) return;
    const at =
      this.pending.entry === undefined ? "最後一則完整的回覆" : `entry ${this.pending.entry}`;
    this.ctx.io.err(
      `下一則訊息會開新對話，用 ${this.model.provider}/${this.model.id}，從對話 ${store.shortId(this.pending.from)} 的${at}分叉`,
    );
  }

  /** The effort stays; a model without it gets the nearest one when the message is sent. */
  private effortNote(model: ResolvedModel): void {
    const choice = effectiveEffort(model, this.effort);
    if (choice.notice === "effort_clamped")
      this.ctx.io.err(`這個模型不支援推理強度 ${this.effort}，送出時用 ${choice.effort}`);
    if (choice.notice === "effort_unsupported")
      this.ctx.io.err("這個模型不支援推理強度的設定，送出時不帶");
  }
}

const HELP = `指令：
  /new                 下一則訊息開新對話
  /effort [等級]       看或改推理強度
  /compact [焦點指示]  把較早的對話壓縮成摘要
  /model [模型]        目前的模型與可用的模型；給了 <provider>/<id> 就換（已有訊息時從最後一則完整的回覆分叉）
  /cost                本期與今日的花費
  /wiki [關鍵字]       查知識庫（不經模型）
  /<skill> [內容]      用一個 skill 處理內容
  /help                這份清單與可用的 skills
  /quit                結束
  //文字               送出以 / 開頭的文字`;
