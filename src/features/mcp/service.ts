import type { Database } from "bun:sqlite";
import {
  mcpServerSummary,
  McpAuthRequiredError,
  McpConnectionClosedError,
  McpSessionExpiredError,
  McpTimeoutError,
  type CallToolResult,
  type Tool,
} from "@earendil-works/pi-mcp";
import {
  McpOAuthAuthorizationRequiredError,
  MemoryOAuthStateStore,
  OAuthError,
  OAuthInsecureEndpointError,
  OAuthIssuerMismatchError,
  OAuthRegistrationError,
} from "@earendil-works/pi-mcp/oauth";
import type { Env } from "../../core/paths.ts";
import { Attempts, type SignInVia } from "./attempts.ts";
import {
  CALL_TIMEOUT_MS,
  McpCallRejectedError,
  McpConnections,
  openConnection,
  readOnce,
  type Connection,
} from "./client.ts";
import { createGuardedFetch, McpBlockedAddressError, type GuardedFetchOptions } from "./net.ts";
import { beginSignIn, finishSignIn, seedSignIn, timed } from "./oauth.ts";
import { pinnedTools, toolsSha256 } from "./pin.ts";
import { mcpReasons } from "./policy.ts";
import { createSerial } from "./serial.ts";
import * as store from "./store.ts";
import type { McpServerRow } from "./store.ts";
import { McpStaleError, storeFor, type McpOwnClient, type McpTokens } from "./tokens.ts";
import {
  e2eMcpOrigin,
  loopbackRedirectUrl,
  PRESETS,
  serverUrl,
  webRedirectUrl,
  type Preset,
} from "./url.ts";

export type { SignInVia } from "./attempts.ts";

export interface McpServerView {
  id: string;
  name: string;
  url: string;
  description: string;
  preset?: Preset;
  status: "needs_auth" | "active";
  signInPending: boolean;
  tools?: number;
  readOnlyTools?: number;
  toolsSha256?: string;
  pinnedAt?: number;
  lastError?: string;
  updatedAt: number;
}

export type McpFailure =
  | "invalid"
  | "duplicate"
  | "limit"
  | "not_found"
  | "auth"
  | "unreachable"
  | "blocked"
  | "denied"
  | "expired"
  | "state"
  | "stale"
  | "keyring"
  | "config";

export type McpOutcome =
  /** server: the one a sign-in completed for. changed: reconnected, but the definitions differ from the pin. */
  | { kind: "ok"; server?: string; changed?: true }
  | { kind: "redirect"; server: string; authorizationUrl: string }
  | { kind: "failed"; server?: string; code: McpFailure; message: string };

export interface McpBinding {
  readonly serverId: string;
  readonly generation: number;
}

export interface McpPrepared {
  readonly binding: McpBinding;
  readonly server: string;
  readonly tool: string;
  readonly conn: Connection;
}

/** The definitions differ from the ones the decision was made on, or the tool is gone. */
export class McpChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpChangedError";
  }
}

export class McpUnavailableError extends Error {
  constructor(
    readonly reason: "not_found" | "needs_auth",
    message: string,
  ) {
    super(message);
    this.name = "McpUnavailableError";
  }
}

export interface McpHost {
  /** The active servers by name, for layer 2. Reads the database only. */
  listed(): { name: string; summary: string }[];
  /** Every server by name, needs_auth ones too, for mcp_list. */
  rows(): McpServerRow[];
  row(name: string): McpServerRow | undefined;
  /** The owner's setting for one tool of the server with this id; undefined is default. */
  policy(serverId: string, tool: string): store.ToolPolicy | undefined;
  /** Finds the server by name and reads tools/list; returns the binding it read them under. */
  tools(
    name: string,
    signal: AbortSignal,
  ): Promise<{ binding: McpBinding; tools: Tool[]; liveSha256: string }>;
  /**
   * The step before a call, by binding only. With expectSha256 tools/list is read again and must
   * be identical and still hold the tool (McpChangedError); a binding that no longer is the row's
   * (McpStaleError) never reaches the server.
   */
  prepare(
    b: McpBinding,
    tool: string,
    expectSha256: string | undefined,
    signal: AbortSignal,
  ): Promise<McpPrepared>;
  /** Checks synchronously that `p` is still current, then sends tools/call with no await between. */
  send(p: McpPrepared, args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult>;
}

/** A pinned tool with the owner's setting, as the server's page lists it. */
export interface McpToolView {
  name: string;
  title?: string;
  description: string;
  readOnly: boolean;
  destructive: boolean;
  policy: store.ToolPolicy | "default";
}

export interface McpService {
  list(): McpServerView[];
  /** One server's pinned tools; ownClient: a client the owner registered is in the keyring. */
  toolsOf(
    server: string,
  ): Promise<
    | { kind: "ok"; server: string; tools: McpToolView[]; ownClient: boolean }
    | Extract<McpOutcome, { kind: "failed" }>
  >;
  /** Sets tools of the pin to one policy; allow is refused for a destructive one. */
  setToolPolicy(
    server: string,
    tools: readonly string[],
    policy: McpToolView["policy"],
  ): McpOutcome;
  add(a: {
    name: string;
    url?: string;
    preset?: Preset;
    description?: string;
    /** A client the owner registered with the provider; without it, DCR. */
    client?: McpOwnClient;
    via: SignInVia;
  }): Promise<McpOutcome>;
  signInStart(server: string, via: SignInVia): Promise<McpOutcome>;
  signInComplete(r: {
    state: string;
    code?: string;
    iss?: string;
    error?: string;
  }): Promise<McpOutcome>;
  /** A new connection and tools/list; the pin stays. */
  reconnect(server: string): Promise<McpOutcome>;
  /** The owner accepts the server's current definitions: the pin is overwritten. */
  refreshDefinitions(server: string): Promise<McpOutcome>;
  /** Deletes the tokens and closes the connection; needs_auth, the pin and the owner's client kept. */
  unlink(server: string): Promise<McpOutcome>;
  /** Deletes the tokens and the owner's client, closes the connection and deletes the row. */
  remove(server: string): Promise<McpOutcome>;
  readonly host: McpHost;
  close(): Promise<void>;
}

export interface McpServiceDeps {
  readonly db: Database;
  readonly tokens: McpTokens;
  readonly env: Env;
  /** [link] app_url, read when a web sign-in starts. */
  readonly config: () => { readonly app_url?: string };
  readonly now: () => number;
  /** createGuardedFetch's options; tests only. */
  readonly net?: Partial<GuardedFetchOptions>;
  /** After every write to mcp_servers and every change to the sign-ins listed. */
  readonly onChange?: () => void;
  /** Tests only: awaited between claiming a sign-in and its first check. */
  readonly afterClaim?: () => Promise<void>;
}

const failed = (code: McpFailure, message: string, server?: string): McpOutcome => ({
  kind: "failed",
  ...(server === undefined ? {} : { server }),
  code,
  message: store.clip(message, store.ERROR_CHARS),
});

const isAuthError = (err: unknown) =>
  err instanceof McpOAuthAuthorizationRequiredError ||
  err instanceof McpAuthRequiredError ||
  err instanceof McpCallRejectedError;

const byName = (a: { name: string }, b: { name: string }) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** One failure code for whatever an MCP or OAuth request threw. */
function failure(err: unknown, name: string): McpOutcome {
  if (err instanceof McpStaleError)
    return failed("stale", `操作期間 ${name} 已被取消連結、刪除或重新設定，這次沒有套用`, name);
  if (err instanceof McpBlockedAddressError) return failed("blocked", err.message, name);
  if (
    isAuthError(err) ||
    err instanceof OAuthError ||
    err instanceof OAuthIssuerMismatchError ||
    err instanceof OAuthRegistrationError ||
    err instanceof OAuthInsecureEndpointError
  )
    return failed("auth", `${name} 授權失敗：${errorText(err)}`, name);
  return failed("unreachable", `無法連線到 ${name}：${errorText(err)}`, name);
}

const toolCounts = (row: McpServerRow) => {
  if (row.pinned_tools_json === null || row.pinned_tools_sha256 === null) return {};
  const tools = JSON.parse(row.pinned_tools_json) as Tool[];
  const sha = row.pinned_tools_sha256;
  return {
    tools: tools.length,
    readOnlyTools: tools.filter((t) => mcpReasons(t, sha, sha).length === 0).length,
    toolsSha256: sha,
  };
};

/**
 * The pin's tools with the owner's settings. A destructive tool's stored allow, from before the
 * pin called it so, reads as default: the gate gives it none either.
 */
function toolViews(row: McpServerRow, policies?: Map<string, store.ToolPolicy>): McpToolView[] {
  if (row.pinned_tools_json === null || row.pinned_tools_sha256 === null) return [];
  const sha = row.pinned_tools_sha256;
  // A name past the wire's limit cannot be set from the page; it stays default.
  const tools = (JSON.parse(row.pinned_tools_json) as Tool[]).filter(
    (t) => t.name.length <= TOOL_NAME_CHARS,
  );
  return tools.slice(0, TOOLS).map((t) => {
    const destructive = t.annotations?.destructiveHint === true;
    const stored = policies?.get(t.name);
    const title = t.title ?? t.annotations?.title;
    return {
      name: t.name,
      ...(title === undefined ? {} : { title: store.clip(title, TOOL_NAME_CHARS) }),
      description: store.clip(t.description ?? "", TOOL_TEXT_CHARS),
      readOnly: mcpReasons(t, sha, sha).length === 0,
      destructive,
      policy: stored === undefined || (destructive && stored === "allow") ? "default" : stored,
    };
  });
}

/** mcp.tools.result's limits (protocol MCP_TOOLS, MCP_TOOL_NAME_CHARS, MCP_TOOL_TEXT_CHARS). */
const TOOLS = 256;
const TOOL_NAME_CHARS = 128;
const TOOL_TEXT_CHARS = 1000;

export function createMcpService(deps: McpServiceDeps): McpService {
  const { db, tokens, now } = deps;
  const serial = createSerial();
  const attempts = new Attempts(now);
  const e2e = e2eMcpOrigin(deps.env);
  const fetch = createGuardedFetch({
    allowOrigins: e2e === undefined ? [] : [e2e],
    ...deps.net,
  });
  const changed = () => deps.onChange?.();
  const keyStore = (id: string, authEpoch: number) =>
    storeFor({ db, tokens, serial }, id, authEpoch);
  const ownClient = (id: string) => () => tokens.loadClient(id);
  const open = (r: { id: string; generation: number; auth_epoch: number; url: string }) =>
    openConnection({
      serverId: r.id,
      generation: r.generation,
      authEpoch: r.auth_epoch,
      url: r.url,
      store: keyStore(r.id, r.auth_epoch),
      fetch,
      client: ownClient(r.id),
    });
  const pool = new McpConnections(open);

  /** Authorization expired, revoked or refused: needs_auth, unless the server moved on meanwhile. */
  const markNeedsAuth = (b: McpBinding, message: string) =>
    serial(b.serverId, () => {
      if (store.byId(db, b.serverId)?.generation !== b.generation) return;
      store.markNeedsAuth(db, b.serverId, message, now());
      pool.close(b.serverId);
    }).then(changed);

  /** A connection or tools/list failure on the current generation: last_error, or needs_auth. */
  const record = async (row: McpServerRow, err: unknown) => {
    const b = { serverId: row.id, generation: row.generation };
    if (isAuthError(err))
      return markNeedsAuth(b, `${row.name} 的授權已過期，請到 Plugin 頁重新授權`);
    await serial(row.id, () => {
      if (store.byId(db, row.id)?.generation === row.generation)
        store.setError(db, row.id, `無法連線：${errorText(err)}`, now());
    });
    changed();
  };

  const view = (row: McpServerRow): McpServerView => ({
    id: row.id,
    name: row.name,
    url: row.url,
    description: row.description,
    ...(row.preset === null ? {} : { preset: row.preset }),
    status: row.status,
    signInPending: attempts.signInPending(row.id),
    ...toolCounts(row),
    ...(row.pinned_at === null ? {} : { pinnedAt: row.pinned_at }),
    ...(row.last_error === null ? {} : { lastError: row.last_error }),
    updatedAt: row.updated_at,
  });

  const notFound = (name: string) => failed("not_found", `沒有叫 ${name} 的 MCP server`, name);

  const signInStart = async (name: string, via: SignInVia): Promise<McpOutcome> => {
    const row = store.byName(db, name);
    if (row === undefined) return notFound(name);
    if (row.status === "active")
      return failed(
        "state",
        `${row.name} 已啟用。連線有問題用重試連線，要換工具定義用重新整理定義`,
        row.name,
      );
    // Decided before any request: a redirect URI that is wrong never gets registered.
    let redirectUrl: string | undefined;
    if (via.kind === "web") {
      redirectUrl = webRedirectUrl(deps.config().app_url);
      if (redirectUrl === undefined)
        return failed(
          "config",
          "config.toml 的 [link] 沒有 app_url，網頁不能授權 MCP server。填好後重啟 tars serve，或在終端執行 tars mcp sign-in",
          row.name,
        );
    } else {
      redirectUrl = loopbackRedirectUrl(via.redirectUrl);
      if (redirectUrl === undefined)
        return failed("invalid", "回呼網址只能是 http://127.0.0.1:<port>/callback", row.name);
    }
    const snap = await serial(row.id, () => {
      const r = store.byId(db, row.id);
      if (r === undefined || r.status !== "needs_auth") return undefined;
      const wasPending = attempts.signInPending(row.id);
      return { authEpoch: r.auth_epoch, seq: attempts.allocate(row.id), wasPending };
    });
    if (snap === undefined) return failure(new McpStaleError(), row.name);
    // The allocation alone already turned an older sign-in's link dead; say so before any network
    // I/O, since a failure below writes nothing that would push the list again.
    if (snap.wasPending) changed();
    const attemptStore = new MemoryOAuthStateStore();
    let authorization;
    try {
      attemptStore.save(seedSignIn(await tokens.load(row.id), row.url, redirectUrl));
      authorization = await beginSignIn({
        serverUrl: row.url,
        store: attemptStore,
        fetch: timed(fetch),
        client: ownClient(row.id),
        redirectUrl,
      });
    } catch (err) {
      return failure(err, row.name);
    }
    const registered = await serial(row.id, () => {
      const r = store.byId(db, row.id);
      if (
        r === undefined ||
        r.status !== "needs_auth" ||
        r.auth_epoch !== snap.authEpoch ||
        snap.seq !== attempts.latestSeq(row.id)
      )
        return false;
      attempts.register({
        serverId: row.id,
        seq: snap.seq,
        authEpoch: snap.authEpoch,
        store: attemptStore,
        authorization,
        redirectUrl,
        via,
        startedAt: now(),
      });
      return true;
    });
    if (!registered) return failed("stale", "這次授權已被較新的授權或其他操作取代", row.name);
    changed();
    return { kind: "redirect", server: row.name, authorizationUrl: authorization.authorizationUrl };
  };

  const host: McpHost = {
    listed: () =>
      store
        .all(db)
        .filter((r) => r.status === "active")
        .map((r) => ({ name: r.name, summary: r.summary }))
        .toSorted(byName),
    rows: () => store.all(db).toSorted(byName),
    row: (name) => store.byName(db, name),
    policy: (serverId, tool) => store.toolPolicy(db, serverId, tool),
    tools: async (name, signal) => {
      const row = store.byName(db, name);
      if (row === undefined)
        throw new McpUnavailableError("not_found", `沒有叫 ${name} 的 MCP server`);
      if (row.status !== "active")
        throw new McpUnavailableError(
          "needs_auth",
          `MCP server ${row.name} 需要擁有者到 Plugin 頁重新授權`,
        );
      try {
        const { tools } = await pool.tools(row, signal);
        return {
          binding: { serverId: row.id, generation: row.generation },
          tools,
          liveSha256: toolsSha256(tools),
        };
      } catch (err) {
        if (!signal.aborted) await record(row, err);
        throw err;
      }
    },
    prepare: async (b, tool, expectSha256, signal) => {
      const row = await serial(b.serverId, () => {
        const r = store.byId(db, b.serverId);
        if (r === undefined || r.generation !== b.generation || r.status !== "active")
          throw new McpStaleError();
        return r;
      });
      try {
        let conn: Connection;
        if (expectSha256 !== undefined) {
          const read = await pool.tools(row, signal);
          conn = read.conn;
          if (toolsSha256(read.tools) !== expectSha256)
            throw new McpChangedError(`${row.name} 的工具定義在核准之後改過`);
          if (!read.tools.some((t) => t.name === tool))
            throw new McpChangedError(`${row.name} 已經沒有叫 ${tool} 的工具`);
        } else {
          conn = pool.for(row);
          await pool.use(conn, () => conn.ready());
        }
        return { binding: b, server: row.name, tool, conn };
      } catch (err) {
        if (!(err instanceof McpChangedError) && !signal.aborted) await record(row, err);
        throw err;
      }
    },
    send: (p, args, signal) => {
      const row = store.byId(db, p.binding.serverId);
      if (
        row === undefined ||
        row.generation !== p.binding.generation ||
        row.status !== "active" ||
        !pool.isCurrent(p.conn)
      )
        return Promise.reject(new McpStaleError());
      return pool
        .use(p.conn, () =>
          p.conn.client.callTool(p.tool, args, { signal, timeoutMs: CALL_TIMEOUT_MS }),
        )
        .catch(async (err: unknown) => {
          if (err instanceof McpCallRejectedError)
            await markNeedsAuth(
              p.binding,
              `tools/call 被 server 以 HTTP ${err.status} 拒絕，結果不明。請到 Plugin 頁重新授權`,
            );
          else if (isAuthError(err))
            await markNeedsAuth(p.binding, `${p.server} 的授權已過期，請到 Plugin 頁重新授權`);
          else if (
            err instanceof McpSessionExpiredError ||
            err instanceof McpConnectionClosedError ||
            err instanceof McpTimeoutError ||
            err instanceof TypeError
          )
            pool.drop(p.conn);
          throw err;
        });
    },
  };

  return {
    host,
    list: () => store.all(db).map(view),
    toolsOf: async (name) => {
      const row = store.byName(db, name);
      if (row === undefined) return notFound(name) as Extract<McpOutcome, { kind: "failed" }>;
      let ownClient: boolean;
      try {
        ownClient = (await tokens.loadClient(row.id)) !== undefined;
      } catch (err) {
        return failed(
          "keyring",
          `無法讀取 keyring 項目 mcp-client:${row.id}：${errorText(err)}`,
          row.name,
        ) as Extract<McpOutcome, { kind: "failed" }>;
      }
      return {
        kind: "ok",
        server: row.name,
        tools: toolViews(row, store.toolPolicies(db, row.id)),
        ownClient,
      };
    },
    setToolPolicy: (name, names, policy) => {
      const row = store.byName(db, name);
      if (row === undefined) return notFound(name);
      const pinned = new Map(toolViews(row).map((t) => [t.name, t]));
      const missing = names.find((t) => !pinned.has(t));
      if (missing !== undefined)
        return failed("invalid", `${row.name} 釘選的定義裡沒有 ${missing}`, row.name);
      const destructive = names.find((t) => pinned.get(t)?.destructive === true);
      if (policy === "allow" && destructive !== undefined)
        return failed("invalid", `${destructive} 標示會刪改資料，只能一律詢問`, row.name);
      store.setToolPolicies(db, { id: row.id, tools: names, policy, now: now() });
      return { kind: "ok", server: row.name };
    },

    add: async (a) => {
      if (!store.NAME.test(a.name))
        return failed("invalid", "名稱只能用英文字母、數字、_ 與 -，最多 64 個字元");
      if ((a.url === undefined) === (a.preset === undefined))
        return failed("invalid", "網址與預設的 server 要恰好給一個", a.name);
      if ((a.description?.length ?? 0) > store.DESCRIPTION_CHARS)
        return failed("invalid", `說明最多 ${store.DESCRIPTION_CHARS} 個字元`, a.name);
      if (
        a.client !== undefined &&
        (a.client.clientId === "" ||
          a.client.clientId.length > store.CLIENT_ID_CHARS ||
          a.client.clientSecret === "" ||
          (a.client.clientSecret?.length ?? 0) > store.CLIENT_SECRET_CHARS)
      )
        return failed(
          "invalid",
          `Client ID 與 client secret 各要 1 到 ${store.CLIENT_ID_CHARS} 個字元`,
          a.name,
        );
      let url: string;
      if (a.preset !== undefined) url = PRESETS[a.preset].url;
      else {
        const checked = serverUrl(a.url as string, deps.env);
        if (!checked.ok) return failed(checked.code, checked.message, a.name);
        url = checked.url;
      }
      if (store.byName(db, a.name) !== undefined)
        return failed("duplicate", `已經有叫 ${a.name} 的 MCP server`, a.name);
      if (store.byUrl(db, url) !== undefined)
        return failed("duplicate", "這個網址已經接上了", a.name);
      if (store.count(db) >= store.MAX_SERVERS)
        return failed("limit", `MCP server 最多 ${store.MAX_SERVERS} 個`, a.name);
      const description =
        a.description ?? (a.preset === undefined ? "" : PRESETS[a.preset].description);
      const id = Bun.randomUUIDv7();
      // The client goes first: a row whose sign-in would fall back to DCR is never listed.
      if (a.client !== undefined)
        try {
          await tokens.putClient(id, a.client);
        } catch (err) {
          return failed(
            "keyring",
            `無法寫入 keyring 項目 mcp-client:${id}：${errorText(err)}`,
            a.name,
          );
        }
      store.insert(db, { id, name: a.name, url, description, preset: a.preset, now: now() });
      changed();
      return signInStart(a.name, a.via);
    },

    signInStart,

    signInComplete: async (r) => {
      const claimed = attempts.claim(r.state);
      if (claimed === "missing")
        return failed(
          "state",
          "找不到這次授權。它可能已過期、被較新的授權取代，或 tars 重新啟動過。請再按一次授權",
        );
      changed();
      const row0 = store.byId(db, claimed === "expired" ? "" : claimed.serverId);
      const name = row0?.name;
      if (claimed === "expired") return failed("expired", "這次授權已超過 15 分鐘，請再按一次授權");
      if (r.error !== undefined) return failed("denied", `授權頁回報拒絕或錯誤：${r.error}`, name);
      if (r.code === undefined) return failed("invalid", "授權回應沒有 code", name);
      const a = claimed;
      await deps.afterClaim?.();
      const current = () => {
        const row = store.byId(db, a.serverId);
        return row !== undefined &&
          row.status === "needs_auth" &&
          row.auth_epoch === a.authEpoch &&
          a.seq === attempts.latestSeq(a.serverId)
          ? row
          : undefined;
      };
      const row = await serial(a.serverId, current);
      if (row === undefined) return failed("stale", "這次授權已被較新的授權或其他操作取代", name);
      let read: { tools: Tool[]; instructions: string | undefined };
      try {
        await finishSignIn({
          serverUrl: row.url,
          store: a.store,
          fetch: timed(fetch),
          client: ownClient(row.id),
          authorization: a.authorization,
          response: {
            code: r.code,
            state: r.state,
            ...(r.iss === undefined ? {} : { iss: r.iss }),
          },
        });
        read = await readOnce(
          () =>
            openConnection({
              serverId: row.id,
              generation: row.generation,
              authEpoch: row.auth_epoch,
              url: row.url,
              store: a.store,
              fetch,
              client: ownClient(row.id),
            }),
          new AbortController().signal,
        );
      } catch (err) {
        return failure(err, row.name);
      }
      const summary = mcpServerSummary(row.description, read.instructions).slice(
        0,
        store.SUMMARY_CHARS,
      );
      const outcome = await serial(a.serverId, async (): Promise<McpOutcome> => {
        if (current() === undefined)
          return failed("stale", "這次授權已被較新的授權或其他操作取代", row.name);
        const credentials = a.store.load();
        try {
          if (credentials === undefined) throw new Error("授權沒有留下憑證");
          await tokens.put(row.id, credentials);
        } catch (err) {
          return failed(
            "keyring",
            `無法寫入 keyring 項目 mcp:${row.id}：${errorText(err)}`,
            row.name,
          );
        }
        db.transaction(() =>
          store.activate(db, {
            id: row.id,
            sha256: toolsSha256(read.tools),
            toolsJson: pinnedTools(read.tools),
            summary,
            now: now(),
          }),
        )();
        pool.retire(row.id);
        attempts.removeFor(row.id);
        return { kind: "ok", server: row.name };
      });
      changed();
      return outcome;
    },

    reconnect: async (name) => {
      const row0 = store.byName(db, name);
      if (row0 === undefined) return notFound(name);
      if (row0.status !== "active") return failed("state", `${row0.name} 需要重新授權`, row0.name);
      const row = await serial(row0.id, () => {
        pool.close(row0.id);
        return store.byId(db, row0.id);
      });
      if (row === undefined || row.status !== "active") return failure(new McpStaleError(), name);
      let tools: Tool[];
      try {
        tools = (await pool.tools(row, new AbortController().signal)).tools;
      } catch (err) {
        await record(row, err);
        return failure(err, row.name);
      }
      const ok = await serial(row.id, () => {
        if (store.byId(db, row.id)?.generation !== row.generation) return false;
        store.setError(db, row.id, null, now());
        return true;
      });
      if (!ok) return failure(new McpStaleError(), row.name);
      changed();
      return toolsSha256(tools) === row.pinned_tools_sha256
        ? { kind: "ok", server: row.name }
        : { kind: "ok", server: row.name, changed: true };
    },

    refreshDefinitions: async (name) => {
      const row0 = store.byName(db, name);
      if (row0 === undefined) return notFound(name);
      if (row0.status !== "active") return failed("state", `${row0.name} 需要重新授權`, row0.name);
      const row = await serial(row0.id, () => store.byId(db, row0.id));
      if (row === undefined || row.status !== "active") return failure(new McpStaleError(), name);
      let read: { tools: Tool[]; instructions: string | undefined };
      try {
        read = await readOnce(() => open(row), new AbortController().signal);
      } catch (err) {
        await record(row, err);
        return failure(err, row.name);
      }
      const ok = await serial(row.id, () => {
        const r = store.byId(db, row.id);
        if (r === undefined || r.generation !== row.generation || r.status !== "active")
          return false;
        db.transaction(() =>
          store.repin(db, {
            id: row.id,
            sha256: toolsSha256(read.tools),
            toolsJson: pinnedTools(read.tools),
            summary: mcpServerSummary(row.description, read.instructions).slice(
              0,
              store.SUMMARY_CHARS,
            ),
            now: now(),
          }),
        )();
        pool.retire(row.id);
        return true;
      });
      if (!ok) return failure(new McpStaleError(), row.name);
      changed();
      return { kind: "ok", server: row.name };
    },

    unlink: async (name) => {
      const row0 = store.byName(db, name);
      if (row0 === undefined) return notFound(name);
      const outcome = await serial(row0.id, async (): Promise<McpOutcome> => {
        if (store.byId(db, row0.id) === undefined) return notFound(name);
        db.transaction(() => store.unlinkRow(db, row0.id, now()))();
        pool.close(row0.id);
        attempts.removeFor(row0.id);
        try {
          await tokens.forget(row0.id);
        } catch (err) {
          const message = `無法刪除 keyring 項目 mcp:${row0.id}：${errorText(err)}`;
          store.setError(db, row0.id, message, now());
          return failed("keyring", message, row0.name);
        }
        return { kind: "ok", server: row0.name };
      });
      changed();
      return outcome;
    },

    remove: async (name) => {
      const row0 = store.byName(db, name);
      if (row0 === undefined) return notFound(name);
      const outcome = await serial(row0.id, async (): Promise<McpOutcome> => {
        if (store.byId(db, row0.id) === undefined) return notFound(name);
        db.transaction(() => store.unlinkRow(db, row0.id, now()))();
        pool.close(row0.id);
        attempts.removeFor(row0.id);
        const items = [
          ["mcp", (id: string) => tokens.forget(id)],
          ["mcp-client", (id: string) => tokens.forgetClient(id)],
        ] as const;
        for (const [item, forget] of items)
          try {
            await forget(row0.id);
          } catch (err) {
            const message = `無法刪除 keyring 項目 ${item}:${row0.id}：${errorText(err)}`;
            store.setError(db, row0.id, message, now());
            return failed("keyring", message, row0.name);
          }
        store.deleteRow(db, row0.id);
        return { kind: "ok", server: row0.name };
      });
      changed();
      return outcome;
    },

    close: () => pool.closeAll(),
  };
}
