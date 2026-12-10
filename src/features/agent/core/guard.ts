// Every model request Pi makes passes here before it reaches the network (contracts 4, 5, 9, 11).
import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  Context as PiContext,
  Message,
  Model,
  ProviderStreams,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import {
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
} from "@earendil-works/pi-ai/utils/event-stream";
import { utf8Bytes } from "../bytes.ts";
import {
  estimateInput,
  insertReserved,
  recordEnd,
  recordEstimatedEnd,
  recordFailure,
  reserve,
} from "../ledger.ts";
import { ProviderError, type ProviderErrorKind } from "../provider.ts";
import { failureOf, retryWait, type ModelSetup } from "../request.ts";
import * as store from "../store.ts";
import { isToolName, type FailReason, type TurnKind, type Usage } from "../types.ts";
import { SIGNATURE_LIMIT } from "../openai-compat.ts";
import type { Frontend } from "../frontend.ts";
import { compatTap, withSignatures } from "./compat-tap.ts";
import type { CoreDeps } from "./deps.ts";

/** The tars turn a request belongs to, as the engine holds it while the turn runs. */
export interface GuardTurn {
  readonly turnId: string;
  readonly convId: string;
  readonly kind: TurnKind;
  readonly setup: ModelSetup;
  readonly frontend: Frontend;
  /** The key this turn's thinking is made under (contract 11); "" for a compaction turn. */
  readonly thinkingKey: string;
  /** The conversation's last request was made under another key, read when the turn started. */
  readonly keyChanged: boolean;
  /** Pi compacts inside this chat turn: its next request is the summary (contract 12). */
  summarizing?: boolean;
}

export interface GuardHost {
  readonly deps: CoreDeps;
  /** options.sessionId → Pi conversation → tars conversation → its one running turn. */
  attribute(sessionId: string | undefined): Promise<GuardTurn | undefined>;
  /**
   * A request tars itself ended, with why and the provider's redacted words; `refused`: the
   * guard stopped it before it was sent.
   */
  onFailure?(
    turnId: string,
    reason: FailReason,
    detail: string | undefined,
    refused: boolean,
  ): void;
}

/** What Pi stores as a failed request's detail: the reason first, so the engine reads it back. */
export const TARS_ERROR = "tars:";

export function tarsReason(detail: string | undefined): FailReason | undefined {
  if (detail === undefined || !detail.startsWith(TARS_ERROR)) return undefined;
  return detail.slice(TARS_ERROR.length).split("\n", 1)[0] as FailReason;
}

/** The provider's words after the reason, when the error carried any. */
export function tarsDetail(detail: string | undefined): string | undefined {
  if (detail === undefined || !detail.startsWith(TARS_ERROR)) return undefined;
  const at = detail.indexOf("\n");
  return at < 0 ? undefined : detail.slice(at + 1);
}

const DETAIL_LIMIT = 500;
const DATA_POLICY_DETAIL =
  "OpenRouter 沒有符合資料政策的上游能服務這個模型。換一個模型，或檢查 OpenRouter 帳號的資料政策設定";

export function redact(text: string, key: string | undefined): string {
  return key === undefined || key === "" ? text : text.replaceAll(key, "[redacted]");
}

interface ErrorBody {
  readonly status?: number;
  readonly message?: string;
  readonly type?: string;
  readonly code?: string;
}

/** pi-ai's errorMessage for an HTTP error is "<status> <body>"; the body is the provider's JSON. */
function parseError(errorMessage: string): ErrorBody {
  const m = /^(\d{3})\s+([\s\S]*)$/.exec(errorMessage);
  const rest = m?.[2] ?? errorMessage;
  let json: unknown;
  try {
    json = JSON.parse(rest);
  } catch {
    json = undefined;
  }
  const raw = Array.isArray(json) ? json[0] : json;
  const err = (raw as { error?: Record<string, unknown> } | undefined)?.error;
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const details = err?.details as { error_code?: unknown } | undefined;
  const message = str(err?.message) ?? (json === undefined ? rest : undefined);
  const type = str(err?.type) ?? str(err?.status);
  const code = str(details?.error_code) ?? str(err?.code);
  return {
    ...(m === null ? {} : { status: Number(m[1]) }),
    ...(message === undefined ? {} : { message }),
    ...(type === undefined ? {} : { type }),
    ...(code === undefined ? {} : { code }),
  };
}

function retryAfterMs(headers: Record<string, string> | undefined): number | undefined {
  const value = headers?.["retry-after"];
  if (value === undefined || !/^\d+(\.\d+)?$/.test(value.trim())) return undefined;
  return Math.round(Number(value) * 1000);
}

/** The table the adapters used (anthropic.ts, openai-compat.ts), over what pi-ai reports. */
function classify(
  provider: string,
  status: number | undefined,
  body: ErrorBody,
): { kind: ProviderErrorKind; detail?: string } {
  const says = (words: string) => (body.message ?? "").toLowerCase().includes(words);
  if (body.code === "enforced_spend_limit_reached" || status === 402)
    return { kind: "spend_limit" };
  if (status === 429 || body.type === "rate_limit_error") return { kind: "rate_limit" };
  if (status === 529 || status === 503 || body.type === "overloaded_error")
    return { kind: "overloaded" };
  if (status === 408) return { kind: "connection" };
  if ((status !== undefined && status >= 500) || body.type === "api_error")
    return { kind: "server" };
  if (status === 401 || status === 403) return { kind: "auth" };
  if (provider === "gemini" && status === 400 && says("api key")) return { kind: "auth" };
  if (provider === "openrouter" && status === 404 && says("data policy"))
    return { kind: "bad_request", detail: DATA_POLICY_DETAIL };
  if (status === undefined) return { kind: "connection" };
  return {
    kind: "bad_request",
    ...(body.message === undefined ? {} : { detail: body.message.slice(0, DETAIL_LIMIT) }),
  };
}

const isThinking = (b: { type: string }) => b.type === "thinking";

/**
 * Contract 11: under another key every thinking block made before this turn goes (a leading run,
 * which the provider accepts; the turn's own, after its user message, were made under this key);
 * under the same key, those of other models, up to the last message that has one.
 */
export function stripThinking(
  messages: readonly Message[],
  sameKey: boolean,
  model: Pick<Model<Api>, "provider" | "id">,
): Message[] {
  const turnStart = messages.findLastIndex((m) => m.role === "user");
  let last = -1;
  messages.forEach((m, i) => {
    if (m.role !== "assistant" || !m.content.some(isThinking)) return;
    if ((!sameKey && i < turnStart) || m.provider !== model.provider || m.model !== model.id)
      last = i;
  });
  return messages.map((m, i) =>
    i <= last && m.role === "assistant"
      ? { ...m, content: m.content.filter((b) => !isThinking(b)) }
      : m,
  );
}

/** Anthropic's usage as pi-ai read it; none reported reads as all zeros. */
function piUsage(m: AssistantMessage): { usage: Usage; costUsd?: number } | undefined {
  const u = m.usage;
  if (u.input + u.output + u.cacheRead + u.cacheWrite === 0) return undefined;
  return {
    usage: {
      uncachedInputTokens: u.input,
      cacheReadTokens: u.cacheRead,
      cacheWriteTokens: u.cacheWrite,
      outputTokens: u.output,
      thinkingTokens: u.reasoning ?? 0,
    },
    ...(u.cost.totalFromProvider === true ? { costUsd: u.cost.total } : {}),
  };
}

/** Gemini's signatures on the calls Pi stores, so the next request can send them back. */
function keepSignatures(m: AssistantMessage, signatures: ReadonlyMap<string, string>): void {
  for (const b of m.content) {
    if (b.type !== "toolCall") continue;
    const signature = signatures.get(b.id);
    if (signature !== undefined && utf8Bytes(signature) <= SIGNATURE_LIMIT)
      b.thoughtSignature = signature;
  }
}

const messageBytes = (c: PiContext) =>
  utf8Bytes(c.systemPrompt ?? "") +
  utf8Bytes(JSON.stringify(c.tools ?? [])) +
  utf8Bytes(JSON.stringify(c.messages));

const CONTENT_EVENTS = new Set([
  "text_start",
  "text_delta",
  "text_end",
  "thinking_start",
  "thinking_delta",
  "thinking_end",
  "toolcall_start",
  "toolcall_delta",
  "toolcall_end",
]);

/** A failed request as Pi stores it: an assistant message whose errorMessage starts with tars:. */
function failedMessage(
  model: Model<Api>,
  errorMessage: string,
  aborted: boolean,
): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: aborted ? "aborted" : "error",
    errorMessage,
    timestamp: Date.now(),
  } as AssistantMessage;
}

type StreamFn = (
  model: Model<Api>,
  context: PiContext,
  options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

/** Wraps one API's two entry points with tars's budget, retries and settlement. */
export function guardApi(api: ProviderStreams, host: GuardHost): ProviderStreams {
  const wrap =
    (inner: StreamFn): StreamFn =>
    (model, context, options) => {
      const out = createAssistantMessageEventStream();
      void guarded(host, inner, model, context, options ?? {}, out).catch((err: unknown) => {
        host.deps.log.log("guard_failed", {
          errorName: err instanceof Error ? err.name : "unknown",
        });
        const message = failedMessage(model, `${TARS_ERROR}provider_error`, false);
        out.push({ type: "error", reason: "error", error: message });
        out.end(message);
      });
      return out;
    };
  return {
    stream: wrap(api.stream as StreamFn) as ProviderStreams["stream"],
    streamSimple: wrap(api.streamSimple as StreamFn) as ProviderStreams["streamSimple"],
  };
}

async function guarded(
  host: GuardHost,
  inner: StreamFn,
  model: Model<Api>,
  context: PiContext,
  options: SimpleStreamOptions,
  out: AssistantMessageEventStream,
): Promise<void> {
  const { deps } = host;
  const { db } = deps;
  const key = options.apiKey;
  const signal = options.signal;
  const isAborted = () => signal?.aborted === true;
  let turnId: string | undefined;
  const fail = (reason: FailReason | "aborted", detail?: string, refused = false) => {
    if (turnId !== undefined && reason !== "aborted")
      host.onFailure?.(
        turnId,
        reason,
        detail === undefined ? undefined : redact(detail, key),
        refused,
      );
    const text =
      reason === "aborted"
        ? `${TARS_ERROR}aborted`
        : `${TARS_ERROR}${reason}${detail === undefined ? "" : `\n${redact(detail, key)}`}`;
    const message = failedMessage(model, text, reason === "aborted");
    out.push({ type: "error", reason: reason === "aborted" ? "aborted" : "error", error: message });
    out.end(message);
  };

  const t = await host.attribute(options.sessionId);
  if (t === undefined) {
    deps.log.log("request_unattributed", {});
    return fail("budget_unreadable");
  }
  turnId = t.turnId;
  // Pi's summary inside a chat turn is a compaction request, kept off the chat's steps.
  const summary = t.summarizing === true;
  t.summarizing = false;
  const kind: TurnKind = summary ? "compaction" : t.kind;
  const s = t.setup;
  const limits = s.limits;
  const messages =
    kind === "chat" ? stripThinking(context.messages, !t.keyChanged, model) : [...context.messages];
  const sent: PiContext = { ...context, messages };
  const estInput = estimateInput({ fullBytes: messageBytes(sent), newBytes: 0, lastTotal: 0 });
  const maxOutput =
    kind === "compaction"
      ? Math.min(limits.compact_max_output_tokens, s.model.maxOutput)
      : Math.min(limits.max_output_tokens, s.model.maxOutput);

  const compat =
    model.provider === "gemini" || model.provider === "openrouter" ? model.provider : undefined;
  let step = 0;
  for (let attempt = 1; ; attempt++) {
    // A retry is a request too.
    if (store.turnRequests(db, t.turnId) >= limits.max_requests_per_turn)
      return fail("request_limit", undefined, true);
    const other = deps.otherSpend(s.model.provider, s.cfg, deps.now());
    if (other === undefined) return fail("budget_unreadable", undefined, true);
    // Reading the spend and writing the reservation in one IMMEDIATE transaction: cost adjust
    // writes with IMMEDIATE too, so SQLite puts the two in line (invariant 2).
    const reserved = db
      .transaction(() => {
        if (attempt === 1)
          step = summary
            ? -(store.summarySteps(db, t.turnId) + 1)
            : store.requestSteps(db, t.turnId) + 1;
        const r = reserve({
          other,
          db,
          provider: s.cfg,
          limits,
          model: s.model,
          estInput,
          turnId: t.turnId,
          turnKind: kind,
          maxOutput,
          now: deps.now(),
        });
        if (!r.ok) return r;
        const usageId = insertReserved(db, {
          turnId: t.turnId,
          convId: t.convId,
          step,
          attempt,
          model: s.model,
          cacheTtl: limits.cache_ttl,
          maxTokens: r.maxTokens,
          inputUsd: r.inputUsd,
          now: deps.now(),
        });
        store.addTurnRequest(db, t.turnId);
        return { ...r, usageId };
      })
      .immediate();
    if (!reserved.ok) return fail(reserved.reason, undefined, true);
    if (reserved.capped && kind === "chat")
      t.frontend.emit({
        type: "notice",
        code: "output_capped",
        data: { maxTokens: reserved.maxTokens },
      });
    deps.log.log("request", { turn: t.turnId, step, attempt });

    let response: { status: number; headers: Record<string, string> } | undefined;
    const upstream = options.onResponse;
    const tap = compat === undefined ? undefined : compatTap(compat);
    const payload = options.onPayload;
    const stream = inner(model, sent, {
      ...options,
      maxTokens: reserved.maxTokens,
      onResponse: async (r, m) => {
        response = { status: r.status, headers: r.headers };
        await upstream?.(r, m);
      },
      ...(tap === undefined
        ? {}
        : {
            fetch: tap.fetch(options.fetch ?? fetch),
            onPayload: async (params, m) => {
              const next = (await payload?.(params, m)) ?? params;
              return compat === "gemini" ? withSignatures(next, sent) : next;
            },
          }),
    });
    let start: AssistantMessageEvent | undefined;
    let started = false;
    let content = false;
    let textBytes = 0;
    let sawThinking = false;
    let ended: AssistantMessageEvent | undefined;
    for await (const ev of stream) {
      if (ev.type === "start") {
        started = true;
        start = ev;
        continue;
      }
      if (CONTENT_EVENTS.has(ev.type)) {
        if (!content && start !== undefined) out.push(start);
        content = true;
        if (ev.type === "text_delta") {
          textBytes += utf8Bytes(ev.delta);
          if (kind === "chat") t.frontend.emit({ type: "delta", text: ev.delta });
        }
        if (ev.type === "thinking_start") {
          sawThinking = true;
          if (kind === "chat") t.frontend.emit({ type: "thinking" });
        }
        out.push(ev);
        continue;
      }
      if (ev.type === "done" || ev.type === "error") {
        ended = ev;
        break;
      }
    }
    const reasoning =
      sawThinking ||
      tap?.sawReasoning === true ||
      (model.reasoning && options.reasoning !== undefined);
    // The tool calls are output too: the bytes received, not the parsed input.
    const outputBytes = textBytes + (tap?.callBytes ?? 0);

    if (ended?.type === "done") {
      const settled = tap === undefined ? piUsage(ended.message) : tap.usage();
      db.transaction(() => {
        if (settled === undefined)
          recordEstimatedEnd(db, { usageId: reserved.usageId, textBytes: outputBytes, reasoning });
        else
          recordEnd(db, {
            usageId: reserved.usageId,
            usage: settled.usage,
            ...(settled.costUsd === undefined ? {} : { costUsd: settled.costUsd }),
            turnKind: kind,
          });
        if (kind === "chat") store.setThinkingKey(db, t.convId, t.thinkingKey);
      })();
      deps.log.log("request_end", {
        turn: t.turnId,
        step,
        state: settled === undefined ? "estimated" : "final",
      });
      if (settled === undefined) t.frontend.emit({ type: "notice", code: "usage_missing" });
      // The output limit went on thinking: not a word of answer.
      if (kind === "chat" && ended.message.stopReason === "length" && textBytes === 0)
        t.frontend.emit({ type: "notice", code: "effort_truncated" });
      if (tap !== undefined) {
        keepSignatures(ended.message, tap.signatures);
        if (ended.message.stopReason === "toolUse")
          for (const { name, ...shape } of tap.invalidCalls())
            deps.log.log("invalid_arguments", {
              turn: t.turnId,
              step,
              provider: compat,
              ...(isToolName(name) ? { tool: name } : {}),
              ...shape,
            });
      }
      if (!content && start !== undefined) out.push(start);
      out.push(ended);
      out.end(ended.message);
      return;
    }

    const message = ended?.type === "error" ? ended.error : undefined;
    const aborted = isAborted() || message?.stopReason === "aborted";
    const status = response !== undefined && response.status >= 400 ? response.status : undefined;
    const body = parseError(redact(message?.errorMessage ?? "", key));
    const httpStatus = status ?? body.status;
    const c = aborted ? { kind: "aborted" as const } : classify(model.provider, httpStatus, body);
    const after = c.kind === "rate_limit" ? retryAfterMs(response?.headers) : undefined;
    const error = new ProviderError(c.kind, {
      receivedStart: started,
      receivedContent: content,
      ...(httpStatus === undefined ? {} : { status: httpStatus }),
      ...(after === undefined ? {} : { retryAfterMs: after }),
      ...("detail" in c && c.detail !== undefined ? { detail: c.detail } : {}),
    });
    recordFailure(db, {
      usageId: reserved.usageId,
      ...(status === undefined ? {} : { status }),
      ...(tap === undefined
        ? { receivedStart: started }
        : {
            // Sent and not refused, but no chunk: an abort, or a body that broke off after the
            // headers; the upstream may have run it.
            receivedStart: tap.receivedStart,
            inputKnown: false,
            mayHaveRun: !tap.receivedStart && (aborted || tap.responded),
          }),
      textBytes: outputBytes,
      reasoning,
    });
    deps.log.log("request_failed", {
      turn: t.turnId,
      step,
      attempt,
      errorKind: c.kind,
      ...(httpStatus === undefined ? {} : { status: httpStatus }),
    });
    const wait = retryWait(error, attempt);
    if (wait !== undefined && !aborted) {
      t.frontend.emit({ type: "notice", code: "retrying", data: { attempt, waitMs: wait } });
      deps.log.log("retry", { turn: t.turnId, errorKind: c.kind, attempt, ms: wait });
      await deps.sleep(wait, signal ?? new AbortController().signal);
      if (isAborted()) return fail("aborted");
      continue;
    }
    // Content already went to Pi: its own error event keeps what arrived.
    if (content && message !== undefined) {
      const reason = failureOf(error);
      const errorMessage = reason === "aborted" ? `${TARS_ERROR}aborted` : `${TARS_ERROR}${reason}`;
      const kept = { ...message, errorMessage };
      out.push({ type: "error", reason: aborted ? "aborted" : "error", error: kept });
      out.end(kept);
      return;
    }
    return fail(failureOf(error), error.detail);
  }
}
