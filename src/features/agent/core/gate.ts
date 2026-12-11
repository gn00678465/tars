// Contract 7: the beforeTool gate, the card's notifications, and the signals that wake the gate.
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  defineSignal,
  type EntryRecord,
  type HookApi,
  type ToolHookCall,
} from "@earendil-works/pi-durable";
import { approvalProblem } from "@tars/protocol";
import { canonicalJson } from "../../../core/canonical-json.ts";
import { mcpReasons } from "../../mcp/policy.ts";
import { loadConfig } from "../config.ts";
import * as approvals from "../approvals.ts";
import { checkQuestion } from "../question.ts";
import * as questions from "../questions.ts";
import { reusedFields, runKey, type RunKey } from "../idempotency.ts";
import { limitReached } from "../ledger.ts";
import type { LogFields } from "../log.ts";
import type { SkillEntry } from "../prompt.ts";
import { errorText, REASON_TEXT } from "../request.ts";
import * as store from "../store.ts";
import { classify, REFUSAL_TEXT, type Classified, type ClassifyContext } from "../tars-tool.ts";
import type { ApprovalState, BudgetReason, McpFields, Refusal } from "../types.ts";
import type { Frontend } from "../frontend.ts";
import type { CancelTimer, CoreDeps } from "./deps.ts";
import { subOf, type Grants } from "./grants.ts";
import type { GuardTurn } from "./guard.ts";
import { callKey } from "./project.ts";

/** Wakes a gate sleeping on a card; the value says nothing, the approvals row decides. */
export const ApprovalWake = defineSignal({
  name: "tars.approval",
  version: 1,
  // A plain JSON schema: pi-schema is not a direct dependency.
  schema: { type: "object" } as const,
});

/** Wakes a gate sleeping on a question card; the questions row decides (M5-D15). */
export const QuestionWake = defineSignal({
  name: "tars.question",
  version: 1,
  schema: { type: "object" } as const,
});

type Wake = ReturnType<typeof ApprovalWake.key> | ReturnType<typeof QuestionWake.key>;

/** auto_basis of a run full access let through: not an approval id, never Auto's basis. */
export const FULL_ACCESS = "full_access";

export const TEXT = {
  skipped: "前一個動作沒有執行，這個已略過",
  interrupted: "中斷，結果不明",
  denied: "擁有者拒絕，沒有執行",
  expired: "核准已過期，沒有執行",
  cancelled: "已取消，沒有執行",
  changed: "腳本或路徑在核准後變了，沒有執行",
  nested: "tars 的工具不接受巢狀呼叫，沒有執行",
  noTurn: "這個對話沒有進行中的回合，沒有執行",
  questionTty: "這個入口不能提問（只在遠端網頁能用），沒有顯示",
  questionExpired: "擁有者沒有在時限內回答，提問已收回",
} as const;

/** What a blocked call's result says besides its text; afterTool reads it back (contract 3). */
export type Outcome = { readonly text: string; readonly refusal?: Refusal };
export const OUTCOME_MEMO = "tars.outcome";
export const CALL_MEMO = "tars.callKey";
export const EXIT_MEMO = "tars.exit";

/** A chat turn as the engine holds it while it runs. */
export interface LiveTurn extends GuardTurn {
  readonly skills: readonly SkillEntry[];
  /** A chat turn's Pi compaction started and its summary is not projected yet. */
  compacting?: boolean;
}

export interface GateHost {
  readonly deps: CoreDeps;
  /** The running turn of the tars conversation linked to this Pi conversation, if this process runs it. */
  liveTurn(piConvId: number): LiveTurn | undefined;
  readonly bus: ApprovalBus;
  /** Full access and allow-for-this-conversation rules; read only for a remote turn (M5-D1). */
  readonly grants: Grants;
  /** Where a test stops the process inside Pi's hooks and tools (T16b, T18). */
  faults?(at: HookFault): void | Promise<void>;
}

/**
 * After the gate's checks, after its first write, before a run, once an MCP call is running but
 * not yet sent, after a run's end is written;
 * after beforeCompact bound the compaction to its turn; when afterTool settles a cut-off call.
 */
export type HookFault = "call" | "received" | "execute" | "mcp_running" | "ran" | "bound" | "lost";

/** Where a call sits: its key and the turn's model request that made it (contract 6). */
export interface CallPlace {
  readonly key: string;
  readonly step: number;
}

const toolCallsOf = (e: EntryRecord) =>
  ((e.model?.[0] as { content?: unknown } | undefined)?.content ?? []) as {
    type: string;
    id?: string;
  }[];

/**
 * The newest pi.assistant holding this call id gives the key; the pi.assistant entries between it
 * and the input before it, plus one, give the step. Kept in a memo, so a rerun reads the same.
 */
export async function placeCall(
  api: Pick<HookApi, "memo" | "entries">,
  callId: string,
  ctx: Context,
): Promise<CallPlace | undefined> {
  const kept = await api.memo<{ key: string; step: number }>(CALL_MEMO, ctx);
  if (kept !== undefined) return kept;
  let found: number | undefined;
  let step = 1;
  let cursor: Parameters<HookApi["entries"]>[2];
  for (;;) {
    const page = await api.entries({ order: "descending" }, 50, cursor, ctx);
    for (const e of page.items) {
      if (found === undefined) {
        if (
          e.kind === "pi.assistant" &&
          toolCallsOf(e).some((b) => b.type === "toolCall" && b.id === callId)
        )
          found = Number(e.id);
        continue;
      }
      if (e.kind === "tars.user" || e.kind === "pi.user") {
        const place = { key: callKey(found, callId), step };
        return await api.memo(CALL_MEMO, place, ctx);
      }
      if (e.kind === "pi.assistant") step++;
    }
    if (page.next === undefined) break;
    cursor = page.next;
  }
  if (found === undefined) return undefined;
  return await api.memo(CALL_MEMO, { key: callKey(found, callId), step }, ctx);
}

/** A config.toml that no longer reads registers nothing, so a host: script counts as changed. */
export async function freshHosts(deps: Pick<CoreDeps, "paths">): Promise<ClassifyContext["hosts"]> {
  try {
    return { file: deps.paths.configFile, hosts: (await loadConfig(deps.paths)).config.hosts };
  } catch {
    return { file: deps.paths.configFile, hosts: {} };
  }
}

export const classifyContext = (deps: CoreDeps, t: LiveTurn): ClassifyContext => ({
  paths: deps.paths,
  hosts: { file: deps.paths.configFile, hosts: t.setup.hosts },
  approveCommand: deps.approveCommand,
});

/** Budget first: with the quota spent, the owner should not be asked to approve anything. */
export function budgetReason(
  deps: CoreDeps,
  t: LiveTurn,
): BudgetReason | "budget_unreadable" | null {
  const s = t.setup;
  const other = deps.otherSpend(s.model.provider, s.cfg, deps.now());
  if (other === undefined) return "budget_unreadable";
  return limitReached(deps.db, {
    provider: s.model.provider,
    cfg: s.cfg,
    limits: s.limits,
    turnId: t.turnId,
    now: deps.now(),
    other,
  });
}

/** The run key, written once on the call before anyone is asked (M5 D4). */
function keyOnce(
  deps: CoreDeps,
  call: { id: string; convId: string },
  c: Exclude<Classified, { kind: "refuse" }>,
  listed: boolean,
): RunKey | undefined {
  if (c.canonicalArgv[0] !== "script" || c.canonicalArgv[1] !== "run") return undefined;
  return (
    store.toolCallKey(deps.db, call.id) ??
    runKey(deps.db, call, c.kind === "approve" ? c.fields : undefined, !listed)
  );
}

const via = (v: string | null): "tty" | "remote" | "timeout" | "abort" | "restart" | "auto" =>
  (v ?? "timeout") as "tty" | "remote" | "timeout" | "abort" | "restart" | "auto";

export function questionResolvedEvent(r: questions.QuestionRecord) {
  return {
    type: "question_resolved" as const,
    questionId: r.id,
    state: r.state as Exclude<questions.QuestionState, "pending">,
    via: (r.decidedVia ?? "timeout") as "remote" | "timeout" | "abort" | "restart",
    at: r.decidedAt ?? 0,
  };
}

export function resolvedEvent(r: approvals.DecidedApproval) {
  return {
    type: "approval_resolved" as const,
    approvalId: r.id,
    state: r.state as Exclude<ApprovalState, "pending">,
    via: via(r.decidedVia) as "tty" | "remote" | "timeout" | "abort" | "restart",
    at: r.decidedAt ?? 0,
  };
}

/** The gate: every step is idempotent, as Pi reruns it on every wake (contract 7). */
export function approvalGate(host: GateHost) {
  const { deps } = host;
  const { db } = deps;
  /** Steps a budget refusal ended: the calls after it are skipped (engine.ts did so). */
  const budgetHalted = new Set<string>();
  const stepOf = (id: string) => id.slice(0, id.indexOf(":") + 1);
  return async (
    call: ToolHookCall,
    api: HookApi,
    ctx: Context,
  ): Promise<
    | {
        block?: string;
        sleep?: { until?: number; signals?: readonly Wake[] };
      }
    | undefined
  > => {
    if (call.parent !== undefined) return { block: TEXT.nested };
    const piConv = Number(api.conversationId);
    const conv = store.convByPi(db, piConv);
    const turnId = conv === undefined ? undefined : store.runningTurnId(db, conv);
    const t = host.liveTurn(piConv);
    if (conv === undefined || turnId === undefined || t === undefined || t.turnId !== turnId)
      return { block: TEXT.noTurn };
    const place = await placeCall(api, call.id, ctx);
    if (place === undefined) return { block: TEXT.noTurn };
    const id = place.key;
    await host.faults?.("call");
    store.receiveToolCall(db, {
      id,
      turnId,
      convId: conv,
      step: place.step,
      providerCallId: call.id,
      name: call.name,
      input: call.arguments,
      piTaskId: Number(api.taskId),
      now: deps.now().getTime(),
    });
    await host.faults?.("received");
    if (call.name !== "tars" && call.name !== "mcp_call" && call.name !== "ask_owner")
      return undefined;

    // Pi keeps a block's words only in its diagnostic; afterTool puts them in the result.
    const block = async (text: string, refusal?: Refusal) => {
      await api.memo<Outcome>(
        OUTCOME_MEMO,
        { text, ...(refusal === undefined ? {} : { refusal }) },
        ctx,
      );
      return { block: text };
    };
    const blocked = async (
      text: string,
      state: "refused" | "skipped" | "failed" | "expired" | "cancelled",
      refusal?: Refusal,
    ) => {
      store.settleToolCall(db, id, state, deps.now().getTime());
      deps.log.log("tool", { turn: turnId, state, step: place.step });
      return block(text, refusal);
    };
    // Sequential calls: a call after one the owner did not let run is skipped (engine.ts did so).
    if (store.haltedBefore(db, id) || budgetHalted.has(stepOf(id)))
      return blocked(TEXT.skipped, "skipped");

    /** A card's wait, run again on every wake until the row is decided or past its deadline. */
    const waitOn = (record: approvals.DecidedApproval, now: number) => {
      if (record.state === "pending" && now < record.expiresAt) {
        host.bus.announce(record.id);
        return { sleep: { until: record.expiresAt, signals: [ApprovalWake.key(record.id)] } };
      }
      if (record.state === "pending") {
        const r = approvals.expireTimeout(db, record.id, now);
        if (r !== undefined) t.frontend.emit(resolvedEvent(r));
        deps.log.log("approval", { turn: turnId, state: "expired" });
        return block(TEXT.expired);
      }
      if (record.state === "approved") return undefined;
      store.settleToolCall(db, id, record.state, now);
      return block(TEXT[record.state]);
    };

    /** ask_owner's card, waited on as a card is; not an approval (M5-D15): no budget, mode,
     * rule or full access reads it. */
    const questionGate = async () => {
      if (t.frontend.via !== "remote") return blocked(TEXT.questionTty, "refused", "not_offered");
      let record = questions.byToolCall(db, id);
      if (record === undefined) {
        const body = checkQuestion(call.arguments);
        if ("problem" in body) return blocked(body.problem, "failed");
        record = questions.createOnce(db, {
          toolCallId: id,
          convId: conv,
          body,
          now: deps.now().getTime(),
          timeoutS: t.setup.limits.approval_timeout_s,
        });
        deps.log.log("question", { turn: turnId, state: "pending" });
      }
      const now = deps.now().getTime();
      if (record.state === "pending" && now < record.expiresAt) {
        host.bus.announceQuestion(record.id);
        return { sleep: { until: record.expiresAt, signals: [QuestionWake.key(record.id)] } };
      }
      if (record.state === "pending") {
        const r = questions.expire(db, record.id, now);
        if (r !== undefined) t.frontend.emit(questionResolvedEvent(r));
        return blocked(TEXT.questionExpired, "expired");
      }
      if (record.state === "expired") return blocked(TEXT.questionExpired, "expired");
      if (record.state === "cancelled") return blocked(TEXT.cancelled, "cancelled");
      return undefined;
    };
    if (call.name === "ask_owner") return questionGate();

    if (call.name === "mcp_call") {
      // Budget first and before any connection: over it, no server is asked anything.
      const budget = budgetReason(deps, t);
      if (budget !== null) {
        budgetHalted.add(stepOf(id));
        return blocked(`${REASON_TEXT[budget]}，沒有執行`, "refused", "budget");
      }
      let record = approvals.byToolCall(db, id);
      if (record === undefined) {
        // Memoized: a rerun after a wake neither connects again nor changes its answer.
        const decision = ((await api.memo<JsonValue>(MCP_GATE_MEMO, ctx)) ??
          (await api.memo(
            MCP_GATE_MEMO,
            (await mcpDecision(deps, call.arguments)) as unknown as JsonValue,
            ctx,
          ))) as unknown as McpDecision;
        if (decision.kind === "refused") return blocked(decision.text, "refused", "not_offered");
        // No Auto for MCP (M4): every call with a reason asks the owner.
        if (decision.fields.reasons.length === 0) return undefined;
        // The owner's always-allow, recorded as an approval; not right after an unknown end,
        // which may have written already (M5-D10 1b).
        if (decision.allowed === true && !approvals.mcpResend(db, conv, decision.fields)) {
          const basis = `tool:${decision.fields.serverId}/${decision.fields.tool}`;
          approvals.createAutoMcp(db, {
            toolCallId: id,
            convId: conv,
            fields: decision.fields,
            basis,
            now: deps.now().getTime(),
          });
          deps.log.log("approval", { turn: turnId, state: "approved", auto: true, basis });
          return undefined;
        }
        const problem = approvalProblem(wireMcpFields(decision.fields));
        if (problem !== undefined)
          return blocked(
            `核准卡的 ${problem} 超出網頁的上限，沒有建立核准。請減少參數或縮短內容`,
            "refused",
            "not_offered",
          );
        // Full access never reaches here (M4-D7): only a conversation's rule, for a write the
        // definitions call neither destructive nor changed, and not right after an unknown end.
        const rule =
          t.frontend.via === "remote" && approvals.mcpConversationOk(db, conv, decision.fields)
            ? host.grants.matchMcp(conv, decision.fields)
            : undefined;
        if (rule !== undefined) {
          const basis = `conversation:${rule.sourceApprovalId}`;
          approvals.createAutoMcp(db, {
            toolCallId: id,
            convId: conv,
            fields: decision.fields,
            basis,
            now: deps.now().getTime(),
          });
          deps.log.log("approval", { turn: turnId, state: "approved", auto: true, basis });
          return undefined;
        }
        record = approvals.createOnce(db, {
          toolCallId: id,
          convId: conv,
          fields: decision.fields,
          now: deps.now().getTime(),
          timeoutS: t.setup.limits.approval_timeout_s,
        });
        deps.log.log("approval", { turn: turnId, state: "pending" });
      }
      return waitOn(record, deps.now().getTime());
    }

    const argv = (call.arguments as { argv?: unknown }).argv;
    const cctx = classifyContext(deps, t);
    const first = await classify(argv, cctx);
    if (first.kind === "refuse") {
      t.frontend.emit({ type: "notice", code: "blocked", data: { reason: first.reason } });
      return blocked(`${REFUSAL_TEXT}\n原因：${first.reason}`, "refused", "not_offered");
    }
    const budget = budgetReason(deps, t);
    if (budget !== null) {
      budgetHalted.add(stepOf(id));
      return blocked(`${REASON_TEXT[budget]}，沒有執行`, "refused", "budget");
    }
    // A run with no card still gets its own TARS_IDEMPOTENCY_KEY (M5 G1).
    if (first.kind === "allow") {
      keyOnce(deps, { id, convId: conv }, first, false);
      return undefined;
    }

    const listed = approvals.listedNoOut(first.fields, t.setup.autoSubcommands);
    const run = keyOnce(deps, { id, convId: conv }, first, listed);
    const reused = run?.reused === true;
    const fields = reused ? reusedFields(first.fields) : first.fields;
    const now = deps.now().getTime();
    let record = approvals.byToolCall(db, id);
    // After the budget and the run key: a conversation's rule first, then its full access. The
    // danger list (reused, a dangerous subcommand) always gets a card (M5-D2, D8).
    if (
      record === undefined &&
      !reused &&
      t.frontend.via === "remote" &&
      fields.dangerous !== true
    ) {
      const rule = host.grants.matchScript(conv, fields, subOf(fields.argv));
      const basis =
        rule !== undefined
          ? `conversation:${rule.sourceApprovalId}`
          : host.grants.full(conv)
            ? FULL_ACCESS
            : undefined;
      if (basis !== undefined) {
        approvals.createAuto(db, { toolCallId: id, convId: conv, fields, basis, now });
        deps.log.log("approval", { turn: turnId, state: "approved", auto: true, basis });
        return undefined;
      }
    }
    if (
      record === undefined &&
      !reused &&
      t.frontend.via === "remote" &&
      fields.dangerous !== true &&
      approvals.mode(db) === "auto"
    ) {
      const basis =
        approvals.listedBasis(fields, t.setup.autoSubcommands) ??
        (fields.effects !== "external-write" && fields.secret === null
          ? approvals.basisFor(db, conv, fields)
          : undefined);
      if (basis !== undefined) {
        approvals.createAuto(db, { toolCallId: id, convId: conv, fields, basis, now });
        deps.log.log("approval", { turn: turnId, state: "approved", auto: true, basis });
        return undefined;
      }
    }
    if (record === undefined) {
      record = approvals.createOnce(db, {
        toolCallId: id,
        convId: conv,
        fields,
        now,
        timeoutS: t.setup.limits.approval_timeout_s,
      });
      deps.log.log("approval", { turn: turnId, state: "pending", script: fields.script });
    }
    return waitOn(record, now);
  };
}

// --- mcp_call's decision (M4 D7).

export const MCP_GATE_MEMO = "tars.mcpGate";
const MCP_DESCRIPTION_CHARS = 1000;

/** The gate's one reading of the server for a call: a refusal, or the card's fields. */
export type McpDecision =
  | { readonly kind: "refused"; readonly text: string }
  /** allowed: the owner set the tool to always allow, and nothing in its definition forbids it. */
  | { readonly kind: "ok"; readonly fields: McpFields; readonly allowed?: true };

export interface McpCallInput {
  readonly server?: unknown;
  readonly tool?: unknown;
  readonly arguments?: unknown;
}

/** Cut at `max` UTF-16 units with "…", never inside a surrogate pair. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = /[\uD800-\uDBFF]/.test(text[max - 1] ?? "") ? max - 1 : max;
  return `${text.slice(0, end)}…`;
}

/** Reads the server's tools/list once and decides whether the call needs a card, and which. */
export async function mcpDecision(
  deps: Pick<CoreDeps, "mcp">,
  input: McpCallInput,
): Promise<McpDecision> {
  const server = typeof input.server === "string" ? input.server : "";
  const name = typeof input.tool === "string" ? input.tool : "";
  const row = deps.mcp.row(server);
  if (row === undefined) return { kind: "refused", text: `沒有叫 ${server} 的 MCP server` };
  if (row.status !== "active")
    return { kind: "refused", text: `MCP server ${row.name} 需要擁有者到 Plugin 頁重新授權` };
  let read;
  try {
    // tools() reads the row before its first await: the same snapshot as `row`.
    read = await deps.mcp.tools(row.name, new AbortController().signal);
  } catch (err) {
    return { kind: "refused", text: `無法連線到 MCP server ${row.name}：${errorText(err)}` };
  }
  const tool = read.tools.find((x) => x.name === name);
  if (tool === undefined) return { kind: "refused", text: `${row.name} 沒有叫 ${name} 的工具` };
  const pinned = row.pinned_tools_sha256 ?? "";
  const title = tool.title ?? tool.annotations?.title;
  const reasons = mcpReasons(tool, read.liveSha256, pinned);
  // The owner's setting moves only the line M4-D7 draws for writes: a destructive tool or a
  // definition that left the pin asks whatever it says.
  const setting = deps.mcp.policy(row.id, tool.name);
  if (setting === "ask") reasons.push("owner_asks");
  const allowed = setting === "allow" && reasons.every((r) => r === "not_read_only");
  return {
    kind: "ok",
    ...(allowed ? { allowed: true as const } : {}),
    fields: {
      action: "mcp_call",
      serverId: read.binding.serverId,
      generation: read.binding.generation,
      server: row.name,
      serverUrl: row.url,
      tool: tool.name,
      ...(title === undefined ? {} : { title }),
      description: clip(tool.description ?? "", MCP_DESCRIPTION_CHARS),
      arguments: canonicalJson(input.arguments ?? {}),
      reasons,
      toolsSha256: read.liveSha256,
      pinnedSha256: pinned,
    },
  };
}

/** The card as the page gets it, without what only the hash binds. */
const wireMcpFields = (f: McpFields) => ({
  action: f.action,
  server: f.server,
  serverUrl: f.serverUrl,
  tool: f.tool,
  ...(f.title === undefined ? {} : { title: f.title }),
  description: f.description,
  arguments: f.arguments,
  reasons: [...f.reasons],
  toolsSha256: f.toolsSha256,
  pinnedSha256: f.pinnedSha256,
});

// --- Notifications of a card (contract 7, ApprovalBus).

type Channel = "show" | "push";
type ChannelState = "idle" | "sending" | "done" | "given_up";
export const NOTIFY_WAITS_MS = [1000, 5000, 30000];
const NOTIFY_ATTEMPTS = 4;

export interface ApprovalBus {
  announce(approvalId: string): void;
  /** The same channels for ask_owner's card (M5-D15). */
  announceQuestion(questionId: string): void;
  /** The channel's state, for tests. */
  state(approvalId: string, channel: Channel): ChannelState | undefined;
  close(): void;
}

export function createApprovalBus(b: {
  readonly deps: Pick<CoreDeps, "db" | "log" | "setTimer">;
  /** The frontend of the turn the card belongs to, while it runs. */
  frontendOf(convId: string): Frontend | undefined;
}): ApprovalBus {
  const { db, log } = b.deps;
  const channels = new Map<string, { state: ChannelState; attempts: number }>();
  const timers = new Set<CancelTimer>();

  /** A card's row, how to show it on the channel, and what to emit if it was settled meanwhile. */
  function card(id: string, ch: Channel, question: boolean) {
    if (question) {
      const record = questions.get(db, id);
      const fe = record === undefined ? undefined : b.frontendOf(record.convId);
      const fn = ch === "show" ? fe?.showQuestion.bind(fe) : fe?.pushQuestion?.bind(fe);
      return {
        pending: record?.state === "pending",
        fe,
        run: fn === undefined || record === undefined ? undefined : () => fn(record),
        settled: () => {
          const after = questions.get(db, id);
          return after === undefined || after.state === "pending"
            ? undefined
            : questionResolvedEvent(after);
        },
      };
    }
    const record = approvals.get(db, id);
    const fe = record === undefined ? undefined : b.frontendOf(record.convId);
    const fn = ch === "show" ? fe?.showApproval.bind(fe) : fe?.push?.bind(fe);
    return {
      pending: record?.state === "pending",
      fe,
      run: fn === undefined || record === undefined ? undefined : () => fn(record),
      settled: () => {
        const after = approvals.get(db, id);
        return after === undefined || after.state === "pending" ? undefined : resolvedEvent(after);
      },
    };
  }

  async function send(id: string, ch: Channel, question: boolean): Promise<void> {
    const c = channels.get(`${id}:${ch}`);
    if (c === undefined || c.state !== "idle") return;
    const k = card(id, ch, question);
    if (!k.pending || k.fe === undefined || k.run === undefined) {
      c.state = "done";
      return;
    }
    c.state = "sending";
    c.attempts++;
    try {
      await k.run();
      c.state = "done";
      const after = k.settled();
      if (after !== undefined) k.fe.emit(after);
    } catch (err) {
      if (c.attempts >= NOTIFY_ATTEMPTS) {
        c.state = "given_up";
        log.log("approval_notify_failed", {
          approval: id,
          channel: ch,
          errorName: err instanceof Error ? err.name : "unknown",
        });
        return;
      }
      c.state = "idle";
      const cancel = b.deps.setTimer(NOTIFY_WAITS_MS[c.attempts - 1] as number, () => {
        timers.delete(cancel);
        void send(id, ch, question);
      });
      timers.add(cancel);
    }
  }

  const announce = (id: string, question: boolean) =>
    queueMicrotask(() => {
      for (const ch of ["show", "push"] as const) {
        if (channels.has(`${id}:${ch}`)) continue;
        channels.set(`${id}:${ch}`, { state: "idle", attempts: 0 });
        void send(id, ch, question);
      }
    });
  return {
    announce: (id) => announce(id, false),
    announceQuestion: (id) => announce(id, true),
    state: (id, ch) => channels.get(`${id}:${ch}`)?.state,
    close() {
      for (const cancel of timers) cancel();
      timers.clear();
    },
  };
}

// --- The durable outbox of signals (contract 7).

export const SIGNAL_WAITS_MS = [1000, 5000, 30000];
const SIGNAL_LATER_MS = 60_000;

export interface SignalOutbox {
  flush(): Promise<void>;
  close(): void;
}

export function createSignalOutbox(o: {
  readonly deps: Pick<CoreDeps, "db" | "log" | "setTimer" | "now">;
  signal(taskId: number, approvalId: string): Promise<string>;
  /** ask_owner's answers, waking the gate with QuestionWake. */
  signalQuestion(taskId: number, questionId: string): Promise<string>;
}): SignalOutbox {
  const { db, log } = o.deps;
  const failures = new Map<string, number>();
  const timers = new Map<string, CancelTimer>();
  let closed = false;

  const rows = () => [
    ...approvals.unsignaled(db).map((r) => ({ ...r, question: false })),
    ...questions.unsignaled(db).map((r) => ({ ...r, question: true })),
  ];

  async function flush(): Promise<void> {
    for (const row of rows()) {
      if (timers.has(row.id)) continue;
      try {
        const result = await (row.question ? o.signalQuestion : o.signal)(row.taskId, row.id);
        (row.question ? questions.markSignaled : approvals.markSignaled)(
          db,
          row.id,
          o.deps.now().getTime(),
          result,
        );
        failures.delete(row.id);
        if (result !== "delivered" && result !== "duplicate")
          log.log("approval_signal", {
            approval: row.id,
            signalResult: result as NonNullable<LogFields["signalResult"]>,
          });
      } catch (err) {
        const n = (failures.get(row.id) ?? 0) + 1;
        failures.set(row.id, n);
        const wait = SIGNAL_WAITS_MS[n - 1] ?? SIGNAL_LATER_MS;
        log.log("approval_signal_failed", {
          approval: row.id,
          attempt: n,
          errorName: err instanceof Error ? err.name : "unknown",
        });
        // Past the deadline the gate wakes on its own and reads the row.
        if (closed || o.deps.now().getTime() + wait >= row.expiresAt) continue;
        const cancel = o.deps.setTimer(wait, () => {
          timers.delete(row.id);
          void flush();
        });
        timers.set(row.id, cancel);
      }
    }
  }
  return {
    flush,
    close() {
      closed = true;
      for (const cancel of timers.values()) cancel();
      timers.clear();
    },
  };
}
