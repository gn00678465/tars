import { mkdir, readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import { TarsError } from "../../core/exit.ts";
import { writeFileAtomic } from "../../core/fs.ts";
import type { TarsPaths } from "../../core/paths.ts";
import { PROVIDERS, type Provider, type SecretStore } from "../../core/secrets.ts";
import { blockedKind, createGuardedFetch } from "../mcp/net.ts";
import { isRecord } from "../script/metadata.ts";

/** What tars itself sets for a provider; config.toml stays the owner's to edit by hand. */
export interface ProviderSettings {
  /** A key was set through tars, so the provider is on whatever config.toml says. */
  readonly enabled?: true;
  readonly baseUrl?: string;
}

export type ProvidersFile = Partial<Record<Provider, ProviderSettings>>;

export const PROVIDERS_FILE = "providers.json";
const providersPath = (paths: TarsPaths) => join(paths.config, PROVIDERS_FILE);

/** A missing file is no settings; anything off-rule throws, since a key follows what it says. */
export async function loadProviders(paths: TarsPaths): Promise<ProvidersFile> {
  const file = providersPath(paths);
  const text = await readFile(file, "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return undefined;
    throw err;
  });
  if (text === undefined) return {};
  const parsed = parseProviders(text);
  if (typeof parsed === "string") throw new TarsError(`${file} is not valid: ${parsed}`);
  return parsed;
}

export function parseProviders(text: string): ProvidersFile | string {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    return `not JSON: ${(err as Error).message}`;
  }
  if (!isRecord(json) || json.version !== 1) return '"version" must be 1';
  if (!isRecord(json.providers)) return '"providers" must be an object';
  const out: ProvidersFile = {};
  for (const [name, raw] of Object.entries(json.providers)) {
    const provider = PROVIDERS.find((p) => p === name);
    if (provider === undefined) return `${name} is not one of ${PROVIDERS.join(", ")}`;
    if (!isRecord(raw)) return `${name} must be an object`;
    const { enabled, baseUrl, ...unknown } = raw;
    if (Object.keys(unknown).length > 0)
      return `${name} has unknown field ${Object.keys(unknown)[0]}`;
    if (enabled !== undefined && enabled !== true) return `${name}.enabled must be true or absent`;
    if (baseUrl === undefined) {
      out[provider] = enabled === undefined ? {} : { enabled };
      continue;
    }
    const url = typeof baseUrl === "string" ? endpointUrl(baseUrl) : undefined;
    if (url?.ok !== true) return `${name}.baseUrl: ${url?.message ?? "must be a string"}`;
    out[provider] = { ...(enabled === undefined ? {} : { enabled }), baseUrl: url.url };
  }
  return out;
}

/** Call with the settings lock held. */
export async function saveProviders(paths: TarsPaths, providers: ProvidersFile): Promise<void> {
  const file = providersPath(paths);
  await mkdir(dirname(file), { recursive: true });
  await writeFileAtomic(file, `${JSON.stringify({ version: 1, providers }, null, 2)}\n`);
}

/** Names that only a home or company network resolves; the address behind any other is checked on connecting. */
const PRIVATE_HOST = /^[^.]+$|\.(localhost|local|lan|internal|intranet|home|corp|home\.arpa)$/;

export type EndpointCheck =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly message: string };

export function endpointUrl(text: string): EndpointCheck {
  const refuse = (message: string): EndpointCheck => ({ ok: false, message });
  if (!URL.canParse(text)) return refuse("不是有效的網址");
  const url = new URL(text);
  if (url.protocol !== "https:") return refuse("只接受 https:// 開頭的網址");
  if (url.username !== "" || url.password !== "") return refuse("網址不能帶帳號密碼");
  if (/[?#]/.test(text)) return refuse("網址不能帶 ? 或 #");
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const blocked = isIP(host) === 0 ? PRIVATE_HOST.test(host) : blockedKind(host) !== undefined;
  if (blocked) return refuse("只接受公開網路上的主機");
  return { ok: true, url: url.href.replace(/\/+$/, "") };
}

/** A model may think for minutes before its first byte. */
const ENDPOINT_IDLE_MS = 600_000;
const guarded = createGuardedFetch({ allowOrigins: [], limits: { idleMs: ENDPOINT_IDLE_MS } });

/**
 * The fetch for an owner's endpoint: https to public addresses only, checked where it connects,
 * and no redirect is followed, so the key reaches no other host.
 */
export const endpointFetch = ((input: string | URL | Request, init?: RequestInit) =>
  guarded(String(input), init as Parameters<typeof guarded>[1])) as typeof fetch;

/**
 * A provider's key with the endpoint it belongs to. Another process may be moving the provider to
 * a new host, which deletes the old key, writes the endpoint, then stores the new key: an endpoint
 * that is the same before and after the key was read is that key's own.
 */
export async function keyWithEndpoint(
  paths: TarsPaths,
  secrets: Pick<SecretStore, "get">,
  provider: Provider,
): Promise<{ readonly key: string | null; readonly baseUrl: string | undefined }> {
  let baseUrl = (await loadProviders(paths))[provider]?.baseUrl;
  for (;;) {
    const key = await secrets.get(`llm:${provider}`);
    const after = (await loadProviders(paths))[provider]?.baseUrl;
    if (after === baseUrl) return { key, baseUrl };
    baseUrl = after;
  }
}
