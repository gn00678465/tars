import type { Database } from "bun:sqlite";
import type { McpOAuthState, McpOAuthStateStore } from "@earendil-works/pi-mcp/oauth";
import type { SecretStore } from "../../core/secrets.ts";
import type { Serial } from "./serial.ts";
import { byId } from "./store.ts";

/** An operation that started before an unlink, a removal or a newer sign-in tried to write back. */
export class McpStaleError extends Error {
  constructor(message = "操作期間這台 MCP server 已被取消連結、刪除或重新設定，這次沒有套用") {
    super(message);
    this.name = "McpStaleError";
  }
}

/** A client the owner registered with the server's provider: tars signs in with it, not DCR. */
export interface McpOwnClient {
  readonly clientId: string;
  readonly clientSecret?: string;
}

/**
 * A server's credentials (tokens, client and discovery) in the keyring as mcp:<id>; nowhere else.
 * The owner's own client is a second item, mcp-client:<id>: an unlink deletes the first only, so
 * signing in again needs no id or secret typed again.
 */
export interface McpTokens {
  load(id: string): Promise<McpOAuthState | undefined>;
  /** Only from code already holding serial(id), after comparing auth_epoch. */
  put(id: string, state: McpOAuthState): Promise<void>;
  /** Throws when the keyring cannot delete it; the caller then reports no success. */
  forget(id: string): Promise<void>;
  loadClient(id: string): Promise<McpOwnClient | undefined>;
  putClient(id: string, client: McpOwnClient): Promise<void>;
  /** Throws as forget does. */
  forgetClient(id: string): Promise<void>;
  /** Tests only: awaited before a token refresh's save takes the lock. */
  beforeSave?(): Promise<void>;
}

/** The sign-in's state and PKCE verifier live only in the attempt (attempts.ts), never here. */
const stored = (state: McpOAuthState): McpOAuthState => {
  const { oauthState: _s, codeVerifier: _v, ...rest } = state;
  return rest;
};

const parse = (text: string | null): McpOAuthState | undefined =>
  text === null ? undefined : (JSON.parse(text) as McpOAuthState);

export const keyringTokens = (secrets: SecretStore): McpTokens => ({
  load: async (id) => parse(await secrets.get(`mcp:${id}`)),
  put: (id, state) => secrets.set(`mcp:${id}`, JSON.stringify(stored(state))),
  forget: async (id) => {
    await secrets.delete(`mcp:${id}`);
  },
  loadClient: async (id) => {
    const text = await secrets.get(`mcp-client:${id}`);
    return text === null ? undefined : (JSON.parse(text) as McpOwnClient);
  },
  putClient: (id, client) => secrets.set(`mcp-client:${id}`, JSON.stringify(client)),
  forgetClient: async (id) => {
    await secrets.delete(`mcp-client:${id}`);
  },
});

/**
 * The store a connection's auth provider uses: a token refresh saves through here, which writes the
 * keyring only while the row still has the auth_epoch the connection was opened with.
 */
export function storeFor(
  deps: { readonly db: Database; readonly tokens: McpTokens; readonly serial: Serial },
  id: string,
  authEpoch: number,
): McpOAuthStateStore {
  return {
    load: () => deps.tokens.load(id),
    save: async (state) => {
      await deps.tokens.beforeSave?.();
      await deps.serial(id, async () => {
        if (byId(deps.db, id)?.auth_epoch !== authEpoch) throw new McpStaleError();
        await deps.tokens.put(id, state);
      });
    },
  };
}

export interface MemoryTokens extends McpTokens {
  readonly map: Map<string, McpOAuthState>;
  readonly clients: Map<string, McpOwnClient>;
  /** Every put and forget, by keyring name. */
  readonly writes: string[];
  failDelete: boolean;
  failPut: boolean;
  /** Holds the next save through storeFor until the returned function runs; `arrived` once it waits. */
  holdSave(): (() => void) & { readonly arrived: Promise<void> };
}

/** In memory, for tests and the evaluation runner: no keyring is touched. */
export function memoryTokens(): MemoryTokens {
  const map = new Map<string, McpOAuthState>();
  const clients = new Map<string, McpOwnClient>();
  let held: { wait: Promise<void>; arrive: () => void } | undefined;
  const t: MemoryTokens = {
    map,
    clients,
    writes: [],
    failDelete: false,
    failPut: false,
    load: async (id) => structuredClone(map.get(id)),
    put: async (id, state) => {
      if (t.failPut) throw new Error("keyring write failed");
      t.writes.push(`set mcp:${id}`);
      map.set(id, structuredClone(stored(state)));
    },
    forget: async (id) => {
      if (t.failDelete) throw new Error("keyring delete failed");
      t.writes.push(`delete mcp:${id}`);
      map.delete(id);
    },
    loadClient: async (id) => structuredClone(clients.get(id)),
    putClient: async (id, client) => {
      if (t.failPut) throw new Error("keyring write failed");
      t.writes.push(`set mcp-client:${id}`);
      clients.set(id, structuredClone(client));
    },
    forgetClient: async (id) => {
      if (t.failDelete) throw new Error("keyring delete failed");
      t.writes.push(`delete mcp-client:${id}`);
      clients.delete(id);
    },
    beforeSave: async () => {
      const h = held;
      held = undefined;
      h?.arrive();
      await h?.wait;
    },
    holdSave: () => {
      let release = () => {};
      let arrive = () => {};
      const arrived = new Promise<void>((r) => (arrive = r));
      held = { wait: new Promise<void>((r) => (release = r)), arrive };
      return Object.assign(() => release(), { arrived });
    },
  };
  return t;
}
