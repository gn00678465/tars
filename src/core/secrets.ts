import { TarsError } from "./exit.ts";
import { securityBackend } from "./keychain.ts";

export const PROVIDERS = ["anthropic", "gemini", "openai", "openrouter"] as const;
export type Provider = (typeof PROVIDERS)[number];

// Script secrets go through secretName(), which always adds "script:", and SLUG has no colon, so a
// script can never declare a name that reaches an llm: key or the link: client certificate.
// mcp:<id> is an MCP server's OAuth credentials and mcp-client:<id> the client the owner registered
// for it; the id is a UUID tars makes, never a script's name.
export type SecretName =
  | `script:${string}`
  | `llm:${Provider}`
  | `link:${"cert" | "key"}`
  | `mcp:${string}`
  | `mcp-client:${string}`;

/** Keyring access; tests use an in-memory fake so they never touch the real keyring. */
export interface SecretStore {
  get(name: SecretName): Promise<string | null>;
  set(name: SecretName, value: string): Promise<void>;
  delete(name: SecretName): Promise<"deleted" | "absent">;
}

const SERVICE = "tars";

const keyringError = (err: unknown): never => {
  throw new TarsError(`cannot reach the OS keyring: ${(err as Error).message}`);
};

// A passwordless gnome-keyring keeps its items in a text file that it cannot read back faithfully
// (seen on 51.1). A line break in one secret makes the whole file unreadable after a restart, a
// backslash alters the value, and a leading space or tab is dropped. Such a value is stored as
// base64 behind this prefix; every other value is stored as it is.
const ENCODED = "tars-b64:";

const needsEncoding = (value: string) =>
  // oxlint-disable-next-line no-control-regex -- control characters are what must be caught
  /[\x00-\x1f\\]|^ /.test(value) || value.startsWith(ENCODED);

const encode = (value: string) =>
  needsEncoding(value) ? ENCODED + Buffer.from(value, "utf8").toString("base64") : value;

const decode = (stored: string) =>
  stored.startsWith(ENCODED)
    ? Buffer.from(stored.slice(ENCODED.length), "base64").toString("utf8")
    : stored;

export type KeyringBackend = Pick<typeof Bun.secrets, "get" | "set" | "delete">;

/** The store over a keyring backend; every secret tars writes goes through its set(). */
export const secretStoreOn = (backend: KeyringBackend): SecretStore => ({
  get: (name) =>
    backend
      .get({ service: SERVICE, name })
      .then((stored) => (stored === null ? null : decode(stored)), keyringError),
  set: (name, value) =>
    backend.set({ service: SERVICE, name, value: encode(value) }).catch(keyringError),
  delete: (name) =>
    backend
      .delete({ service: SERVICE, name })
      .then((existed) => (existed ? "deleted" : "absent"), keyringError),
});

export const keyringStore: SecretStore = secretStoreOn(
  process.platform === "darwin" ? securityBackend() : Bun.secrets,
);
