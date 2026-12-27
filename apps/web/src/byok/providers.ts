import type { ByokAlias, ByokResult } from "@tars/protocol";

export type ByokProvider = ByokAlias["provider"];
export type ByokModel = ByokResult["models"][number];
export type ByokProviderState = ByokResult["providers"][number];

export interface ProviderInfo {
  readonly id: ByokProvider;
  readonly name: string;
  readonly badge: string;
  readonly console: { readonly name: string; readonly url: string };
  /** The provider's own endpoint, without https://. */
  readonly endpoint: string;
  /** It lists hundreds of models: none is taken until the owner names it. */
  readonly byName?: true;
}

export const PROVIDERS: readonly ProviderInfo[] = [
  {
    id: "anthropic",
    name: "Anthropic",
    badge: "A",
    console: {
      name: "Anthropic Console",
      url: "https://console.anthropic.com/settings/keys",
    },
    endpoint: "api.anthropic.com",
  },
  {
    id: "gemini",
    name: "Gemini",
    badge: "G",
    console: { name: "Google AI Studio", url: "https://aistudio.google.com/apikey" },
    endpoint: "generativelanguage.googleapis.com/v1beta/openai",
  },
  {
    id: "openai",
    name: "OpenAI",
    badge: "O",
    console: { name: "OpenAI Platform", url: "https://platform.openai.com/api-keys" },
    endpoint: "api.openai.com/v1",
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    badge: "R",
    console: { name: "OpenRouter Keys", url: "https://openrouter.ai/settings/keys" },
    endpoint: "openrouter.ai/api/v1",
    byName: true,
  },
];

export const providerInfo = (id: ByokProvider): ProviderInfo =>
  PROVIDERS.find((p) => p.id === id) as ProviderInfo;

export const asProvider = (name: string | undefined): ByokProvider | undefined =>
  PROVIDERS.find((p) => p.id === name)?.id;

export type EndpointInput =
  | { readonly ok: true; readonly baseUrl: string | null; readonly origin: string }
  | { readonly ok: false; readonly text: string };

const SCHEME = /^([a-z][a-z0-9+.-]*):\/\//i;

export const originOf = (info: ProviderInfo, baseUrl: string | null): string =>
  new URL(baseUrl ?? `https://${info.endpoint}`).origin;

/** What was typed after the fixed https://. The local end checks the address again. */
export function endpointInput(info: ProviderInfo, typed: string): EndpointInput {
  const text = typed.trim();
  const scheme = SCHEME.exec(text)?.[1]?.toLowerCase();
  if (scheme !== undefined && scheme !== "https")
    return { ok: false, text: "只接受 https:// 端點，不支援明文連線。" };
  const rest = text.replace(SCHEME, "").replace(/\/+$/, "");
  if (rest === "") return { ok: false, text: "請輸入端點位址。" };
  const url = `https://${rest}`;
  if (!URL.canParse(url)) return { ok: false, text: "這不是有效的網址。" };
  return {
    ok: true,
    baseUrl: rest === info.endpoint ? null : url,
    origin: new URL(url).origin,
  };
}
