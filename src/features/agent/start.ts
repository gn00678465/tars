import { EXIT, TarsError } from "../../core/exit.ts";
import type { TarsPaths } from "../../core/paths.ts";
import { PROVIDERS, type Provider, type SecretStore } from "../../core/secrets.ts";
import type { ModelRef } from "./cli.ts";
import {
  activeModels,
  defaultModel,
  loadCatalog,
  resolve,
  type Catalog,
  type ResolvedModel,
} from "./catalog.ts";
import type { TarsConfig } from "./config.ts";
import { effectiveEffort, supported } from "./effort.ts";
import { effectiveWindow } from "./ledger.ts";
import { errorText, REASON_TEXT } from "./request.ts";
import type { Effort, ModelReason } from "./types.ts";

/**
 * Which model a conversation starts on and whether a model can be used: the terminal's tars chat
 * and tars serve ask the same questions here.
 */
interface Deps {
  readonly secrets: Pick<SecretStore, "get">;
}

/**
 * The provider enabled, its key, then the model (its default when none is named): what a new
 * conversation and /model both check.
 */
export type DefaultStart =
  | {
      readonly ok: true;
      readonly provider: Provider;
      readonly model: string;
      readonly effort: Effort;
    }
  | { readonly ok: false; readonly reason: "provider_disabled" | "unknown_model" };

/** A new conversation with no model named: [chat] provider's default model, at [chat] effort. */
export function defaultStart(config: TarsConfig, catalog: Catalog): DefaultStart {
  const provider = config.chat.provider;
  if (config.providers[provider]?.enabled !== true)
    return { ok: false, reason: "provider_disabled" };
  const model = defaultModel(catalog, provider)?.id;
  return model === undefined
    ? { ok: false, reason: "unknown_model" }
    : { ok: true, provider, model, effort: config.chat.effort };
}

type ProviderProblem = {
  readonly reason: "provider_disabled" | "no_key" | "keyring_unavailable";
  readonly message: string;
};

/** The provider enabled and its key there, or why not. */
async function providerProblem(
  provider: Provider,
  config: TarsConfig,
  deps: Deps,
): Promise<ProviderProblem | undefined> {
  if (config.providers[provider]?.enabled !== true) {
    const enabled = PROVIDERS.filter((p) => config.providers[p]?.enabled === true);
    return {
      reason: "provider_disabled",
      message: `${provider} 沒有啟用：執行 tars llm key set ${provider}，或在 config.toml 的 [providers.${provider}] 設 enabled = true。啟用的：${enabled.join(", ") || "（沒有）"}`,
    };
  }
  let key;
  try {
    key = await deps.secrets.get(`llm:${provider}`);
  } catch (err) {
    // The store, not the key: the turn's own check (prepareModel) says the same.
    return {
      reason: "keyring_unavailable",
      message: `${REASON_TEXT.keyring_unavailable}：${errorText(err)}`,
    };
  }
  if (key === null || key === "")
    return {
      reason: "no_key",
      message: `沒有 ${provider} 的 API 金鑰。設定：tars llm key set ${provider}`,
    };
  return undefined;
}

export async function modelNamed(paths: TarsPaths, name: ModelRef | string): Promise<ModelRef> {
  if (typeof name !== "string") return name;
  const { aliases } = await loadCatalog(paths);
  const found = aliases.find((a) => a.name === name);
  if (found !== undefined) return { provider: found.provider, id: found.model };
  const known = aliases.map((a) => a.name).join("、");
  throw new TarsError(
    `沒有別名 ${name}（現有：${known || "沒有"}）。也可以寫成 <provider>/<id>；查看：tars models list`,
    EXIT.usage,
  );
}

/** The terminal's check before it starts or switches: a TarsError says what to do. */
export async function usableModel(
  provider: Provider,
  wanted: string | undefined,
  config: TarsConfig,
  paths: TarsPaths,
  deps: Deps,
): Promise<{ model: string; resolved: ResolvedModel }> {
  const problem = await providerProblem(provider, config, deps);
  if (problem !== undefined) throw new TarsError(problem.message);
  const catalog = await loadCatalog(paths);
  // Without a conversation or --model, provider is [chat] provider: the rule tars serve uses too.
  const fallback = wanted === undefined ? defaultStart(config, catalog) : undefined;
  const model = wanted ?? (fallback?.ok === true ? fallback.model : undefined);
  if (model === undefined) {
    const active = activeModels(catalog, provider).map((m) => `  ${provider}/${m.id}`);
    throw new TarsError(
      `${provider} 沒有預設模型。${active.length === 0 ? "清單上沒有 active 的模型；先執行 tars models refresh" : `active 的模型：\n${active.join("\n")}`}\n設定預設：tars models default ${provider}/<id>`,
    );
  }
  const r = resolve(catalog, provider, model);
  if (!r.ok) throw new TarsError(r.message);
  return { model, resolved: r.model };
}

export interface ModelChoice {
  readonly provider: Provider;
  readonly id: string;
  readonly label: string;
  /** The effective window in tokens; only for a usable one. */
  readonly window?: number;
  /** The one a new conversation gets when none is named. */
  readonly isDefault: boolean;
  /** Why it cannot be used now; absent when it can. */
  readonly unusable?: ProviderProblem["reason"] | ModelReason;
  /** The levels it takes, lowest first; empty when none. */
  readonly effortLevels: readonly Effort[];
  /** What a new conversation on it is sent with: [chat]'s level, or the nearest it takes. */
  readonly defaultEffort?: Effort;
}

/**
 * Every active model in the list, judged as usableModel judges one. The keyring is read once
 * per provider.
 */
export async function modelChoices(
  config: TarsConfig,
  catalog: Catalog,
  deps: Deps,
): Promise<ModelChoice[]> {
  const start = defaultStart(config, catalog);
  const problems = new Map<Provider, ProviderProblem | undefined>();
  for (const p of PROVIDERS) problems.set(p, await providerProblem(p, config, deps));
  return activeModels(catalog).map((m) => {
    const isDefault = start.ok && start.provider === m.provider && start.model === m.id;
    const effort = effectiveEffort(m, config.chat.effort).effort;
    const base = {
      provider: m.provider,
      id: m.id,
      label: m.label,
      isDefault,
      effortLevels: supported(m),
      ...(effort === undefined ? {} : { defaultEffort: effort }),
    };
    const problem = problems.get(m.provider);
    if (problem !== undefined) return { ...base, unusable: problem.reason };
    const r = resolve(catalog, m.provider, m.id);
    return r.ok
      ? { ...base, window: effectiveWindow(r.model, config.limits) }
      : { ...base, unusable: r.reason };
  });
}
