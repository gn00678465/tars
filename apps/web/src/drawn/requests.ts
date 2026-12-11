import type { WireItem } from "@tars/protocol";
import { useEffect } from "react";
import { UI_SHOW } from "../components/UiForm.tsx";
import { LEGACY_DRAWN } from "../components/view/Screen.tsx";
import { useForgetAfter } from "../forget-after.ts";
import { DRAWN_TRIES, type DrawnEvent, type DrawnState } from "./state.ts";

/** The calls the page draws from tool.input: screens, and older charts and dashboards. */
const DRAWN_TOOLS: readonly string[] = [UI_SHOW, ...LEGACY_DRAWN];
/** A large screen's every part, on a slow line. */
export const DRAWN_ANSWER_MS = 2 * 60_000;

interface Sender {
  send(kind: "tool.input", p: unknown, conv?: string): string | undefined;
}

/**
 * The open conversation's drawn calls that came cut and finished: the page asks the local end for
 * each one's whole input, again when not all of it came, at most DRAWN_TRIES times.
 */
export function useDrawnRequests(
  socket: Sender,
  conv: string | undefined,
  items: readonly WireItem[],
  drawn: DrawnState,
  dispatch: (e: DrawnEvent) => void,
  live: boolean,
) {
  useEffect(() => {
    if (!live) dispatch({ type: "forget" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, socket]);

  useEffect(() => {
    if (!live || conv === undefined) return;
    const done = new Set(
      items.flatMap((i) => (i.kind === "tool_result" && i.status === "done" ? [i.callId] : [])),
    );
    for (const i of items) {
      if (i.kind !== "tool_call" || !i.truncated || !DRAWN_TOOLS.includes(i.name)) continue;
      if (!done.has(i.callId)) continue;
      const d = drawn.byCall[i.callId];
      if (d !== undefined && (d.kind !== "failed" || d.tries >= DRAWN_TRIES)) continue;
      const id = socket.send("tool.input", { callId: i.callId }, conv);
      if (id !== undefined) dispatch({ type: "asked", id, callId: i.callId });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, conv, items, drawn.byCall, socket]);

  useForgetAfter(drawn.pending, DRAWN_ANSWER_MS, (id) => dispatch({ type: "forget", id }));
}
