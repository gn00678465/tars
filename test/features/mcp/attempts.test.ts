// T97: sign-in attempts that overlap. Every flow that completes passes the fake /token's PKCE check.
import { afterEach, describe, expect, test } from "bun:test";
import { authorize } from "../../fakes/mcp.ts";
import type { McpOutcome } from "../../../src/features/mcp/service.ts";
import * as store from "../../../src/features/mcp/store.ts";
import { mcpWorld, rowOf, type McpWorld } from "./fixture.ts";

let w: McpWorld;
afterEach(async () => {
  await w.service.close();
  await w.fake.close();
});

const url = (o: McpOutcome) => {
  if (o.kind !== "redirect") throw new Error(JSON.stringify(o));
  return o.authorizationUrl;
};
const complete = async (o: McpOutcome) => {
  const r = await authorize(url(o));
  return { r, done: () => w.service.signInComplete({ code: r.code, state: r.state, iss: r.iss }) };
};
const sets = () => w.tokens.writes.filter((x) => x.startsWith("set")).length;
const pending = () => w.service.list()[0]?.signInPending;
const keyringToken = () => w.tokens.map.get(rowOf(w)?.id as string)?.tokens?.access_token;
/** A server row with no sign-in started yet. */
const bare = async () => {
  w = await mcpWorld({ appUrl: null });
  await w.service.add({ name: "search", url: w.fake.url, via: { kind: "web" } });
  await w.service.close();
  w.restart({ config: () => ({ app_url: "https://app.example.test" }) });
};

describe("T97 sign-in attempts", () => {
  test("T97(a) started together: the later allocation wins, the earlier is stale", async () => {
    await bare();
    const hold = w.fake.hold("/register");
    const a = w.service.signInStart("search", { kind: "web" });
    await hold.arrived;
    const b = await w.service.signInStart("search", { kind: "web" });
    hold();
    expect(await a).toMatchObject({ kind: "failed", code: "stale" });
    const fb = await complete(b);
    expect(await fb.done()).toEqual({ kind: "ok", server: "search" });
    expect(rowOf(w)?.status).toBe("active");
    expect(w.fake.codeGrants()).toBe(1);
  });

  test("T97(b) started one after the other: only the later link completes", async () => {
    await bare();
    const a = await w.service.signInStart("search", { kind: "web" });
    const b = await w.service.signInStart("search", { kind: "web" });
    const fa = await complete(a);
    expect(await fa.done()).toMatchObject({ kind: "failed", code: "state" });
    expect(w.fake.codeGrants()).toBe(0);
    const fb = await complete(b);
    expect((await fb.done()).kind).toBe("ok");
  });

  test("T97(c) claimed, but a newer start was allocated before the exchange: stale, no code sent", async () => {
    await bare();
    const fa = await complete(await w.service.signInStart("search", { kind: "web" }));
    const hold = w.fake.hold("/register");
    const b = w.service.signInStart("search", { kind: "web" });
    await hold.arrived;
    expect(await fa.done()).toMatchObject({ kind: "failed", code: "stale" });
    expect(w.fake.codeGrants()).toBe(0);
    hold();
    const fb = await complete(await b);
    expect((await fb.done()).kind).toBe("ok");
    expect(rowOf(w)?.status).toBe("active");
    expect(w.fake.codeGrants()).toBe(1);
    expect(keyringToken()).toBe(w.fake.issued().at(-1));
    expect(pending()).toBe(false);
  });

  test("T97(d) a newer start registered while the older exchanges its code: the older is stale", async () => {
    await bare();
    const fa = await complete(await w.service.signInStart("search", { kind: "web" }));
    const hold = w.fake.hold("/token");
    const aDone = fa.done();
    await hold.arrived;
    const b = await w.service.signInStart("search", { kind: "web" });
    const before = sets();
    hold();
    expect(await aDone).toMatchObject({ kind: "failed", code: "stale" });
    expect(sets()).toBe(before);
    expect(rowOf(w)?.status).toBe("needs_auth");
    expect(pending()).toBe(true);
    const fb = await complete(b);
    expect((await fb.done()).kind).toBe("ok");
    expect(rowOf(w)?.status).toBe("active");
    expect(keyringToken()).toBe(w.fake.issued().at(-1));
    expect(pending()).toBe(false);
  });

  test("T97(e) unlinked between the claim and the first check: stale, no code sent", async () => {
    let releaseClaim = () => {};
    let claimed = () => {};
    const atClaim = new Promise<void>((r) => (claimed = r));
    w = await mcpWorld({
      over: {
        afterClaim: () => {
          claimed();
          return new Promise<void>((r) => (releaseClaim = r));
        },
      },
    });
    const fa = await complete(
      await w.service.add({ name: "search", url: w.fake.url, via: { kind: "web" } }),
    );
    const aDone = fa.done();
    await atClaim;
    expect(rowOf(w)?.auth_epoch).toBe(0);
    expect((await w.service.unlink("search")).kind).toBe("ok");
    expect(rowOf(w)?.auth_epoch).toBe(1);
    expect(rowOf(w)?.status).toBe("needs_auth");
    releaseClaim();
    expect(await aDone).toMatchObject({ kind: "failed", code: "stale" });
    expect(w.fake.codeGrants()).toBe(0);
  });

  test("T97(f) an older start that ends late changes nothing", async () => {
    await bare();
    const hold = w.fake.hold("/register");
    const a = w.service.signInStart("search", { kind: "web" });
    await hold.arrived;
    const fb = await complete(await w.service.signInStart("search", { kind: "web" }));
    expect((await fb.done()).kind).toBe("ok");
    const before = sets();
    hold();
    expect(await a).toMatchObject({ kind: "failed", code: "stale" });
    expect(sets()).toBe(before);
    expect(pending()).toBe(false);
  });

  test("T97(g) after the service is rebuilt an old link is state", async () => {
    await bare();
    const fa = await complete(await w.service.signInStart("search", { kind: "web" }));
    await w.service.close();
    w.restart({ config: () => ({ app_url: "https://app.example.test" }) });
    expect(await fa.done()).toMatchObject({ kind: "failed", code: "state" });
    expect(w.fake.codeGrants()).toBe(0);
    expect(rowOf(w)?.status).toBe("needs_auth");
  });

  test("T97(h) the keyring write fails: keyring, nothing in the database moves", async () => {
    await bare();
    const fa = await complete(await w.service.signInStart("search", { kind: "web" }));
    w.tokens.failPut = true;
    expect(await fa.done()).toMatchObject({ kind: "failed", code: "keyring" });
    const row = rowOf(w) as store.McpServerRow;
    expect(row.status).toBe("needs_auth");
    expect([row.auth_epoch, row.generation]).toEqual([0, 0]);
    expect(row.pinned_tools_sha256).toBeNull();
  });
});
