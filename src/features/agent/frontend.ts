import type {
  ApprovalRecord,
  ApprovalState,
  Effort,
  Item,
  NoticeCode,
  ReasonData,
  TurnState,
  Usage,
  UserItem,
} from "./types.ts";

export type FrontendEvent =
  | { readonly type: "delta"; readonly text: string }
  | { readonly type: "thinking" }
  | { readonly type: "item"; readonly item: Item }
  /**
   * The turn's row and its user items are written. `items` is the projected message, never the
   * wiki index. The loop sends no item event for the message, since a terminal owner typed it,
   * but another device has not seen it.
   */
  | {
      readonly type: "turn_start";
      readonly convId: string;
      readonly turnId: string;
      readonly items: readonly UserItem[];
    }
  /** After the transaction that settled the approval and its tool call. */
  | {
      readonly type: "approval_resolved";
      readonly approvalId: string;
      readonly state: Exclude<ApprovalState, "pending">;
      readonly via: Frontend["via"] | "timeout" | "abort" | "restart";
      /** When it was settled, by this machine's clock. */
      readonly at: number;
    }
  | {
      readonly type: "notice";
      readonly code: NoticeCode;
      readonly data?: Readonly<Record<string, string | number>>;
    }
  | {
      readonly type: "turn_end";
      readonly state: TurnState;
      readonly reason?: string;
      readonly detail?: string;
      /** The figures behind reason, as the error item holds them. */
      readonly data?: ReasonData;
      readonly costUsd: number;
      /** The sum over the turn's finalized requests. */
      readonly usage: Usage;
      readonly requests: number;
      readonly effort?: Effort;
    };

/**
 * What the engine talks to: the terminal, or the remote page. The card is only shown; every
 * answer comes back through engine.decide (contract 7).
 */
export interface Frontend {
  /** Where this frontend's answers come from; decide records it as decided_via. */
  readonly via: "tty" | "remote";
  emit(event: FrontendEvent): void;
  /** Shows the card; rejects when it could not be shown. */
  showApproval(record: ApprovalRecord): Promise<void>;
  /** The page's push notification of the card; absent where there is none. */
  push?(record: ApprovalRecord): Promise<void>;
}
