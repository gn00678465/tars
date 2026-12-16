import type { ServerMessage } from "@tars/protocol";
import { useState, useSyncExternalStore } from "react";
import { type Event, reduce, type State } from "./state.ts";

/** Told of each event right after the reducer took it: the message, if it was one. */
export type Taker = (m: ServerMessage | undefined) => void;

export interface Arrivals {
  /** App's state after the last event, between renders too. */
  readonly get: () => State;
  readonly dispatch: (e: Event) => void;
  readonly take: (on: Taker) => () => void;
}

/**
 * App's state, reduced when each event arrives rather than when React next renders (Router ruling
 * #108): useVoice, told of every event right after, acts on that event's state, so two events in
 * one React update (offline and back, a page change and a drop) each count in the order they came.
 */
export function useArrivals(init: () => State): readonly [State, Arrivals] {
  const [store] = useState(() => {
    let now = init();
    const renders = new Set<() => void>();
    const takers = new Set<Taker>();
    return {
      get: () => now,
      subscribe: (on: () => void) => {
        renders.add(on);
        return () => void renders.delete(on);
      },
      dispatch: (e: Event) => {
        now = reduce(now, e);
        for (const on of renders) on();
        for (const on of takers) on(e.type === "message" ? e.m : undefined);
      },
      take: (on: Taker) => {
        takers.add(on);
        return () => void takers.delete(on);
      },
    };
  });
  const state = useSyncExternalStore(store.subscribe, store.get);
  return [state, store] as const;
}
