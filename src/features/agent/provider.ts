import { TarsError } from "../../core/exit.ts";
import type { Env } from "../../core/paths.ts";
import type { Provider } from "../../core/secrets.ts";
import { endpointFetch } from "./endpoints.ts";
import type { ListedModel, ModelRequest, ProviderEvent } from "./types.ts";

export interface ProviderAdapter {
  readonly provider: Provider;
  stream(req: ModelRequest, signal: AbortSignal): AsyncIterable<ProviderEvent>;
  listModels(signal: AbortSignal): Promise<readonly ListedModel[]>;
}

export type ProviderErrorKind =
  | "spend_limit"
  | "rate_limit"
  | "overloaded"
  | "server"
  | "connection"
  | "auth"
  | "bad_request"
  | "aborted";

export interface ProviderErrorInit {
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly receivedStart: boolean;
  readonly receivedContent: boolean;
  readonly detail?: string;
  /** See ProviderError.mayHaveRun. */
  readonly mayHaveRun?: boolean;
  /** See ProviderError.callBytes. */
  readonly callBytes?: number;
}

/**
 * The message carries only the kind and the status: it may reach the log. `detail`, the
 * provider's own complaint about a bad request, goes only to the frontend and the error item.
 */
export class ProviderError extends Error {
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly receivedStart: boolean;
  readonly receivedContent: boolean;
  readonly detail?: string;
  /**
   * No start, yet the upstream may have run the request: set by the compatible adapter, whose
   * start waits for the first chunk, when the headers came and the body broke off, or on abort.
   * A reasoning model may think for minutes before that chunk.
   */
  readonly mayHaveRun?: boolean;
  /** The compatible adapter's end-event callBytes so far: a broken stream's output too. */
  readonly callBytes?: number;

  constructor(
    readonly kind: ProviderErrorKind,
    init: ProviderErrorInit,
  ) {
    super(init.status === undefined ? kind : `${kind} (HTTP ${init.status})`);
    this.name = "ProviderError";
    this.receivedStart = init.receivedStart;
    this.receivedContent = init.receivedContent;
    if (init.status !== undefined) this.status = init.status;
    if (init.retryAfterMs !== undefined) this.retryAfterMs = init.retryAfterMs;
    if (init.detail !== undefined) this.detail = init.detail;
    if (init.mayHaveRun === true) this.mayHaveRun = true;
    if (init.callBytes !== undefined && init.callBytes > 0) this.callBytes = init.callBytes;
  }
}

export const DATA_POLICY_DETAIL =
  "OpenRouter 沒有符合資料政策的上游能服務這個模型。換一個模型，或檢查 OpenRouter 帳號的資料政策設定";

const DETAIL_LIMIT = 500;
const TOKEN_RUN = /[A-Za-z0-9+/=_%]{16,}/g;
const TOKEN_MARK = /[0-9+/=%]/;

/** Whitespace between its characters too: a transcript joins the pieces it hears with spaces. */
export function maskKey(text: string, apiKey: string): string {
  if (apiKey === "") return text;
  const spaced = [...apiKey].map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s*");
  return text.replace(new RegExp(spaced, "g"), "[金鑰已遮蔽]");
}

/**
 * A provider's own complaint, as shown to the owner: it is stored in the error item and shown on
 * the terminal, and an upstream may echo the request back. Callers pass only the body's
 * error.message: never metadata.raw, the rest of the body, or a body that is not JSON. Then,
 * before the cut so it cannot leave part of one, the key as sent goes, and so does any
 * token-shaped run, which covers the key in encodings no list could name: 16 or more of
 * [A-Za-z0-9+/=_%] with a digit or one of +/=%. "." and "-" break a run so a model id survives;
 * a word or an identifier like thought_signature has no mark. A path with a digit, as
 * /v1beta/openai/chat/completions, goes too. A key the upstream itself cut short enough to leave
 * no such run stays.
 */
export function scrubDetail(message: string, apiKey: string, limit = DETAIL_LIMIT): string {
  const out = maskKey(message, apiKey);
  return out.replace(TOKEN_RUN, (run) => (TOKEN_MARK.test(run) ? "[已遮蔽]" : run)).slice(0, limit);
}

export const ANTHROPIC_API = "https://api.anthropic.com";
/** Kept here rather than in openai-compat.ts so naming them does not load the SDK. */
export const COMPAT_ENDPOINTS = {
  openai: "https://api.openai.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta/openai/",
  openrouter: "https://openrouter.ai/api/v1",
} as const;
export const E2E_BASE_URL_VAR = "TARS_E2E_ANTHROPIC_BASE_URL";

/** The variables that point a provider at an e2e fake; each can send a key elsewhere. */
export const E2E_BASE_URL_VARS: Readonly<Record<Provider, string>> = {
  anthropic: E2E_BASE_URL_VAR,
  gemini: "TARS_E2E_GEMINI_BASE_URL",
  openai: "TARS_E2E_OPENAI_BASE_URL",
  openrouter: "TARS_E2E_OPENROUTER_BASE_URL",
};

/**
 * undefined or "": undefined. Anything else must be <scheme>://127.0.0.1:<port>, or this throws.
 * Two independent checks: the regex alone would let "http://127.0.0.1:80@host" through a sloppy
 * URL parser, the parser alone would accept paths and credentials.
 */
export function loopbackUrl(
  varName: string,
  value: string | undefined,
  scheme: "http" | "ws",
): string | undefined {
  if (value === undefined || value === "") return undefined;
  const refuse = () =>
    new TarsError(`${varName} must be ${scheme}://127.0.0.1:<port>, nothing else`);
  const port = new RegExp(`^${scheme}://127\\.0\\.0\\.1:([1-9]\\d{0,4})$`).exec(value)?.[1];
  if (port === undefined || Number(port) > 65535) throw refuse();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw refuse();
  }
  const clean =
    url.protocol === `${scheme}:` &&
    url.hostname === "127.0.0.1" &&
    url.username === "" &&
    url.password === "" &&
    url.pathname === "/" &&
    url.search === "" &&
    url.hash === "";
  if (!clean) throw refuse();
  return value;
}

export const officialUrl = (provider: Provider): string =>
  provider === "anthropic" ? ANTHROPIC_API : COMPAT_ENDPOINTS[provider];

export interface Endpoint {
  readonly url: string;
  readonly fetch?: typeof fetch;
}

/**
 * The provider's own endpoint, the owner's (`custom`, ProviderConfig.baseUrl), or the e2e fake its
 * variable names. The fake is announced on stderr for every provider alike: the variable sends
 * the key wherever it points.
 */
export function endpointFor(
  provider: Provider,
  env: Env,
  warn: (line: string) => void,
  custom?: string,
): Endpoint {
  const name = E2E_BASE_URL_VARS[provider];
  const fake = loopbackUrl(name, env[name], "http");
  if (fake !== undefined) {
    warn(`${name} 把 ${provider} 導到 ${fake}`);
    return { url: fake };
  }
  return custom === undefined
    ? { url: officialUrl(provider) }
    : { url: custom, fetch: endpointFetch };
}

export function resolveAnthropicBaseUrl(env: Env): string {
  return loopbackUrl(E2E_BASE_URL_VAR, env[E2E_BASE_URL_VAR], "http") ?? ANTHROPIC_API;
}

export type AdapterFor = (
  provider: Provider,
  apiKey: string,
  env: Env,
  warn: (line: string) => void,
  baseUrl?: string,
) => Promise<ProviderAdapter>;

/** The SDK is imported on demand: loaded at the top it adds ~30 ms to every other command (P5). */
export const adapterFor: AdapterFor = async (provider, apiKey, env, warn, baseUrl) => {
  const { url, fetch } = endpointFor(provider, env, warn, baseUrl);
  const options = { apiKey, baseURL: url, warn, ...(fetch === undefined ? {} : { fetch }) };
  if (provider !== "anthropic")
    return (await import("./openai-compat.ts")).createCompatAdapter({ provider, ...options });
  return (await import("./anthropic.ts")).createAnthropicAdapter(options);
};
