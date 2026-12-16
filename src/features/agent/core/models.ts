// pi-ai's Models for the three providers tars knows, built from tars's own catalog.
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createModels, type MutableModels, type Provider } from "@earendil-works/pi-ai/models";
import type { Api, Model, ProviderStreams } from "@earendil-works/pi-ai";
import { PROVIDERS, type Provider as TarsProvider } from "../../../core/secrets.ts";
import type { ResolvedModel } from "../catalog.ts";
import { baseUrlFor } from "../provider.ts";
import type { CoreDeps } from "./deps.ts";

/** The chat API each provider speaks. */
const API_OF: Readonly<Record<TarsProvider, Api>> = {
  anthropic: "anthropic-messages",
  gemini: "openai-completions",
  openrouter: "openai-completions",
};

/** tars's catalog entry as a pi-ai chat model. Prices are per million tokens on both sides. */
export function piModel(m: ResolvedModel, baseUrl: string): Model<Api> {
  return {
    id: m.id,
    name: m.label,
    api: API_OF[m.provider],
    provider: m.provider,
    baseUrl,
    reasoning: (m.effortLevels?.length ?? 0) > 0,
    input: ["text"],
    cost: {
      input: m.price.input,
      output: m.price.output,
      cacheRead: m.price.cacheRead,
      cacheWrite: m.price.cacheWrite,
    },
    contextWindow: m.contextWindow,
    maxTokens: m.maxOutput,
    // As anthropic.ts sends it: adaptive thinking where the catalog lists it, every tars effort as is.
    ...(m.provider === "anthropic"
      ? {
          compat: { forceAdaptiveThinking: (m.thinkingTypes ?? []).includes("adaptive") },
          thinkingLevelMap: Object.fromEntries((m.effortLevels ?? []).map((e) => [e, e])),
        }
      : {}),
  } as Model<Api>;
}

export interface TarsModels {
  readonly models: MutableModels;
  /** Makes a catalog entry known to Pi: a conversation names its model by provider and id. */
  use(m: ResolvedModel): void;
}

/**
 * Pi resolves a conversation's model through these providers. Each provider's key comes only
 * from deps.secrets, and every request goes through `wrap` (guardApi): nothing reaches the
 * network without tars's budget and attribution.
 */
export function createTarsModels(
  deps: Pick<CoreDeps, "secrets" | "env" | "warn">,
  wrap: (api: ProviderStreams) => ProviderStreams,
): TarsModels {
  const models = createModels({
    authContext: { env: async () => undefined, fileExists: async () => false },
  });
  const known = new Map<TarsProvider, Map<string, Model<Api>>>(
    PROVIDERS.map((p) => [p, new Map()]),
  );
  const urls = new Map<TarsProvider, string>();
  const urlOf = (p: TarsProvider) => {
    let url = urls.get(p);
    if (url === undefined) {
      url = baseUrlFor(p, deps.env, deps.warn);
      urls.set(p, url);
    }
    return url;
  };
  for (const p of PROVIDERS) {
    const api = wrap(p === "anthropic" ? anthropicMessagesApi() : openAICompletionsApi());
    const provider: Provider = {
      id: p,
      name: p,
      auth: {
        apiKey: {
          name: "keyring",
          resolve: async () => {
            const key = await deps.secrets.get(`llm:${p}`);
            return key === null || key === ""
              ? undefined
              : { auth: { apiKey: key }, source: "keyring" };
          },
        },
      },
      getModels: () => [...(known.get(p)?.values() ?? [])],
      stream: (model, context, options) => api.stream(model, context, options),
      streamSimple: (model, context, options) => api.streamSimple(model, context, options),
    };
    models.setProvider(provider);
  }
  return {
    models,
    use: (m) => void known.get(m.provider)?.set(m.id, piModel(m, urlOf(m.provider))),
  };
}
