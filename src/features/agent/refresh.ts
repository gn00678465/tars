import type { Env, TarsPaths } from "../../core/paths.ts";
import type { Provider, SecretStore } from "../../core/secrets.ts";
import {
  changeCatalog,
  findModel,
  loadCatalog,
  mergeListing,
  utcDay,
  type ListingChange,
  type ModelEntry,
} from "./catalog.ts";
import { keyWithEndpoint } from "./endpoints.ts";
import type { AdapterFor } from "./provider.ts";
import { withSettingsLock } from "./settings-lock.ts";
import type { ListedModel } from "./types.ts";

const LIST_TIMEOUT_MS = 30_000;

export interface RefreshDeps {
  readonly paths: TarsPaths;
  readonly secrets: Pick<SecretStore, "get">;
  readonly env: Env;
  readonly adapterFor: AdapterFor;
  now(): Date;
  warn(line: string): void;
  authorized?(): boolean;
}

export async function fetchListing(
  deps: Omit<RefreshDeps, "now">,
  provider: Provider,
): Promise<readonly ListedModel[] | undefined> {
  const { key, baseUrl } = await keyWithEndpoint(deps.paths, deps.secrets, provider);
  if (key === null || key === "") return undefined;
  const adapter = await deps.adapterFor(provider, key, deps.env, (w) => deps.warn(w), baseUrl);
  return adapter.listModels(AbortSignal.timeout(LIST_TIMEOUT_MS));
}

export type Refreshed =
  | { readonly kind: "no_key" }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "unknown"; readonly ids: readonly string[] }
  | {
      readonly kind: "ok";
      readonly changes: readonly ListingChange[];
      readonly listed: number;
      readonly unlisted: number;
      readonly added: readonly ModelEntry[];
    };

/**
 * Folds a provider's list into models.json. OpenRouter lists hundreds, so only the models already
 * on the list and those in `add` are taken.
 */
export async function refreshModels(
  deps: RefreshDeps,
  provider: Provider,
  add: readonly string[],
): Promise<Refreshed> {
  // Before asking the provider: an invalid file is reported, never overwritten.
  await loadCatalog(deps.paths);
  const listed = await fetchListing(deps, provider);
  if (listed === undefined) return { kind: "no_key" };
  const upstream = new Set(listed.map((m) => m.id));
  const unknown = add.filter((id) => !upstream.has(id));
  if (unknown.length > 0) return { kind: "unknown", ids: unknown };
  // Merged into the list as it is after the fetch, so a change made meanwhile stays.
  return withSettingsLock(deps.paths, async (): Promise<Refreshed> => {
    const latest = await loadCatalog(deps.paths);
    const kept = new Set([
      ...latest.models.filter((m) => m.provider === provider).map((m) => m.id),
      ...add,
    ]);
    const listing = provider === "openrouter" ? listed.filter((m) => kept.has(m.id)) : listed;
    const { catalog, changes } = mergeListing(latest, provider, listing, utcDay(deps.now()));
    if (deps.authorized?.() === false) return { kind: "unauthorized" };
    await changeCatalog(deps.paths, () => catalog);
    return {
      kind: "ok",
      changes,
      listed: listed.length,
      unlisted: listed.length - listing.length,
      added: add.flatMap((id) => findModel(catalog, provider, id) ?? []),
    };
  });
}
