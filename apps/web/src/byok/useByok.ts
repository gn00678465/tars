import type {
  ByokAlias,
  ByokFailure,
  ByokModelEdit,
  ByokOutcome,
  ByokResult,
  ClientKind,
  ServerMessage,
} from "@tars/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Taker } from "../arrivals.ts";
import type { ByokProvider } from "./providers.ts";
import { sealKey } from "./seal.ts";

/** The local end asks the provider before it answers. */
export const BYOK_ANSWER_MS = 60_000;

/**
 * lost: no answer came, so whether it was done is unknown. unsent: none came before the key went.
 * busy, refused: the local end did not take the request. aborted: the owner left before the key was
 * sent. unsealed: the browser could not encrypt the key, so it was not sent.
 */
export type ByokReply =
  | Extract<ByokOutcome, { kind: "ok" }>
  | (Omit<Extract<ByokOutcome, { kind: "failed" }>, "code"> & {
      readonly code: ByokFailure | PageFailure;
    });

type PageFailure = "lost" | "unsent" | "busy" | "refused" | "aborted" | "unsealed";

export interface Byok {
  /** undefined until byok.result came. */
  readonly data: ByokResult | undefined;
  /** Why the last byok.get brought no list. */
  readonly failed: "lost" | "local_error" | undefined;
  readonly live: boolean;
  /**
   * A write is on its way, from the seal its key needs on. One at a time: each moves the revision
   * the next one names, and the local end keeps only the last seal it gave.
   */
  readonly busy: boolean;
  readonly reload: () => Promise<void>;
  readonly setKey: (p: NewKey) => Promise<ByokReply>;
  readonly saveEndpoint: (p: Omit<NewKey, "key"> & { readonly key?: string }) => Promise<ByokReply>;
  readonly deleteKey: (provider: ByokProvider, revision: string) => Promise<ByokReply>;
  readonly refresh: (provider: ByokProvider, add?: string) => Promise<ByokReply>;
  readonly saveModels: (p: {
    readonly revision: string;
    readonly models?: ByokModelEdit[];
    readonly aliases?: ByokAlias[];
  }) => Promise<ByokReply>;
}

interface NewKey {
  readonly provider: ByokProvider;
  readonly revision: string;
  readonly baseUrl: string | null;
  readonly key: string;
  readonly signal?: AbortSignal;
}

interface Sender {
  send(kind: ClientKind, p?: unknown): string | undefined;
}

type Answer = ServerMessage | "lost";

const failedAs = (code: PageFailure): ByokReply => ({ kind: "failed", code });

const refusal = (m: ServerMessage): ByokReply =>
  failedAs(m.kind === "nack" && m.p.reason === "busy" ? "busy" : "refused");

/**
 * byok.* from the settings pages. It is not in App's reducer: a new key passes through as an
 * argument on its way into the JWE, and no state keeps it.
 */
export function useByok(p: {
  socket: Sender;
  take: (on: Taker) => () => void;
  /** The connection as of the last event, which a render may not have seen yet. */
  isLive: () => boolean;
  live: boolean;
  /** A page that shows it is open. */
  wanted: boolean;
}): Byok {
  const { socket, take, live, wanted } = p;
  const isLive = useRef(p.isLive);
  isLive.current = p.isLive;
  const [data, setData] = useState<ByokResult | undefined>(undefined);
  const [failed, setFailed] = useState<Byok["failed"]>(undefined);
  const [writes, setWrites] = useState(0);
  const waiting = useRef(new Map<string, (a: Answer) => void>());
  /** The local end takes one byok.* per connection at a time and answers busy to another. */
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  useEffect(() => {
    const all = waiting.current;
    const drop = () => {
      for (const settle of all.values()) settle("lost");
    };
    const stop = take((m) => {
      if (m?.re !== undefined) all.get(m.re)?.(m);
      if (all.size > 0 && !isLive.current()) drop();
    });
    return () => {
      stop();
      drop();
    };
  }, [take]);

  const ask = useCallback(
    (kind: ClientKind, body: unknown = {}) => {
      const send = () =>
        new Promise<Answer>((resolve) => {
          const id = isLive.current() ? socket.send(kind, body) : undefined;
          if (id === undefined) return resolve("lost");
          const settle = (a: Answer) => {
            clearTimeout(timer);
            waiting.current.delete(id);
            resolve(a);
          };
          const timer = setTimeout(() => settle("lost"), BYOK_ANSWER_MS);
          waiting.current.set(id, settle);
        });
      const answer = queue.current.then(send);
      queue.current = answer;
      return answer;
    },
    [socket],
  );

  const reload = useCallback(async () => {
    const a = await ask("byok.get");
    if (a !== "lost" && a.kind === "byok.result") {
      setData(a.p);
      setFailed(undefined);
    } else setFailed(a !== "lost" && a.kind === "byok.done" ? "local_error" : "lost");
  }, [ask]);

  useEffect(() => {
    if (live && wanted) void reload();
  }, [live, wanted, reload]);

  const calls = useMemo(() => {
    const busyFor = async (job: () => Promise<ByokReply>): Promise<ByokReply> => {
      setWrites((n) => n + 1);
      try {
        return await job();
      } finally {
        setWrites((n) => n - 1);
      }
    };
    const write = (kind: ClientKind, body: unknown) =>
      busyFor(async () => {
        const a = await ask(kind, body);
        const reply =
          a === "lost" ? failedAs("lost") : a.kind === "byok.done" ? a.p.outcome : refusal(a);
        // A refusal may be about something changed elsewhere, and a lost answer may have been done.
        await reload();
        if (reply.kind === "ok") socket.send("models.get");
        return reply;
      });
    const seal = async (n: NewKey) => {
      const left = () => n.signal?.aborted === true;
      const a = await ask("byok.seal");
      if (left()) return failedAs("aborted");
      if (a === "lost") return failedAs("unsent");
      if (a.kind !== "byok.seal.result") return refusal(a);
      const { provider, baseUrl, key } = n;
      const jwe = await sealKey(a.p, { provider, baseUrl, key }).catch(() => undefined);
      if (left()) return failedAs("aborted");
      if (jwe === undefined) return failedAs("unsealed");
      return { kind: "sealed" as const, key: { seal: a.p.seal, jwe } };
    };
    return {
      setKey: (n: NewKey) =>
        busyFor(async () => {
          const s = await seal(n);
          if (s.kind !== "sealed") return s;
          return write("byok.key.set", { provider: n.provider, revision: n.revision, ...s.key });
        }),
      saveEndpoint: ({ key, ...n }: Omit<NewKey, "key"> & { readonly key?: string }) =>
        busyFor(async () => {
          const { provider, revision, baseUrl } = n;
          const body = { provider, revision, baseUrl };
          if (key === undefined) return write("byok.provider.save", body);
          const s = await seal({ ...n, key });
          if (s.kind !== "sealed") return s;
          return write("byok.provider.save", { ...body, key: s.key });
        }),
      deleteKey: (provider: ByokProvider, revision: string) =>
        write("byok.key.delete", { provider, revision }),
      refresh: (provider: ByokProvider, add?: string) =>
        write("byok.models.refresh", { provider, ...(add === undefined ? {} : { add: [add] }) }),
      saveModels: (body: Parameters<Byok["saveModels"]>[0]) => write("byok.models.save", body),
    };
  }, [ask, reload, socket]);

  return { data, failed, live, busy: writes > 0, reload, ...calls };
}
