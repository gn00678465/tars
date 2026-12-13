/**
 * The only way tars reaches an MCP server or its authorization server: discovery, client
 * registration, tokens, and the MCP POST, GET and DELETE all go through createGuardedFetch.
 *
 * - Every address a host name resolves to must be public, and the request connects to the address
 *   that was checked (node:https.request's lookup picks the address while TLS still verifies the
 *   host name), so DNS rebinding cannot swap the target after the check.
 * - Redirects are never followed: pi-mcp gets the 3xx as it is and fails, so no Authorization header
 *   or token request is carried to another host.
 * - Every phase obeys init.signal and has its own time limit. McpClient does not abort an HTTP
 *   request it timed out or cancelled; tars stops one only by closing the connection, which aborts
 *   the transport's signal, so the fetch must release the socket in whatever phase it is.
 *   req.setTimeout is not used: Bun 1.4.5 never fires it while a TLS handshake hangs.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import type { Socket } from "node:net";
import type { McpFetch } from "@earendil-works/pi-mcp";

export interface LookupAddress {
  readonly address: string;
  readonly family: number;
}

export type Lookup = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<readonly LookupAddress[]>;

type RequestFn = (
  options: https.RequestOptions,
  onResponse: (res: http.IncomingMessage) => void,
) => http.ClientRequest;

export interface NetLimits {
  readonly lookupMs: number;
  readonly connectMs: number;
  readonly idleMs: number;
}

export interface GuardedFetchOptions {
  /** Origins allowed over http to 127.0.0.1 with no address check: the e2e fake server. */
  readonly allowOrigins: readonly string[];
  readonly lookup?: Lookup;
  readonly isAllowedAddress?: (address: string) => boolean;
  readonly request?: RequestFn;
  readonly limits?: Partial<NetLimits>;
}

/** idleMs outlasts tools/call's 120 s, so McpClient times out first and tars closes the connection. */
export const NET_LIMITS: NetLimits = { lookupMs: 5_000, connectMs: 10_000, idleMs: 130_000 };

/** A TypeError, as fetch reports network failures, so pi-mcp's discovery does not swallow it. */
export class McpBlockedAddressError extends TypeError {
  constructor(
    readonly host: string,
    readonly kind: string,
  ) {
    super(`${host} 解析到${kind}位址，tars 不連線`);
    this.name = "McpBlockedAddressError";
  }
}

export class McpNetworkTimeoutError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = "McpNetworkTimeoutError";
  }
}

const v4 = (text: string): number[] | undefined => {
  const parts = text.split(".");
  if (parts.length !== 4) return undefined;
  const nums = parts.map(Number);
  return nums.every((n, i) => /^\d{1,3}$/.test(parts[i] as string) && n <= 255) ? nums : undefined;
};

const inV4 = (a: number[], base: number[], bits: number) => {
  const ip = a.reduce((n, b) => n * 256 + b, 0);
  const net = base.reduce((n, b) => n * 256 + b, 0);
  const size = 2 ** (32 - bits);
  return Math.floor(ip / size) === Math.floor(net / size);
};

const V4_BLOCKED: readonly [number[], number, string][] = [
  [[0, 0, 0, 0], 8, "保留"],
  [[10, 0, 0, 0], 8, "私網"],
  [[100, 64, 0, 0], 10, "私網"],
  [[127, 0, 0, 0], 8, "本機"],
  [[169, 254, 0, 0], 16, "鏈路本地"],
  [[172, 16, 0, 0], 12, "私網"],
  [[192, 0, 0, 0], 24, "保留"],
  [[192, 0, 2, 0], 24, "保留"],
  [[192, 168, 0, 0], 16, "私網"],
  [[198, 18, 0, 0], 15, "保留"],
  [[198, 51, 100, 0], 24, "保留"],
  [[203, 0, 113, 0], 24, "保留"],
  [[224, 0, 0, 0], 4, "群播"],
  [[240, 0, 0, 0], 4, "保留"],
];

/** Eight 16-bit groups, or undefined when `text` is no IPv6 address. */
function v6(text: string): number[] | undefined {
  let s = text.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dotted) {
    const b = v4(dotted[1] as string);
    if (b === undefined) return undefined;
    s = `${s.slice(0, dotted.index)}${((b[0] as number) * 256 + (b[1] as number)).toString(16)}:${((b[2] as number) * 256 + (b[3] as number)).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return undefined;
  const parse = (h: string) => (h === "" ? [] : h.split(":"));
  const head = parse(halves[0] as string);
  const tail = halves.length === 2 ? parse(halves[1] as string) : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : fill < 1) return undefined;
  const groups = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill("0"), ...tail];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return undefined;
  return groups.map((g) => Number.parseInt(g, 16));
}

/** Why `address` is blocked ("私網", …), or undefined for a public address. */
export function blockedKind(address: string): string | undefined {
  const a = v4(address);
  if (a !== undefined) return V4_BLOCKED.find(([base, bits]) => inV4(a, base, bits))?.[2];
  const g = v6(address);
  if (g === undefined) return "無法辨識";
  const embedded = (hi: number, lo: number) => [hi >> 8, hi & 255, lo >> 8, lo & 255];
  // ::ffff:a.b.c.d and 64:ff9b::/96 carry an IPv4 address and are judged by it.
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff)
    return blockedKind(embedded(g[6] as number, g[7] as number).join("."));
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0))
    return blockedKind(embedded(g[6] as number, g[7] as number).join("."));
  const [g0 = 0, g1 = 0] = g;
  if ((g0 & 0xe000) !== 0x2000) {
    if (g.every((x) => x === 0) || (g.slice(0, 7).every((x) => x === 0) && g[7] === 1))
      return "本機";
    if ((g0 & 0xfe00) === 0xfc00) return "私網";
    if ((g0 & 0xffc0) === 0xfe80) return "鏈路本地";
    return "保留";
  }
  if (g0 === 0x2001 && (g1 === 0 || g1 === 0x0db8)) return "保留";
  if (g0 === 0x2002) return "保留";
  return undefined;
}

export const isPublicAddress = (address: string): boolean => blockedKind(address) === undefined;

const NULL_BODY = new Set([101, 103, 204, 205, 304]);

const abortReason = (signal: AbortSignal) =>
  signal.reason ?? new DOMException("This operation was aborted", "AbortError");

/** `promise`, or the signal's reason or a timeout, whichever comes first; a late result is dropped. */
function race<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  ms: number,
  timeout: () => Error,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => finish(() => reject(timeout())), ms);
    const onAbort = () => finish(() => reject(abortReason(signal as AbortSignal)));
    let done = false;
    const finish = (settle: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      settle();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => finish(() => resolve(v)),
      (e) => finish(() => reject(e)),
    );
  });
}

const headerObject = (init: ConstructorParameters<typeof Headers>[0]): Record<string, string> => {
  const out: Record<string, string> = {};
  new Headers(init).forEach((value, key) => {
    out[key] = value;
  });
  return out;
};

const responseHeaders = (raw: readonly string[]) => {
  const headers = new Headers();
  for (let i = 0; i + 1 < raw.length; i += 2)
    headers.append(raw[i] as string, raw[i + 1] as string);
  return headers;
};

const networkError = (host: string, err: unknown) =>
  err instanceof TypeError || (err instanceof DOMException && err.name === "AbortError")
    ? err
    : new TypeError(
        `無法連線到 ${host}：${(err as { code?: string }).code ?? (err as Error).message}`,
      );

export function createGuardedFetch(opts: GuardedFetchOptions): McpFetch {
  const limits: NetLimits = { ...NET_LIMITS, ...opts.limits };
  const lookup: Lookup = opts.lookup ?? ((host, o) => dnsLookup(host, o));
  const allowed = opts.isAllowedAddress ?? isPublicAddress;

  return async (input, init = {}) => {
    const url = new URL(String(input));
    const signal = init.signal ?? undefined;
    if (signal?.aborted) throw abortReason(signal);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const loopbackOrigin = opts.allowOrigins.includes(url.origin);
    if (url.protocol !== "https:" && !(loopbackOrigin && url.protocol === "http:"))
      throw new TypeError(`${host} 不是 https，tars 不連線`);
    const body = init.body;
    if (
      body !== undefined &&
      body !== null &&
      typeof body !== "string" &&
      !(body instanceof URLSearchParams)
    )
      throw new TypeError("guardedFetch sends only string or URLSearchParams bodies");

    let addresses: readonly LookupAddress[];
    if (loopbackOrigin) addresses = [{ address: host, family: isIP(host) || 4 }];
    else {
      const literal = isIP(host);
      const found: readonly LookupAddress[] = literal
        ? [{ address: host, family: literal }]
        : await race(
            lookup(host, { all: true, verbatim: true }),
            signal,
            limits.lookupMs,
            () => new McpNetworkTimeoutError(`解析 ${host} 超過 ${limits.lookupMs / 1000} 秒`),
          );
      if (found.length === 0) throw new TypeError(`無法解析 ${host}`);
      for (const a of found) {
        if (!allowed(a.address))
          throw new McpBlockedAddressError(host, blockedKind(a.address) ?? "不允許的");
      }
      // Every address was checked above; the connection tries them in order, so a host without an
      // IPv6 route still reaches a server whose DNS lists IPv6 first.
      addresses = found;
      if (signal?.aborted) throw abortReason(signal);
    }

    const secure = url.protocol === "https:" && opts.request === undefined;
    const request: RequestFn = opts.request ?? (secure ? https.request : http.request);
    const text = body === undefined || body === null ? undefined : String(body);
    const headers = headerObject(init.headers);
    if (text !== undefined) headers["content-length"] = String(Buffer.byteLength(text));
    if (body instanceof URLSearchParams && headers["content-type"] === undefined)
      headers["content-type"] = "application/x-www-form-urlencoded;charset=UTF-8";

    return new Promise<Response>((resolve, reject) => {
      let connectTimer: ReturnType<typeof setTimeout> | undefined;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let res: http.IncomingMessage | undefined;
      let settled = false;
      const clear = () => {
        clearTimeout(connectTimer);
        clearTimeout(idleTimer);
        signal?.removeEventListener("abort", onAbort);
      };
      const kill = (err: Error) => (res ?? req).destroy(err);
      const onAbort = () => kill(abortReason(signal as AbortSignal));
      const idle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(
          () => kill(new McpNetworkTimeoutError(`${host} 超過 ${limits.idleMs / 1000} 秒沒有回應`)),
          limits.idleMs,
        );
      };
      const fail = (err: unknown) => {
        clear();
        if (!settled) {
          settled = true;
          reject(signal?.aborted ? abortReason(signal) : networkError(host, err));
        }
      };

      const req = request(
        {
          protocol: secure ? "https:" : undefined,
          hostname: host,
          port: url.port === "" ? undefined : Number(url.port),
          path: `${url.pathname}${url.search}`,
          method: init.method ?? "GET",
          headers,
          agent: false,
          servername: secure && isIP(host) === 0 ? host : undefined,
          lookup: ((
            _h: string,
            o: { all?: boolean } | undefined,
            cb: (...a: unknown[]) => void,
          ) => {
            const first = addresses[0] as LookupAddress;
            return o?.all
              ? cb(
                  null,
                  addresses.map((a) => ({ address: a.address, family: a.family })),
                )
              : cb(null, first.address, first.family);
          }) as never,
        },
        (incoming) => {
          res = incoming;
          clearTimeout(connectTimer);
          idle();
          const status = incoming.statusCode ?? 0;
          const done = () => clear();
          const stream = NULL_BODY.has(status)
            ? null
            : new ReadableStream<Uint8Array>({
                start(controller) {
                  let ended = false;
                  incoming.on("data", (chunk: Buffer) => {
                    idle();
                    controller.enqueue(new Uint8Array(chunk));
                    if ((controller.desiredSize ?? 1) <= 0) incoming.pause();
                  });
                  incoming.on("end", () => {
                    ended = true;
                    done();
                    controller.close();
                  });
                  incoming.on("error", (err) => {
                    done();
                    if (!ended)
                      controller.error(
                        signal?.aborted ? abortReason(signal) : networkError(host, err),
                      );
                  });
                  incoming.on("close", () => {
                    done();
                    if (!ended && !incoming.errored)
                      try {
                        controller.error(new TypeError(`${host} 的回應中斷`));
                      } catch {}
                  });
                },
                pull() {
                  incoming.resume();
                },
                cancel() {
                  done();
                  incoming.destroy();
                },
              });
          if (stream === null) {
            incoming.resume();
            incoming.on("end", done);
          }
          settled = true;
          resolve(
            new Response(stream, {
              status,
              statusText: incoming.statusMessage ?? "",
              headers: responseHeaders(incoming.rawHeaders),
            }),
          );
        },
      );
      signal?.addEventListener("abort", onAbort, { once: true });
      connectTimer = setTimeout(
        () =>
          req.destroy(
            new McpNetworkTimeoutError(`連線到 ${host} 超過 ${limits.connectMs / 1000} 秒`),
          ),
        limits.connectMs,
      );
      req.on("socket", (socket: Socket) => {
        const connected = () => {
          clearTimeout(connectTimer);
          if (res === undefined) idle();
        };
        if (secure) socket.once("secureConnect", connected);
        else socket.once("connect", connected);
      });
      req.on("error", (err) => {
        if (res === undefined) fail(err);
      });
      req.end(text);
    });
  };
}
