// T70: the keyring, refreshes, and operations that race them.
import { afterEach, describe, expect, test } from "bun:test";
import { authorize } from "../../fakes/mcp.ts";
import { keyringTokens } from "../../../src/features/mcp/tokens.ts";
import * as store from "../../../src/features/mcp/store.ts";
import { fakeSecrets } from "../../helpers.ts";
import { addActive, mcpWorld, rowOf, type McpWorld } from "./fixture.ts";

let w: McpWorld;
afterEach(async () => {
  await w.service.close();
  await w.fake.close();
});

const signal = () => new AbortController().signal;

describe("T70 tokens and concurrency", () => {
  test("T70(a) the keyring store only touches mcp:<id>", async () => {
    w = await mcpWorld();
    const secrets = fakeSecrets();
    const names: string[] = [];
    const watched = {
      get: (n: Parameters<typeof secrets.get>[0]) => (names.push(n), secrets.get(n)),
      set: (n: Parameters<typeof secrets.set>[0], v: string) => (names.push(n), secrets.set(n, v)),
      delete: (n: Parameters<typeof secrets.delete>[0]) => (names.push(n), secrets.delete(n)),
    };
    const t = keyringTokens(watched);
    await t.put("abc", { serverUrl: "https://x.test/", oauthState: "s", codeVerifier: "v" });
    expect(await t.load("abc")).toEqual({ serverUrl: "https://x.test/" });
    await t.forget("abc");
    expect(new Set(names)).toEqual(new Set(["mcp:abc"]));
    expect(secrets.entries.size).toBe(0);
  });

  test("T70(b) two requests rejected with 401 together refresh once", async () => {
    w = await mcpWorld();
    await addActive(w);
    await w.service.host.tools("search", signal());
    w.fake.expireTokens();
    const before = w.fake.refreshGrants();
    await Promise.all([
      w.service.host.tools("search", signal()),
      w.service.host.tools("search", signal()),
    ]);
    expect(w.fake.refreshGrants() - before).toBe(1);
  });

  test("T70(c) unlink and remove delete the keyring item", async () => {
    w = await mcpWorld();
    const row = await addActive(w);
    expect(w.tokens.map.has(row.id)).toBe(true);
    expect(await w.service.unlink("search")).toEqual({ kind: "ok", server: "search" });
    expect(w.tokens.map.has(row.id)).toBe(false);
    const r2 = await addActive(w, "other", `${w.fake.origin}/mcp?x=2`);
    expect(await w.service.remove("other")).toEqual({ kind: "ok", server: "other" });
    expect(w.tokens.map.has(r2.id)).toBe(false);
    expect(rowOf(w, "other")).toBeUndefined();
  });

  test("T70(e) unlink while a sign-in exchanges its code: unlink does not wait, the sign-in is stale", async () => {
    w = await mcpWorld();
    const out = await w.service.add({ name: "search", url: w.fake.url, via: { kind: "web" } });
    if (out.kind !== "redirect") throw new Error("no redirect");
    const r = await authorize(out.authorizationUrl);
    const hold = w.fake.hold("/token");
    const completing = w.service.signInComplete({ code: r.code, state: r.state, iss: r.iss });
    await hold.arrived;
    expect(await w.service.unlink("search")).toEqual({ kind: "ok", server: "search" });
    hold();
    expect(await completing).toMatchObject({ kind: "failed", code: "stale" });
    const row = rowOf(w);
    expect(w.tokens.map.has(row?.id as string)).toBe(false);
    expect(row?.status).toBe("needs_auth");
  });

  test("T70(e) remove while a refresh waits to save: the save is refused, nothing comes back", async () => {
    w = await mcpWorld();
    const row = await addActive(w);
    await w.service.host.tools("search", signal());
    w.fake.expireTokens();
    const release = w.tokens.holdSave();
    const reading = w.service.host.tools("search", signal()).catch((e: unknown) => e);
    await release.arrived;
    expect(await w.service.remove("search")).toEqual({ kind: "ok", server: "search" });
    release();
    expect(await reading).toBeInstanceOf(Error);
    expect(w.tokens.map.has(row.id)).toBe(false);
    expect(rowOf(w)).toBeUndefined();
  });

  test("T70(f) a keyring that cannot delete: no success, and remove can be tried again", async () => {
    w = await mcpWorld();
    await addActive(w);
    w.tokens.failDelete = true;
    expect(await w.service.unlink("search")).toMatchObject({ kind: "failed", code: "keyring" });
    expect(rowOf(w)?.status).toBe("needs_auth");
    expect(rowOf(w)?.last_error).toContain("mcp:");
    expect(await w.service.remove("search")).toMatchObject({ kind: "failed", code: "keyring" });
    expect(rowOf(w)).toBeDefined();
    w.tokens.failDelete = false;
    expect(await w.service.remove("search")).toEqual({ kind: "ok", server: "search" });
    expect(rowOf(w)).toBeUndefined();
  });

  test("T70(g) signInStart never uses the stored refresh token, and writes no keyring item", async () => {
    w = await mcpWorld();
    const row = await addActive(w);
    const old = w.tokens.map.get(row.id)?.tokens?.access_token;
    store.markNeedsAuth(w.db, row.id, "授權已過期", w.clock.now);
    const grants = w.fake.refreshGrants();
    const writes = w.tokens.writes.length;
    const out = await w.service.signInStart("search", { kind: "web" });
    if (out.kind !== "redirect") throw new Error(JSON.stringify(out));
    expect(w.fake.refreshGrants()).toBe(grants);
    expect(w.tokens.writes.length).toBe(writes);
    const r = await authorize(out.authorizationUrl);
    expect(
      (await w.service.signInComplete({ code: r.code, state: r.state, iss: r.iss })).kind,
    ).toBe("ok");
    const now = w.tokens.map.get(row.id)?.tokens?.access_token;
    expect(now).toBeTruthy();
    expect(now).not.toBe(old);
    expect(now).toBe(w.fake.issued().at(-1));
  });
});
