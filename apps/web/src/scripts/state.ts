import type {
  NackReason,
  ScriptDecideOutcome,
  ScriptPendingResult,
  ScriptReview,
  ServerMessage,
} from "@tars/protocol";

export type ScriptsAsked = "pending" | "review" | "decide";

export type ScriptsResult =
  | { readonly name: string; readonly outcome: ScriptDecideOutcome }
  | { readonly name: string; readonly nack: NackReason };

/**
 * 入庫核可 on this page. Offered only when status has scriptsAwaiting: an older local end has no
 * script.*. A review is the local end's text, shown as text; approving sends its digest back.
 */
export interface ScriptsState {
  readonly open: boolean;
  readonly list: ScriptPendingResult | undefined;
  readonly selected: string | undefined;
  readonly review: ScriptReview | undefined;
  readonly result: ScriptsResult | undefined;
  /** Counts results, so the page asks for the list again after each. */
  readonly decided: number;
  readonly pending: Readonly<Record<string, ScriptsAsked>>;
}

export const scriptsInitial: ScriptsState = {
  open: false,
  list: undefined,
  selected: undefined,
  review: undefined,
  result: undefined,
  decided: 0,
  pending: {},
};

export type ScriptsEvent =
  | { readonly type: "asked"; readonly id: string; readonly what: ScriptsAsked }
  /** No answer will come: the connection dropped, or a request waited too long. */
  | { readonly type: "forget"; readonly id?: string }
  | { readonly type: "open"; readonly open: boolean }
  /** One submission's review, or back to the list: what was shown before is let go. */
  | { readonly type: "select"; readonly name: string | undefined };

const without = <T>(o: Readonly<Record<string, T>>, key: string) => {
  const { [key]: _, ...rest } = o;
  return rest;
};

export function scriptsReduce(s: ScriptsState, e: ScriptsEvent): ScriptsState {
  switch (e.type) {
    case "asked":
      return {
        ...s,
        pending: { ...s.pending, [e.id]: e.what },
        ...(e.what === "decide" ? { result: undefined } : {}),
      };
    case "forget":
      return { ...s, pending: e.id === undefined ? {} : without(s.pending, e.id) };
    case "open":
      return e.open
        ? { ...s, open: true }
        : { ...s, open: false, selected: undefined, review: undefined, result: undefined };
    case "select":
      return { ...s, selected: e.name, review: undefined, result: undefined };
  }
}

/** The page's share of a message, or undefined when it is not one of its own. */
export function scriptsMessage(s: ScriptsState, m: ServerMessage): ScriptsState | undefined {
  const asked = m.re === undefined ? undefined : s.pending[m.re];
  if (asked === undefined) return undefined;
  const base = { ...s, pending: without(s.pending, m.re as string) };
  switch (m.kind) {
    case "script.pending.result":
      return { ...base, list: m.p };
    case "script.review.result":
      // A review for a submission no longer open is late.
      return m.p.name === s.selected ? { ...base, review: m.p.review } : base;
    case "script.decide.result": {
      const o = m.p.outcome;
      // Decided either way: back to the list. Otherwise the review is read again.
      const done =
        o.kind === "approved" ||
        o.kind === "already-approved" ||
        (o.kind === "declined" && o.reason === "declined");
      return {
        ...base,
        result: { name: m.p.name, outcome: o },
        decided: s.decided + 1,
        // Whatever the decision, what was shown is used up; the owner reads it again to decide.
        review: undefined,
        ...(done ? { selected: undefined } : {}),
      };
    }
    case "nack":
      return asked === "decide" && m.p.reason !== "auth_expired"
        ? { ...base, result: { name: s.selected ?? "", nack: m.p.reason } }
        : base;
    default:
      return undefined;
  }
}
