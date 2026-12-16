// T85, T94, T70(d): the Plugin page's messages through Dispatch, one page and two.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  parseServer,
  PROTOCOL_VERSION,
  type McpWireOutcome,
  type ServerMessage,
  type WireMcpServer,
} from "@tars/protocol";
import { loadConfig } from "../../../src/features/agent/config.ts";
import { ScriptGate } from "../../../src/features/serve/scripts.ts";
import { Dispatch } from "../../../src/features/serve/dispatch.ts";
import { broadcast, message } from "../../../src/features/serve/remote-frontend.ts";
import { wireLookup } from "../../../src/features/serve/wire.ts";
import { BUILTIN_PLUGINS } from "../../../src/features/plugin/registry.ts";
import { authorize } from "../../fakes/mcp.ts";
import { mcpEngine, rowIn, stopEngines } from "../mcp/engine-fixture.ts";
import { READ_TOOL, WRITE_TOOL } from "../mcp/fixture.ts";
import { CONN_A, CONN_B, manualTimers, recordedLog, testHub, type TestHub } from "./fixture.ts";

afterEach(stopEngines);

let ids = 0;

/** tars serve's Dispatch over an engine with the MCP plugin, its changes broadcast as serve does. */
async function serveOn(o: Parameters<typeof mcpEngine>[0] = {}) {
  const e = await mcpEngine(o);
  const timers = manualTimers(e.h.clock.now().getTime());
  const hub = testHub({ timers, lookup: wireLookup(e.h.db) });
  e.h.onMcpChange = () =>
    broadcast(hub, () => message(hub, "mcp.list.result", { servers: e.h.mcp.list() }));
  const d = new Dispatch({
    db: e.h.db,
    paths: e.h.paths,
    engine: e.h.engine,
    verifier: { verify: async () => ({ ok: true, exp: Number.MAX_SAFE_INTEGER }) },
    hub,
    version: "0.0.1",
    log: recordedLog(),
    now: timers.now,
    sendFrame: () => undefined,
    config: async () => (await loadConfig(e.h.paths)).config,
    reconcile: async () => undefined,
    sleep: async () => undefined,
    changed: () => undefined,
    secrets: e.h.secrets,
    mcp: e.h.mcp,
    scripts: new ScriptGate({
      scriptsDir: e.h.paths.scripts,
      gate: () => {
        throw new Error("no approval in this test");
      },
      now: timers.now,
      log: recordedLog(),
    }),
    env: {},
    warn: () => undefined,
  });
  const send = async (conn: string, kind: string, p: unknown, extra = {}) => {
    const id = `c-${++ids}`;
    await d.onFrame({ t: "msg", conn, m: { v: PROTOCOL_VERSION, id, kind, p, ...extra } });
    return id;
  };
  const ready = async (conn: string) => {
    await d.onFrame({ t: "open", conn, jwt: "good", country: "TW", ua: "Firefox" });
    await send(conn, "hello", {});
  };
  await ready(CONN_A);
  await ready(CONN_B);
  const reply = (conn: string, re: string) => hub.to(conn).find((m) => m.re === re);
  /** An mcp.* request and its mcp.result. */
  const op = async (conn: string, kind: string, p: unknown) => {
    const m = reply(conn, await send(conn, kind, p));
    if (m?.kind !== "mcp.result") throw new Error(`${kind}: ${JSON.stringify(m)}`);
    return m.p as { servers: WireMcpServer[]; outcome: McpWireOutcome };
  };
  /** The last mcp.list.result pushed to `conn`. */
  const pushed = (conn: string) =>
    (hub.to(conn, "mcp.list.result").at(-1)?.p as { servers: WireMcpServer[] } | undefined)
      ?.servers;
  return { e, hub, d, send, reply, op, pushed };
}

const allValid = (hub: TestHub) => {
  const bad = hub.sent.filter((x) => !parseServer(JSON.stringify(x.m)).ok).map((x) => x.m);
  expect(bad).toEqual([]);
};
const reason = (m: ServerMessage | undefined) => (m?.p as { reason?: string } | undefined)?.reason;

/** Follows an mcp.result redirect as the browser would and sends the callback's mcp.signin.complete. */
async function complete(s: Awaited<ReturnType<typeof serveOn>>, conn: string, url: string) {
  const r = await authorize(url);
  return s.op(conn, "mcp.signin.complete", { code: r.code, state: r.state, iss: r.iss });
}

describe("T85 the Plugin page's messages", () => {
  test("plugin.list, mcp.list, add, complete, refresh, reconnect, unlink, remove: each answered with the latest servers", async () => {
    const s = await serveOn({ server: null });
    const pl = s.reply(CONN_A, await s.send(CONN_A, "plugin.list", {}));
    expect(pl?.kind).toBe("plugin.list.result");
    expect(pl?.p).toEqual({ plugins: BUILTIN_PLUGINS.map((p) => ({ ...p, tools: [...p.tools] })) });
    const empty = s.reply(CONN_A, await s.send(CONN_A, "mcp.list", {}));
    expect([empty?.kind, empty?.p]).toEqual(["mcp.list.result", { servers: [] }]);

    const add = await s.op(CONN_A, "mcp.add", {
      name: "search",
      url: s.e.fake.url,
      trusted: true,
    });
    expect(add.outcome.kind).toBe("redirect");
    expect(add.servers.map((v) => [v.name, v.status])).toEqual([["search", "needs_auth"]]);
    // A web sign-in: the redirect URI is app_url's callback, never a loopback one.
    expect(s.e.fake.registeredRedirects().flat()).toEqual([
      "https://app.example.test/mcp/oauth/callback",
    ]);
    const done = await complete(
      s,
      CONN_A,
      (add.outcome as { authorizationUrl: string }).authorizationUrl,
    );
    expect(done.outcome).toEqual({ kind: "ok", server: "search" });
    expect(done.servers[0]?.status).toBe("active");

    s.e.fake.setTools([{ ...READ_TOOL, description: "changed" }, WRITE_TOOL]);
    const re = await s.op(CONN_A, "mcp.reconnect", { server: "search" });
    expect(re.outcome).toEqual({ kind: "ok", server: "search", changed: true });
    const rf = await s.op(CONN_A, "mcp.refresh", { server: "search" });
    expect(rf.outcome.kind).toBe("ok");
    expect(rf.servers[0]?.toolsSha256).not.toBe(done.servers[0]?.toolsSha256);
    const un = await s.op(CONN_A, "mcp.unlink", { server: "search" });
    expect([un.outcome.kind, un.servers[0]?.status]).toEqual(["ok", "needs_auth"]);
    const again = await s.op(CONN_A, "mcp.signin.start", { server: "search" });
    expect(again.outcome.kind).toBe("redirect");
    const rm = await s.op(CONN_A, "mcp.remove", { server: "search" });
    expect([rm.outcome.kind, rm.servers]).toEqual(["ok", []]);
    allValid(s.hub);
  });

  test("a name the service refuses is an outcome, not a NACK", async () => {
    const s = await serveOn({ server: null });
    const out = await s.op(CONN_A, "mcp.add", {
      name: "search",
      url: "http://elsewhere.example/mcp",
      trusted: true,
    });
    expect(out.outcome).toMatchObject({ kind: "failed", code: "invalid" });
  });

  test("a login run out gets auth_expired", async () => {
    const s = await serveOn();
    spyOn(s.hub.registry, "valid").mockReturnValueOnce(false);
    const id = await s.send(CONN_A, "mcp.list", {});
    expect(reason(s.reply(CONN_A, id))).toBe("auth_expired");
  });

  test("mcp.add with a redirectUrl, or trusted false, is bad_message and registers nothing", async () => {
    const s = await serveOn({ server: null });
    for (const p of [
      { name: "search", url: s.e.fake.url, trusted: true, redirectUrl: "http://127.0.0.1:1/x" },
      { name: "search", url: s.e.fake.url, trusted: false },
    ]) {
      const id = await s.send(CONN_A, "mcp.add", p);
      expect(reason(s.reply(CONN_A, id))).toBe("bad_message");
    }
    expect(s.e.fake.registrations()).toBe(0);
    expect(rowIn(s.e)).toBeUndefined();
  });

  test("without [link] app_url mcp.add is failed/config", async () => {
    const s = await serveOn({ server: null, appUrl: null });
    const out = await s.op(CONN_A, "mcp.add", { name: "search", url: s.e.fake.url, trusted: true });
    expect(out.outcome).toMatchObject({ kind: "failed", code: "config" });
    expect(s.e.fake.registrations()).toBe(0);
  });
});

describe("T70(d) no token or code in what serve sends", () => {
  test("mcp.result, mcp.list.result, the database and agent.log hold none of them", async () => {
    const s = await serveOn({ server: null });
    const add = await s.op(CONN_A, "mcp.add", { name: "search", url: s.e.fake.url, trusted: true });
    const r = await authorize((add.outcome as { authorizationUrl: string }).authorizationUrl);
    await s.op(CONN_A, "mcp.signin.complete", { code: r.code, state: r.state, iss: r.iss });
    await s.e.turn([["mcp_call", { server: "search", tool: "web_search", arguments: { q: "x" } }]]);
    const tokens = s.e.h.mcpTokens.map.get(rowIn(s.e)?.id ?? "")?.tokens;
    const secrets = [r.code, tokens?.access_token, tokens?.refresh_token, ...s.e.fake.issued()];
    expect(secrets.every((x) => typeof x === "string" && x.length > 8)).toBe(true);
    const sent = JSON.stringify(s.hub.sent);
    const dump = JSON.stringify(
      s.e.h.db
        .query("SELECT * FROM mcp_servers")
        .all()
        .concat(
          s.e.h.db.query("SELECT * FROM tool_calls").all(),
          s.e.h.db.query("SELECT * FROM items").all(),
        ),
    );
    let log = "";
    try {
      log = readFileSync(s.e.h.paths.agentLog, "utf8");
    } catch {
      // No log written: nothing in it.
    }
    for (const x of secrets) {
      expect(sent).not.toContain(x as string);
      expect(dump).not.toContain(x as string);
      expect(log).not.toContain(x as string);
    }
  });
});

describe("T94 two browsers", () => {
  test("(a) A adds: A gets the redirect, B the pushed list; both lists then agree", async () => {
    const s = await serveOn({ server: null });
    const add = await s.op(CONN_A, "mcp.add", { name: "search", url: s.e.fake.url, trusted: true });
    expect(add.outcome.kind).toBe("redirect");
    expect(s.hub.to(CONN_B, "mcp.result")).toEqual([]);
    expect(s.pushed(CONN_B)?.map((v) => [v.name, v.status])).toEqual([["search", "needs_auth"]]);
    const a = s.reply(CONN_A, await s.send(CONN_A, "mcp.list", {}))?.p;
    const b = s.reply(CONN_B, await s.send(CONN_B, "mcp.list", {}))?.p;
    expect(a).toEqual(b);
  });

  test("(b) B removes and adds the server again while A's card waits: A's approval is refused, nothing called", async () => {
    const s = await serveOn();
    let decide: (d: "approved") => void = () => undefined;
    let asked = () => {};
    const waiting = new Promise<void>((r) => (asked = r));
    s.e.h.frontend.answer = () => {
      asked();
      return new Promise((r) => (decide = r));
    };
    const turn = s.e.turn([
      ["mcp_call", { server: "search", tool: "post_message", arguments: { text: "hi" } }],
    ]);
    await waiting;
    expect((await s.op(CONN_B, "mcp.remove", { server: "search" })).outcome.kind).toBe("ok");
    const add = await s.op(CONN_B, "mcp.add", { name: "search", url: s.e.fake.url, trusted: true });
    await complete(s, CONN_B, (add.outcome as { authorizationUrl: string }).authorizationUrl);
    decide("approved");
    const out = await turn;
    expect(s.e.results(out.convId)[0]?.status).toBe("refused");
    expect(s.e.results(out.convId)[0]?.text).toContain("變了");
    expect(s.e.fake.calls()).toBe(0);
    expect(s.e.calls()).toEqual([{ name: "mcp_call", state: "refused" }]);
  });

  test("(c) A's complete waits on /token while B unlinks: B is ok at once, A stale, no keyring entry", async () => {
    const s = await serveOn();
    await s.op(CONN_A, "mcp.unlink", { server: "search" });
    const start = await s.op(CONN_A, "mcp.signin.start", { server: "search" });
    const r = await authorize((start.outcome as { authorizationUrl: string }).authorizationUrl);
    const held = s.e.fake.hold("/token");
    const a = s.op(CONN_A, "mcp.signin.complete", { code: r.code, state: r.state, iss: r.iss });
    await held.arrived;
    const b = await s.op(CONN_B, "mcp.unlink", { server: "search" });
    expect(b.outcome.kind).toBe("ok");
    held();
    expect((await a).outcome).toMatchObject({ kind: "failed", code: "stale" });
    const id = rowIn(s.e)?.id ?? "";
    expect(s.e.h.mcpTokens.map.has(id)).toBe(false);
    expect(rowIn(s.e)?.status).toBe("needs_auth");
    for (const conn of [CONN_A, CONN_B])
      expect(s.pushed(conn)?.map((v) => v.status)).toEqual(["needs_auth"]);
  });

  test("(d) A and B remove at once: one ok, one not_found, the keyring deleted once", async () => {
    const s = await serveOn();
    const id = rowIn(s.e)?.id ?? "";
    const [a, b] = await Promise.all([
      s.op(CONN_A, "mcp.remove", { server: "search" }),
      s.op(CONN_B, "mcp.remove", { server: "search" }),
    ]);
    const kinds = [a.outcome, b.outcome].map((o) => (o.kind === "failed" ? o.code : o.kind));
    expect(kinds.sort()).toEqual(["not_found", "ok"]);
    expect(s.e.h.mcpTokens.writes.filter((w) => w === `delete mcp:${id}`)).toHaveLength(1);
  });

  test("(e) B refreshes while A's read-only call is in flight: it finishes; the next call is on the new generation", async () => {
    const s = await serveOn();
    const generation = rowIn(s.e)?.generation ?? 0;
    const held = s.e.fake.hold("tools/call");
    const read = [
      "mcp_call",
      { server: "search", tool: "web_search", arguments: { q: "x" } },
    ] as const;
    const turn = s.e.turn([read]);
    await held.arrived;
    s.e.fake.setTools([{ ...READ_TOOL, description: "new words" }, WRITE_TOOL]);
    expect((await s.op(CONN_B, "mcp.refresh", { server: "search" })).outcome.kind).toBe("ok");
    held();
    const out = await turn;
    expect(s.e.results(out.convId)[0]?.status).toBe("done");
    expect(s.e.fake.calls()).toBe(1);
    expect(rowIn(s.e)?.generation).toBe(generation + 1);
    const next = await s.e.turn([read], { convId: out.convId });
    expect(s.e.results(next.convId)[1]?.status).toBe("done");
    expect(s.e.fake.calls()).toBe(2);
  });

  test("(f) a sign-in that fails after its seq was handed out: the push says not pending; A's old code is stale", async () => {
    const s = await serveOn({ server: null });
    const add = await s.op(CONN_A, "mcp.add", { name: "search", url: s.e.fake.url, trusted: true });
    expect(add.servers.find((v) => v.name === "search")?.signInPending).toBe(true);
    const r = await authorize((add.outcome as { authorizationUrl: string }).authorizationUrl);
    s.e.fake.redirect("/register", "https://elsewhere.example/register");
    // Nothing is in the keyring before a completed sign-in: B's start registers again and fails.
    const b = await s.op(CONN_B, "mcp.signin.start", { server: "search" });
    expect(b.outcome).toMatchObject({ kind: "failed" });
    expect(s.pushed(CONN_A)?.find((v) => v.name === "search")?.signInPending).toBe(false);
    const a = await s.op(CONN_A, "mcp.signin.complete", {
      code: r.code,
      state: r.state,
      iss: r.iss,
    });
    expect(a.outcome).toMatchObject({ kind: "failed", code: "stale" });
    expect(s.e.fake.codeGrants()).toBe(0);
  });
});
