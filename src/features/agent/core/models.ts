// pi-ai's Models for the providers tars knows, built from tars's own catalog.
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { createModels, type MutableModels, type Provider } from "@earendil-works/pi-ai/models";
import type { Api, Model, ProviderStreams } from "@earendil-works/pi-ai";
import { PROVIDERS, type Provider as TarsProvider } from "../../../core/secrets.ts";
import type { ResolvedModel } from "../catalog.ts";
import { keyWithEndpoint } from "../endpoints.ts";
import { endpointFor, type Endpoint } from "../provider.ts";
import type { CoreDeps } from "./deps.ts";
import { openaiPayload } from "./openai-payload.ts";

type ChatApi = "anthropic-messages" | "openai-responses" | "openai-completions";

/**
 * The chat API a provider speaks. OpenAI's own endpoint takes tools together with an effort only on
 * Responses from GPT-5.4 on, and every tars request has tools; an endpoint of the owner's is
 * asked only for the Chat Completions that compatible servers have in common.
 */
const apiOf = (p: TarsProvider, custom: boolean): ChatApi =>
  p === "anthropic"
    ? "anthropic-messages"
    : p === "openai" && !custom
      ? "openai-responses"
      : "openai-completions";

/** tars's catalog entry as a pi-ai chat model. Prices are per million tokens on both sides. */
export function piModel(m: ResolvedModel, baseUrl: string, custom = false): Model<Api> {
  return {
    id: m.id,
    name: m.label,
    api: apiOf(m.provider, custom),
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
    // null: a request without an effort says nothing of it, as a model that cannot turn reasoning
    // off refuses "none".
    ...(m.provider === "openai"
      ? {
          thinkingLevelMap: {
            ...Object.fromEntries((m.effortLevels ?? []).map((e) => [e, e])),
            off: m.thinkingTypes.includes("disabled") ? "none" : null,
          },
          // A compatible server may know neither of these OpenAI additions.
          ...(custom ? { compat: { supportsStore: false, supportsDeveloperRole: false } } : {}),
        }
      : {}),
  } as Model<Api>;
}

export interface TarsModels {
  readonly models: MutableModels;
  /**
   * Makes a catalog entry known to Pi, at the owner's endpoint if there is one
   * (ProviderConfig.baseUrl): a conversation names its model by provider and id.
   */
  use(m: ResolvedModel, baseUrl?: string): void;
}

interface InUse extends Endpoint {
  readonly setting: string | undefined;
}

/**
 * Pi resolves a conversation's model through these providers. Each provider's key comes only
 * from deps.secrets, and every request goes through `wrap` (guardApi): nothing reaches the
 * network without tars's attribution and books.
 */
export function createTarsModels(
  deps: Pick<CoreDeps, "paths" | "secrets" | "env" | "warn">,
  wrap: (api: ProviderStreams) => ProviderStreams,
): TarsModels {
  const models = createModels({
    authContext: { env: async () => undefined, fileExists: async () => false },
  });
  const known = new Map<TarsProvider, Map<string, Model<Api>>>(
    PROVIDERS.map((p) => [p, new Map()]),
  );
  const inUse = new Map<TarsProvider, InUse>();
  const apis: Readonly<Record<ChatApi, ProviderStreams>> = {
    "anthropic-messages": wrap(anthropicMessagesApi()),
    "openai-responses": wrap(openaiPayload(openAIResponsesApi())),
    "openai-completions": wrap(openAICompletionsApi()),
  };
  for (const p of PROVIDERS) {
    const through = <O extends object>(options: O | undefined): O => {
      const send = inUse.get(p)?.fetch;
      return { ...options, ...(send === undefined ? {} : { fetch: send }) } as O;
    };
    const provider: Provider = {
      id: p,
      name: p,
      auth: {
        apiKey: {
          name: "keyring",
          resolve: async () => {
            const { key, baseUrl } = await keyWithEndpoint(deps.paths, deps.secrets, p);
            // The endpoint moved while this turn runs: the key there now is not for the old one.
            if (key === null || key === "" || baseUrl !== inUse.get(p)?.setting) return undefined;
            return { auth: { apiKey: key }, source: "keyring" };
          },
        },
      },
      getModels: () => [...(known.get(p)?.values() ?? [])],
      stream: (model, context, options) =>
        apis[model.api as ChatApi].stream(model, context, through(options)),
      streamSimple: (model, context, options) =>
        apis[model.api as ChatApi].streamSimple(model, context, through(options)),
    };
    models.setProvider(provider);
  }
  return {
    models,
    use(m, setting) {
      let at = inUse.get(m.provider);
      if (at === undefined || at.setting !== setting) {
        at = { ...endpointFor(m.provider, deps.env, deps.warn, setting), setting };
        inUse.set(m.provider, at);
        known.get(m.provider)?.clear();
      }
      known.get(m.provider)?.set(m.id, piModel(m, at.url, setting !== undefined));
    },
  };
}
