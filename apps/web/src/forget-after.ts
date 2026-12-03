import { useEffect, useRef } from "react";

/**
 * One timer per request waiting for its answer, from when it went (later requests do not put it
 * off): a request still waiting after `ms` is forgotten, since a local end that failed to answer
 * only logs it.
 */
export function useForgetAfter(
  pending: Readonly<Record<string, unknown>>,
  ms: number,
  forget: (id: string) => void,
) {
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const latest = useRef(forget);
  latest.current = forget;
  const ids = Object.keys(pending).join(" ");
  useEffect(() => {
    const now = new Set(ids === "" ? [] : ids.split(" "));
    for (const [id, t] of timers.current)
      if (!now.has(id)) {
        clearTimeout(t);
        timers.current.delete(id);
      }
    for (const id of now)
      if (!timers.current.has(id))
        timers.current.set(
          id,
          setTimeout(() => {
            timers.current.delete(id);
            latest.current(id);
          }, ms),
        );
  }, [ids, ms]);
  useEffect(() => {
    const all = timers.current;
    return () => all.forEach(clearTimeout);
  }, []);
}
