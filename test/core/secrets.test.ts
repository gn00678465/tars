import { describe, expect, test } from "bun:test";

import { secretStoreOn, type KeyringBackend } from "../../src/core/secrets.ts";

/** What a passwordless gnome-keyring cannot read back unchanged after it reloads its file. */
// oxlint-disable-next-line no-control-regex -- control characters are the point
const UNSAFE = /[\x00-\x1f\\]|^ /;

function fakeBackend() {
  const stored = new Map<string, string>();
  const backend: KeyringBackend = {
    get: async ({ name }) => stored.get(name) ?? null,
    set: async ({ name, value }) => void stored.set(name, value),
    delete: async ({ name }) => stored.delete(name),
  };
  return { stored, store: secretStoreOn(backend) };
}

const PEM = "-----BEGIN CERTIFICATE-----\nZmFrZQ==\n-----END CERTIFICATE-----\n";

describe("secretStoreOn", () => {
  test.each([
    ["a multi-line PEM", PEM],
    ["CRLF line ends", "a\r\nb\r\n"],
    ["a leading tab", "\tabc"],
    ["a leading space", "  abc"],
    ["a backslash in JSON", '{"k":"line\\nline"}'],
    ["another control character", "a\u0001b"],
    ["multi-line text beyond ASCII", "中文 é 🙂\n第二行"],
    ["text that looks like the stored form", "tars-b64:YWJj"],
  ])("stores %s in a form the keyring keeps, and reads back the original", async (_, value) => {
    const { stored, store } = fakeBackend();
    await store.set("link:cert", value);
    expect(stored.get("link:cert")).not.toMatch(UNSAFE);
    expect(await store.get("link:cert")).toBe(value);
  });

  test("keeps an ordinary key as it is, so what is already stored still reads", async () => {
    const { stored, store } = fakeBackend();
    const key = 'fake-key_0123 +/=:{"a":1}# 中文 ';
    await store.set("llm:anthropic", key);
    expect(stored.get("llm:anthropic")).toBe(key);
    expect(await store.get("llm:anthropic")).toBe(key);
  });

  test("reports an absent secret and what a delete did", async () => {
    const { store } = fakeBackend();
    expect(await store.get("link:key")).toBeNull();
    expect(await store.delete("link:key")).toBe("absent");
    await store.set("link:key", PEM);
    expect(await store.delete("link:key")).toBe("deleted");
  });
});
