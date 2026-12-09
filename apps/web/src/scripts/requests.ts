import type { ClientKind, ClientMessage } from "@tars/protocol";
import { useEffect } from "react";
import { useForgetAfter } from "../forget-after.ts";
import type { ScriptsAsked, ScriptsEvent, ScriptsState } from "./state.ts";

/** An approval builds the script's environment on the local end: it may take minutes. */
export const SCRIPTS_ANSWER_MS = 5 * 60_000;
/** How long the page waits before asking again about an approval the local end is still running. */
export const SCRIPTS_RECHECK_MS = 10_000;

interface Sender {
  send(kind: ClientKind, p?: unknown): string | undefined;
}

type Decide = Extract<ClientMessage, { kind: "script.decide" }>["p"];
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** Sends the owner's decision, named by a new action the page asks about if the answer is lost. */
export type ScriptsDecide = (p: DistributiveOmit<Decide, "action">) => void;

/**
 * What the page for 入庫核可 asks the local end, and when. `live`: the local end said hello on
 * this connection and is online. Nothing here goes through a model.
 */
export function useScriptsRequests(
  socket: Sender,
  scripts: ScriptsState,
  dispatch: (e: ScriptsEvent) => void,
  live: boolean,
): ScriptsDecide {
  const ask = (what: Exclude<ScriptsAsked, "decide">, kind: ClientKind, p: unknown = {}) => {
    const id = socket.send(kind, p);
    if (id !== undefined) dispatch({ type: "asked", id, what });
  };

  useEffect(() => {
    if (!live) dispatch({ type: "forget" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, socket]);

  // Opening the page, and each decision, reads the list again.
  const { open, decided, selected, review, unsettled } = scripts;
  useEffect(() => {
    if (live && open) ask("pending", "script.pending");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, open, decided, socket]);

  // A submission picked reads its review; again after a decision used the last one up. Not while
  // a decision is unsettled: the page offers no form until it knows the outcome.
  const missing = review === undefined && unsettled === undefined;
  useEffect(() => {
    if (live && open && selected !== undefined && missing)
      ask("review", "script.review", { name: selected });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, open, selected, missing, decided, socket]);

  // A decision whose answer was lost: ask what became of it instead.
  const asking = Object.values(scripts.pending).some((w) => w === "decide" || w === "state");
  useEffect(() => {
    if (!live || unsettled === undefined || asking) return;
    const check = () =>
      ask("state", "script.state", { name: unsettled.name, action: unsettled.action });
    if (unsettled.later === undefined) return check();
    const t = setTimeout(check, SCRIPTS_RECHECK_MS);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, unsettled, asking, socket]);

  useForgetAfter(scripts.pending, SCRIPTS_ANSWER_MS, (id) => dispatch({ type: "forget", id }));
  return (p) => {
    const action = crypto.randomUUID();
    const id = socket.send("script.decide", { ...p, action });
    if (id !== undefined) dispatch({ type: "asked", id, what: "decide", action });
  };
}
