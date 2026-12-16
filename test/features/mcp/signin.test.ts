// T71: the web sign-in through createMcpService and the fake server.
import { afterEach, describe, expect, test } from "bun:test";
import { authorize } from "../../fakes/mcp.ts";
import { toolsSha256 } from "../../../src/features/mcp/pin.ts";
import { APP, CALLBACK, mcpWorld, READ_TOOL, rowOf, WRITE_TOOL, type McpWorld } from "./fixture.ts";

let w: McpWorld;
afterEach(async () => {
  await w.service.close();
  await w.fake.close();
});

const startWeb = async (world: McpWorld) => {
  const out = await world.service.add({
    name: "search",
    url: world.fake.url,
    via: { kind: "web" },
  });
  if (out.kind !== "redirect") throw new Error(JSON.stringify(out));
  return out;
};

describe("T71 web sign-in", () => {
  test("T71(a) add redirects to /authorize with an S256 challenge; /register got the https callback", async () => {
    w = await mcpWorld();
    const out = await startWeb(w);
    const url = new URL(out.authorizationUrl);
    expect(url.origin + url.pathname).toBe(`${w.fake.origin}/authorize`);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBeTruthy();
    expect(w.fake.registeredRedirects()).toEqual([[CALLBACK]]);
  });

  test("T71(b) completing it: active, pinned, summary, keyring holds tokens and client only", async () => {
    w = await mcpWorld();
    w.fake.setInstructions("網路搜尋\n第二行");
    const out = await startWeb(w);
    const r = await authorize(out.authorizationUrl);
    expect(await w.service.signInComplete({ code: r.code, state: r.state, iss: r.iss })).toEqual({
      kind: "ok",
      server: "search",
    });
    const row = rowOf(w);
    expect(row?.status).toBe("active");
    expect(row?.pinned_tools_sha256).toBe(toolsSha256([READ_TOOL, WRITE_TOOL]));
    expect(row?.summary).toBe("網路搜尋");
    expect(w.service.list()[0]?.signInPending).toBe(false);
    const saved = w.tokens.map.get(row?.id as string);
    expect(saved?.tokens?.access_token).toBeTruthy();
    expect(saved?.clientInformation).toBeTruthy();
    expect(saved).not.toHaveProperty("codeVerifier");
    expect(saved).not.toHaveProperty("oauthState");
  });

  test("T71(c) a wrong state is state", async () => {
    w = await mcpWorld();
    const out = await startWeb(w);
    const r = await authorize(out.authorizationUrl);
    const done = await w.service.signInComplete({ code: r.code, state: "nope", iss: r.iss });
    expect(done).toMatchObject({ kind: "failed", code: "state" });
  });

  test("T71(d) a wrong iss is auth and the keyring has no token", async () => {
    w = await mcpWorld();
    const out = await startWeb(w);
    const r = await authorize(out.authorizationUrl);
    const done = await w.service.signInComplete({
      code: r.code,
      state: r.state,
      iss: "https://evil.example",
    });
    expect(done).toMatchObject({ kind: "failed", code: "auth" });
    expect(w.tokens.map.get(rowOf(w)?.id as string)?.tokens).toBeUndefined();
    expect(w.fake.codeGrants()).toBe(0);
  });

  test("T71(e) error=access_denied is denied, and nothing is pending", async () => {
    w = await mcpWorld();
    const out = await startWeb(w);
    const state = new URL(out.authorizationUrl).searchParams.get("state") as string;
    expect(w.service.list()[0]?.signInPending).toBe(true);
    const done = await w.service.signInComplete({ state, error: "access_denied" });
    expect(done).toMatchObject({ kind: "failed", code: "denied" });
    expect(w.service.list()[0]?.signInPending).toBe(false);
  });

  test("T71(f) after 16 minutes it is expired", async () => {
    w = await mcpWorld();
    const out = await startWeb(w);
    const r = await authorize(out.authorizationUrl);
    w.clock.now += 16 * 60_000;
    const done = await w.service.signInComplete({ code: r.code, state: r.state, iss: r.iss });
    expect(done).toMatchObject({ kind: "failed", code: "expired" });
  });

  test("T71(g) the same response a second time is state, whether the first failed or not", async () => {
    w = await mcpWorld();
    const first = await startWeb(w);
    const iss = { ...(await authorize(first.authorizationUrl)), iss: "https://evil.example" };
    const refused = { code: iss.code, state: iss.state, iss: iss.iss };
    expect(await w.service.signInComplete(refused)).toMatchObject({ kind: "failed", code: "auth" });
    expect(await w.service.signInComplete(refused)).toMatchObject({
      kind: "failed",
      code: "state",
    });
    const out = await w.service.signInStart("search", { kind: "web" });
    if (out.kind !== "redirect") throw new Error(JSON.stringify(out));
    const r = await authorize(out.authorizationUrl);
    const resp = { code: r.code, state: r.state, iss: r.iss };
    expect((await w.service.signInComplete(resp)).kind).toBe("ok");
    expect(await w.service.signInComplete(resp)).toMatchObject({ kind: "failed", code: "state" });
  });

  test("T71(h) the callback comes from [link] app_url; none, or a foreign loopback, registers nothing", async () => {
    w = await mcpWorld();
    await startWeb(w);
    expect(w.fake.registeredRedirects()).toEqual([[`${APP}/mcp/oauth/callback`]]);
    await w.service.close();
    await w.fake.close();

    w = await mcpWorld({ appUrl: null });
    const out = await w.service.add({ name: "search", url: w.fake.url, via: { kind: "web" } });
    expect(out).toMatchObject({ kind: "failed", code: "config" });
    expect(w.fake.registrations()).toBe(0);
    const loop = await w.service.signInStart("search", {
      kind: "loopback",
      redirectUrl: "https://attacker.example/mcp/oauth/callback",
    });
    expect(loop).toMatchObject({ kind: "failed", code: "invalid" });
    expect(w.fake.registrations()).toBe(0);
  });

  test("T71(i) two identical completions at once: one ok, one state, one code grant", async () => {
    w = await mcpWorld();
    const out = await startWeb(w);
    const r = await authorize(out.authorizationUrl);
    const resp = { code: r.code, state: r.state, iss: r.iss };
    const both = await Promise.all([
      w.service.signInComplete(resp),
      w.service.signInComplete(resp),
    ]);
    expect(both.map((o) => (o.kind === "failed" ? o.code : o.kind)).toSorted()).toEqual([
      "ok",
      "state",
    ]);
    expect(w.fake.codeGrants()).toBe(1);
  });
});
