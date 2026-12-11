// The neutral format the loop speaks. S3 moves these to packages/protocol.

import type { Provider } from "../../core/secrets.ts";
import type { McpReason } from "../mcp/policy.ts";
import type { Price } from "./catalog.ts";

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export const TOOL_NAMES = [
  "skill_load",
  "file_read",
  "tars",
  "ui_show",
  "ask_owner",
  "mcp_list",
  "mcp_describe",
  "mcp_call",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];
export const isToolName = (name: string): name is ToolName =>
  (TOOL_NAMES as readonly string[]).includes(name);

export interface SystemBlock {
  readonly text: string;
  readonly cache: boolean;
}

export interface ToolSpec {
  readonly name: ToolName;
  readonly description: string;
  readonly inputSchema: object;
}

export type CacheTtl = "5m" | "1h";

export interface ModelRequest {
  readonly model: string;
  readonly maxOutputTokens: number;
  readonly system: readonly SystemBlock[];
  readonly tools: readonly ToolSpec[];
  /** The items sent as history, in order. */
  readonly history: readonly Item[];
  readonly cacheTtl: CacheTtl;
  /** false: no cache breakpoint on the last message (a summary request is sent once). */
  readonly cacheHistory: boolean;
  /** Absent: no reasoning parameters at all. "off": thinking turned off (a summary request). */
  readonly effort?: Effort | "off";
  /** A tool result longer than this is cut before it is sent. */
  readonly toolResultBytes: number;
  /** thinkingKey of this request; assistant items made under another key lose their thinking. */
  readonly thinkingKey: string;
  readonly capabilities: {
    readonly thinkingTypes: readonly string[];
    /** The model's effort levels in the catalog; empty when it has none. */
    readonly effortLevels: readonly Effort[];
  };
}

export interface Usage {
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly thinkingTokens: number;
}

export type InputUsage = Pick<
  Usage,
  "uncachedInputTokens" | "cacheReadTokens" | "cacheWriteTokens"
>;

export const ZERO_USAGE: Usage = {
  uncachedInputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  thinkingTokens: 0,
};

export const totalInputTokens = (u: InputUsage) =>
  u.uncachedInputTokens + u.cacheReadTokens + u.cacheWriteTokens;

export type StopReason = "end" | "tool_use" | "max_tokens" | "other";

/** The stream's shape behind arguments that were not JSON (M4-G): counts, no content. */
export interface InvalidArguments {
  /** The chunks' index, 0 when none was sent. */
  readonly index: number;
  /** The distinct ids the chunks on that index carried. */
  readonly ids: number;
  /** The calls that index was split into. */
  readonly calls: number;
  /** A second call came on it while the earlier one's arguments were not yet JSON. */
  readonly interleaved: boolean;
  readonly bytes: number;
}

export type ProviderEvent =
  /** usage absent: the endpoint does not report input tokens when the stream starts. */
  | { readonly type: "start"; readonly usage?: InputUsage }
  | { readonly type: "thinking" }
  | { readonly type: "text"; readonly delta: string }
  | {
      readonly type: "tool_call";
      readonly providerCallId: string;
      readonly name: string;
      readonly input: unknown;
      /** Arguments that were not JSON: how the call came in, for the log. Never its content. */
      readonly invalid?: InvalidArguments;
    }
  | {
      readonly type: "end";
      readonly stop: StopReason;
      /** Absent: the response ended without reporting usage; the cost is estimated. */
      readonly usage?: Usage;
      readonly costUsd?: number;
      /**
       * UTF-8 bytes of the tool call names and arguments as received, for the estimate when there
       * is no usage; the parsed input may be cut or re-encoded. Absent: none, or an adapter (as
       * Anthropic's) that always reports usage.
       */
      readonly callBytes?: number;
      /** The blocks to replay as the assistant message; empty when there is nothing to replay. */
      readonly native: readonly unknown[];
    };

export interface ListedModel {
  readonly id: string;
  readonly label: string;
  readonly lifecycle?: "active" | "deprecated" | "retired";
  readonly retiresAt?: string;
  readonly contextWindow?: number;
  readonly maxOutput?: number;
  readonly effortLevels?: readonly Effort[];
  readonly thinkingTypes?: readonly string[];
  /** US dollars per million tokens, from upstream. */
  readonly price?: Partial<Price>;
  readonly priceSource?: "openrouter";
  /** Capability fields guessed from other upstream fields; a value already listed is kept. */
  readonly inferred?: readonly "effortLevels"[];
}

// --- Stored items. items rows are written once and never changed.

export type AssistantState = "complete" | "truncated" | "aborted" | "incomplete";

export const TOOL_CALL_STATES = [
  "received",
  "pending_approval",
  "approved",
  "running",
  "done",
  "failed",
  "denied",
  "expired",
  "cancelled",
  "skipped",
  "refused",
  "interrupted",
] as const;
export type ToolCallState = (typeof TOOL_CALL_STATES)[number];
export type ToolCallEndState = Exclude<
  ToolCallState,
  "received" | "pending_approval" | "approved" | "running"
>;

export interface UserBody {
  readonly text: string;
  /** Set: the ui_show call (its callId) whose form the owner sent as this message. */
  readonly uiCall?: string;
}
export interface AssistantBody {
  readonly text: string;
  readonly state: AssistantState;
  /** The provider's content blocks, replayed as is; null when the response never reached its end. */
  readonly native: readonly unknown[] | null;
  /** The request's thinkingKey; absent on items written before it existed. */
  readonly thinkingKey?: string;
}
export interface ToolCallBody {
  readonly callId: string;
  readonly providerCallId: string;
  readonly name: string;
  readonly input: unknown;
}
/** Why a call was refused without running: not offered here, changed after approval, budget. */
export type Refusal = "not_offered" | "changed" | "budget";

export interface ToolResultBody {
  readonly callId: string;
  readonly status: ToolCallEndState;
  readonly text: string;
  readonly truncated: boolean;
  readonly exit?: number;
  /** With status refused; rows written before it have none. */
  readonly refusal?: Refusal;
}
export interface UsageBody {
  readonly usageId: number;
}
/** This machine's own figures about a failure: amounts, limits, a provider, never upstream text. */
export type ReasonData = Readonly<Record<string, string | number>>;

export interface ErrorBody {
  readonly code: string;
  readonly message: string;
  readonly detail?: string;
  readonly data?: ReasonData;
}
export interface CompactionBody {
  /** seq of the first item kept verbatim; always a user item, the start of a turn. */
  readonly firstKeptSeq: number;
  readonly summary: string;
  readonly tokensBefore: number;
  readonly replacedCount: number;
  readonly trigger: "manual" | "auto";
  readonly usageId: number;
  /** About how many tokens the turns kept verbatim hold; rows written before it have none. */
  readonly keptTokens?: number;
}

/** The wiki's page list as one context generation read it; replayed byte for byte after. */
export interface WikiIndexBody {
  /** The whole text sent to the model, its tags included. Never empty. */
  readonly text: string;
  /** sha256 of the index.md it was read from. */
  readonly indexSha256: string;
  /** Pages index.md listed, and pages this text lists. */
  readonly pages: number;
  readonly listed: number;
}

interface ItemOf<K extends string, B> {
  readonly seq: number;
  readonly turnId: string;
  /** The turn's model request it belongs to; the user message is 0. */
  readonly step: number;
  readonly kind: K;
  readonly body: B;
}

export type UserItem = ItemOf<"user", UserBody>;
export type AssistantItem = ItemOf<"assistant", AssistantBody>;
export type ToolCallItem = ItemOf<"tool_call", ToolCallBody>;
export type ToolResultItem = ItemOf<"tool_result", ToolResultBody>;
export type UsageItem = ItemOf<"usage", UsageBody>;
export type ErrorItem = ItemOf<"error", ErrorBody>;
export type CompactionItem = ItemOf<"compaction", CompactionBody>;
export type WikiIndexItem = ItemOf<"wiki_index", WikiIndexBody>;

export type Item =
  | UserItem
  | AssistantItem
  | ToolCallItem
  | ToolResultItem
  | UsageItem
  | ErrorItem
  | CompactionItem
  | WikiIndexItem;
export type ItemKind = Item["kind"];

/** An item before the store gives it a seq. */
export type NewItem = Item extends infer I
  ? I extends Item
    ? Omit<I, "seq" | "turnId">
    : never
  : never;

// --- Turns, notices, approvals.

export type TurnKind = "chat" | "compaction";

export type BudgetReason = "budget_stopped" | "daily_cap" | "turn_cap";
export type ModelReason = "unknown_model" | "price_incomplete" | "prices_stale";
export type CompactReason = "compact_too_large" | "compact_truncated" | "compact_bad_summary";

/** Why a message was refused before its turn existed. */
export type RejectReason =
  | "aborted"
  | "config_invalid"
  | "catalog_invalid"
  | "boot_failed"
  | "provider_disabled"
  | "no_key"
  | "keyring_unavailable"
  | ModelReason
  | BudgetReason
  | "budget_unreadable"
  /** The conversation has a turn running, or Pi work start() could not end yet (contract 8). */
  | "busy"
  /** No finished reply to fork from at that entry (contract 10). */
  | "fork_point_invalid"
  /** fullAccess with an existing conversation: only a new one takes it (M5-D2). */
  | "bad_request";

/** Why a turn ended as failed. */
export type FailReason =
  | BudgetReason
  | "budget_unreadable"
  | "request_limit"
  | "provider_spend_limit"
  | "auth"
  | "bad_request"
  | "rate_limited"
  | "provider_error"
  | "stream_interrupted"
  /** The provider said the context overflowed its window, and Pi's compaction could not make it fit. */
  | "context_overflow"
  | CompactReason;

export type ReasonCode = RejectReason | FailReason;
export type TurnState = "running" | "completed" | "failed" | "aborted" | "interrupted";

export const NOTICE_CODES = [
  "compact_start",
  "compact_skipped",
  "compact_failed",
  "blocked",
  "budget_warn",
  "prices_warn",
  "context_warn",
  "retrying",
  "output_capped",
  "effort_unsupported",
  "effort_clamped",
  "effort_truncated",
  "approval_no_tty",
  "usage_missing",
] as const;
export type NoticeCode = (typeof NOTICE_CODES)[number];

export interface ScriptApprovalFields {
  readonly action: "run_script";
  readonly script: string;
  readonly version: string;
  readonly summary: string;
  /**
   * This call in the words of the script's [tool.tars.cards] line, with the values from argv.
   * Absent when the subcommand has no line, and on approvals written before the field.
   */
  readonly actionText?: string;
  readonly effects: string;
  readonly domains: readonly string[];
  readonly secret: string | null;
  readonly argv: readonly string[];
  /**
   * The subcommand (argv's first word after --) is one the script's metadata lists as dangerous,
   * or there is none to compare: a card in every mode, never allowed for the conversation.
   */
  readonly dangerous?: true;
  readonly expiresAt: number;
  readonly approvalId: string;
}

export interface McpApprovalFields {
  readonly action: "mcp_call";
  readonly serverId: string;
  /** The server's generation when the gate read the definitions; a different one refuses the run. */
  readonly generation: number;
  readonly server: string;
  readonly serverUrl: string;
  readonly tool: string;
  readonly title?: string;
  /**
   * The tool's description, cut at 1000 characters with "…": only a reference. What runs is
   * server, tool and arguments.
   */
  readonly description: string;
  /** canonicalJson(arguments ?? {}), never cut. */
  readonly arguments: string;
  readonly reasons: readonly McpReason[];
  readonly toolsSha256: string;
  readonly pinnedSha256: string;
  readonly expiresAt: number;
  readonly approvalId: string;
}

/** Rows wiped by migration 10 hold '{}': a reader tells the kinds apart by action. */
export type ApprovalFields = ScriptApprovalFields | McpApprovalFields;
export type McpFields = Omit<McpApprovalFields, "approvalId" | "expiresAt">;

export type ApprovalState = "pending" | "approved" | "denied" | "expired" | "cancelled";

export interface ApprovalRecord {
  readonly id: string;
  readonly toolCallId: string;
  readonly convId: string;
  readonly hash: string;
  readonly fields: ApprovalFields;
  readonly state: ApprovalState;
  readonly createdAt: number;
  readonly expiresAt: number;
}

/** auto_basis of a run on the owner's list, not an approval id: the page tells them apart. */
export const ALLOWLIST = "allowlist:";

export interface ChatConfig {
  readonly effort: Effort;
  /** The provider tars chat uses without --model. */
  readonly provider: Provider;
  /** Archived this many days ago, tars chat --delete-archived deletes it; absent, it is off. */
  readonly delete_archived_after_days?: number;
  /**
   * The page's Auto runs these without a card: script name to the subcommands (the first word
   * after --) the owner checked are read-only. Only config.toml sets it; empty is none.
   */
  readonly auto_subcommands: Readonly<Record<string, readonly string[]>>;
}
