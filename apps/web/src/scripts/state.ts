import type {
  NackReason,
  ScriptDecideOutcome,
  ScriptNotApproved,
  ScriptPendingResult,
  ScriptReview,
  ScriptState,
  ServerMessage,
} from "@tars/protocol";
import { receiving, takePart, type Receiving } from "../parts.ts";

export type ScriptsAsked = "pending" | "review" | "decide" | "state";

export type ScriptsResult =
  | {
      readonly name: string;
      readonly outcome: Exclude<ScriptDecideOutcome, { kind: "repeated" }>;
    }
  | { readonly name: string; readonly nack: NackReason }
  /** What the local end kept of a decision whose answer was lost. */
  | { readonly name: string; readonly found: Exclude<ScriptState, { kind: "approving" }> };

/**
 * A decision sent whose answer has not come: the page shows no form to decide until it learns
 * the outcome, so the same approval is not sent twice. When the answer is lost (it waited too
 * long, or the connection dropped) the page asks what became of that decision, by its action.
 */
export interface ScriptsUnsettled {
  readonly name: string;
  readonly action: string;
  /** Ask again after a while: an approval of it still runs, or the question was refused. */
  readonly later: "approving" | "refused" | undefined;
}

/**
 * The selected submission's review as the page has it. A ready one comes in parts: only once all
 * of them came, in order, is it ready, and only a ready one offers the form and its digest.
 */
export type ScriptsReview =
  | { readonly kind: "asked"; readonly re: string }
  | {
      readonly kind: "receiving";
      readonly re: string;
      readonly version: string;
      readonly digest: string;
      readonly receiving: Receiving;
    }
  | {
      readonly kind: "ready";
      readonly version: string;
      readonly digest: string;
      readonly text: string;
    }
  | Exclude<ScriptReview, { kind: "ready" }>;

/**
 * Why the review is being read again, said on the page. broken: a part came out of order or
 * again; timeout: not all of it came in time; dropped: the connection dropped. times counts the
 * broken and timed out reads in a row: past SCRIPTS_REREADS the page stops reading it again.
 */
export interface ScriptsReread {
  readonly why: "broken" | "timeout" | "dropped";
  readonly times: number;
}

/** Reads in a row that did not bring the whole review before the page stops trying. */
export const SCRIPTS_REREADS = 3;

/**
 * 入庫核可 on this page. Offered only when status has scriptsAwaiting: an older local end has no
 * script.*. A review is the local end's text, shown as text; approving sends its digest back.
 */
export interface ScriptsState {
  readonly open: boolean;
  readonly list: ScriptPendingResult | undefined;
  readonly selected: string | undefined;
  readonly review: ScriptsReview | undefined;
  readonly reread: ScriptsReread | undefined;
  readonly result: ScriptsResult | undefined;
  readonly unsettled: ScriptsUnsettled | undefined;
  /** Counts results, so the page asks for the list again after each. */
  readonly decided: number;
  readonly pending: Readonly<Record<string, ScriptsAsked>>;
}

export const scriptsInitial: ScriptsState = {
  open: false,
  list: undefined,
  selected: undefined,
  review: undefined,
  reread: undefined,
  result: undefined,
  unsettled: undefined,
  decided: 0,
  pending: {},
};

export type ScriptsEvent =
  | { readonly type: "asked"; readonly id: string; readonly what: Exclude<ScriptsAsked, "decide"> }
  | {
      readonly type: "asked";
      readonly id: string;
      readonly what: "decide";
      readonly action: string;
    }
  /** No answer will come: the connection dropped, or a request waited too long. */
  | { readonly type: "forget"; readonly id?: string }
  | { readonly type: "open"; readonly open: boolean }
  /** One submission's review, or back to the list: what was shown before is let go. */
  | { readonly type: "select"; readonly name: string | undefined };

const without = <T>(o: Readonly<Record<string, T>>, key: string) => {
  const { [key]: _, ...rest } = o;
  return rest;
};

/** The review request `re` is still on its way. */
const reading = (s: ScriptsState, re: string) =>
  (s.review?.kind === "asked" || s.review?.kind === "receiving") && s.review.re === re;

const again = (s: ScriptsState, why: ScriptsReread["why"]): ScriptsState => ({
  ...s,
  review: undefined,
  reread: { why, times: (s.reread?.times ?? 0) + (why === "dropped" ? 0 : 1) },
});

export function scriptsReduce(s: ScriptsState, e: ScriptsEvent): ScriptsState {
  switch (e.type) {
    case "asked": {
      const pending = { ...s.pending, [e.id]: e.what };
      if (e.what === "review") return { ...s, pending, review: { kind: "asked", re: e.id } };
      if (e.what !== "decide") return { ...s, pending };
      const { selected, review } = s;
      return {
        ...s,
        pending,
        result: undefined,
        unsettled:
          selected === undefined || review?.kind !== "ready"
            ? undefined
            : { name: selected, action: e.action, later: undefined },
      };
    }
    case "forget": {
      // The local end forgot this connection's review when it closed: read it again.
      if (e.id === undefined)
        return s.selected === undefined || s.review === undefined
          ? { ...s, pending: {}, review: undefined }
          : { ...again(s, "dropped"), pending: {} };
      const rest = { ...s, pending: without(s.pending, e.id) };
      return reading(s, e.id) ? again(rest, "timeout") : rest;
    }
    case "open":
      return e.open
        ? { ...s, open: true }
        : {
            ...s,
            open: false,
            selected: undefined,
            review: undefined,
            reread: undefined,
            result: undefined,
          };
    case "select":
      return { ...s, selected: e.name, review: undefined, reread: undefined, result: undefined };
  }
}

/** Decided either way: back to the list. Otherwise the review is read again. */
const settles = (o: ScriptDecideOutcome | ScriptNotApproved) =>
  o.kind === "approved" ||
  o.kind === "already-approved" ||
  (o.kind === "declined" && o.reason === "declined");

/** The page's share of a message, or undefined when it is not one of its own. */
export function scriptsMessage(s: ScriptsState, m: ServerMessage): ScriptsState | undefined {
  const asked = m.re === undefined ? undefined : s.pending[m.re];
  if (asked === undefined) return undefined;
  const base = { ...s, pending: without(s.pending, m.re as string) };
  switch (m.kind) {
    case "script.pending.result":
      return { ...base, list: m.p };
    case "script.review.result": {
      // A review for a submission no longer open, or asked before the last ask, is late.
      if (m.p.name !== s.selected || !reading(s, m.re as string)) return base;
      const r = m.p.review;
      if (r.kind !== "ready") return { ...base, review: r, reread: undefined };
      return {
        ...s,
        review: {
          kind: "receiving",
          re: m.re as string,
          version: r.version,
          digest: r.digest,
          receiving: receiving(r.parts),
        },
      };
    }
    case "text.part": {
      const r = s.review;
      if (r?.kind !== "receiving" || r.re !== m.re) return base;
      const taken = takePart(r.receiving, m.p);
      switch (taken.kind) {
        case "more":
          return { ...s, review: { ...r, receiving: taken.receiving } };
        case "done":
          return {
            ...base,
            review: { kind: "ready", version: r.version, digest: r.digest, text: taken.text },
            reread: undefined,
          };
        case "broken":
          return again(base, "broken");
      }
    }
    case "script.decide.result": {
      const o = m.p.outcome;
      // The local end had this action already: what became of it is asked like a lost answer.
      if (o.kind === "repeated") return base;
      return {
        ...base,
        result: { name: m.p.name, outcome: o },
        unsettled: undefined,
        decided: s.decided + 1,
        // Whatever the decision, what was shown is used up; the owner reads it again to decide.
        review: undefined,
        ...(settles(o) ? { selected: undefined } : {}),
      };
    }
    case "script.state.result": {
      const u = s.unsettled;
      if (u === undefined || m.p.name !== u.name) return base;
      const st = m.p.state;
      if (st.kind === "approving") return { ...base, unsettled: { ...u, later: "approving" } };
      const done = st.kind === "approved" || (st.kind === "not-approved" && settles(st.outcome));
      return {
        ...base,
        result: { name: u.name, found: st },
        unsettled: undefined,
        decided: s.decided + 1,
        review: undefined,
        ...(done && s.selected === u.name ? { selected: undefined } : {}),
      };
    }
    case "nack":
      if (asked === "state" && s.unsettled !== undefined)
        return { ...base, unsettled: { ...s.unsettled, later: "refused" } };
      // A decision the local end refused did not start: nothing is unsettled.
      return asked === "decide"
        ? {
            ...base,
            unsettled: undefined,
            ...(m.p.reason === "auth_expired"
              ? {}
              : { result: { name: s.selected ?? "", nack: m.p.reason } }),
          }
        : base;
    default:
      return undefined;
  }
}
