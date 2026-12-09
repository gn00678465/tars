import type { ClientKind } from "@tars/protocol";
import { useEffect } from "react";
import { useForgetAfter } from "../forget-after.ts";
import type { ScriptsAsked, ScriptsEvent, ScriptsState } from "./state.ts";

/** An approval builds the script's environment on the local end: it may take minutes. */
export const SCRIPTS_ANSWER_MS = 5 * 60_000;

interface Sender {
  send(kind: ClientKind, p?: unknown): string | undefined;
}

export type ScriptsAsk = (what: ScriptsAsked, kind: ClientKind, p?: unknown) => void;

/**
 * What the page for 入庫核可 asks the local end, and when. `live`: the local end said hello on
 * this connection and is online. Nothing here goes through a model.
 */
export function useScriptsRequests(
  socket: Sender,
  scripts: ScriptsState,
  dispatch: (e: ScriptsEvent) => void,
  live: boolean,
): ScriptsAsk {
  const ask: ScriptsAsk = (what, kind, p = {}) => {
    const id = socket.send(kind, p);
    if (id !== undefined) dispatch({ type: "asked", id, what });
  };

  useEffect(() => {
    if (!live) dispatch({ type: "forget" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, socket]);

  // Opening the page, and each decision, reads the list again.
  const { open, decided, selected, review } = scripts;
  useEffect(() => {
    if (live && open) ask("pending", "script.pending");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, open, decided, socket]);

  // A submission picked reads its review; again after a decision used the last one up.
  const missing = review === undefined;
  useEffect(() => {
    if (live && open && selected !== undefined && missing)
      ask("review", "script.review", { name: selected });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, open, selected, missing, decided, socket]);

  useForgetAfter(scripts.pending, SCRIPTS_ANSWER_MS, (id) => dispatch({ type: "forget", id }));
  return ask;
}
