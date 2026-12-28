import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolvePaths } from "../../../src/core/paths.ts";
import type { SecretName } from "../../../src/core/secrets.ts";
import {
  byokState,
  catalogRevision,
  deleteKey,
  saveEndpoint,
  saveModels,
  setKey,
  type ByokDeps,
} from "../../../src/features/agent/byok.ts";
import { loadCatalog, saveCatalog, type ModelEntry } from "../../../src/features/agent/catalog.ts";
import { CONFIG_TEMPLATE, loadConfig } from "../../../src/features/agent/config.ts";
import { loadProviders } from "../../../src/features/agent/endpoints.ts";
import { goodKey, startKeyApi, type FakeKeyApi } from "../../fakes/key-api.ts";
import { fakeSecrets, tempHome, type FakeSecrets } from "../../helpers.ts";

const OLD = "sk-old-key-with-20-chars-OLD4";
const NEW = "sk-new-key-with-20-chars-NEW4";
const OWN = "https://llm.example.com/v1";

let api: FakeKeyApi;
beforeEach(() => {
  api = startKeyApi();
});
afterEach(() => api.stop());

function setup(more: Partial<ByokDeps> = {}, initial: Partial<Record<SecretName, string>> = {}) {
  const paths = resolvePaths({ HOME: tempHome() });
  mkdirSync(paths.config, { recursive: true });
  writeFileSync(paths.configFile, CONFIG_TEMPLATE);
  const secrets: FakeSecrets = fakeSecrets(initial);
  const deps: ByokDeps = { paths, secrets, env: api.env, warn: () => {}, ...more };
  const provider = async (id: string) => {
    const found = (await byokState(deps)).providers.find((p) => p.id === id);
    if (found === undefined) throw new Error(id);
    return found;
  };
  return { deps, paths, secrets, provider };
}

const broken = (secrets: FakeSecrets, op: "get" | "set" | "delete"): ByokDeps["secrets"] => ({
  ...secrets,
  [op]: () => Promise.reject(new Error("locked")),
});

describe("byokState", () => {
  test("a key's last four characters, or only that there is one", async () => {
    const s = setup({}, { "llm:openai": OLD, "llm:gemini": "short-key" });
    expect((await s.provider("openai")).key).toEqual({ state: "set", last4: "OLD4" });
    expect((await s.provider("gemini")).key).toEqual({ state: "set" });
    expect((await s.provider("anthropic")).key).toEqual({ state: "none" });
    expect(JSON.stringify(await byokState(s.deps))).not.toContain(OLD.slice(0, 10));
  });

  test("a keyring that does not answer is unavailable, not none", async () => {
    const s = setup();
    const deps = { ...s.deps, secrets: broken(s.secrets, "get") };
    expect((await byokState(deps)).providers.map((p) => p.key.state)).toEqual(
      Array(4).fill("unavailable"),
    );
  });
});

describe("setKey", () => {
  test("a key that passes is stored and turns the provider on", async () => {
    const s = setup();
    expect(await setKey(s.deps, "openai", NEW)).toEqual({ ok: true });
    expect(s.secrets.entries.get("llm:openai")).toBe(NEW);
    expect(await s.provider("openai")).toMatchObject({ enabled: true, baseUrl: null });
    // config.toml has Anthropic on: nothing to add.
    expect(await setKey(s.deps, "anthropic", NEW)).toEqual({ ok: true });
    expect(await loadProviders(s.paths)).toEqual({ openai: { enabled: true } });
  });

  test("refused, unreachable or malformed: the old key stays", async () => {
    const s = setup({}, { "llm:openai": OLD });
    api.answer = () => new Response("", { status: 401 });
    expect(await setKey(s.deps, "openai", NEW)).toEqual({
      ok: false,
      code: "key_rejected",
      status: 401,
    });
    api.answer = () => new Response("", { status: 500 });
    expect(await setKey(s.deps, "openai", NEW)).toMatchObject({ code: "unreachable" });
    const asked = api.requests.length;
    expect(await setKey(s.deps, "openai", "has space")).toMatchObject({ code: "key_malformed" });
    expect(api.requests).toHaveLength(asked);
    expect(s.secrets.entries.get("llm:openai")).toBe(OLD);
    expect(await loadProviders(s.paths)).toEqual({});
  });

  test("a locked keyring: said so, and the provider is not turned on", async () => {
    const s = setup();
    const deps = { ...s.deps, secrets: broken(s.secrets, "set") };
    expect(await setKey(deps, "openai", NEW)).toEqual({ ok: false, code: "keyring_unavailable" });
    expect(await loadProviders(s.paths)).toEqual({});
  });

  test("a revision or an endpoint other than the page showed is a conflict", async () => {
    const s = setup({}, { "llm:openai": OLD });
    const { revision } = await s.provider("openai");
    expect(await setKey(s.deps, "openai", NEW, { revision, baseUrl: OWN })).toMatchObject({
      code: "conflict",
    });
    await s.secrets.set("llm:openai", "another-key-20-characters-long");
    expect(await setKey(s.deps, "openai", NEW, { revision, baseUrl: null })).toMatchObject({
      code: "conflict",
    });
    expect(s.secrets.entries.get("llm:openai")).toStartWith("another");
  });

  test("an endpoint that moves while the key is checked is a conflict: the key was not given for it", async () => {
    const s = setup();
    const { revision } = await s.provider("openai");
    api.answer = async (r) => {
      api.answer = goodKey;
      await saveEndpoint(s.deps, "openai", { baseUrl: OWN }, revision);
      return goodKey(r);
    };
    expect(await setKey(s.deps, "openai", NEW)).toMatchObject({ code: "conflict" });
    expect(s.secrets.entries.size).toBe(0);
  });

  test("a login that ends while the key is checked writes nothing", async () => {
    let valid = true;
    const s = setup({ authorized: () => valid }, { "llm:openai": OLD });
    api.answer = (r) => {
      valid = false;
      return goodKey(r);
    };
    expect(await setKey(s.deps, "openai", NEW)).toEqual({ ok: false, code: "unauthorized" });
    expect(s.secrets.entries.get("llm:openai")).toBe(OLD);
  });
});

describe("deleteKey", () => {
  test("deletes the key and what set turned on; the endpoint stays", async () => {
    const s = setup();
    await setKey(s.deps, "openai", NEW);
    const { revision } = await s.provider("openai");
    await saveEndpoint(s.deps, "openai", { baseUrl: OWN, key: NEW }, revision);
    expect(await deleteKey(s.deps, "openai")).toEqual({ ok: true, result: "deleted" });
    expect(s.secrets.entries.size).toBe(0);
    expect(await loadProviders(s.paths)).toEqual({ openai: { baseUrl: OWN } });
    expect(await deleteKey(s.deps, "openai")).toEqual({ ok: true, result: "absent" });
  });

  test("a stale revision deletes nothing", async () => {
    const s = setup({}, { "llm:openai": OLD });
    expect(await deleteKey(s.deps, "openai", "stale")).toMatchObject({ code: "conflict" });
    expect(s.secrets.entries.size).toBe(1);
  });
});

describe("saveEndpoint", () => {
  const save = async (
    s: ReturnType<typeof setup>,
    change: { baseUrl: string | null; key?: string },
  ) => saveEndpoint(s.deps, "openai", change, (await s.provider("openai")).revision);

  test("another host without a key clears the old one", async () => {
    const s = setup({}, { "llm:openai": OLD });
    expect(await save(s, { baseUrl: OWN })).toEqual({ ok: true, keyCleared: true });
    expect(s.secrets.entries.size).toBe(0);
    expect((await s.provider("openai")).baseUrl).toBe(OWN);
    expect(api.requests).toEqual([]);
  });

  test("another host with a key: that key is checked and takes the old one's place", async () => {
    const s = setup({}, { "llm:openai": OLD });
    expect(await save(s, { baseUrl: OWN, key: NEW })).toEqual({ ok: true, keyCleared: false });
    expect(s.secrets.entries.get("llm:openai")).toBe(NEW);
    expect(api.requests.map((r) => r.key)).toEqual([NEW]);
  });

  test("a new key that does not pass changes nothing", async () => {
    const s = setup({}, { "llm:openai": OLD });
    api.answer = () => new Response("", { status: 403 });
    expect(await save(s, { baseUrl: OWN, key: NEW })).toMatchObject({ code: "key_rejected" });
    expect(s.secrets.entries.get("llm:openai")).toBe(OLD);
    expect(await loadProviders(s.paths)).toEqual({});
  });

  test("another path on the same host keeps the key; back to the provider's own clears it", async () => {
    const s = setup();
    await save(s, { baseUrl: OWN, key: NEW });
    expect(await save(s, { baseUrl: "https://llm.example.com/v2/" })).toMatchObject({
      keyCleared: false,
    });
    expect(s.secrets.entries.get("llm:openai")).toBe(NEW);
    expect(await save(s, { baseUrl: null })).toMatchObject({ keyCleared: true });
    expect((await s.provider("openai")).baseUrl).toBeNull();
  });

  test("another port is another host", async () => {
    const s = setup();
    await save(s, { baseUrl: OWN, key: NEW });
    expect(await save(s, { baseUrl: "https://llm.example.com:8443/v1" })).toMatchObject({
      keyCleared: true,
    });
  });

  test("the provider's own address is no endpoint of the owner's", async () => {
    const s = setup({}, { "llm:openai": OLD });
    expect(await save(s, { baseUrl: "https://api.openai.com/v1/" })).toMatchObject({ ok: true });
    expect(await loadProviders(s.paths)).toEqual({});
    expect(s.secrets.entries.size).toBe(1);
  });

  test("a private address is refused before the key goes anywhere", async () => {
    const s = setup({}, { "llm:openai": OLD });
    expect(await save(s, { baseUrl: "https://192.168.1.2/v1", key: NEW })).toMatchObject({
      code: "invalid_url",
    });
    expect(api.requests).toEqual([]);
  });

  test("a keyring that cannot delete the old key: the endpoint does not move", async () => {
    const s = setup({}, { "llm:openai": OLD });
    const { revision } = await s.provider("openai");
    const deps = { ...s.deps, secrets: broken(s.secrets, "delete") };
    expect(await saveEndpoint(deps, "openai", { baseUrl: OWN }, revision)).toMatchObject({
      code: "keyring_unavailable",
    });
    expect(await loadProviders(s.paths)).toEqual({});
  });
});

describe("saveModels", () => {
  const model = (id: string, more: Partial<ModelEntry> = {}): ModelEntry => ({
    provider: "openai",
    id,
    label: id,
    status: "candidate",
    firstSeen: "2026-11-01",
    lastSeen: "2026-11-01",
    ...more,
  });
  const active = { status: "active", contextWindow: 1000, maxOutput: 100 } as const;
  const alias = (name: string, id: string) => ({ name, provider: "openai" as const, model: id });

  async function listed(models: ModelEntry[], aliases: ReturnType<typeof alias>[] = []) {
    const s = setup();
    await saveCatalog(s.paths, { version: 2, models, aliases });
    return { ...s, load: () => loadCatalog(s.paths) };
  }

  test("turning a model on fills in what its list left out", async () => {
    const s = await listed([model("a")]);
    const edit = { provider: "openai" as const, id: "a", active: true, reasoning: true };
    expect(await saveModels(s.deps, { models: [edit] })).toEqual({ ok: true });
    expect((await s.load()).models[0]).toMatchObject({
      status: "active",
      contextWindow: 128_000,
      maxOutput: 16_000,
      effortLevels: ["low", "medium", "high"],
      edited: ["effortLevels"],
    });
  });

  test("a model an alias names cannot be turned off, unless the alias moves with it", async () => {
    const s = await listed([model("a", active), model("b", active)], [alias("fast", "a")]);
    const off = [{ provider: "openai" as const, id: "a", active: false }];
    expect(await saveModels(s.deps, { models: off })).toEqual({
      ok: false,
      code: "alias_in_use",
      subject: "fast",
    });
    expect((await s.load()).models[0]?.status).toBe("active");
    expect(await saveModels(s.deps, { models: off, aliases: [alias("fast", "b")] })).toEqual({
      ok: true,
    });
    expect((await s.load()).models[0]?.status).toBe("disabled");
  });

  test("an alias needs a free, well-formed name and an active model", async () => {
    const s = await listed([model("a", active), model("b")]);
    for (const aliases of [
      [alias("fast", "b")],
      [alias("fast", "nope")],
      [alias("openai", "a")],
      [alias("Fast", "a")],
      [alias("fast", "a"), alias("fast", "a")],
    ])
      expect(await saveModels(s.deps, { aliases })).toMatchObject({ code: "alias_invalid" });
    expect((await s.load()).aliases).toEqual([]);
  });

  test("an alias whose model went away does not stop other changes", async () => {
    const s = await listed([model("a", active)], [alias("old", "gone")]);
    const edit = { provider: "openai" as const, id: "a", label: "A" };
    expect(await saveModels(s.deps, { models: [edit] })).toEqual({ ok: true });
  });

  test("a stale revision, a missing or a retired model writes nothing", async () => {
    const s = await listed([model("a", { status: "retired" })]);
    const before = readFileSync(s.paths.modelsFile, "utf8");
    const edit = (id: string) => ({ models: [{ provider: "openai" as const, id, active: true }] });
    expect(await saveModels(s.deps, edit("a"))).toMatchObject({ code: "model_retired" });
    expect(await saveModels(s.deps, edit("x"))).toMatchObject({ code: "not_found" });
    expect(await saveModels(s.deps, edit("a"), "stale")).toMatchObject({ code: "conflict" });
    expect(readFileSync(s.paths.modelsFile, "utf8")).toBe(before);
  });

  test("two saves from one revision at once: one is written, the other is a conflict", async () => {
    const s = await listed([model("a"), model("b")]);
    const revision = catalogRevision(await s.load());
    const on = (id: string) =>
      saveModels(s.deps, { models: [{ provider: "openai", id, active: true }] }, revision);
    const results = await Promise.all([on("a"), on("b")]);
    expect(results.map((r) => r.ok).toSorted()).toEqual([false, true]);
    expect((await s.load()).models.filter((m) => m.status === "active")).toHaveLength(1);
  });
});

test("no key is ever in a file tars writes", async () => {
  const s = setup();
  await setKey(s.deps, "openai", NEW);
  const { revision } = await s.provider("openai");
  await saveEndpoint(s.deps, "openai", { baseUrl: OWN, key: NEW }, revision);
  expect(readFileSync(join(s.paths.config, "providers.json"), "utf8")).not.toContain("sk-new");
  expect((await loadConfig(s.paths)).config.providers.openai?.enabled).toBe(true);
});
