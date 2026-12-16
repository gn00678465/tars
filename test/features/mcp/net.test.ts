// T95: guardedFetch and every request tars sends to MCP and authorization servers.
import { afterEach, describe, expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createGuardedFetch,
  isPublicAddress,
  McpBlockedAddressError,
  McpNetworkTimeoutError,
  type Lookup,
} from "../../../src/features/mcp/net.ts";
import { authorize, stallTls, startFakeMcp, type FakeMcp } from "../../fakes/mcp.ts";
import { REPO } from "../agent/pi-fixture.ts";
import { addActive, mcpWorld, READ_TOOL, rowOf, type McpWorld } from "./fixture.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const lookupTo =
  (...addresses: string[]): Lookup =>
  async () =>
    addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));

/** A plain server counting the connections and requests it gets. */
async function counter() {
  let connections = 0;
  let requests = 0;
  const server = http.createServer((_req, res) => {
    requests++;
    res.end("ok");
  });
  server.on("connection", () => connections++);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  return {
    port: (server.address() as AddressInfo).port,
    connections: () => connections,
    requests: () => requests,
  };
}

const fake = async () => {
  const f = await startFakeMcp();
  cleanups.push(() => f.close());
  return f;
};

const world = async (o: Parameters<typeof mcpWorld>[0] = {}) => {
  const w = await mcpWorld(o);
  cleanups.push(async () => {
    await w.service.close();
    await w.fake.close();
  });
  return w;
};

const since = (t: number) => performance.now() - t;
/** `p`'s outcome, or "hung" after a second: a guard that stops racing fails the test, not stalls it. */
const settled = (p: Promise<unknown>) =>
  Promise.race([p.catch((e: unknown) => e), Bun.sleep(1000).then(() => "hung")]);
const abortIn = (ms: number) => {
  const c = new AbortController();
  setTimeout(() => c.abort(), ms);
  return c.signal;
};

describe("T95 guardedFetch", () => {
  test("T95(a) isPublicAddress", () => {
    for (const a of [
      "10.0.0.1",
      "127.0.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "192.168.1.1",
      "100.64.0.1",
      "0.0.0.0",
      "::",
      "::1",
      "fe80::1",
      "fc00::1",
      "fd00:ec2::254",
      "::ffff:127.0.0.1",
      "::ffff:10.0.0.1",
      "64:ff9b::a00:1",
      "2002:a00:1::1",
      "2001:db8::1",
    ])
      expect([a, isPublicAddress(a)]).toEqual([a, false]);
    for (const a of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"])
      expect([a, isPublicAddress(a)]).toEqual([a, true]);
  });

  test("T95(b) a name resolving to any private address is refused without a socket", async () => {
    const f = createGuardedFetch({
      allowOrigins: [],
      lookup: lookupTo("93.184.216.34", "10.0.0.5"),
    });
    expect(f("https://evil.test/mcp")).rejects.toBeInstanceOf(McpBlockedAddressError);
    const c = await counter();
    const g = createGuardedFetch({ allowOrigins: [], lookup: lookupTo("127.0.0.1") });
    expect(g(`https://evil.test:${c.port}/`)).rejects.toBeInstanceOf(McpBlockedAddressError);
    await Bun.sleep(50);
    expect(c.connections()).toBe(0);
  });

  test("T95(c) a 302 to another server is handed back, not followed", async () => {
    const a = await fake();
    const b = await fake();
    a.redirect(
      "/.well-known/oauth-authorization-server",
      `${b.origin}/.well-known/oauth-authorization-server`,
    );
    const f = createGuardedFetch({ allowOrigins: [a.origin, b.origin] });
    const res = await f(`${a.origin}/.well-known/oauth-authorization-server`);
    expect(res.status).toBe(302);
    expect(b.requests("x")).toBe(0);
    const w = await world();
    w.fake.redirect(
      "/.well-known/oauth-authorization-server",
      `${b.origin}/.well-known/oauth-authorization-server`,
    );
    const out = await w.service.add({ name: "search", url: w.fake.url, via: { kind: "web" } });
    expect(out.kind).toBe("failed");
    expect(w.fake.registrations()).toBe(0);
  });

  test("T95(d) DNS is resolved once; the connection goes to the address checked", async () => {
    const c = await counter();
    let calls = 0;
    const f = createGuardedFetch({
      allowOrigins: [],
      isAllowedAddress: (a) => a === "127.0.0.1",
      request: http.request,
      lookup: async () => {
        calls++;
        return [{ address: calls === 1 ? "127.0.0.1" : "10.9.9.9", family: 4 }];
      },
    });
    const res = await f(`https://rebind.test:${c.port}/`);
    expect(await res.text()).toBe("ok");
    expect(c.requests()).toBe(1);
    expect(calls).toBe(1);
  });

  test("an address that cannot be reached falls back to the next one checked", async () => {
    // A Mac without an IPv6 route: DNS gives the IPv6 address first, as browser.mcp.cloudflare.com's does.
    const c = await counter();
    const f = createGuardedFetch({
      allowOrigins: [],
      isAllowedAddress: (a) => a === "::1" || a === "127.0.0.1",
      request: http.request,
      lookup: lookupTo("::1", "127.0.0.1"),
    });
    const res = await f(`https://fallback.test:${c.port}/`);
    expect(await res.text()).toBe("ok");
    expect(c.requests()).toBe(1);
  });

  test("T95(e) the global fetch is never used", async () => {
    const w = await world();
    const original = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error("global fetch used");
    }) as unknown as typeof fetch;
    try {
      const out = await w.service.add({ name: "search", url: w.fake.url, via: { kind: "web" } });
      if (out.kind !== "redirect") throw new Error(JSON.stringify(out));
      const r = await authorize(out.authorizationUrl, original);
      expect(
        (await w.service.signInComplete({ code: r.code, state: r.state, iss: r.iss })).kind,
      ).toBe("ok");
      const read = await w.service.host.tools("search", new AbortController().signal);
      const p = await w.service.host.prepare(
        read.binding,
        READ_TOOL.name,
        undefined,
        new AbortController().signal,
      );
      expect(
        (await w.service.host.send(p, { q: "x" }, new AbortController().signal)).content,
      ).toEqual([{ type: "text", text: "ran web_search" }]);
      expect((await w.service.refreshDefinitions("search")).kind).toBe("ok");
      w.fake.expireTokens();
      const grants = w.fake.refreshGrants();
      await w.service.host.tools("search", new AbortController().signal);
      expect(w.fake.refreshGrants()).toBe(grants + 1);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("T95(f) src/ names none of pi-mcp's global-fetch entries, stdio or pipes; serve/ no loopback redirect", () => {
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
      );
    for (const f of files(join(REPO, "src"))) {
      const text = readFileSync(f, "utf8");
      for (const name of [
        "startMcpSignIn",
        "completeMcpSignIn",
        "createMcpAuthProvider",
        "adaptOAuthProvider",
        "StdioTransport",
        "PipeTransport",
      ])
        expect([f, text.includes(name)]).toEqual([f, false]);
    }
    for (const f of files(join(REPO, "src/features/serve")))
      expect([f, readFileSync(f, "utf8").includes("loopbackRedirectUrl")]).toEqual([f, false]);
  });

  test("T95(g) discovery that points inside: blocked, nothing registered, the host named without a query", async () => {
    const w = await world({
      over: { net: { lookup: lookupTo("10.1.2.3") } },
    });
    w.fake.setResourceMetadata({
      resource: w.fake.url,
      authorization_servers: ["https://internal.test"],
    });
    const out = await w.service.add({ name: "search", url: w.fake.url, via: { kind: "web" } });
    expect(out).toMatchObject({ kind: "failed", code: "blocked" });
    if (out.kind !== "failed") throw new Error("not failed");
    expect(out.message).toContain("internal.test");
    expect(out.message).not.toContain("?");
    expect(w.fake.registrations()).toBe(0);
  });

  test("T95(h) an aborted signal stops it before lookup and request", async () => {
    let lookups = 0;
    let requests = 0;
    const f = createGuardedFetch({
      allowOrigins: [],
      lookup: async () => (lookups++, [{ address: "8.8.8.8", family: 4 }]),
      request: (() => {
        requests++;
        throw new Error("no");
      }) as never,
    });
    const c = new AbortController();
    c.abort();
    expect(f("https://x.test/", { signal: c.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect([lookups, requests]).toEqual([0, 0]);
  });

  test("T95(i) slow DNS: abort, its own limit, a late answer dropped, abort right after the check", async () => {
    let requests = 0;
    const request = (() => {
      requests++;
      throw new Error("no");
    }) as never;
    const never: Lookup = () => new Promise(() => {});
    let t = performance.now();
    const f = createGuardedFetch({ allowOrigins: [], lookup: never, request });
    expect(await settled(f("https://slow.test/", { signal: abortIn(50) }))).toMatchObject({
      name: "AbortError",
    });
    expect(since(t)).toBeLessThan(200);
    t = performance.now();
    const g = createGuardedFetch({
      allowOrigins: [],
      lookup: never,
      request,
      limits: { lookupMs: 100 },
    });
    expect(await settled(g("https://slow.test/"))).toBeInstanceOf(McpNetworkTimeoutError);
    expect(since(t)).toBeLessThan(300);
    const late: Lookup = () => Bun.sleep(100).then(() => [{ address: "127.0.0.1", family: 4 }]);
    const h = createGuardedFetch({
      allowOrigins: [],
      lookup: late,
      request,
      isAllowedAddress: () => true,
    });
    expect(await settled(h("https://late.test/", { signal: abortIn(50) }))).toMatchObject({
      name: "AbortError",
    });
    await Bun.sleep(250);
    expect(requests).toBe(0);
    const c = new AbortController();
    const k = createGuardedFetch({
      allowOrigins: [],
      lookup: lookupTo("127.0.0.1"),
      request,
      isAllowedAddress: () => (c.abort(), true),
    });
    expect(await settled(k("https://x.test/", { signal: c.signal }))).toMatchObject({
      name: "AbortError",
    });
    expect(requests).toBe(0);
  });

  test("T95(j) a stuck TLS handshake or a server that never answers: abort and the connect limit", async () => {
    const tls = await stallTls();
    cleanups.push(() => tls.close());
    const opts = { allowOrigins: [], lookup: lookupTo("127.0.0.1"), isAllowedAddress: () => true };
    let t = performance.now();
    const f = createGuardedFetch(opts);
    expect(
      await f(`https://tls.test:${tls.port}/`, { signal: abortIn(100) }).catch((e: unknown) => e),
    ).toMatchObject({ name: "AbortError" });
    expect(since(t)).toBeLessThan(300);
    await Bun.sleep(50);
    expect(tls.closedSockets()).toBe(1);
    t = performance.now();
    const g = createGuardedFetch({ ...opts, limits: { connectMs: 150 } });
    expect(await g(`https://tls.test:${tls.port}/`).catch((e: unknown) => e)).toBeInstanceOf(
      McpNetworkTimeoutError,
    );
    expect(since(t)).toBeLessThan(1000);
    const m = await fake();
    m.stall("/mcp", "headers");
    t = performance.now();
    const h = createGuardedFetch({ allowOrigins: [m.origin] });
    expect(
      await h(`${m.origin}/mcp`, { method: "POST", body: "{}", signal: abortIn(100) }).catch(
        (e: unknown) => e,
      ),
    ).toMatchObject({ name: "AbortError" });
    expect(since(t)).toBeLessThan(300);
    await Bun.sleep(50);
    expect(m.closedSockets()).toBe(1);
  });

  test("T95(k) a body stuck halfway: abort and the idle limit both end the read", async () => {
    const m = await fake();
    m.stall("/mcp", "body");
    const c = new AbortController();
    const f = createGuardedFetch({ allowOrigins: [m.origin] });
    const res = await f(`${m.origin}/mcp`, { method: "POST", body: "{}", signal: c.signal });
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    const t = performance.now();
    setTimeout(() => c.abort(), 50);
    expect(await reader.read().catch((e: unknown) => e)).toBeInstanceOf(Error);
    expect(since(t)).toBeLessThan(300);
    await Bun.sleep(50);
    expect(m.closedSockets()).toBe(1);
    m.stall("/mcp", "body");
    const g = createGuardedFetch({ allowOrigins: [m.origin], limits: { idleMs: 150 } });
    const res2 = await g(`${m.origin}/mcp`, { method: "POST", body: "{}" });
    const r2 = (res2.body as ReadableStream<Uint8Array>).getReader();
    await r2.read();
    const t2 = performance.now();
    expect(await r2.read().catch((e: unknown) => e)).toBeInstanceOf(Error);
    expect(since(t2)).toBeLessThan(1000);
  });

  test("T95(l) closing the connection stops a call in flight; no POST follows", async () => {
    const w: McpWorld = await world();
    await addActive(w);
    const read = await w.service.host.tools("search", new AbortController().signal);
    const p = await w.service.host.prepare(
      read.binding,
      READ_TOOL.name,
      undefined,
      new AbortController().signal,
    );
    w.fake.stall("tools/call", "body");
    const sending = w.service.host
      .send(p, { q: "x" }, new AbortController().signal)
      .catch((e: unknown) => e);
    while (w.fake.requests("tools/call") === 0) await Bun.sleep(5);
    await Bun.sleep(20);
    expect((await w.service.unlink("search")).kind).toBe("ok");
    expect(((await sending) as Error).name).toBe("McpConnectionClosedError");
    await Bun.sleep(50);
    expect(w.fake.closedSockets()).toBe(1);
    const posts = ["initialize", "tools/list", "tools/call", "notifications/cancelled"].map((m) =>
      w.fake.requests(m),
    );
    await Bun.sleep(1000);
    expect(
      ["initialize", "tools/list", "tools/call", "notifications/cancelled"].map((m) =>
        w.fake.requests(m),
      ),
    ).toEqual(posts);
    expect(rowOf(w)?.status).toBe("needs_auth");
  });
});

export type { FakeMcp };
