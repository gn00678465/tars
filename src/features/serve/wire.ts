import type { Database } from "bun:sqlite";
import {
  ACTION_TEXT_CHARS,
  DATA_KEYS,
  EFFORT_NAME,
  ITEM_TEXT_BYTES,
  RUNNING_TEXT_BYTES,
  TOOL_TEXT_BYTES,
  type WireApproval,
  type WireConv,
  type WireData,
  type WireItem,
  type WireQuestion,
  type WireRunning,
} from "@tars/protocol";
import * as approvals from "../agent/approvals.ts";
import { utf8Bytes } from "../agent/bytes.ts";
import { isFormInput } from "../agent/ui-form.ts";
import type { QuestionRecord } from "../agent/questions.ts";
import type { Conversation } from "../agent/store.ts";
import type { ApprovalFields, ApprovalRecord, Item } from "../agent/types.ts";

export interface UsageFigures {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly costSource: string;
  readonly cacheReadTokens: number;
  readonly thinkingTokens: number;
  readonly effort?: string;
}

/** What an item refers to by id and the page shows as figures: rows read when it is sent. */
export interface WireLookup {
  usage(usageId: number): UsageFigures | undefined;
  /** From a tool call's start to its end; undefined when it never started or has not ended. */
  duration(callId: string): number | undefined;
  /** A compaction's request: what it cost and when it was sent. */
  compaction(usageId: number): { costUsd: number; at: number } | undefined;
  /** The approval Auto relied on to let this call run; undefined when no Auto approval did. */
  autoBasis(callId: string): string | undefined;
  /** The page connection that decided an approval; undefined for any other decider. */
  decidedConn(approvalId: string): string | undefined;
  /** The Pi entry an assistant item of the conversation was projected from. */
  entry(convId: string, seq: number): number | undefined;
  /** The card may be approved for the whole conversation, judged from the rows (M5-D9). */
  allowConversation?(approvalId: string): boolean;
  /** The page connection that answered a question card (M5-D15). */
  answeredConn?(questionId: string): string | undefined;
  /** When the item's row was written, by this machine's clock (M5-D7). */
  itemAt?(convId: string, seq: number): number | undefined;
  /** What the auto approval let run: the script's action line, or server/tool (M5-C5). */
  autoAction?(callId: string): string | undefined;
  /** The call's card was approved by the owner, not by Auto. */
  approved?(callId: string): boolean;
  /**
   * An interrupted call that may have written outside: an external-write script, or an MCP call
   * with an approvals row (M5-D7). A read-only one has no row, or one with other effects.
   */
  unknownWrite?(callId: string): boolean;
  /** A turn's start and end (M5-D7). */
  turnTimes?(turnId: string): { startedAt: number; endedAt?: number; state: string } | undefined;
}

export function wireLookup(db: Database): WireLookup {
  const usage = db.query(
    `SELECT u.uncached_input_tokens + u.cache_read_tokens + u.cache_write_tokens AS inputTokens,
       u.output_tokens AS outputTokens, u.cost_usd AS costUsd, u.cost_source AS costSource,
       u.cache_read_tokens AS cacheReadTokens, u.thinking_tokens AS thinkingTokens,
       t.effort AS effort
     FROM usage u LEFT JOIN turns t ON t.id = u.turn_id WHERE u.id = ?`,
  );
  const times = db.query("SELECT started_at AS s, ended_at AS e FROM tool_calls WHERE id = ?");
  const request = db.query("SELECT cost_usd AS costUsd, at FROM usage WHERE id = ?");
  const auto = db.query(
    "SELECT auto_basis AS basis, fields FROM approvals WHERE tool_call_id = ? AND decided_via = 'auto'",
  );
  const card = db.query("SELECT fields FROM approvals WHERE tool_call_id = ?");
  const owner = db.query(
    "SELECT 1 FROM approvals WHERE tool_call_id = ? AND state = 'approved' AND decided_via <> 'auto'",
  );
  const itemAt = db.query("SELECT created_at AS at FROM items WHERE conv_id = ? AND seq = ?");
  const turn = db.query(
    "SELECT started_at AS startedAt, ended_at AS endedAt, state FROM turns WHERE id = ?",
  );
  /** A card's fields; undefined when there is none or its content was deleted ('{}'). */
  const fieldsOf = (row: { fields: string } | null) => {
    if (row === null) return undefined;
    const f = JSON.parse(row.fields) as Partial<ApprovalFields>;
    return f.action === undefined ? undefined : (f as ApprovalFields);
  };
  const conn = db.query("SELECT decided_conn AS conn FROM approvals WHERE id = ?");
  const answered = db.query("SELECT decided_conn AS conn FROM questions WHERE id = ?");
  const entry = db.query(
    "SELECT pi_entry AS e FROM items WHERE conv_id = ? AND seq = ? AND sub = 0 AND kind = 'assistant'",
  );
  return {
    usage: (usageId) => {
      const row = usage.get(usageId) as (UsageFigures & { effort: string | null }) | null;
      if (row === null) return undefined;
      const { effort, ...rest } = row;
      return effort === null ? rest : { ...rest, effort };
    },
    duration: (callId) => {
      const row = times.get(callId) as { s: number | null; e: number | null } | null;
      return row?.s == null || row.e == null ? undefined : Math.max(0, row.e - row.s);
    },
    compaction: (usageId) =>
      (request.get(usageId) as { costUsd: number; at: number } | null) ?? undefined,
    autoBasis: (callId) => (auto.get(callId) as { basis: string } | null)?.basis ?? undefined,
    autoAction: (callId) => {
      const f = fieldsOf(auto.get(callId) as { fields: string } | null);
      if (f === undefined) return undefined;
      const text = f.action === "mcp_call" ? `${f.server}/${f.tool}` : (f.actionText ?? f.summary);
      return text.slice(0, ACTION_TEXT_CHARS);
    },
    approved: (callId) => owner.get(callId) !== null,
    unknownWrite: (callId) => {
      const f = fieldsOf(card.get(callId) as { fields: string } | null);
      return f?.action === "mcp_call" || f?.effects === "external-write";
    },
    itemAt: (convId, seq) => (itemAt.get(convId, seq) as { at: number } | null)?.at ?? undefined,
    turnTimes: (turnId) => {
      const r = turn.get(turnId) as {
        startedAt: number;
        endedAt: number | null;
        state: string;
      } | null;
      if (r === null) return undefined;
      return {
        startedAt: r.startedAt,
        ...(r.endedAt === null ? {} : { endedAt: r.endedAt }),
        state: r.state,
      };
    },
    decidedConn: (approvalId) =>
      (conn.get(approvalId) as { conn: string | null } | null)?.conn ?? undefined,
    entry: (convId, seq) => (entry.get(convId, seq) as { e: number | null } | null)?.e ?? undefined,
    allowConversation: (approvalId) => approvals.conversationEligible(db, approvalId),
    answeredConn: (questionId) =>
      (answered.get(questionId) as { conn: string | null } | null)?.conn ?? undefined,
  };
}

/** Within the protocol's limits for data; the loop's values are short already. */
export const wireData = (data: Readonly<Record<string, string | number>>): WireData =>
  Object.fromEntries(
    Object.entries(data)
      .slice(0, DATA_KEYS)
      .map(([k, v]) => [k.slice(0, 64), typeof v === "string" ? v.slice(0, 256) : v]),
  );

/** A character's bytes once JSON.stringify writes it inside a string. */
function jsonCost(c: string): number {
  const n = c.codePointAt(0) as number;
  if (
    n === 0x22 ||
    n === 0x5c ||
    n === 0x08 ||
    n === 0x09 ||
    n === 0x0a ||
    n === 0x0c ||
    n === 0x0d
  )
    return 2;
  // Other control characters and a lone surrogate come out as \uXXXX.
  if (n < 0x20 || (n >= 0xd800 && n <= 0xdfff)) return 6;
  return n < 0x80 ? 1 : n < 0x800 ? 2 : n < 0x10000 ? 3 : 4;
}

/**
 * The limits count bytes as the message carries them, escapes included: counted on the raw
 * text, a run of control characters grows sixfold, and the newest item alone could outgrow a
 * snapshot, which then has no seq to page back from. Cut on a character boundary.
 */
function jsonHead(text: string, max: number): string {
  let used = 0;
  let end = 0;
  for (const c of text) {
    used += jsonCost(c);
    if (used > max) break;
    end += c.length;
  }
  return text.slice(0, end);
}

function jsonTail(text: string, max: number): string {
  const chars = Array.from(text);
  let used = 0;
  let start = chars.length;
  while (start > 0) {
    used += jsonCost(chars[start - 1] as string);
    if (used > max) break;
    start--;
  }
  return chars.slice(start).join("");
}

const cut = (text: string, max: number) => {
  const kept = jsonHead(text, max);
  return { text: kept, truncated: kept.length < text.length };
};

/**
 * An item as it leaves this machine. Kinds and fields are an allow-list: a kind not named here,
 * the wiki index included, is not sent, and neither is anything the switch does not copy (the
 * provider's native blocks, thinking keys, call ids, an error's message and detail).
 */
function drawsFilledIn(name: string, input: unknown): boolean {
  if (name === "ui_show") return !isFormInput(input);
  if (name !== "dashboard_show") return false;
  const stocks = (input as { stocks?: unknown } | null)?.stocks;
  return (
    Array.isArray(stocks) &&
    stocks.some((s) => typeof s === "object" && s !== null && "prices" in s)
  );
}

export function toWire(item: Item, lookup: WireLookup, convId: string): WireItem | undefined {
  const at = lookup.itemAt?.(convId, item.seq);
  const base = { seq: item.seq, turn: item.turnId, ...(at === undefined ? {} : { at }) };
  switch (item.kind) {
    case "user":
      return {
        ...base,
        kind: "user",
        ...cut(item.body.text, ITEM_TEXT_BYTES),
        ...(item.body.uiCall === undefined ? {} : { uiCall: item.body.uiCall }),
      };
    case "assistant": {
      const entry = lookup.entry(convId, item.seq);
      return {
        ...base,
        kind: "assistant",
        ...cut(item.body.text, ITEM_TEXT_BYTES),
        state: item.body.state,
        ...(entry === undefined ? {} : { entry }),
      };
    }
    case "tool_call":
      return {
        ...base,
        kind: "tool_call",
        callId: item.body.callId,
        name: item.body.name.slice(0, 64),
        // A screen, and a dashboard that read its prices from a tool result, draw only from
        // tool.input: their data is filled in there.
        ...(({ text, truncated }) => ({
          input: text,
          truncated: truncated || drawsFilledIn(item.body.name, item.body.input),
        }))(cut(JSON.stringify(item.body.input) ?? "null", TOOL_TEXT_BYTES)),
      };
    case "tool_result":
      return {
        ...base,
        kind: "tool_result",
        callId: item.body.callId,
        status: item.body.status,
        ...(item.body.exit === undefined ? {} : { exit: item.body.exit }),
        ...(({ text, truncated }) => ({ text, truncated: truncated || item.body.truncated }))(
          cut(item.body.text, TOOL_TEXT_BYTES),
        ),
        ...((ms) => (ms === undefined ? {} : { durationMs: ms }))(
          lookup.duration(item.body.callId),
        ),
        ...(item.body.refusal === undefined ? {} : { refusal: item.body.refusal }),
        ...((basis) => (basis === undefined ? {} : { autoBasis: basis }))(
          lookup.autoBasis(item.body.callId),
        ),
        ...((action) => (action === undefined ? {} : { autoAction: action }))(
          lookup.autoAction?.(item.body.callId),
        ),
        ...(lookup.approved?.(item.body.callId) === true ? { approved: true as const } : {}),
        ...(item.body.status === "interrupted" && lookup.unknownWrite?.(item.body.callId) === true
          ? { unknownWrite: true as const }
          : {}),
      };
    case "usage": {
      const u = lookup.usage(item.body.usageId);
      if (u === undefined) return undefined;
      const { effort, ...figures } = u;
      return {
        ...base,
        kind: "usage",
        ...figures,
        costSource: u.costSource.slice(0, 16),
        ...(effort === undefined || effort === "" ? {} : { effort: effort.slice(0, EFFORT_NAME) }),
      };
    }
    case "error":
      return {
        ...base,
        kind: "error",
        code: item.body.code.slice(0, 64),
        ...(item.body.data === undefined ? {} : { data: wireData(item.body.data) }),
      };
    case "compaction": {
      const b = item.body;
      const req = lookup.compaction(b.usageId);
      return {
        ...base,
        kind: "compaction",
        ...cut(b.summary, ITEM_TEXT_BYTES),
        ...(req === undefined ? {} : { costUsd: req.costUsd }),
        trigger: b.trigger,
        beforeTokens: b.tokensBefore,
        ...(b.keptTokens === undefined ? {} : { keptTokens: b.keptTokens }),
        count: b.replacedCount,
        firstKeptSeq: b.firstKeptSeq,
      };
    }
    default:
      return undefined;
  }
}

export const wireConv = (c: Conversation): WireConv => ({
  id: c.id,
  title: c.title.slice(0, 200),
  provider: c.provider,
  model: c.model.slice(0, 128),
  updatedAt: c.updatedAt,
  ...(c.fork === undefined ? {} : { forkOf: c.fork.of, forkEntry: c.fork.entry }),
  effort: c.effort,
});

/** ask_owner's card as every page gets it (M5-D15). */
export const wireQuestion = (q: QuestionRecord): WireQuestion => ({
  questionId: q.id,
  conv: q.convId,
  callId: q.toolCallId,
  title: q.body.title,
  questions: q.body.questions.map((x) => ({
    question: x.question,
    ...(x.multiple === true ? { multiple: true } : {}),
    options: x.options.map((o) => ({ ...o })),
  })),
  expiresAt: q.expiresAt,
});

export const wireApproval = (
  a: ApprovalRecord,
  lookup?: Pick<WireLookup, "allowConversation">,
): WireApproval => {
  const f = a.fields;
  const head = { approvalId: a.id, conv: a.convId, hash: a.hash };
  const tail = {
    expiresAt: a.expiresAt,
    callId: a.toolCallId,
    ...(lookup?.allowConversation?.(a.id) === true ? { allowConversation: true as const } : {}),
  };
  if (f.action === "mcp_call")
    return {
      ...head,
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
      ...tail,
    };
  return {
    ...head,
    action: f.action,
    script: f.script,
    version: f.version,
    summary: f.summary,
    ...(f.actionText === undefined ? {} : { actionText: f.actionText }),
    effects: f.effects,
    domains: [...f.domains],
    secret: f.secret,
    argv: [...f.argv],
    ...(f.dangerous === true ? { dangerous: true as const } : {}),
    ...tail,
  };
};

/** The running text's last RUNNING_TEXT_BYTES as JSON writes them. */
export function wireRunning(turn: string, text: string): WireRunning {
  const tail = jsonTail(text, RUNNING_TEXT_BYTES);
  return { turn, text: tail, truncated: tail.length < text.length };
}

export const wireBytes = (m: unknown) => utf8Bytes(JSON.stringify(m));
