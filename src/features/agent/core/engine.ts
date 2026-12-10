// The Pi engine (contracts 2–8, 11, 12): tars owns turns, budgets and approvals; Pi owns the
// model context, the agent loop and their durability.
import { BACKGROUND_CONTEXT as BG, withCancel } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import {
  ConversationBusy,
  ProviderDoc,
  type Conversation,
  type ConversationCreateOptions,
  type ConversationId,
  type EntryId,
  type EntryRecord,
  type Harness,
  type Observation,
  type Report,
  type SubmissionId,
  type TaskId,
} from "@earendil-works/pi-durable";
import type { Provider } from "../../../core/secrets.ts";
import { loadBoot, type BootFile } from "../../session/boot.ts";
import { loadWikiIndexBlock } from "../../wiki/index-file.ts";
import { MAX_CONVERSATION_ALLOWS, type QuestionAnswer } from "@tars/protocol";
import * as approvals from "../approvals.ts";
import { answersFit } from "../question.ts";
import * as questions from "../questions.ts";
import { estimateTokens, utf8Bytes } from "../bytes.ts";
import { effectiveEffort } from "../effort.ts";
import { refuseReuse } from "../idempotency.ts";
import { composeInput, knownFrom, type TarsUserData } from "../layers.ts";
import {
  effectiveWindow,
  estimateInput,
  reserve,
  spent,
  status as budgetStatus,
  turnSpent,
} from "../ledger.ts";
import { buildSystem, loadSkillIndex, thinkingKey, type SkillEntry } from "../prompt.ts";
import { reconcileRows, writeMissingTurnErrors, type ReconcileReport } from "../reconcile.ts";
import {
  contextOverflowed,
  errorText,
  prepareSetup,
  REASON_TEXT,
  rejected,
  type ModelSetup,
  type Rejected,
} from "../request.ts";
import * as store from "../store.ts";
import {
  type CompactionItem,
  type Effort,
  type FailReason,
  type Item,
  type ReasonCode,
  type ReasonData,
  type RejectReason,
  type SystemBlock,
  type TurnState,
  type UserItem,
  type WikiIndexBody,
} from "../types.ts";
import type { Frontend } from "../frontend.ts";
import type { CancelTimer, CoreDeps } from "./deps.ts";
import { createTarsExtension, toolKit, type ExtensionHost } from "./extension.ts";
import { createMcpExtension, MODEL_TOOL_SPECS } from "./mcp-plugin.ts";
import {
  ApprovalWake,
  QuestionWake,
  questionResolvedEvent,
  createApprovalBus,
  createSignalOutbox,
  resolvedEvent,
  type LiveTurn,
  type HookFault,
} from "./gate.ts";
import { guardApi, tarsDetail, tarsReason, type GuardHost } from "./guard.ts";
import { openTarsHarness, whenPiQuiet, type PiLimits } from "./harness.ts";
import { createGrants, ruleFor, type AccessSnapshot, type Rule } from "./grants.ts";
import { createTarsModels } from "./models.ts";
import { copyForkHistory, createProjector, type ProjectionHooks } from "./project.ts";

export const START_ABORT_WAIT_MS = 10_000;
export const QUARANTINE_POLL_MS = 5000;
const SLOW_LOG_MS = 60_000;

export interface TurnInput {
  /** Absent: the turn starts a conversation. */
  readonly convId?: string;
  readonly provider: Provider;
  readonly model: string;
  /** The conversation's level; what is sent may be lower (effectiveEffort). */
  readonly effort: Effort;
  readonly text: string;
  /** A browser's turn.submit id, unique over agent.db: a resent one finds this turn. */
  readonly requestId?: string;
  /** The text is a sent form: that ui_show call's, taken once. Only with convId. */
  readonly uiCall?: string;
  /** Contract 10: a new conversation from this one's reply at `entry` (default: its last one). Only without convId. */
  readonly fork?: { readonly convId: string; readonly entry?: number };
  /** Full access for the conversation this turn starts, a fork included (M5-D2). Only without convId. */
  readonly fullAccess?: true;
}

type EndState = Exclude<TurnState, "running" | "interrupted">;

export type TurnOutcome =
  | Rejected
  | {
      readonly kind: "ended";
      readonly convId: string;
      readonly turnId: string;
      readonly state: EndState | "interrupted";
      readonly reason?: FailReason;
    };

export type CompactOutcome =
  | { readonly kind: "compacted"; readonly item: CompactionItem; readonly costUsd: number }
  | { readonly kind: "skipped" }
  | {
      readonly kind: "failed";
      readonly reason: ReasonCode;
      readonly message: string;
      readonly detail?: string;
      readonly data?: ReasonData;
    }
  | { readonly kind: "aborted" };

export interface DecideInput {
  readonly approvalId: string;
  readonly decision: "approved" | "denied" | "unanswered";
  readonly hash: string;
  readonly via: "tty" | "remote";
  /** With remote: the page connection's id. */
  readonly conn?: string;
  /** With approved: also for the conversation from now on, when the card may take it (M5-D9). */
  readonly scope?: "conversation";
}

/** A page's answer to ask_owner's card (M5-D15). */
export interface AnswerInput {
  readonly questionId: string;
  readonly answers: readonly QuestionAnswer[];
  /** The page connection's id. */
  readonly conn?: string;
}

export interface StartReport extends ReconcileReport {
  readonly quarantined: readonly string[];
}

/** Places a test stops the process at (T16b, T18, T23). */
export type FaultPoint =
  | "A"
  | "B1"
  | "B2"
  | "B3"
  | "B4"
  | "compact"
  | "compacted"
  | "inspect"
  | HookFault;

export interface EngineOptions {
  readonly faults?: (at: FaultPoint) => void | Promise<void>;
  readonly projection?: ProjectionHooks;
  /** How a watch's projection is scheduled; tests delay it (T35). Default: a microtask. */
  readonly schedule?: (run: () => void) => void;
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** Wraps each wake signal to Pi; tests make it fail or answer otherwise (T8). */
  readonly signal?: (send: () => Promise<string>) => Promise<string>;
}

const nextUtcDay = (now: Date) =>
  Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);

const piId = (n: number) => n as unknown as ConversationId;

interface Live extends LiveTurn {
  readonly piConv: number;
  readonly effort: Effort | undefined;
}

/** The guard's record of a request tars ended. */
export interface GuardFailure {
  readonly reason: FailReason;
  readonly detail: string | undefined;
  /** The guard refused the request before sending it: the turn's request count then. */
  readonly requests?: number;
}

/**
 * Why a failed turn ended, from Pi's detail and the guard's last record; `requests` is the turn's
 * request count now.
 */
export function failedEnd(
  detail: string | undefined,
  failure: GuardFailure | undefined,
  requests: number,
): { reason: FailReason; detail: string | undefined } {
  // The guard refused the turn's last request, the summary Pi sends for an overflow included:
  // Pi then ends on that overflow, but the refusal is what ended the turn. A request sent since
  // counts in turnRequests, and its own end is the turn's.
  if (failure?.requests !== undefined && failure.requests === requests)
    return { reason: failure.reason, detail: failure.detail };
  // A compaction Pi ran inside the turn failed: Pi's detail wraps the summary request's, so the
  // guard's own record of that request says why.
  const own = detail?.startsWith("Compaction failed") === true ? failure : undefined;
  const tars = tarsReason(detail);
  return {
    reason: contextOverflowed(detail)
      ? "context_overflow"
      : (tars ?? own?.reason ?? "provider_error"),
    detail: tars !== undefined ? tarsDetail(detail) : own?.detail,
  };
}

export function createEngine(deps: CoreDeps, opts: EngineOptions = {}) {
  const { db, log } = deps;
  const now = () => deps.now().getTime();
  let harness: Harness | undefined;
  /** By tars conversation: the turn this process runs there. */
  const live = new Map<string, Live>();
  const sessions = new Map<string, number>();
  const quarantine = new Set<string>();
  const inflight = new Map<string, Promise<TurnOutcome>>();
  const watches = new Map<string, Observation<unknown>>();
  const timers = new Set<CancelTimer>();
  /** The guard's own failures, for a compaction whose task keeps no reason. */
  const lastFailure = new Map<string, GuardFailure>();
  /** effort_unsupported: once per conversation per process, as engine.ts did. */
  const effortNoticed = new Set<string>();
  let system: readonly SystemBlock[] = [];
  let limits: PiLimits = {
    cacheTtl: "5m",
    keepRecentTokens: 20_000,
    autoCompact: true,
    reserveTokens: {},
  };
  const useLimits = (s: ModelSetup) => {
    const line = Math.floor(effectiveWindow(s.model, s.limits) * s.limits.context_compact_ratio);
    limits = {
      cacheTtl: s.limits.cache_ttl,
      keepRecentTokens: s.limits.compact_keep_recent_tokens,
      autoCompact: s.limits.auto_compact,
      reserveTokens: {
        ...limits.reserveTokens,
        [`${s.model.provider}/${s.model.id}`]: Math.max(0, s.model.contextWindow - line),
      },
    };
  };
  let closed = false;

  const H = (): Harness => {
    if (harness === undefined) throw new Error("the Pi engine has not started");
    return harness;
  };
  const liveByPi = (piConv: number) => [...live.values()].find((t) => t.piConv === piConv);
  const later = (ms: number, fire: () => void) => {
    const cancel = deps.setTimer(ms, () => {
      timers.delete(cancel);
      fire();
    });
    timers.add(cancel);
  };

  async function readSession(convId: string, piConv: number): Promise<void> {
    const doc = await H().snapshot(ProviderDoc, piId(piConv), BG);
    const id = (doc as { sessionId?: string } | undefined)?.sessionId;
    if (id !== undefined) sessions.set(id, piConv);
    else log.log("session_unreadable", { conv: convId });
  }
  async function readSessions(): Promise<void> {
    for (const c of store.piConversations(db)) await readSession(c.id, c.piConvId);
  }

  const guardHost: GuardHost = {
    deps,
    onFailure: (turnId, reason, detail, refused) =>
      void lastFailure.set(turnId, {
        reason,
        detail,
        ...(refused ? { requests: store.turnRequests(db, turnId) } : {}),
      }),
    async attribute(sessionId) {
      if (sessionId === undefined) return undefined;
      if (!sessions.has(sessionId)) await readSessions();
      const piConv = sessions.get(sessionId);
      if (piConv === undefined) return undefined;
      const conv = store.convByPi(db, piConv);
      const turnId = conv === undefined ? undefined : store.runningTurnId(db, conv);
      const t = conv === undefined ? undefined : live.get(conv);
      return t !== undefined && t.turnId === turnId ? t : undefined;
    },
  };
  const tarsModels = createTarsModels(deps, (api) => guardApi(api, guardHost));

  /** Only in this process's memory (M5-D1): gone on a restart, an archive or a deletion. */
  const accessListeners = new Set<(convId: string) => void>();
  const grants = createGrants((convId) => {
    for (const l of accessListeners) l(convId);
  });
  const bus = createApprovalBus({ deps, frontendOf: (convId) => live.get(convId)?.frontend });
  const send = (taskId: number, approvalId: string) =>
    H().signal(taskId as unknown as TaskId, ApprovalWake, approvalId, {}, BG);
  const sendQuestion = (taskId: number, questionId: string) =>
    H().signal(taskId as unknown as TaskId, QuestionWake, questionId, {}, BG);
  const outbox = createSignalOutbox({
    deps,
    signal: (taskId, approvalId) =>
      opts.signal === undefined
        ? send(taskId, approvalId)
        : opts.signal(() => send(taskId, approvalId)),
    signalQuestion: (taskId, questionId) =>
      opts.signal === undefined
        ? sendQuestion(taskId, questionId)
        : opts.signal(() => sendQuestion(taskId, questionId)),
  });
  const host: ExtensionHost = {
    deps,
    bus,
    grants,
    liveTurn: liveByPi,
    system: () => system,
    ...(opts.faults === undefined ? {} : { faults: opts.faults }),
  };
  const extensions = [createTarsExtension(host), createMcpExtension(host, toolKit(host))];

  const projector = createProjector({
    db,
    log,
    now,
    hooks: opts.projection ?? {},
    async entries(piConv, minEntryId) {
      const conv = await H().conversation(piId(piConv), BG);
      if (conv === undefined) return [];
      const out: EntryRecord[] = [];
      let cursor: Parameters<Conversation["entries"]>[2];
      for (;;) {
        const page = await conv.entries(
          { minEntryId: minEntryId as unknown as EntryId, order: "ascending" },
          200,
          cursor,
          BG,
        );
        out.push(...page.items);
        if (page.next === undefined) return out;
        cursor = page.next;
      }
    },
  });
  /** A projection whose rows go to the running turn's frontend. */
  async function project(convId: string): Promise<Item[]> {
    const items = await projector.project(convId);
    const t = live.get(convId);
    for (const item of items) {
      if (item.kind === "compaction" && t !== undefined) t.compacting = false;
      t?.frontend.emit({ type: "item", item });
    }
    return items;
  }
  const schedule = opts.schedule ?? ((run: () => void) => queueMicrotask(run));

  /** Pi's revisions of this conversation, projected outside the listener (contract 3). */
  async function watch(convId: string, piConv: number): Promise<void> {
    if (watches.has(convId)) return;
    const observation = await H().observeConversation(
      piId(piConv),
      {
        advance: () =>
          schedule(() => {
            void project(convId).catch((err: unknown) =>
              log.log("projection_failed", {
                conv: convId,
                errorName: err instanceof Error ? err.name : "unknown",
              }),
            );
          }),
        end: () => watches.delete(convId),
      },
      BG,
    );
    watches.set(convId, observation as Observation<unknown>);
  }
  function unwatch(convId: string): void {
    watches.get(convId)?.detach();
    watches.delete(convId);
  }

  const otherSpend = (s: ModelSetup) => deps.otherSpend(s.model.provider, s.cfg, deps.now());

  /** What a page needs to say why: only this machine's figures. */
  function reasonData(
    s: ModelSetup,
    reason: ReasonCode | undefined,
    turnId?: string,
  ): ReasonData | undefined {
    const provider = s.model.provider;
    switch (reason) {
      case "budget_stopped":
      case "daily_cap": {
        const at = deps.now();
        const b = budgetStatus(db, provider, s.cfg, at, otherSpend(s));
        return reason === "budget_stopped"
          ? {
              provider,
              period: b.period === "utc-month" ? "month" : "cumulative",
              spentUsd: b.spentUsd,
              stopUsd: b.stopUsd,
              quotaUsd: b.quotaUsd,
            }
          : { provider, todayUsd: b.todayUsd, dailyCapUsd: b.dailyCapUsd, resetAt: nextUtcDay(at) };
      }
      case "turn_cap":
        return {
          ...(turnId === undefined ? {} : { turnUsd: turnSpent(db, turnId) }),
          turnCapUsd: s.limits.turn_cap_usd,
        };
      case "request_limit":
        return { max: s.limits.max_requests_per_turn };
      case "rate_limited":
        return { provider, attempts: 3 };
      case "provider_spend_limit":
      case "auth":
        return { provider };
      default:
        return undefined;
    }
  }
  const refuse = (s: ModelSetup, reason: RejectReason): Rejected => {
    const data = reasonData(s, reason);
    return data === undefined ? rejected(reason) : { ...rejected(reason), data };
  };

  /** The tokens the next request of this context is expected to take, from its bytes. */
  function estimateContext(messages: readonly Message[], sys: readonly SystemBlock[]): number {
    const bytes =
      utf8Bytes(JSON.stringify(MODEL_TOOL_SPECS)) +
      sys.reduce((n, b) => n + utf8Bytes(b.text), 0) +
      utf8Bytes(JSON.stringify(messages));
    return estimateInput({ fullBytes: bytes, newBytes: 0, lastTotal: 0 });
  }

  async function context(piConv: number | null) {
    if (piConv === null) return undefined;
    const conv = await H().conversation(piId(piConv), BG);
    return conv === undefined ? undefined : { conv, view: await conv.context(BG) };
  }

  // --- Chat turns.

  interface ForkPoint {
    readonly source: store.Conversation;
    readonly at: number;
    /** The source's context as of `at`: what the fork starts with. */
    readonly from: NonNullable<Awaited<ReturnType<typeof context>>>;
  }

  /** Contract 10: where a fork of this conversation starts, or why it cannot. */
  async function forkPoint(f: NonNullable<TurnInput["fork"]>): Promise<ForkPoint | Rejected> {
    let source: store.Conversation;
    try {
      source = store.getConversation(db, f.convId);
    } catch {
      return rejected("fork_point_invalid");
    }
    if (quarantine.has(source.id) || store.runningTurnId(db, source.id) !== undefined)
      return rejected("busy");
    const src = await context(source.piConvId);
    if (src === undefined) return rejected("fork_point_invalid");
    await project(source.id);
    const replies = src.view.entries.filter(
      (e) =>
        e.kind === "pi.assistant" &&
        (e.model?.[0] as { stopReason?: string } | undefined)?.stopReason === "stop" &&
        store.forkable(db, source.id, Number(e.id)),
    );
    const at =
      f.entry === undefined ? replies.at(-1) : replies.find((e) => Number(e.id) === f.entry);
    if (at === undefined) return rejected("fork_point_invalid");
    const view = await src.conv.context(BG, { at: at.id });
    return { source, at: Number(at.id), from: { conv: src.conv, view } };
  }

  async function runTurn(
    input: TurnInput,
    frontend: Frontend,
    signal: AbortSignal,
  ): Promise<TurnOutcome> {
    if (input.requestId !== undefined) {
      const prior = store.turnByRequest(db, input.requestId);
      if (prior !== undefined) return resend(prior);
    }
    if (input.convId !== undefined && input.fullAccess !== undefined)
      return rejected("bad_request");
    if (input.convId !== undefined && quarantine.has(input.convId)) return rejected("busy");
    // When tars received the message: its <tars-time>, taken before any compaction.
    const receivedAt = deps.now();
    const s = await prepareSetup(deps, input.provider, input.model);
    if ("kind" in s) return s;
    if (otherSpend(s) === undefined) return rejected("budget_unreadable");
    let sys: SystemBlock[];
    let skills: SkillEntry[];
    let memory: BootFile;
    try {
      const boot = await loadBoot(deps.paths);
      const index = await loadSkillIndex(deps.paths);
      index.warnings.forEach((w) => deps.warn(w));
      skills = index.skills;
      sys = buildSystem(boot);
      const m = boot.files.find((f) => f.label === "MEMORY.md");
      if (m === undefined) throw new Error("no MEMORY.md in the boot files");
      memory = m;
    } catch (err) {
      return rejected("boot_failed", errorText(err));
    }
    system = sys;
    useLimits(s);
    const choice = effectiveEffort(s.model, input.effort);

    const existing =
      input.convId === undefined ? undefined : store.getConversation(db, input.convId);
    let fork: ForkPoint | undefined;
    if (existing === undefined && input.fork !== undefined) {
      const f = await forkPoint(input.fork);
      if ("kind" in f) return f;
      fork = f;
    }
    const current = fork === undefined ? await context(existing?.piConvId ?? null) : fork.from;
    // index.md is read at most once a turn, and only when this generation has none yet.
    const hasIndex = (current?.view.entries ?? []).some(
      (e) =>
        e.kind === "tars.user" &&
        (e.data as { wikiIndex?: unknown } | undefined)?.wikiIndex !== undefined,
    );
    const fresh: WikiIndexBody | undefined = hasIndex
      ? undefined
      : await loadWikiIndexBlock(deps.paths, deps.warn);
    // A fork's view is its fork point's, so its base is what the model knew there (contract 10).
    const message = composeInput({
      text: input.text,
      receivedAt,
      timeZone: deps.timeZone,
      via: frontend.via,
      mode:
        frontend.via !== "remote"
          ? "Manual"
          : input.fullAccess === true || (input.convId !== undefined && grants.full(input.convId))
            ? "Full access（只對這個對話）"
            : approvals.mode(db) === "auto"
              ? "Auto"
              : "Manual",
      skills,
      mcp: deps.mcp.listed(),
      memory,
      base: knownFrom(current?.view.entries ?? []),
      ...(fresh === undefined ? {} : { wiki: fresh }),
      ...(input.uiCall === undefined ? {} : { uiCall: input.uiCall }),
    });
    const est = estimateContext(
      [...(current?.view.messages ?? []), { role: "user", content: message.content, timestamp: 0 }],
      sys,
    );
    const first = reserve({
      other: otherSpend(s) ?? { period: 0, today: 0 },
      db,
      provider: s.cfg,
      limits: s.limits,
      model: s.model,
      estInput: est,
      turnId: undefined,
      turnKind: "chat",
      maxOutput: Math.min(s.limits.max_output_tokens, s.model.maxOutput),
      now: deps.now(),
    });
    if (!first.ok) return refuse(s, first.reason);

    // Step A: the turn row owns the turn (contract 2).
    const convId = existing?.id ?? store.newId();
    const turnId = store.newId();
    const at = now();
    try {
      const busy = db
        .transaction(() => {
          if (existing !== undefined && store.runningTurnId(db, convId) !== undefined) return true;
          if (fork !== undefined && store.runningTurnId(db, fork.source.id) !== undefined)
            return true;
          if (input.uiCall !== undefined && store.uiCallSent(db, convId, input.uiCall))
            throw new Error(`the form of ${input.uiCall} was already sent`);
          if (existing === undefined)
            store.createConversation(db, {
              id: convId,
              text: input.text,
              provider: input.provider,
              model: input.model,
              effort: input.effort,
              now: at,
              ...(fork === undefined ? {} : { fork: { of: fork.source.id, entry: fork.at } }),
            });
          if (fork !== undefined)
            copyForkHistory(db, { source: fork.source.id, child: convId, at: fork.at });
          store.beginTurn(db, {
            id: turnId,
            convId,
            kind: "chat",
            effort: choice.effort ?? null,
            now: at,
            ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
          });
          return false;
        })
        .immediate();
      if (busy) return rejected("busy");
    } catch (err) {
      const prior =
        input.requestId === undefined ? undefined : store.turnByRequest(db, input.requestId);
      if (prior !== undefined) return resend(prior);
      throw err;
    }
    // The new conversation's, never the fork's source: set before Pi asks for any tool.
    if (input.fullAccess === true && existing === undefined && frontend.via === "remote")
      grants.setFull(convId, true);
    // In inflight before any await: a resend of this requestId must find it here, not in Pi.
    const run = (async () => {
      await opts.faults?.("A");
      return startTurn({
        s,
        input,
        frontend,
        signal,
        convId,
        turnId,
        sys,
        skills,
        choice,
        message,
      });
    })();
    inflight.set(turnId, run);
    const done = () => void inflight.delete(turnId);
    run.then(done, done);
    return run;
  }

  async function startTurn(a: {
    s: ModelSetup;
    input: TurnInput;
    frontend: Frontend;
    signal: AbortSignal;
    convId: string;
    turnId: string;
    sys: SystemBlock[];
    skills: SkillEntry[];
    choice: ReturnType<typeof effectiveEffort>;
    message: { content: { type: "text"; text: string }[]; data: TarsUserData };
  }): Promise<TurnOutcome> {
    const { s, input, frontend, convId, turnId } = a;
    const model = { provider: input.provider, modelId: s.model.id };
    const thinkingLevel = a.choice.effort ?? "off";
    let conv = store.getConversation(db, convId);
    let piConv: Conversation | undefined;
    if (conv.piConvId === null) {
      // B1, then B2: a conversation made here and never linked stays an empty orphan.
      tarsModels.use(s.model);
      const options: ConversationCreateOptions = {
        ownership: { kind: "ownerless" },
        agent: { model, thinkingLevel },
      };
      if (conv.fork === undefined) piConv = await H().createConversation(options, BG);
      else {
        const of = store.getConversation(db, conv.fork.of).piConvId;
        const from = of === null ? undefined : await H().conversation(piId(of), BG);
        if (from === undefined)
          return finish(convId, turnId, s, frontend, "interrupted", undefined);
        piConv = await from.fork(conv.fork.entry as unknown as EntryId, options, BG);
      }
      await opts.faults?.("B1");
      store.linkPi(db, convId, Number(piConv.id));
      await opts.faults?.("B2");
      conv = store.getConversation(db, convId);
    } else {
      tarsModels.use(s.model);
      piConv = await H().conversation(piId(conv.piConvId), BG);
      if (piConv === undefined)
        return finish(convId, turnId, s, frontend, "interrupted", undefined);
      const agent = await piConv.agent(BG);
      if (
        agent.model?.provider !== model.provider ||
        agent.model.modelId !== model.modelId ||
        agent.thinkingLevel !== thinkingLevel
      )
        await piConv.configure({ model, thinkingLevel }, BG);
    }
    const pi = Number(piConv.id);
    await readSession(convId, pi);
    const view = await piConv.context(BG);
    const key = thinkingKey({
      system: a.sys,
      tools: MODEL_TOOL_SPECS,
      compactionId: view.head === undefined ? "" : String(view.head),
    });
    const t: Live = {
      turnId,
      convId,
      kind: "chat",
      setup: s,
      frontend,
      skills: a.skills,
      piConv: pi,
      effort: a.choice.effort,
      // Fixed for the turn: a compaction or a new system only happens before a turn starts.
      thinkingKey: key,
      keyChanged: store.getConversation(db, convId).thinkingKey !== key,
    };
    live.set(convId, t);
    const onAbort = () => void abort(convId);
    a.signal.addEventListener("abort", onAbort, { once: true });
    try {
      await watch(convId, pi);
      let submission;
      try {
        submission = await piConv.submit(
          {
            type: "input",
            content: a.message.content,
            requestId: turnId,
            whenBusy: "reject",
            entry: { kind: "tars.user", data: a.message.data },
          },
          BG,
        );
      } catch (err) {
        if (!(err instanceof ConversationBusy)) throw err;
        store.finishTurn(db, { id: turnId, convId, state: "aborted", now: now() });
        return rejected("busy");
      }
      await opts.faults?.("B3");
      const record = await submission.status(BG);
      const entry = "entry" in record ? record.entry : undefined;
      if (entry === undefined) {
        log.log("input_not_placed", { turn: turnId });
        await piConv.abort(BG);
        return await finish(convId, turnId, s, frontend, "interrupted", undefined);
      }
      store.setEntryStart(db, turnId, Number(entry));
      await opts.faults?.("B4");
      const items = await projector.project(convId);
      frontend.emit({
        type: "turn_start",
        convId,
        turnId,
        items: items.filter((i): i is UserItem => i.kind === "user"),
      });
      for (const item of items.filter((i) => i.kind !== "user"))
        frontend.emit({ type: "item", item });
      log.log("turn_start", { turn: turnId, conv: convId, turnKind: "chat" });
      if (s.pricesWarn)
        frontend.emit({ type: "notice", code: "prices_warn", data: { days: s.priceAgeDays } });
      if (a.choice.notice === "effort_clamped")
        frontend.emit({
          type: "notice",
          code: "effort_clamped",
          data: { effort: a.choice.effort ?? "" },
        });
      if (a.choice.notice === "effort_unsupported" && !effortNoticed.has(convId)) {
        effortNoticed.add(convId);
        frontend.emit({ type: "notice", code: "effort_unsupported" });
      }

      let settled = await submission.wait(BG);
      // Pi compacts once a generation: an overflow after a compaction in its own generation ends
      // the run. One more run on the same context gives Pi's overflow path its compaction and
      // resend; its requests stay on this turn, and its requestId keeps it to one.
      if (
        settled.status !== "done" &&
        contextOverflowed(typeof settled.detail === "string" ? settled.detail : undefined) &&
        store.summaryBeforeLastRequest(db, turnId)
      ) {
        const again = await piConv.submit(
          { type: "continue", requestId: `${turnId}:overflow` },
          BG,
        );
        settled = await again.wait(BG);
      }
      return await settle(convId, turnId, s, frontend, settled);
    } finally {
      a.signal.removeEventListener("abort", onAbort);
    }
  }

  async function settle(
    convId: string,
    turnId: string,
    s: ModelSetup,
    frontend: Frontend,
    settled: { status: string; reason?: string; detail?: unknown },
  ): Promise<TurnOutcome> {
    if (settled.status === "done")
      return finish(convId, turnId, s, frontend, "completed", undefined);
    const failure = lastFailure.get(turnId);
    lastFailure.delete(turnId);
    const end = failedEnd(
      typeof settled.detail === "string" ? settled.detail : undefined,
      failure,
      store.turnRequests(db, turnId),
    );
    if (settled.reason === "aborted" || (end.reason as string | undefined) === "aborted")
      return finish(convId, turnId, s, frontend, "aborted", undefined);
    return finish(convId, turnId, s, frontend, "failed", end.reason, end.detail);
  }

  /** The barrier, then the turn's end in one transaction (contract 3, error rows). */
  async function finish(
    convId: string,
    turnId: string,
    s: ModelSetup,
    frontend: Frontend,
    wanted: EndState | "interrupted",
    reason: FailReason | undefined,
    detail?: string,
  ): Promise<TurnOutcome> {
    await project(convId);
    const data = wanted === "failed" ? reasonData(s, reason, turnId) : undefined;
    const changed = store.finishTurn(db, {
      id: turnId,
      convId,
      state: wanted,
      ...(reason === undefined ? {} : { reason }),
      ...(wanted === "failed" && reason !== undefined
        ? {
            error: {
              code: reason,
              message: REASON_TEXT[reason],
              ...(detail === undefined ? {} : { detail }),
              ...(data === undefined ? {} : { data }),
            },
          }
        : {}),
      now: now(),
    });
    const state = changed ? wanted : (store.turnState(db, turnId) as EndState | "interrupted");
    const t = live.get(convId);
    if (t?.turnId === turnId && t.compacting === true)
      frontend.emit({
        type: "notice",
        code: "compact_failed",
        data: { reason: reason ?? "provider_error" },
      });
    if (t?.turnId === turnId) live.delete(convId);
    unwatch(convId);
    endNotices(s, convId, frontend);
    const costUsd = turnSpent(db, turnId);
    frontend.emit({
      type: "turn_end",
      state,
      ...(changed && reason !== undefined ? { reason } : {}),
      ...(changed && detail !== undefined ? { detail } : {}),
      ...(changed && data !== undefined ? { data } : {}),
      costUsd,
      usage: store.turnUsage(db, turnId),
      requests: store.turnRequests(db, turnId),
      ...(t?.effort === undefined ? {} : { effort: t.effort }),
    });
    log.log("turn_end", { turn: turnId, state, reason, costUsd });
    return {
      kind: "ended",
      convId,
      turnId,
      state,
      ...(changed && reason !== undefined ? { reason } : {}),
    };
  }

  function endNotices(s: ModelSetup, convId: string, frontend: Frontend): void {
    const conv = store.getConversation(db, convId);
    const window = effectiveWindow(s.model, s.limits);
    if (conv.lastTotalInputTokens >= window * s.limits.context_warn_ratio)
      frontend.emit({
        type: "notice",
        code: "context_warn",
        data: {
          percent: Math.round((conv.lastTotalInputTokens / window) * 100),
          autoCompact: s.limits.auto_compact ? "on" : "off",
        },
      });
    const other = otherSpend(s);
    if (other === undefined) return;
    const spentUsd = spent(db, s.model.provider, s.cfg, deps.now()) + other.period;
    if (spentUsd >= s.cfg.quota_usd * s.cfg.warn_ratio)
      frontend.emit({
        type: "notice",
        code: "budget_warn",
        data: { spentUsd, quotaUsd: s.cfg.quota_usd },
      });
  }

  /** A requestId seen before: its turn, never a second one (invariant 12). */
  async function resend(prior: { id: string; convId: string }): Promise<TurnOutcome> {
    const running = inflight.get(prior.id);
    if (running !== undefined) return running;
    const turn = store.turnRow(db, prior.id);
    if (turn.state !== "running")
      return {
        kind: "ended",
        convId: prior.convId,
        turnId: prior.id,
        state: turn.state as EndState | "interrupted",
        ...(turn.reason === null ? {} : { reason: turn.reason as FailReason }),
      };
    return reattach(prior);
  }

  /** A running turn this process does not hold: back through Pi's record of its input. */
  async function reattach(prior: { id: string; convId: string }): Promise<TurnOutcome> {
    const conv = store.getConversation(db, prior.convId);
    const interrupted = (): TurnOutcome => {
      store.finishTurn(db, {
        id: prior.id,
        convId: prior.convId,
        state: "interrupted",
        now: now(),
      });
      return { kind: "ended", convId: prior.convId, turnId: prior.id, state: "interrupted" };
    };
    if (conv.piConvId === null) return interrupted();
    const record = await deps.storage.submissionByRequest(piId(conv.piConvId), prior.id, BG);
    if (record === undefined) return interrupted();
    const sub = await H().submission(record.id as SubmissionId, BG);
    if (sub === undefined) {
      log.log("submission_missing", { turn: prior.id });
      return interrupted();
    }
    const settled = await sub.wait(BG);
    const s = await prepareSetup(deps, conv.provider, conv.model);
    if ("kind" in s) return interrupted();
    const silent: Frontend = {
      via: "remote",
      emit: () => {},
      showApproval: async () => {},
      showQuestion: async () => {},
    };
    return settle(prior.convId, prior.id, s, silent, settled);
  }

  // --- Compaction (contract 12).

  const compactFailed = (s: ModelSetup, reason: ReasonCode, detail?: string): CompactOutcome => {
    const data = reasonData(s, reason);
    return {
      kind: "failed",
      reason,
      message: REASON_TEXT[reason],
      ...(detail === undefined ? {} : { detail }),
      ...(data === undefined ? {} : { data }),
    };
  };

  /**
   * /compact: Pi's own compaction (Conversation.compact), the one Pi also runs before a request
   * past the line; tars only gives it a turn to keep its books.
   */
  async function compact(
    convId: string,
    o: { trigger: "manual"; focus?: string },
    frontend: Frontend,
    signal: AbortSignal,
  ): Promise<CompactOutcome> {
    if (quarantine.has(convId))
      return { kind: "failed", reason: "busy", message: REASON_TEXT.busy };
    const conv = store.getConversation(db, convId);
    const s = await prepareSetup(deps, conv.provider, conv.model);
    if ("kind" in s)
      return {
        kind: "failed",
        reason: s.reason,
        message: s.message,
        ...(s.data === undefined ? {} : { data: s.data }),
      };
    const current = await context(conv.piConvId);
    if (current === undefined) return { kind: "skipped" };
    useLimits(s);
    // Pi's compaction task resolves the conversation's model through these providers.
    tarsModels.use(s.model);
    const other = otherSpend(s);
    if (other === undefined) return compactFailed(s, "budget_unreadable");
    const tokensBefore = estimateTokens(utf8Bytes(JSON.stringify(current.view.messages)));
    const maxOut = Math.min(s.limits.compact_max_output_tokens, s.model.maxOutput);
    const r = reserve({
      other,
      db,
      provider: s.cfg,
      limits: s.limits,
      model: s.model,
      estInput: estimateContext(current.view.messages, []),
      turnId: undefined,
      turnKind: "compaction",
      maxOutput: maxOut,
      now: deps.now(),
    });
    if (!r.ok) return compactFailed(s, r.reason);

    const turnId = store.newId();
    const busy = db
      .transaction(() => {
        if (store.runningTurnId(db, conv.id) !== undefined) return true;
        store.beginTurn(db, {
          id: turnId,
          convId: conv.id,
          kind: "compaction",
          effort: null,
          now: now(),
        });
        store.setTurnCompaction(db, turnId, { trigger: o.trigger, tokensBefore });
        return false;
      })
      .immediate();
    if (busy) return compactFailed(s, "busy");
    const pi = Number(current.conv.id);
    live.set(conv.id, {
      turnId,
      convId: conv.id,
      kind: "compaction",
      setup: s,
      frontend,
      skills: [],
      piConv: pi,
      effort: undefined,
      thinkingKey: "",
      keyChanged: false,
    });
    log.log("turn_start", { turn: turnId, conv: conv.id, turnKind: "compaction" });
    frontend.emit({ type: "notice", code: "compact_start", data: { trigger: o.trigger } });
    const onAbort = () => void abort(conv.id);
    signal.addEventListener("abort", onAbort, { once: true });
    const close = (state: EndState, reason?: FailReason) => {
      store.finishTurn(db, {
        id: turnId,
        convId: conv.id,
        state,
        ...(reason === undefined ? {} : { reason }),
        now: now(),
      });
      if (live.get(conv.id)?.turnId === turnId) live.delete(conv.id);
      unwatch(conv.id);
      log.log("turn_end", { turn: turnId, turnKind: "compaction", state, reason });
    };
    try {
      await readSession(conv.id, pi);
      await watch(conv.id, pi);
      const taskId = await current.conv.compact(o.focus, BG);
      await opts.faults?.("compact");
      await H().waitForTask(taskId, BG);
      await opts.faults?.("compacted");
      if (store.turnState(db, turnId) === "aborted") {
        close("aborted");
        return { kind: "aborted" };
      }
      const bound = store.turnPiTask(db, turnId);
      if (bound === null) {
        close("completed");
        return { kind: "skipped" };
      }
      if (bound !== Number(taskId)) {
        log.log("compaction_task_mismatch", { turn: turnId });
        close("failed", "provider_error");
        return compactFailed(s, "provider_error");
      }
      const record = await deps.storage.submissionByRequest(piId(pi), `compaction:${bound}`, BG);
      if (record?.status === "done" && "entry" in record && record.entry !== undefined) {
        store.setEntryStart(db, turnId, Number(record.entry));
        const items = await projector.flush(conv.id);
        close("completed");
        const item = (items.find((i) => i.kind === "compaction") ??
          store.compactionItem(db, turnId)) as CompactionItem | undefined;
        if (item === undefined) return { kind: "skipped" };
        frontend.emit({ type: "item", item });
        return { kind: "compacted", item, costUsd: turnSpent(db, turnId) };
      }
      const failure = lastFailure.get(turnId);
      lastFailure.delete(turnId);
      const reason = failure?.reason ?? "provider_error";
      close("failed", reason);
      return compactFailed(s, reason, failure?.detail);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  // --- Approvals (contract 7).

  async function decide(d: DecideInput): Promise<approvals.DecideOutcome> {
    let ruled: string | undefined;
    // One synchronous callback: the check, the compare-and-set and the rule, with no await
    // between, so two pages approving at once cannot both take the last room (M5-D9).
    const out = await whenPiQuiet(deps.storage, (): approvals.DecideOutcome => {
      let rule: { convId: string; rule: Rule } | undefined;
      const r = d.scope === undefined ? undefined : approvals.get(db, d.approvalId);
      if (r !== undefined && r.state === "pending") {
        if (
          d.decision !== "approved" ||
          live.get(r.convId)?.frontend.via !== "remote" ||
          !approvals.conversationEligible(db, r.id)
        )
          return { kind: "not_allowed" };
        const { approvalId: _a, expiresAt: _e, ...fields } = r.fields;
        const next = ruleFor(fields, r.id);
        if (
          grants.existing(r.convId, next) === undefined &&
          grants.rules(r.convId).length >= MAX_CONVERSATION_ALLOWS
        )
          return { kind: "not_allowed" };
        rule = { convId: r.convId, rule: next };
      }
      const o = approvals.decideOnce(db, { ...d, id: d.approvalId, now: now() }, (toolCallId) => {
        if (store.toolCallKey(db, toolCallId)?.reused === true) refuseReuse(db, toolCallId);
      });
      if (o.kind === "ok" && o.state === "approved" && rule !== undefined) {
        grants.addRule(rule.convId, rule.rule);
        ruled = rule.convId;
      }
      return o;
    });
    if (ruled !== undefined) grants.changed(ruled);
    if (out.kind !== "ok") return out;
    const r = approvals.get(db, d.approvalId);
    if (r !== undefined) live.get(r.convId)?.frontend.emit(resolvedEvent(r));
    log.log("approval", { approval: d.approvalId, state: out.state });
    await outbox.flush();
    return out;
  }

  /**
   * ask_owner's answer (M5-D15): checked against the card, then one compare-and-set in Pi's quiet
   * moment, as decide is; only the first answer is taken.
   */
  async function answer(a: AnswerInput): Promise<questions.AnswerOutcome> {
    const out = await whenPiQuiet(deps.storage, (): questions.AnswerOutcome => {
      const q = questions.get(db, a.questionId);
      if (q === undefined) return { kind: "not_found" };
      if (q.state === "pending" && !answersFit(q.body, a.answers)) return { kind: "invalid" };
      return questions.answerOnce(db, {
        id: a.questionId,
        answers: a.answers,
        ...(a.conn === undefined ? {} : { conn: a.conn }),
        now: now(),
      });
    });
    const q = questions.get(db, a.questionId);
    if (q !== undefined && q.state !== "pending")
      live.get(q.convId)?.frontend.emit(questionResolvedEvent(q));
    if (out.kind !== "ok") return out;
    log.log("question", { state: "answered" });
    await outbox.flush();
    return out;
  }

  // --- Abort (contract 8).

  async function abort(convId: string): Promise<void> {
    const at = now();
    const [cancelled, asked] = await whenPiQuiet(deps.storage, () =>
      db
        .transaction(() => {
          const rows = approvals.cancelConversation(db, convId, at);
          const qs = questions.cancelConversation(db, convId, at);
          store.abortRunning(db, convId, at);
          return [rows, qs] as const;
        })
        .immediate(),
    );
    const conv = store.getConversation(db, convId);
    if (conv.piConvId !== null && harness !== undefined) {
      const c = await H().conversation(piId(conv.piConvId), BG);
      await c?.abort(BG);
    }
    const fe = live.get(convId)?.frontend;
    for (const r of cancelled) fe?.emit(resolvedEvent(r));
    for (const q of asked) fe?.emit(questionResolvedEvent(q));
  }

  // --- Start (contract 8).

  async function start(): Promise<StartReport> {
    harness = await openTarsHarness(deps, {
      models: tarsModels.models,
      extensions,
      limits: () => limits,
      // Only Pi's own word for what happened: a report's error may hold a provider's text.
      onReport: (r: Report) =>
        log.log("pi_report", { piKind: (r as { kind?: string }).kind ?? "" }),
    });
    // 2. The start entries a dead process did not record, by exact requestId only.
    for (const t of store.unplacedTurns(db)) {
      const requestId =
        t.kind === "chat" ? t.id : t.piTaskId === null ? undefined : `compaction:${t.piTaskId}`;
      if (requestId === undefined) continue;
      const record = await deps.storage.submissionByRequest(piId(t.piConvId), requestId, BG);
      if (record !== undefined && "entry" in record && record.entry !== undefined)
        store.setEntryStart(db, t.id, Number(record.entry));
    }
    const convs = store.piConversations(db);
    // 3. What Pi committed before the process died.
    for (const c of convs) await projector.project(c.id);
    // 4. tars's rows.
    const report = reconcileRows(db, deps.now(), opts.kill);
    // 5. Every leftover submission and task, marked aborted before anything runs.
    await opts.faults?.("inspect");
    const left = await H().inspect(BG);
    for (const sub of left.submissions) await H().abortSubmission(sub.id, BG, sub.conversationId);
    for (const task of left.tasks) await H().abortTask(task.record.id, BG);
    await outbox.flush();
    // 6. Let the aborts run, for a while.
    H().resume();
    const wait = withCancel(BG);
    const cancel = deps.setTimer(START_ABORT_WAIT_MS, () => wait.cancel(new Error("start wait")));
    try {
      await H().waitForIdle(wait.context);
    } catch {
      // Past the wait: what is still running decides the quarantine below.
    } finally {
      cancel();
    }
    // 7. The conversations Pi's leftovers still belong to.
    for (const c of await leftovers()) quarantine.add(c);
    // 8. What the aborts wrote.
    for (const c of convs) await project(c.id);
    // 9. Error rows, last in each conversation.
    writeMissingTurnErrors(db, { except: quarantine }, now());
    await readSessions();
    if (quarantine.size > 0) pollQuarantine(0);
    return { ...report, quarantined: [...quarantine] };
  }

  /** The tars conversations of every unfinished Pi task and submission, by their root. */
  async function leftovers(): Promise<Set<string>> {
    const state = await H().inspect(BG);
    const pis = [
      ...state.tasks
        .filter((t) => t.record.state.status !== "terminal")
        .map((t) => Number(t.record.conversationId)),
      ...state.submissions.map((s) => Number(s.conversationId)),
    ];
    const out = new Set<string>();
    for (const pi of pis) {
      const conv = store.convByPi(db, store.piRoot(db, pi));
      if (conv === undefined) log.log("pi_abort_slow_orphan", { piConv: pi });
      else out.add(conv);
    }
    return out;
  }

  function pollQuarantine(waited: number): void {
    later(QUARANTINE_POLL_MS, () => {
      if (closed) return;
      void (async () => {
        const still = await leftovers();
        for (const c of quarantine) {
          if (still.has(c)) continue;
          await project(c);
          writeMissingTurnErrors(db, { only: c }, now());
          quarantine.delete(c);
        }
        const total = waited + QUARANTINE_POLL_MS;
        if (quarantine.size === 0) return;
        if (Math.floor(total / SLOW_LOG_MS) > Math.floor(waited / SLOW_LOG_MS))
          log.log("pi_abort_slow", { count: quarantine.size });
        pollQuarantine(total);
      })().catch((err: unknown) =>
        log.log("quarantine_poll_failed", {
          errorName: err instanceof Error ? err.name : "unknown",
        }),
      );
    });
  }

  async function close(): Promise<void> {
    closed = true;
    bus.close();
    outbox.close();
    for (const cancel of timers) cancel();
    timers.clear();
    for (const c of watches.keys()) unwatch(c);
    await harness?.close(BG);
  }

  /** Why a conversation's access cannot change: missing, archived or its content deleted. */
  function accessProblem(convId: string): "not_found" | "not_allowed" | undefined {
    const row = db
      .query("SELECT archived_at AS a, content_deleted_at AS d FROM conversations WHERE id = ?")
      .get(convId) as { a: number | null; d: number | null } | null;
    if (row === null) return "not_found";
    return row.a !== null || row.d !== null ? "not_allowed" : undefined;
  }

  return {
    runTurn,
    compact,
    decide,
    answer,
    /** The owner's time zone, as tool results and the status carry it (M5-D7). */
    timeZone: deps.timeZone,
    /** A conversation's full access and rules, as conv.access says them. */
    access: (convId: string): AccessSnapshot => grants.snapshot(convId),
    setFullAccess(convId: string, on: boolean): "ok" | "not_found" | "not_allowed" {
      const problem = accessProblem(convId);
      if (problem !== undefined) return problem;
      grants.setFull(convId, on);
      return "ok";
    },
    revokeAllow(convId: string, ruleId: string): "ok" | "not_found" {
      if (accessProblem(convId) === "not_found") return "not_found";
      return grants.revoke(convId, ruleId) || ruleId === "all" ? "ok" : "not_found";
    },
    /** An archive or a deletion: the conversation's access is gone, and stays gone on unarchive. */
    clearAccess: (convId: string) => grants.clear(convId),
    onAccessChange(listener: (convId: string) => void): () => void {
      accessListeners.add(listener);
      return () => void accessListeners.delete(listener);
    },
    abort,
    start,
    close,
    /** For tests: the grants of this process. */
    grants,
    /** For tests: the conversations start() left in quarantine. */
    quarantined: () => [...quarantine],
    harness: H,
    flush: (convId: string) => project(convId),
  };
}

export type Engine = ReturnType<typeof createEngine>;
