import { BYOK_KEY_CHARS } from "@tars/protocol";
import type { Env } from "../../core/paths.ts";
import type { Provider } from "../../core/secrets.ts";
import { isRecord } from "../script/metadata.ts";
import { endpointFor } from "./provider.ts";

const TIMEOUT_MS = 15_000;
/** Below this a key's last four characters would give too much of it away. */
const MASK_MIN_CHARS = 20;

/** The only part of a key anything may show; undefined: only that there is one. */
export const lastFour = (key: string): string | undefined =>
  key.length < MASK_MIN_CHARS ? undefined : key.slice(-4);

/** It goes into a header: printable ASCII with no space. */
export const isKeyShaped = (key: string) =>
  key.length <= BYOK_KEY_CHARS && /^[\x21-\x7e]+$/.test(key);

const CHECK_PATH: Readonly<Record<Provider, string>> = {
  anthropic: "/v1/models?limit=1",
  gemini: "/models",
  openai: "/models",
  openrouter: "/key",
};

export type KeyCheck =
  | { readonly kind: "ok" }
  | { readonly kind: "rejected"; readonly status: number }
  | { readonly kind: "unreachable"; readonly status?: number };

/**
 * Asks the provider about a key with a request that is not billed: its model list, or for
 * OpenRouter, whose list needs no key, the key itself. A 200 counts only in the shape the
 * provider answers in, so a page some proxy put in between does not pass a key.
 */
export async function checkKey(
  provider: Provider,
  key: string,
  target: { readonly baseUrl: string | undefined; readonly env: Env; warn(line: string): void },
): Promise<KeyCheck> {
  const endpoint = endpointFor(provider, target.env, (w) => target.warn(w), target.baseUrl);
  const base = endpoint.url.replace(/\/+$/, "");
  try {
    const res = await (endpoint.fetch ?? fetch)(`${base}${CHECK_PATH[provider]}`, {
      headers:
        provider === "anthropic"
          ? { "x-api-key": key, "anthropic-version": "2023-06-01" }
          : { authorization: `Bearer ${key}` },
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const { status } = res;
    if (status === 401 || status === 403) return { kind: "rejected", status };
    const text = await res.text();
    // Gemini answers a bad key with 400, telling it apart only in words.
    if (provider === "gemini" && status === 400 && /api key/i.test(text))
      return { kind: "rejected", status };
    if (!res.ok) return { kind: "unreachable", status };
    const body: unknown = JSON.parse(text);
    const data = isRecord(body) ? body.data : undefined;
    const answered = provider === "openrouter" ? isRecord(data) : Array.isArray(data);
    return answered ? { kind: "ok" } : { kind: "unreachable", status };
  } catch {
    // Not reported further: its message may name the request, and the key is in its headers.
    return { kind: "unreachable" };
  }
}
