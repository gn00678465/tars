import {
  McpClient,
  McpSessionExpiredError,
  StreamableHttpTransport,
  type McpFetch,
  type Tool,
} from "@earendil-works/pi-mcp";
import type { McpOAuthStateStore } from "@earendil-works/pi-mcp/oauth";
import { TARS_VERSION } from "../serve/command.ts";
import { authProvider, timed, type McpAuthProvider } from "./oauth.ts";
import type { McpOwnClient } from "./tokens.ts";

export const LIST_TIMEOUT_MS = 30_000;
export const CALL_TIMEOUT_MS = 120_000;

/** tools/call answered 401, or 403 asking for more scope; the server may have run it already. */
export class McpCallRejectedError extends Error {
  constructor(readonly status: number) {
    super(`tools/call 被 server 以 HTTP ${status} 拒絕，結果不明`);
    this.name = "McpCallRejectedError";
  }
}

/** As pi-mcp's streamable-http.js needsAuthorization. */
const needsAuthorization = (res: Response) =>
  res.status === 401 ||
  (res.status === 403 &&
    /(?:^|[\s,])error="?insufficient_scope"?/i.test(res.headers.get("www-authenticate") ?? ""));

const isToolsCall = (init: RequestInit | undefined) => {
  if (init?.method !== "POST" || typeof init.body !== "string") return false;
  try {
    const body = JSON.parse(init.body) as { method?: unknown } | null;
    return typeof body === "object" && body !== null && body.method === "tools/call";
  } catch {
    return false;
  }
};

/**
 * A 401 cannot prove the server did not run the call: it or something in front of it may run the
 * tool and then answer 401. pi-mcp's transport resends any POST once after onUnauthorized, so a
 * tools/call that left this machine is turned into an error here instead, which ends that loop
 * before a second POST. initialize, tools/list and notifications have no effect and may be resent.
 */
export function callOnce(fetch: McpFetch): McpFetch {
  return async (input, init) => {
    const res = await fetch(input, init);
    if (isToolsCall(init) && needsAuthorization(res)) {
      await res.body?.cancel().catch(() => {});
      throw new McpCallRejectedError(res.status);
    }
    return res;
  };
}

export interface Connection {
  readonly serverId: string;
  readonly generation: number;
  readonly authEpoch: number;
  readonly url: string;
  readonly client: McpClient;
  readonly auth: McpAuthProvider;
  /** initialize, once; a failed one closes the connection. */
  ready(): Promise<void>;
  /** Synchronous abort of every request in flight; the DELETE that follows is best effort. */
  close(): void;
  readonly closed: () => boolean;
}

export function openConnection(o: {
  serverId: string;
  generation: number;
  authEpoch: number;
  url: string;
  store: McpOAuthStateStore;
  fetch: McpFetch;
  client: () => Promise<McpOwnClient | undefined>;
}): Connection {
  const auth = authProvider({
    serverUrl: o.url,
    store: o.store,
    fetch: timed(o.fetch),
    client: o.client,
  });
  const transport = new StreamableHttpTransport({
    url: o.url,
    fetch: callOnce(o.fetch),
    authProvider: auth,
    // tars reads the definitions again before every call and handles no server notification.
    openGetStream: false,
  });
  const client = new McpClient({
    name: "tars",
    version: TARS_VERSION,
    requestTimeoutMs: LIST_TIMEOUT_MS,
  });
  let closed = false;
  let connecting: Promise<void> | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    void client.close().catch(() => {});
  };
  client.onClose(() => {
    closed = true;
  });
  return {
    ...o,
    client,
    auth,
    ready: () =>
      (connecting ??= client.connect(transport).then(
        () => undefined,
        (err: unknown) => {
          close();
          throw err;
        },
      )),
    close,
    closed: () => closed,
  };
}

interface Slot {
  conn: Connection;
  inflight: number;
  retired: boolean;
}

/**
 * The connections, one current per server, keyed by (serverId, generation). unlink and remove close
 * every live one of the server at once; signing in again and refreshing the definitions retire the
 * current one, so a request already on it finishes before it closes.
 */
export class McpConnections {
  private readonly current = new Map<string, Slot>();
  private readonly live = new Set<Slot>();

  constructor(
    private readonly open: (r: {
      id: string;
      generation: number;
      auth_epoch: number;
      url: string;
    }) => Connection,
  ) {}

  /** The current connection for this row's generation, opened when there is none. */
  for(row: { id: string; generation: number; auth_epoch: number; url: string }): Connection {
    const slot = this.current.get(row.id);
    if (slot && slot.conn.generation === row.generation && !slot.conn.closed()) return slot.conn;
    if (slot) this.retireSlot(row.id, slot);
    const fresh: Slot = { conn: this.open(row), inflight: 0, retired: false };
    this.current.set(row.id, fresh);
    this.live.add(fresh);
    return fresh.conn;
  }

  isCurrent(conn: Connection): boolean {
    const slot = this.current.get(conn.serverId);
    return slot?.conn === conn && !conn.closed();
  }

  /** Runs `fn` on `conn`; a retired connection closes once nothing runs on it. */
  async use<T>(conn: Connection, fn: () => Promise<T>): Promise<T> {
    const slot = [...this.live].find((s) => s.conn === conn);
    if (slot) slot.inflight++;
    try {
      return await fn();
    } finally {
      if (slot) {
        slot.inflight--;
        if (slot.retired && slot.inflight === 0) this.closeSlot(slot);
      }
    }
  }

  /** unlink and remove: requests in flight end as interrupted, retired connections' too. */
  close(serverId: string): void {
    this.current.delete(serverId);
    for (const slot of this.live) if (slot.conn.serverId === serverId) this.closeSlot(slot);
  }

  /** A new generation: no new request goes out on the old connection. */
  retire(serverId: string): void {
    const slot = this.current.get(serverId);
    if (slot) this.retireSlot(serverId, slot);
  }

  /** A connection that failed in a way the next use should not inherit. */
  drop(conn: Connection): void {
    const slot = [...this.live].find((s) => s.conn === conn);
    if (this.current.get(conn.serverId)?.conn === conn) this.current.delete(conn.serverId);
    if (slot) this.closeSlot(slot);
    else conn.close();
  }

  /**
   * Connects and reads tools/list. Neither has an effect on the server, so an expired session is
   * met once by a new connection and a second try.
   */
  async tools(
    row: { id: string; generation: number; auth_epoch: number; url: string },
    signal: AbortSignal,
  ): Promise<{ conn: Connection; tools: Tool[] }> {
    for (let attempt = 0; ; attempt++) {
      const conn = this.for(row);
      try {
        const tools = await this.use(conn, async () => {
          await conn.ready();
          return conn.client.listTools({ signal, timeoutMs: LIST_TIMEOUT_MS });
        });
        return { conn, tools };
      } catch (err) {
        if (err instanceof McpSessionExpiredError && attempt === 0) {
          this.drop(conn);
          continue;
        }
        throw err;
      }
    }
  }

  async closeAll(): Promise<void> {
    const slots = [...this.live];
    this.current.clear();
    for (const slot of slots) this.closeSlot(slot);
    await Promise.all(slots.map((s) => s.conn.auth.settled()));
  }

  private retireSlot(serverId: string, slot: Slot): void {
    if (this.current.get(serverId) === slot) this.current.delete(serverId);
    slot.retired = true;
    if (slot.inflight === 0) this.closeSlot(slot);
  }

  private closeSlot(slot: Slot): void {
    this.live.delete(slot);
    slot.conn.close();
  }
}

/**
 * Connections outside the pool, for signing in and refreshing the definitions: tools/list is read
 * once and the connection closes, and none of the pool's connections changes until the write-back.
 * An expired session gets one new connection, as in McpConnections.tools.
 */
export async function readOnce(
  open: () => Connection,
  signal: AbortSignal,
): Promise<{ tools: Tool[]; instructions: string | undefined }> {
  for (let attempt = 0; ; attempt++) {
    const conn = open();
    try {
      await conn.ready();
      const tools = await conn.client.listTools({ signal, timeoutMs: LIST_TIMEOUT_MS });
      return { tools, instructions: conn.client.instructions };
    } catch (err) {
      if (!(err instanceof McpSessionExpiredError) || attempt > 0) throw err;
    } finally {
      conn.close();
      await conn.auth.settled();
    }
  }
}
