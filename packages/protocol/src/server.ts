import { z } from "zod";
import { byokDone, byokResult, byokSealResult } from "./byok.ts";
import { envelope, id } from "./envelope.ts";
import {
  ALLOW_LABEL_CHARS,
  DELTA_BYTES,
  MAX_CONVERSATION_ALLOWS,
  MODELS,
  SNAPSHOT_ITEMS,
} from "./limits.ts";
import {
  wireApproval,
  wireCatalogEntry,
  wireContext,
  wireConv,
  wireData,
  wireItem,
  wireModel,
  wirePhase,
  wireRunning,
  wireStatus,
  wireTurnTime,
  toolInputResult,
} from "./wire.ts";
import { mcpListResult, mcpResult, mcpToolsResult, pluginListResult } from "./plugin.ts";
import { QUESTION_STATES, wireQuestion } from "./question.ts";
import {
  scriptDecideResult,
  scriptPendingResult,
  scriptReviewResult,
  scriptStateResult,
} from "./script.ts";
import { textPart } from "./part.ts";
import { voiceEnd, voiceText } from "./voice.ts";
import { wikiList, wikiPage, wikiSearch, wikiSource, wikiStatus } from "./wiki.ts";

/** answered only for a question card (M5-D15). */
const decided = z.enum(["approved", "denied", "expired", "cancelled", "answered"]);
/** Which connection decided: the one this goes to, or another browser. */
const source = z.enum(["this", "other_device"]);

export const NACK = [
  "offline",
  "busy",
  "auth_expired",
  "too_large",
  "version",
  "already_decided",
  "hash_mismatch",
  "not_allowed",
  "bad_message",
  "not_found",
  /** The conversation is archived: it is not opened, continued or compacted. */
  "conv_archived",
  /** conv.archive: a turn or an approval of the conversation is still waiting. */
  "conv_active",
] as const;
export type NackReason = (typeof NACK)[number];

/** What the local end, or the DO, sends to a browser. */
export const serverMessage = z.discriminatedUnion("kind", [
  envelope("hello", z.strictObject({ epoch: id, tars: z.string().max(32) })),
  envelope("ack", z.strictObject({ turn: id.optional() })),
  envelope(
    "nack",
    z.strictObject({
      reason: z.enum(NACK),
      need: z.enum(["client", "local"]).optional(),
      /** With already_decided: what was decided, and that it was not this connection. */
      state: decided.optional(),
      source: source.optional(),
    }),
  ),
  envelope("conv.list.result", z.strictObject({ convs: z.array(wireConv).max(500) })),
  /** The answer to models.get, only to the page that asked: a page older than it never asks. */
  envelope(
    "models.result",
    z.strictObject({
      models: z.array(wireModel).max(MODELS),
      /** The UTC date the local list last saw a model from a provider, YYYY-MM-DD. */
      updatedAt: z.string().max(10).optional(),
      /** The read-only price table: active models first, then the others, up to MODELS. */
      catalog: z.array(wireCatalogEntry).max(MODELS).optional(),
      /** How many the list has; more than catalog holds when it was cut. */
      catalogTotal: z.number().int().nonnegative().optional(),
    }),
  ),
  envelope(
    "conv.snapshot",
    z.strictObject({
      epoch: id,
      items: z.array(wireItem).max(SNAPSHOT_ITEMS),
      more: z.boolean(),
      /** The turns the items belong to, with their times by the local end's clock (epoch ms). */
      turns: z.array(wireTurnTime).max(SNAPSHOT_ITEMS).optional(),
      running: wireRunning.optional(),
      /**
       * A compaction of this conversation is under way: one the owner asked for, or the one a
       * turn runs before it starts. It has no turn the page knows, so it is not a phase.
       */
      compacting: z.literal(true).optional(),
    }),
  ),
  envelope(
    "turn",
    z.strictObject({
      turn: id.optional(),
      requestId: id.optional(),
      state: z.enum(["started", "rejected", "completed", "failed", "aborted", "interrupted"]),
      reason: z.string().max(64).optional(),
      /** The local end's figures for reason: amounts, limits, the provider. */
      data: wireData.optional(),
      costUsd: z.number().optional(),
      /** started: when it started; any other state: when it ended (local clock, epoch ms). */
      at: z.number().optional(),
    }),
  ),
  /** What the running turn is doing now; sent when it changes. */
  envelope("turn.phase", z.strictObject({ turn: id, phase: wirePhase })),
  envelope("item", z.strictObject({ item: wireItem })),
  envelope("delta", z.strictObject({ turn: id, text: z.string().max(DELTA_BYTES) })),
  envelope(
    "notice",
    z.strictObject({
      code: z.string().max(64),
      data: z.record(z.string().max(64), z.union([z.string().max(256), z.number()])).optional(),
    }),
  ),
  envelope("approval.request", z.strictObject({ approval: wireApproval })),
  envelope(
    "approval.resolved",
    z.strictObject({
      approvalId: id,
      state: decided,
      /** restart: pending when the local end started again, so it ran out unanswered. */
      via: z.enum(["remote", "timeout", "abort", "restart"]),
      /** When it was decided or ran out, by the local end's clock. */
      at: z.number().optional(),
      /** For a decision: this connection's or another's. */
      source: source.optional(),
    }),
  ),
  /** A question card waiting for the owner, to every page (M5-D15). */
  envelope("question.request", z.strictObject({ question: wireQuestion })),
  envelope(
    "question.resolved",
    z.strictObject({
      questionId: id,
      state: z.enum(QUESTION_STATES),
      /** For an answer: this connection's or another's. */
      source: source.optional(),
      at: z.number().optional(),
    }),
  ),
  /**
   * A conversation's full access and allow-for-this-conversation rules, kept only in the local
   * end's memory (M5-D2, D9): to every page on each change, and after conv.open's snapshot.
   */
  envelope(
    "conv.access",
    z.strictObject({
      conv: id,
      full: z.boolean(),
      allows: z
        .array(z.strictObject({ id, label: z.string().max(ALLOW_LABEL_CHARS) }))
        .max(MAX_CONVERSATION_ALLOWS),
    }),
  ),
  /** A voice session's answers (voice.ts), only to the page that started it, re = its voice.start. */
  envelope("voice.ready", z.strictObject({})),
  envelope("voice.text", voiceText),
  envelope("voice.end", voiceEnd),
  /** A compaction the owner asked for: once when it starts, once when it ends. */
  envelope(
    "compact",
    z.strictObject({
      state: z.enum(["started", "completed", "skipped", "failed", "aborted"]),
      reason: z.string().max(64).optional(),
      data: wireData.optional(),
    }),
  ),
  /** The open conversation's context; after conv.open, a turn's end and a compaction's. */
  envelope("conv.context", wireContext),
  envelope("status", wireStatus),
  /** The answers to wiki.*, only to the page that asked. */
  envelope("wiki.status.result", wikiStatus),
  envelope("wiki.list.result", wikiList),
  envelope("wiki.page.result", wikiPage),
  envelope("wiki.search.result", wikiSearch),
  envelope("wiki.source.result", wikiSource),
  envelope("plugin.list.result", pluginListResult),
  /** The servers, to the page that asked or, on every change, to every page that said hello. */
  envelope("mcp.list.result", mcpListResult),
  /** An mcp.* operation's outcome and the servers after it, only to the page that sent it. */
  envelope("mcp.result", mcpResult),
  /** The answer to mcp.tools and mcp.tool.policy, only to the page that sent it. */
  envelope("mcp.tools.result", mcpToolsResult),
  /** The answers to script.*, only to the page that asked. */
  envelope("script.pending.result", scriptPendingResult),
  envelope("script.review.result", scriptReviewResult),
  envelope("script.decide.result", scriptDecideResult),
  envelope("script.state.result", scriptStateResult),
  /** One part of a text an answer said comes in parts, with that answer's re (part.ts). */
  envelope("text.part", textPart),
  /** What a drawn call draws (client.ts tool.input). */
  envelope("tool.input.result", toolInputResult),
  /** The answers to byok.* (byok.ts), only to the page that asked. */
  envelope("byok.result", byokResult),
  envelope("byok.seal.result", byokSealResult),
  envelope("byok.done", byokDone),
  envelope(
    "relay.status",
    z.strictObject({
      online: z.boolean(),
      lastSeenAt: z.number().optional(),
      localSince: z.number().optional(),
    }),
  ),
]);

export type ServerMessage = z.infer<typeof serverMessage>;
export type ServerKind = ServerMessage["kind"];
