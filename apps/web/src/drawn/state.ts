import type { ServerMessage } from "@tars/protocol";
import { receiving, takePart, type Receiving } from "../parts.ts";

/**
 * What a drawn call draws, asked with tool.input and sent in parts: a ui_show screen with its data
 * filled in, or the whole input of an older chart_show or dashboard_show call that came cut. missing: the local end has none to give (no such call, over
 * the tool's limit, or it is older than tool.input); the page says it cannot draw it.
 */
export type DrawnInput =
  | { readonly kind: "asked"; readonly re: string; readonly tries: number }
  | {
      readonly kind: "receiving";
      readonly re: string;
      readonly tries: number;
      readonly receiving: Receiving;
    }
  | { readonly kind: "ready"; readonly text: string }
  | { readonly kind: "missing" }
  /** Not all of it came: asked again until DRAWN_TRIES. */
  | { readonly kind: "failed"; readonly tries: number };

export const DRAWN_TRIES = 3;

export interface DrawnState {
  readonly byCall: Readonly<Record<string, DrawnInput>>;
  /** Request id to the call it asked about. */
  readonly pending: Readonly<Record<string, string>>;
}

export const drawnInitial: DrawnState = { byCall: {}, pending: {} };

export type DrawnEvent =
  | { readonly type: "asked"; readonly id: string; readonly callId: string }
  /** No answer will come: the connection dropped (no id), or the request waited too long. */
  | { readonly type: "forget"; readonly id?: string };

const tries = (d: DrawnInput | undefined) =>
  d === undefined || d.kind === "ready" || d.kind === "missing" ? 0 : d.tries;

const without = <T>(o: Readonly<Record<string, T>>, key: string) => {
  const { [key]: _, ...rest } = o;
  return rest;
};

function set(s: DrawnState, callId: string, d: DrawnInput, done?: string): DrawnState {
  return {
    byCall: { ...s.byCall, [callId]: d },
    pending: done === undefined ? s.pending : without(s.pending, done),
  };
}

export function drawnReduce(s: DrawnState, e: DrawnEvent): DrawnState {
  switch (e.type) {
    case "asked":
      return {
        byCall: {
          ...s.byCall,
          [e.callId]: { kind: "asked", re: e.id, tries: tries(s.byCall[e.callId]) + 1 },
        },
        pending: { ...s.pending, [e.id]: e.callId },
      };
    case "forget": {
      if (e.id === undefined) {
        // On the next connection each one still on its way is asked again, as if never asked.
        const byCall = Object.fromEntries(
          Object.entries(s.byCall).filter(([, d]) => d.kind !== "asked" && d.kind !== "receiving"),
        );
        return { byCall, pending: {} };
      }
      const callId = s.pending[e.id];
      if (callId === undefined) return s;
      return set(s, callId, { kind: "failed", tries: tries(s.byCall[callId]) }, e.id);
    }
  }
}

/** The page's share of a message, or undefined when it is not one of its own. */
export function drawnMessage(s: DrawnState, m: ServerMessage): DrawnState | undefined {
  const re = m.re;
  const callId = re === undefined ? undefined : s.pending[re];
  if (re === undefined || callId === undefined) return undefined;
  const d = s.byCall[callId];
  const mine = (d?.kind === "asked" || d?.kind === "receiving") && d.re === re;
  if (!mine) return { ...s, pending: without(s.pending, re) };
  switch (m.kind) {
    case "tool.input.result":
      if (d.kind !== "asked" || m.p.input.kind === "missing")
        return set(s, callId, { kind: "missing" }, re);
      return set(s, callId, {
        kind: "receiving",
        re,
        tries: d.tries,
        receiving: receiving(m.p.input.parts),
      });
    case "text.part": {
      const taken =
        d.kind === "receiving" ? takePart(d.receiving, m.p) : ({ kind: "broken" } as const);
      if (taken.kind === "more" && d.kind === "receiving")
        return set(s, callId, { ...d, receiving: taken.receiving });
      return set(
        s,
        callId,
        taken.kind === "done"
          ? { kind: "ready", text: taken.text }
          : { kind: "failed", tries: d.tries },
        re,
      );
    }
    case "nack":
      return set(
        s,
        callId,
        m.p.reason === "bad_message" || m.p.reason === "not_found"
          ? { kind: "missing" }
          : { kind: "failed", tries: d.tries },
        re,
      );
    default:
      return undefined;
  }
}

/** What a drawn call's card draws from: its whole input, one still coming, or none to be had. */
export type DrawnText =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "loading" }
  | { readonly kind: "missing" };

export function drawnText(
  call: { readonly callId: string; readonly input: string; readonly truncated: boolean },
  s: DrawnState,
): DrawnText {
  if (!call.truncated) return { kind: "text", text: call.input };
  const d = s.byCall[call.callId];
  if (d?.kind === "ready") return { kind: "text", text: d.text };
  if (d?.kind === "missing" || (d?.kind === "failed" && d.tries >= DRAWN_TRIES))
    return { kind: "missing" };
  return { kind: "loading" };
}
