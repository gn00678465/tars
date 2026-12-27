import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { PROVIDERS, type Provider } from "../../../src/core/secrets.ts";
import { checkKey, isKeyShaped, lastFour } from "../../../src/features/agent/key-check.ts";
import { startKeyApi, type FakeKeyApi } from "../../fakes/key-api.ts";

let api: FakeKeyApi;
beforeEach(() => {
  api = startKeyApi();
});
afterEach(() => api.stop());

const check = (provider: Provider) =>
  checkKey(provider, "sk-key", { baseUrl: undefined, env: api.env, warn: () => {} });

describe("checkKey", () => {
  test("asks each provider with one GET that is not billed, the key in its own header", async () => {
    for (const p of PROVIDERS) expect(await check(p)).toEqual({ kind: "ok" });
    expect(api.requests).toEqual([
      { path: "/v1/models?limit=1", key: "sk-key", method: "GET" },
      { path: "/models", key: "sk-key", method: "GET" },
      { path: "/models", key: "sk-key", method: "GET" },
      { path: "/key", key: "sk-key", method: "GET" },
    ]);
  });

  test.each([401, 403])("%d: the key is refused", async (status) => {
    api.answer = () => new Response("no", { status });
    for (const p of PROVIDERS) expect(await check(p)).toEqual({ kind: "rejected", status });
  });

  test("Gemini's 400 about the key is a refusal; another provider's 400 says nothing", async () => {
    api.answer = () =>
      new Response('[{"error":{"message":"API key not valid."}}]', { status: 400 });
    expect(await check("gemini")).toEqual({ kind: "rejected", status: 400 });
    expect(await check("openai")).toEqual({ kind: "unreachable", status: 400 });
  });

  test.each([404, 429, 500, 503])("%d says nothing about the key", async (status) => {
    api.answer = () => new Response("", { status });
    expect(await check("openai")).toEqual({ kind: "unreachable", status });
  });

  test("a redirect is not followed", async () => {
    api.answer = (r) =>
      r.path === "/models" ? Response.redirect(`${api.url}/elsewhere`, 302) : Response.json({});
    expect(await check("openai")).toEqual({ kind: "unreachable", status: 302 });
    expect(api.requests).toHaveLength(1);
  });

  test("a 200 that is not the provider's answer does not pass a key", async () => {
    for (const body of ["<html>sign in</html>", "{}", '{"data":"x"}', "null"]) {
      api.answer = () => new Response(body);
      for (const p of PROVIDERS) expect(await check(p)).toMatchObject({ kind: "unreachable" });
    }
  });

  test("no connection is unreachable", async () => {
    await api.stop();
    expect(await check("anthropic")).toEqual({ kind: "unreachable" });
  });
});

test("lastFour: nothing of a key under 20 characters", () => {
  expect(lastFour("a".repeat(15) + "WXYZ")).toBeUndefined();
  expect(lastFour("a".repeat(16) + "WXYZ")).toBe("WXYZ");
});

test("isKeyShaped: what can go in a header", () => {
  expect(isKeyShaped("sk-A_1.b")).toBe(true);
  for (const bad of ["", "a b", "a\nb", "金鑰", "a".repeat(1025)])
    expect(isKeyShaped(bad)).toBe(false);
});
