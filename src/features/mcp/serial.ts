/**
 * One promise queue per MCP server id. The agent lock keeps every other process out (db.ts
 * acquireLock), so an in-process queue serializes every change to a server: its row, its keyring
 * item and its connection. Critical sections hold no network I/O, so unlinking never waits for a
 * stuck authorization server. Not reentrant: never call serial(id) from inside serial(id).
 */
export type Serial = <T>(id: string, fn: () => T | Promise<T>) => Promise<T>;

export function createSerial(): Serial {
  const tails = new Map<string, Promise<unknown>>();
  return (id, fn) => {
    const prev = tails.get(id) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    tails.set(id, tail);
    void tail.then(() => {
      if (tails.get(id) === tail) tails.delete(id);
    });
    return run;
  };
}
