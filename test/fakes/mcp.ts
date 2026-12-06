/**
 * A fake Remote MCP server on 127.0.0.1: OAuth 2.1 with DCR and PKCE, and Streamable HTTP
 * JSON-RPC behind a bearer check. Every control a test needs to make it misbehave is here.
 */
import { createHash } from "node:crypto";
import http from "node:http";
import net from "node:net";
import type { CallToolResult, Tool } from "@earendil-works/pi-mcp";

type Phase = "headers" | "body";

/** Releases a held request; `arrived` settles once the request reached the server. */
export type Hold = (() => void) & { readonly arrived: Promise<void> };

export interface FakeMcp {
  readonly origin: string;
  /** origin + /mcp */
  readonly url: string;
  setTools(tools: Tool[]): void;
  setResult(tool: string, result: CallToolResult): void;
  setInstructions(text: string | undefined): void;
  /** Access tokens' lifetime in seconds; undefined sends no expires_in. */
  setTokenExpiry(seconds: number | undefined): void;
  /** tools/call requests that ran, all or of one tool. */
  calls(tool?: string): number;
  /** Request ids of notifications/cancelled. */
  cancels(): unknown[];
  /** Every access token issued so far is rejected from now on. */
  expireTokens(): void;
  /** Every refresh token issued so far is rejected from now on. */
  revokeRefresh(): void;
  registrations(): number;
  registeredRedirects(): string[][];
  /** A client the owner registered by hand, as a provider without DCR has one. */
  preRegister(id: string, redirects: string[], secret?: string): void;
  /** The client each /token request authenticated as: client_id and the secret, by body or Basic. */
  tokenClients(): { id: string; secret?: string }[];
  /** Requests of a JSON-RPC method received, including the ones refused with 401 or 404. */
  requests(method: string): number;
  expireSession(method: string): void;
  /** The next request to `key` (a path, or a JSON-RPC method on /mcp) waits until released. */
  hold(key: string): Hold;
  /** The next `method` request's connection is cut without an answer. */
  failNext(method: string): void;
  redirect(path: string, location: string): void;
  setResourceMetadata(doc: Record<string, unknown> | undefined): void;
  codeGrants(): number;
  refreshGrants(): number;
  /** The next `method` request runs, then is answered with `status` instead of its result. */
  failAfterRun(method: string, status: number, wwwAuthenticate?: string): void;
  stall(key: string, phase: Phase): void;
  closedSockets(): number;
  /** Access tokens issued, in order. */
  issued(): string[];
  close(): Promise<void>;
}

const b64url = (buf: Buffer) => buf.toString("base64url");

export async function startFakeMcp(
  opts: { tools?: Tool[]; instructions?: string } = {},
): Promise<FakeMcp> {
  let tools: Tool[] = opts.tools ?? [];
  let instructions = opts.instructions;
  let expiry: number | undefined = 3600;
  const results = new Map<string, CallToolResult>();
  const callCounts = new Map<string, number>();
  const cancelIds: unknown[] = [];
  const validAccess = new Set<string>();
  const validRefresh = new Set<string>();
  const issuedAccess: string[] = [];
  const clients = new Map<string, string[]>();
  const secrets = new Map<string, string>();
  const tokenClients: { id: string; secret?: string }[] = [];
  const registered: string[][] = [];
  const codes = new Map<string, { challenge: string; redirect: string; client: string }>();
  const requestCounts = new Map<string, number>();
  const sessions = new Set<string>();
  const expireNext = new Set<string>();
  const holds = new Map<string, { wait: Promise<void>; arrive: () => void }>();
  const fails = new Set<string>();
  const redirects = new Map<string, string>();
  const afterRun = new Map<string, { status: number; www?: string }>();
  const stalls = new Map<string, Phase>();
  let resourceDoc: Record<string, unknown> | undefined;
  let codeGrantCount = 0;
  let refreshGrantCount = 0;
  let closed = 0;
  let n = 0;
  const token = (kind: string) => `${kind}-${++n}-${crypto.randomUUID()}`;

  const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);

  const readBody = (req: http.IncomingMessage) =>
    new Promise<string>((resolve) => {
      let text = "";
      req.on("data", (c: Buffer) => (text += c.toString()));
      req.on("end", () => resolve(text));
    });

  const json = (res: http.ServerResponse, status: number, body: unknown, headers = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };

  const take = <T>(m: Map<string, T>, keys: string[]): T | undefined => {
    for (const k of keys)
      if (m.has(k)) {
        const v = m.get(k) as T;
        m.delete(k);
        return v;
      }
    return undefined;
  };

  /** Stalls the exchange in `phase`; counts the connection when the client closes it. */
  const stallIn = (req: http.IncomingMessage, res: http.ServerResponse, phase: Phase) => {
    req.socket.on("close", () => closed++);
    if (phase === "body") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(": stalled\n\n");
    }
  };

  let origin = "";
  const handler = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? "/", origin);
    const text = await readBody(req);
    let rpc: { id?: unknown; method?: string; params?: Record<string, unknown> } | undefined;
    if (url.pathname === "/mcp" && req.method === "POST")
      try {
        rpc = JSON.parse(text) as typeof rpc;
      } catch {}
    const method = rpc?.method;
    const keys = method === undefined ? [url.pathname] : [method, url.pathname];
    if (method !== undefined) bump(requestCounts, method);

    const stall = take(stalls, keys);
    if (stall !== undefined) return stallIn(req, res, stall);
    const held = take(holds, keys);
    if (held !== undefined) {
      req.socket.on("close", () => {
        if (!res.writableEnded) closed++;
      });
      held.arrive();
      await held.wait;
    }
    if (method !== undefined && fails.delete(method)) return req.socket.destroy();
    const to = redirects.get(url.pathname);
    if (to !== undefined) {
      res.writeHead(302, { location: to });
      return res.end();
    }

    if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
      return json(
        res,
        200,
        resourceDoc ?? { resource: `${origin}/mcp`, authorization_servers: [origin] },
      );
    if (url.pathname === "/.well-known/oauth-authorization-server")
      return json(res, 200, {
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: [
          "none",
          "client_secret_post",
          "client_secret_basic",
        ],
        authorization_response_iss_parameter_supported: true,
      });
    if (url.pathname === "/register") {
      const meta = JSON.parse(text) as { redirect_uris: string[] };
      const id = token("client");
      clients.set(id, meta.redirect_uris);
      registered.push(meta.redirect_uris);
      return json(res, 201, { ...meta, client_id: id, token_endpoint_auth_method: "none" });
    }
    if (url.pathname === "/authorize") {
      const q = url.searchParams;
      const redirect = q.get("redirect_uri") ?? "";
      const client = q.get("client_id") ?? "";
      if (q.get("code_challenge_method") !== "S256" || !clients.get(client)?.includes(redirect))
        return json(res, 400, { error: "invalid_request" });
      const code = token("code");
      codes.set(code, { challenge: q.get("code_challenge") ?? "", redirect, client });
      const back = new URL(redirect);
      back.searchParams.set("code", code);
      back.searchParams.set("state", q.get("state") ?? "");
      back.searchParams.set("iss", origin);
      res.writeHead(302, { location: back.href });
      return res.end();
    }
    if (url.pathname === "/token") {
      const p = new URLSearchParams(text);
      const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? "")?.[1];
      const [basicId, basicSecret] =
        basic === undefined
          ? []
          : Buffer.from(basic, "base64").toString().split(":").map(decodeURIComponent);
      const who = {
        id: basicId ?? p.get("client_id") ?? "",
        ...((basicSecret ?? p.get("client_secret")) == null
          ? {}
          : { secret: (basicSecret ?? p.get("client_secret")) as string }),
      };
      tokenClients.push(who);
      const want = secrets.get(who.id);
      if (want !== undefined && who.secret !== want)
        return json(res, 401, { error: "invalid_client" });
      const grant = () => {
        const access = token("access");
        const refresh = token("refresh");
        validAccess.add(access);
        validRefresh.add(refresh);
        issuedAccess.push(access);
        return json(res, 200, {
          access_token: access,
          token_type: "Bearer",
          refresh_token: refresh,
          ...(expiry === undefined ? {} : { expires_in: expiry }),
        });
      };
      if (p.get("grant_type") === "authorization_code") {
        codeGrantCount++;
        const c = codes.get(p.get("code") ?? "");
        codes.delete(p.get("code") ?? "");
        const verifier = p.get("code_verifier") ?? "";
        if (
          c === undefined ||
          c.redirect !== p.get("redirect_uri") ||
          b64url(createHash("sha256").update(verifier).digest()) !== c.challenge
        )
          return json(res, 400, { error: "invalid_grant" });
        return grant();
      }
      if (p.get("grant_type") === "refresh_token") {
        refreshGrantCount++;
        const r = p.get("refresh_token") ?? "";
        if (!validRefresh.delete(r)) return json(res, 400, { error: "invalid_grant" });
        return grant();
      }
      return json(res, 400, { error: "unsupported_grant_type" });
    }

    if (url.pathname !== "/mcp") return json(res, 404, { error: "not found" });
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (bearer === undefined || !validAccess.has(bearer)) {
      res.writeHead(401, {
        "www-authenticate": `Bearer realm="OAuth", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
      });
      return res.end();
    }
    if (req.method === "DELETE") {
      sessions.delete(String(req.headers["mcp-session-id"]));
      res.writeHead(200);
      return res.end();
    }
    if (req.method !== "POST" || rpc === undefined) {
      res.writeHead(405);
      return res.end();
    }
    const session = req.headers["mcp-session-id"];
    if (method !== "initialize") {
      if (
        typeof session !== "string" ||
        !sessions.has(session) ||
        (method && expireNext.delete(method))
      ) {
        if (typeof session === "string") sessions.delete(session);
        return json(res, 404, { error: "session expired" });
      }
    }
    const reply = (result: unknown, headers = {}) =>
      json(res, 200, { jsonrpc: "2.0", id: rpc?.id, result }, headers);
    const after = method === undefined ? undefined : take(afterRun, [method]);
    const answer = (result: unknown, headers = {}) => {
      if (after === undefined) return reply(result, headers);
      res.writeHead(after.status, after.www === undefined ? {} : { "www-authenticate": after.www });
      return res.end();
    };
    switch (method) {
      case "initialize": {
        const id = crypto.randomUUID();
        sessions.add(id);
        return answer(
          {
            protocolVersion: (rpc.params?.protocolVersion as string) ?? "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "fake-mcp", version: "1.0.0" },
            ...(instructions === undefined ? {} : { instructions }),
          },
          { "mcp-session-id": id },
        );
      }
      case "notifications/initialized":
        res.writeHead(202);
        return res.end();
      case "notifications/cancelled":
        cancelIds.push(rpc.params?.requestId);
        res.writeHead(202);
        return res.end();
      case "tools/list":
        return answer({ tools });
      case "tools/call": {
        const name = String(rpc.params?.name);
        bump(callCounts, name);
        return answer(results.get(name) ?? { content: [{ type: "text", text: `ran ${name}` }] });
      }
      default:
        return json(res, 200, {
          jsonrpc: "2.0",
          id: rpc.id,
          error: { code: -32601, message: "Method not found" },
        });
    }
  };

  const server = http.createServer((req, res) => {
    handler(req, res).catch((err: unknown) => {
      if (!res.headersSent) json(res, 500, { error: String(err) });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;

  return {
    origin,
    url: `${origin}/mcp`,
    setTools: (t) => void (tools = t),
    setResult: (t, r) => void results.set(t, r),
    setInstructions: (t) => void (instructions = t),
    setTokenExpiry: (s) => void (expiry = s),
    calls: (t) =>
      t === undefined
        ? [...callCounts.values()].reduce((a, b) => a + b, 0)
        : (callCounts.get(t) ?? 0),
    cancels: () => [...cancelIds],
    expireTokens: () => validAccess.clear(),
    revokeRefresh: () => validRefresh.clear(),
    registrations: () => registered.length,
    registeredRedirects: () => registered.map((r) => [...r]),
    preRegister: (id, redirects, secret) => {
      clients.set(id, redirects);
      if (secret !== undefined) secrets.set(id, secret);
    },
    tokenClients: () => tokenClients.map((c) => ({ ...c })),
    requests: (m) => requestCounts.get(m) ?? 0,
    expireSession: (m) => void expireNext.add(m),
    hold: (key) => {
      let release = () => {};
      let arrive = () => {};
      const arrived = new Promise<void>((r) => (arrive = r));
      holds.set(key, { wait: new Promise<void>((r) => (release = r)), arrive });
      return Object.assign(() => release(), { arrived });
    },
    failNext: (m) => void fails.add(m),
    redirect: (p, l) => void redirects.set(p, l),
    setResourceMetadata: (d) => void (resourceDoc = d),
    codeGrants: () => codeGrantCount,
    refreshGrants: () => refreshGrantCount,
    failAfterRun: (m, status, www) =>
      void afterRun.set(m, www === undefined ? { status } : { status, www }),
    stall: (key, phase) => void stalls.set(key, phase),
    closedSockets: () => closed,
    issued: () => [...issuedAccess],
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

/** Takes TCP connections and never answers the TLS ClientHello. */
export async function stallTls(): Promise<{
  port: number;
  closedSockets(): number;
  close(): Promise<void>;
}> {
  let closed = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((s) => {
    sockets.add(s);
    s.on("data", () => {});
    s.on("close", () => {
      closed++;
      sockets.delete(s);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: (server.address() as net.AddressInfo).port,
    closedSockets: () => closed,
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}

/** Follows an authorization URL to its redirect and reads the response it carries. */
export async function authorize(
  authorizationUrl: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ code: string; state: string; iss: string; location: string }> {
  const res = await fetchFn(authorizationUrl, { redirect: "manual" });
  const location = res.headers.get("location");
  if (res.status !== 302 || location === null)
    throw new Error(`authorize answered ${res.status}: ${await res.text()}`);
  const q = new URL(location).searchParams;
  return {
    code: q.get("code") ?? "",
    state: q.get("state") ?? "",
    iss: q.get("iss") ?? "",
    location,
  };
}
