// T72, T78(a), T96: refresh and signing in again, a call cut off, an expired session and a 401
// that must not send tools/call twice.
import { afterEach, describe, expect, test } from "bun:test";
import type { McpOAuthState } from "@earendil-works/pi-mcp/oauth";
import { INTERRUPTED } from "../../../src/features/agent/reconcile.ts";
import type { McpApprovalFields } from "../../../src/features/agent/types.ts";
import { mcpEngine, rowIn, signInAgain, stopEngines, type McpEngine } from "./engine-fixture.ts";
import { READ_TOOL, WRITE_TOOL } from "./fixture.ts";

afterEach(stopEngines);

const READ = ["mcp_call", { server: "search", tool: "web_search", arguments: { q: "x" } }] as const;

/** The keyring's entry for `search`, as tars last saved it. */
const saved = (e: McpEngine) => e.h.mcpTokens.map.get(rowIn(e)?.id ?? "") as McpOAuthState;
/** The access token reads as expired here, whatever the server thinks. */
const expireHere = (e: McpEngine) => {
  saved(e).tokensExpireAt = Date.now() - 1000;
};
const reasonsOf = (e: McpEngine) =>
  (e.h.frontend.approvals[0]?.fields as McpApprovalFields | undefined)?.reasons;
const listOnce = (e: McpEngine) => e.h.mcp.host.tools("search", new AbortController().signal);

describe("T72 refreshing, and signing in again", () => {
  test("(a) an expired access token is refreshed before the call; the new refresh token is saved", async () => {
    const e = await mcpEngine();
    const before = saved(e).tokens?.refresh_token;
    expireHere(e);
    const out = await e.turn([READ]);
    expect(e.results(out.convId)[0]?.status).toBe("done");
    expect(e.fake.refreshGrants()).toBe(1);
    expect(saved(e).tokens?.refresh_token).not.toBe(before);
  });

  test("(b)–(d) a revoked refresh: failed, needs_auth, the pin kept; signed in again to new tools, the pin still old; refreshed definitions", async () => {
    let e: McpEngine | undefined;
    let revoke = false;
    const faults = async (at: string) => {
      if (at !== "execute" || !revoke || e === undefined) return;
      revoke = false;
      expireHere(e);
      e.fake.revokeRefresh();
    };
    e = await mcpEngine({ engine: { faults } });
    const pin = rowIn(e)?.pinned_tools_sha256;
    revoke = true;
    const b = await e.turn([READ]);
    const [r] = e.results(b.convId);
    expect(r?.status).toBe("failed");
    expect(r?.text).toContain("授權已過期");
    expect(rowIn(e)?.status).toBe("needs_auth");
    expect(rowIn(e)?.pinned_tools_sha256).toBe(pin);

    // (c) The server's tools changed meanwhile: the pin stays, so the read-only call asks.
    e.fake.setTools([{ ...READ_TOOL, description: "Search, differently." }, WRITE_TOOL]);
    await signInAgain(e.h.mcp, "search");
    expect(rowIn(e)?.status).toBe("active");
    expect(rowIn(e)?.pinned_tools_sha256).toBe(pin);
    await e.turn([READ]);
    expect(reasonsOf(e)).toEqual(["changed"]);

    // (d) The owner takes the new definitions: the same call runs with no card.
    const generation = rowIn(e)?.generation ?? 0;
    expect(await e.h.mcp.refreshDefinitions("search")).toEqual({ kind: "ok", server: "search" });
    expect(rowIn(e)?.pinned_tools_sha256).not.toBe(pin);
    expect(rowIn(e)?.generation).toBe(generation + 1);
    await e.turn([READ]);
    expect(e.h.frontend.approvals).toHaveLength(1);
  });

  test("(e) reconnecting never moves the pin", async () => {
    const e = await mcpEngine();
    const was = rowIn(e);
    e.fake.setTools([{ ...READ_TOOL, description: "Search, differently." }, WRITE_TOOL]);
    e.fake.failNext("tools/list");
    const a = await e.turn([READ]);
    expect(e.results(a.convId)[0]?.status).toBe("refused");
    expect(rowIn(e)?.last_error).not.toBeNull();
    expect(await e.h.mcp.reconnect("search")).toMatchObject({ kind: "ok", changed: true });
    const now = rowIn(e);
    expect(now?.last_error).toBeNull();
    expect([now?.pinned_tools_sha256, now?.summary, now?.generation]).toEqual([
      was?.pinned_tools_sha256,
      was?.summary,
      was?.generation,
    ]);
    await e.turn([READ]);
    expect(reasonsOf(e)).toEqual(["changed"]);
  });

  test("(f) reconnect wants active, a sign-in wants needs_auth", async () => {
    const e = await mcpEngine();
    expect(await e.h.mcp.signInStart("search", { kind: "web" })).toMatchObject({
      kind: "failed",
      code: "state",
    });
    await e.h.mcp.unlink("search");
    expect(await e.h.mcp.reconnect("search")).toMatchObject({ kind: "failed", code: "state" });
  });
});

describe("T78(a) a call cut off", () => {
  test("aborting the turn mid-call: interrupted, and the server is told", async () => {
    const e = await mcpEngine();
    const held = e.fake.hold("tools/call");
    const ctl = new AbortController();
    const turn = e.turn([READ], { signal: ctl.signal });
    await held.arrived;
    ctl.abort();
    const out = await turn;
    held();
    expect(e.results(out.convId)[0]).toEqual({ text: INTERRUPTED, status: "interrupted" });
    expect(e.calls()).toEqual([{ name: "mcp_call", state: "interrupted" }]);
    for (let i = 0; i < 50 && e.fake.cancels().length === 0; i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(e.fake.cancels()).toHaveLength(1);
  });
});

describe("T96 an expired session, and a 401", () => {
  test("(a) tools/call on an expired session: interrupted, never sent again; the next call starts a session", async () => {
    const e = await mcpEngine();
    e.fake.expireSession("tools/call");
    const a = await e.turn([READ]);
    expect(e.results(a.convId)[0]).toEqual({ text: INTERRUPTED, status: "interrupted" });
    expect(e.fake.requests("tools/call")).toBe(1);
    expect(e.fake.calls()).toBe(0);
    const inits = e.fake.requests("initialize");
    const b = await e.turn([READ], { convId: a.convId });
    expect(e.results(b.convId)[1]?.status).toBe("done");
    expect(e.fake.requests("initialize")).toBe(inits + 1);
  });

  test("(b) tools/list on an expired session: one new session, read again", async () => {
    const e = await mcpEngine();
    const [inits, lists] = [e.fake.requests("initialize"), e.fake.requests("tools/list")];
    e.fake.expireSession("tools/list");
    await listOnce(e);
    expect(e.fake.requests("initialize") - inits).toBe(2);
    expect(e.fake.requests("tools/list") - lists).toBe(2);
  });

  test("(c) tools/call refused with 401 or a 403 for more scope: sent once, interrupted, needs_auth", async () => {
    const e = await mcpEngine();
    e.fake.failAfterRun("tools/call", 401, 'Bearer error="invalid_token"');
    const a = await e.turn([READ]);
    expect(e.results(a.convId)[0]).toEqual({ text: INTERRUPTED, status: "interrupted" });
    expect([e.fake.requests("tools/call"), e.fake.calls()]).toEqual([1, 1]);
    expect(rowIn(e)?.status).toBe("needs_auth");
    expect(rowIn(e)?.last_error).toContain("HTTP 401");
    expect(e.fake.refreshGrants()).toBe(0);

    await signInAgain(e.h.mcp, "search");
    e.fake.failAfterRun("tools/call", 403, 'Bearer error="insufficient_scope", scope="x"');
    const b = await e.turn([READ]);
    expect(e.results(b.convId)[0]).toEqual({ text: INTERRUPTED, status: "interrupted" });
    expect([e.fake.requests("tools/call"), e.fake.calls()]).toEqual([2, 2]);
    expect(rowIn(e)?.status).toBe("needs_auth");
    expect(rowIn(e)?.last_error).toContain("HTTP 403");
  });

  test("(d) requests with no side effect recover after a 401: refreshed, sent again", async () => {
    const e = await mcpEngine();
    e.fake.expireTokens();
    // A new process: no connection yet.
    await e.h.restart();
    const inits = e.fake.requests("initialize");
    await listOnce(e);
    expect(e.fake.requests("initialize") - inits).toBe(2);
    expect(e.fake.refreshGrants()).toBe(1);
    const out = await e.turn([READ]);
    expect(e.results(out.convId)[0]?.status).toBe("done");
    expect([e.fake.requests("tools/call"), e.fake.calls()]).toEqual([1, 1]);
    expect(rowIn(e)?.status).toBe("active");
  });

  test("(e) tools/list answered 401: refreshed, sent again", async () => {
    const e = await mcpEngine();
    const lists = e.fake.requests("tools/list");
    e.fake.failAfterRun("tools/list", 401);
    await listOnce(e);
    expect(e.fake.requests("tools/list") - lists).toBe(2);
    expect(e.fake.refreshGrants()).toBe(1);
  });
});
