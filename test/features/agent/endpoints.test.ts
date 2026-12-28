import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolvePaths } from "../../../src/core/paths.ts";
import {
  endpointFetch,
  endpointUrl,
  keyWithEndpoint,
  loadProviders,
  saveProviders,
} from "../../../src/features/agent/endpoints.ts";
import { CONFIG_TEMPLATE, loadConfig } from "../../../src/features/agent/config.ts";
import { tempHome } from "../../helpers.ts";

function paths() {
  const p = resolvePaths({ HOME: tempHome() });
  mkdirSync(p.config, { recursive: true });
  return p;
}

describe("endpointUrl", () => {
  test("a public https address, without the slash at its end", () => {
    expect(endpointUrl("https://llm.example.com/v1/")).toEqual({
      ok: true,
      url: "https://llm.example.com/v1",
    });
    expect(endpointUrl("https://8.8.8.8:8443/v1").ok).toBe(true);
  });

  test.each([
    "llm.example.com",
    "http://llm.example.com",
    "ftp://llm.example.com",
    "https://user@llm.example.com",
    "https://user:pw@llm.example.com",
    "https://llm.example.com/v1?a=1",
    "https://llm.example.com/v1?",
    "https://llm.example.com/v1#x",
    "https://localhost/v1",
    "https://localhost./v1",
    "https://a.localhost",
    "https://nas",
    "https://nas.local",
    "https://nas.LAN",
    "https://db.internal",
    "https://router.home.arpa",
    "https://127.0.0.1",
    "https://2130706433",
    "https://0x7f.1",
    "https://10.1.2.3",
    "https://172.16.0.1",
    "https://192.168.1.1",
    "https://169.254.169.254",
    "https://100.64.0.1",
    "https://0.0.0.0",
    "https://[::1]",
    "https://[fd00::1]",
    "https://[fe80::1]",
    "https://[::ffff:127.0.0.1]",
  ])("%s is refused", (url) => {
    expect(endpointUrl(url).ok).toBe(false);
  });

  test("the fetch for one refuses a private address too, whatever let it through", async () => {
    await expect(endpointFetch("https://127.0.0.1:9/v1/models")).rejects.toThrow();
    await expect(endpointFetch("http://127.0.0.1:9/v1/models")).rejects.toThrow();
  });
});

describe("providers.json", () => {
  test("round-trips, and config.toml's providers take it in", async () => {
    const p = paths();
    writeFileSync(p.configFile, CONFIG_TEMPLATE);
    expect(await loadProviders(p)).toEqual({});
    const file = {
      openai: { enabled: true as const, baseUrl: "https://llm.example.com/v1" },
      gemini: { baseUrl: "https://g.example.com" },
    };
    await saveProviders(p, file);
    expect(await loadProviders(p)).toEqual(file);
    const { providers } = (await loadConfig(p)).config;
    expect(providers.openai).toMatchObject({
      enabled: true,
      baseUrl: "https://llm.example.com/v1",
    });
    expect(providers.gemini).toMatchObject({ enabled: false, baseUrl: "https://g.example.com" });
    expect(providers.anthropic?.baseUrl).toBeUndefined();
  });

  test.each([
    ["{", "not JSON"],
    ['{"version":2,"providers":{}}', "version"],
    ['{"version":1,"providers":{"mistral":{}}}', "mistral"],
    ['{"version":1,"providers":{"openai":{"key":"x"}}}', "unknown field key"],
    ['{"version":1,"providers":{"openai":{"enabled":false}}}', "enabled"],
    ['{"version":1,"providers":{"openai":{"baseUrl":"http://a.example.com"}}}', "https"],
  ])("%s refuses the file", async (text, needle) => {
    const p = paths();
    writeFileSync(join(p.config, "providers.json"), text);
    await expect(loadProviders(p)).rejects.toThrow(needle);
  });
});

test("keyWithEndpoint: an endpoint that moved while the key was read is read again with its own key", async () => {
  const p = paths();
  await saveProviders(p, { openai: { baseUrl: "https://old.example.com" } });
  let reads = 0;
  const secrets = {
    get: async () => {
      if (++reads > 1) return "new-key";
      await saveProviders(p, { openai: { baseUrl: "https://new.example.com" } });
      return "old-key";
    },
  };
  expect(await keyWithEndpoint(p, secrets, "openai")).toEqual({
    key: "new-key",
    baseUrl: "https://new.example.com",
  });
});
