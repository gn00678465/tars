import type { ClientKind, VoiceFailure } from "@tars/protocol";
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { Provider } from "../../core/secrets.ts";
import type { ProviderErrorKind } from "./provider.ts";
import type {
  ApprovalState,
  NoticeCode,
  ReasonCode,
  ToolCallState,
  ToolName,
  TurnKind,
  TurnState,
} from "./types.ts";

export type LogEvent =
  | "turn_start"
  | "turn_end"
  | "request"
  | "request_end"
  | "retry"
  | "tool"
  | "approval"
  /** ask_owner's card (M5-D15). */
  | "question"
  /** tars serve: the page's approval mode switched (M5 story 3). */
  | "approval_mode"
  | "reconcile"
  | "warning"
  /** A model's tool call whose arguments were not JSON: how the stream sent it (M4-G). */
  | "invalid_arguments"
  /** tars serve: the link connection, a browser connection, a notification. */
  | "link"
  | "conn"
  | "notify"
  /** The Pi engine (M2): a request, projection, compaction or start step that went its own way. */
  | "request_unattributed"
  | "request_failed"
  | "guard_failed"
  | "session_unreadable"
  | "projection_unattributed"
  | "projection_failed"
  | "input_not_placed"
  | "submission_missing"
  | "compaction_unattributed"
  | "compaction_task_mismatch"
  | "approval_notify_failed"
  | "approval_signal"
  | "approval_signal_failed"
  | "pi_report"
  | "pi_abort_slow"
  | "pi_abort_slow_orphan"
  | "quarantine_poll_failed"
  /** tars serve: a transcription for the page's microphone. */
  | "voice"
  /** tars serve: a review the page was shown for 入庫核可, and the owner's decision on it. */
  | "script_gate3";

/**
 * No field takes free text: message bodies, tool input and output, argv, keys and a provider's
 * error detail can never reach the log through this type.
 */
export interface LogFields {
  readonly turn?: string;
  readonly conv?: string;
  /** A script name that passed SLUG. */
  readonly script?: string;
  readonly state?:
    | TurnState
    | ToolCallState
    | ApprovalState
    | "reserved"
    | "final"
    | "estimated"
    | "voided"
    | "answered"
    | LinkState
    | "open"
    | "rejected"
    | "closed"
    | "ok"
    | "skipped"
    | "declined"
    | "changed"
    | "refused";
  readonly reason?: ReasonCode;
  readonly turnKind?: TurnKind;
  readonly errorKind?: ProviderErrorKind;
  readonly tool?: ToolName;
  readonly notice?: NoticeCode;
  readonly status?: number;
  readonly step?: number;
  readonly attempt?: number;
  readonly ms?: number;
  readonly bytes?: number;
  readonly costUsd?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly count?: number;
  readonly exit?: number;
  /** A WebSocket close code. */
  readonly code?: number;
  readonly reconnects?: number;
  /** The last 8 characters of a browser connection's id. */
  readonly connId?: string;
  /** An approval Auto settled, and the id of the owner's approval it relied on. */
  readonly auto?: true;
  readonly basis?: string;
  readonly mode?: "manual" | "auto";
  readonly notifyKind?: "approval" | "question" | "connect" | "replaced";
  /** Where a tars serve handler failed: the link frame, and the browser message's kind. */
  readonly frame?: "open" | "close" | "msg";
  readonly kind?: ClientKind;
  /** An Error's name, word characters only: never its message, which may hold anything. */
  readonly errorName?: string;
  readonly provider?: Provider;
  /** invalid_arguments: the stream's shape; see InvalidArguments. */
  readonly index?: number;
  readonly ids?: number;
  readonly calls?: number;
  readonly interleaved?: boolean;
  /** The Pi engine: an approval's id, a Pi entry or conversation id, an entry's kind. */
  readonly approval?: string;
  readonly entry?: number;
  readonly piConv?: number;
  readonly entryKind?: string;
  readonly channel?: "show" | "push";
  readonly signalResult?: "delivered" | "duplicate" | "invalid" | "closed" | "not_found";
  /** A Pi report's kind: one of Pi's own words. */
  readonly piKind?: string;
  /** voice: why it gave no text, or that the provider reported no cost. */
  readonly voice?: VoiceFailure | "no_cost";
}

export type LinkState = "connecting" | "connected" | "keyring" | "replaced";

export interface Log {
  log(event: LogEvent, fields: LogFields): void;
}

const ROTATE_BYTES = 5 * 1024 * 1024;

export function createLog(path: string, now: () => Date = () => new Date()): Log {
  mkdirSync(dirname(path), { recursive: true });
  return {
    log(event, fields) {
      const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
      if (size > ROTATE_BYTES) renameSync(path, `${path}.1`);
      appendFileSync(path, `${JSON.stringify({ at: now().getTime(), event, ...fields })}\n`);
    },
  };
}
