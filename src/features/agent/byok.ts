import { canonicalJson } from "../../core/canonical-json.ts";
import { sha256 } from "../../core/hash.ts";
import type { Env, TarsPaths } from "../../core/paths.ts";
import { PROVIDERS, type Provider, type SecretStore } from "../../core/secrets.ts";
import { changeCatalog, loadCatalog, type Catalog } from "./catalog.ts";
import { editCatalog, type CatalogEdit, type EditResult } from "./catalog-edit.ts";
import { loadConfig, type TarsConfig } from "./config.ts";
import { endpointUrl, loadProviders, saveProviders, type ProviderSettings } from "./endpoints.ts";
import { checkKey, isKeyShaped, lastFour } from "./key-check.ts";
import { officialUrl } from "./provider.ts";
import { withSettingsLock } from "./settings-lock.ts";

export interface ByokDeps {
  readonly paths: TarsPaths;
  readonly secrets: SecretStore;
  readonly env: Env;
  warn(line: string): void;
  /** Asked again right before each write: a login may end while a key is being checked. */
  authorized?(): boolean;
}

export type KeyState =
  | { readonly state: "set"; readonly last4?: string }
  | { readonly state: "none" }
  | { readonly state: "unavailable" };

export interface ProviderState {
  readonly id: Provider;
  readonly enabled: boolean;
  readonly key: KeyState;
  readonly baseUrl: string | null;
  readonly revision: string;
}

type WriteFailure =
  | "conflict"
  | "key_malformed"
  | "key_rejected"
  | "unreachable"
  | "keyring_unavailable"
  | "invalid_url"
  | "unauthorized";

interface Failed {
  readonly ok: false;
  readonly code: WriteFailure;
  readonly status?: number;
}
export type Written<T = object> = ({ readonly ok: true } & T) | Failed;

const failed = (code: WriteFailure): Failed => ({ ok: false, code });

/** The keyring threw: it is locked or out of reach, whatever its words. */
export class KeyringFailure extends Error {}
export const keyring = <T>(work: Promise<T>): Promise<T> =>
  work.catch((cause: unknown) => {
    throw new KeyringFailure("keyring", { cause });
  });

async function keyState(secrets: Pick<SecretStore, "get">, provider: Provider): Promise<KeyState> {
  const key = await secrets.get(`llm:${provider}`).catch(() => undefined);
  if (key === undefined) return { state: "unavailable" };
  if (key === null || key === "") return { state: "none" };
  const last4 = lastFour(key);
  return last4 === undefined ? { state: "set" } : { state: "set", last4 };
}

const revisionOf = (value: unknown) => sha256(canonicalJson(value)).slice(0, 32);

async function providerState(
  deps: Pick<ByokDeps, "secrets">,
  id: Provider,
  settings: ProviderSettings | undefined,
  config: TarsConfig | undefined,
): Promise<ProviderState> {
  const key = await keyState(deps.secrets, id);
  const baseUrl = settings?.baseUrl ?? null;
  return {
    id,
    enabled: config?.providers[id]?.enabled === true,
    key,
    baseUrl,
    revision: revisionOf({ id, key, baseUrl }),
  };
}

export const catalogRevision = (catalog: Catalog) => revisionOf(catalog);

export async function byokState(
  deps: Pick<ByokDeps, "paths" | "secrets">,
): Promise<{ readonly providers: readonly ProviderState[]; readonly catalog: Catalog }> {
  const [{ config }, settings, catalog] = await Promise.all([
    loadConfig(deps.paths),
    loadProviders(deps.paths),
    loadCatalog(deps.paths),
  ]);
  const providers = await Promise.all(
    PROVIDERS.map((p) => providerState(deps, p, settings[p], config)),
  );
  return { providers, catalog };
}

function write<T extends object>(
  deps: ByokDeps,
  provider: Provider,
  revision: string | undefined,
  run: (settings: ProviderSettings) => Promise<Written<T>>,
): Promise<Written<T>> {
  return withSettingsLock(deps.paths, async () => {
    const settings = (await loadProviders(deps.paths))[provider] ?? {};
    if (revision !== undefined) {
      const now = await providerState(deps, provider, settings, undefined);
      if (now.key.state === "unavailable") return failed("keyring_unavailable");
      if (now.revision !== revision) return failed("conflict");
    }
    if (deps.authorized?.() === false) return failed("unauthorized");
    try {
      return await run(settings);
    } catch (err) {
      if (err instanceof KeyringFailure) return failed("keyring_unavailable");
      throw err;
    }
  });
}

/** Call with the settings lock held. */
async function saveSettings(
  paths: TarsPaths,
  provider: Provider,
  settings: ProviderSettings,
): Promise<void> {
  const { [provider]: before, ...others } = await loadProviders(paths);
  if (canonicalJson(before ?? {}) === canonicalJson(settings)) return;
  await saveProviders(
    paths,
    Object.keys(settings).length === 0 ? others : { ...others, [provider]: settings },
  );
}

/** A key may be set before config.toml is written or while it does not read. */
const isEnabled = (paths: TarsPaths, provider: Provider) =>
  loadConfig(paths).then(
    ({ config }) => config.providers[provider]?.enabled === true,
    () => false,
  );

/** Stores the key, then turns the provider on: a crash in between leaves a key that setting again fixes. */
async function storeKey(
  deps: ByokDeps,
  provider: Provider,
  key: string,
  settings: ProviderSettings,
): Promise<void> {
  await keyring(deps.secrets.set(`llm:${provider}`, key));
  if (!(await isEnabled(deps.paths, provider)))
    await saveSettings(deps.paths, provider, { ...settings, enabled: true });
}

async function refusal(
  deps: ByokDeps,
  provider: Provider,
  key: string,
  baseUrl: string | undefined,
): Promise<Failed | undefined> {
  if (!isKeyShaped(key)) return failed("key_malformed");
  const check = await checkKey(provider, key, {
    baseUrl,
    env: deps.env,
    warn: (w) => deps.warn(w),
  });
  if (check.kind === "ok") return undefined;
  return {
    ...failed(check.kind === "rejected" ? "key_rejected" : "unreachable"),
    ...(check.status === undefined ? {} : { status: check.status }),
  };
}

export async function setKey(
  deps: ByokDeps,
  provider: Provider,
  key: string,
  expected?: { readonly revision: string; readonly baseUrl: string | null },
): Promise<Written> {
  const { baseUrl } = (await loadProviders(deps.paths))[provider] ?? {};
  if (expected !== undefined && expected.baseUrl !== (baseUrl ?? null)) return failed("conflict");
  const refused = await refusal(deps, provider, key, baseUrl);
  if (refused !== undefined) return refused;
  return write(deps, provider, expected?.revision, async (settings) => {
    // Checked with one endpoint, it must not be stored for another.
    if (settings.baseUrl !== baseUrl) return failed("conflict");
    await storeKey(deps, provider, key, settings);
    return { ok: true };
  });
}

export const deleteKey = (
  deps: ByokDeps,
  provider: Provider,
  revision?: string,
): Promise<Written<{ readonly result: "deleted" | "absent" }>> =>
  write(deps, provider, revision, async ({ baseUrl }) => {
    const result = await keyring(deps.secrets.delete(`llm:${provider}`));
    await saveSettings(deps.paths, provider, baseUrl === undefined ? {} : { baseUrl });
    return { ok: true, result };
  });

/**
 * Moves a provider to another endpoint, with a new key for it or without. A key never reaches a
 * host it was not given for: when the host changes the old key is deleted before the endpoint is
 * written, and a new one is stored after, so stopping anywhere leaves no key rather than a wrong pair.
 */
export async function saveEndpoint(
  deps: ByokDeps,
  provider: Provider,
  change: { readonly baseUrl: string | null; readonly key?: string },
  revision: string,
): Promise<Written<{ readonly keyCleared: boolean }>> {
  const wanted = change.baseUrl === null ? undefined : endpointUrl(change.baseUrl);
  if (wanted?.ok === false) return failed("invalid_url");
  const official = officialUrl(provider);
  const baseUrl =
    wanted === undefined || wanted.url === official.replace(/\/+$/, "") ? undefined : wanted.url;
  const { key } = change;
  const refused = key === undefined ? undefined : await refusal(deps, provider, key, baseUrl);
  if (refused !== undefined) return refused;
  return write(deps, provider, revision, async ({ baseUrl: before, ...settings }) => {
    const moved = new URL(baseUrl ?? official).origin !== new URL(before ?? official).origin;
    const cleared = moved && (await keyring(deps.secrets.delete(`llm:${provider}`))) === "deleted";
    const next = baseUrl === undefined ? settings : { ...settings, baseUrl };
    await saveSettings(deps.paths, provider, next);
    if (key !== undefined) await storeKey(deps, provider, key, next);
    return { ok: true, keyCleared: cleared && key === undefined };
  });
}

export type ModelsSaved =
  | { readonly ok: true }
  | Extract<EditResult, { ok: false }>
  | { readonly ok: false; readonly code: "conflict" | "unauthorized" };

export async function saveModels(
  deps: Pick<ByokDeps, "paths" | "authorized">,
  edit: CatalogEdit,
  revision?: string,
): Promise<ModelsSaved> {
  return withSettingsLock(deps.paths, async (): Promise<ModelsSaved> => {
    const catalog = await loadCatalog(deps.paths);
    if (revision !== undefined && catalogRevision(catalog) !== revision)
      return { ok: false, code: "conflict" };
    const edited = editCatalog(catalog, edit);
    if (!edited.ok) return edited;
    if (deps.authorized?.() === false) return { ok: false, code: "unauthorized" };
    await changeCatalog(deps.paths, () => edited.catalog);
    return { ok: true };
  });
}
