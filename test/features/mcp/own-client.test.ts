// The owner's own OAuth client, for servers without DCR: kept as mcp-client:<id> in the keyring,
// used in place of registration, kept by an unlink and deleted by a removal.
import { afterEach, expect, test } from "bun:test";
import { authorize } from "../../fakes/mcp.ts";
import { APP, CALLBACK, mcpWorld, rowOf, type McpWorld } from "./fixture.ts";

let w: McpWorld;
afterEach(async () => {
  await w.service.close();
  await w.fake.close();
});

const CLIENT = { clientId: "owner-client", clientSecret: "s3cret" };

async function addOwn(
  world: McpWorld,
  client: { clientId: string; clientSecret?: string } = CLIENT,
) {
  world.fake.preRegister(client.clientId, [CALLBACK], client.clientSecret);
  const out = await world.service.add({
    name: "search",
    url: world.fake.url,
    client,
    via: { kind: "web" },
  });
  if (out.kind !== "redirect") throw new Error(JSON.stringify(out));
  return out;
}

test("a server added with the owner's client signs in with it: no /register, the secret at /token", async () => {
  w = await mcpWorld();
  const out = await addOwn(w);
  const url = new URL(out.authorizationUrl);
  expect(url.searchParams.get("client_id")).toBe("owner-client");
  expect(url.searchParams.get("redirect_uri")).toBe(CALLBACK);
  expect(w.fake.registrations()).toBe(0);
  const r = await authorize(out.authorizationUrl);
  expect(await w.service.signInComplete({ code: r.code, state: r.state, iss: r.iss })).toEqual({
    kind: "ok",
    server: "search",
  });
  const row = rowOf(w);
  expect(row?.status).toBe("active");
  expect(w.fake.tokenClients()).toEqual([{ id: "owner-client", secret: "s3cret" }]);
  // The client is its own keyring item; the credentials item holds no copy of it.
  expect(w.tokens.clients.get(row?.id as string)).toEqual(CLIENT);
  expect(w.tokens.map.get(row?.id as string)?.clientInformation).toBeUndefined();
  expect(w.tokens.writes[0]).toBe(`set mcp-client:${row?.id}`);
});

test("a public client: the id alone, no secret sent", async () => {
  w = await mcpWorld();
  const out = await addOwn(w, { clientId: "public-client" });
  const r = await authorize(out.authorizationUrl);
  await w.service.signInComplete({ code: r.code, state: r.state, iss: r.iss });
  expect(rowOf(w)?.status).toBe("active");
  expect(w.fake.tokenClients()).toEqual([{ id: "public-client" }]);
});

test("a refresh uses the owner's client too", async () => {
  w = await mcpWorld();
  w.fake.setTokenExpiry(1);
  const out = await addOwn(w);
  const r = await authorize(out.authorizationUrl);
  await w.service.signInComplete({ code: r.code, state: r.state, iss: r.iss });
  w.clock.now += 60_000;
  await Bun.sleep(1100);
  await w.service.host.tools("search", new AbortController().signal);
  expect(w.fake.refreshGrants()).toBeGreaterThan(0);
  expect(new Set(w.fake.tokenClients().map((c) => `${c.id}:${c.secret}`))).toEqual(
    new Set(["owner-client:s3cret"]),
  );
});

test("unlink keeps the client, so signing in again needs nothing typed; remove deletes it", async () => {
  w = await mcpWorld();
  const out = await addOwn(w);
  const r = await authorize(out.authorizationUrl);
  await w.service.signInComplete({ code: r.code, state: r.state, iss: r.iss });
  const id = rowOf(w)?.id as string;

  expect((await w.service.unlink("search")).kind).toBe("ok");
  expect(w.tokens.map.has(id)).toBe(false);
  expect(w.tokens.clients.get(id)).toEqual(CLIENT);
  const again = await w.service.signInStart("search", { kind: "web" });
  if (again.kind !== "redirect") throw new Error(JSON.stringify(again));
  expect(new URL(again.authorizationUrl).searchParams.get("client_id")).toBe("owner-client");
  expect(w.fake.registrations()).toBe(0);

  expect((await w.service.remove("search")).kind).toBe("ok");
  expect(w.tokens.clients.has(id)).toBe(false);
  expect(w.tokens.writes).toContain(`delete mcp-client:${id}`);
  expect(rowOf(w)).toBeUndefined();
});

test("a keyring that refuses the client adds nothing", async () => {
  w = await mcpWorld();
  w.tokens.failPut = true;
  const out = await w.service.add({
    name: "search",
    url: w.fake.url,
    client: CLIENT,
    via: { kind: "web" },
  });
  expect(out).toMatchObject({ kind: "failed", code: "keyring", server: "search" });
  expect(rowOf(w)).toBeUndefined();
  expect(w.changes.n).toBe(0);
});

test("an empty id or secret, or one past 512 characters, is invalid and writes nothing", async () => {
  w = await mcpWorld();
  for (const client of [
    { clientId: "" },
    { clientId: "x".repeat(513) },
    { clientId: "id", clientSecret: "" },
    { clientId: "id", clientSecret: "x".repeat(513) },
  ]) {
    const out = await w.service.add({
      name: "search",
      url: w.fake.url,
      client,
      via: { kind: "web" },
    });
    expect(out).toMatchObject({ kind: "failed", code: "invalid" });
  }
  expect(w.tokens.writes).toEqual([]);
  expect(rowOf(w)).toBeUndefined();
});

test("without a client the server still registers by DCR", async () => {
  w = await mcpWorld();
  const out = await w.service.add({ name: "search", url: w.fake.url, via: { kind: "web" } });
  expect(out.kind).toBe("redirect");
  expect(w.fake.registeredRedirects()).toEqual([[`${APP}/mcp/oauth/callback`]]);
  expect(w.tokens.clients.size).toBe(0);
});
