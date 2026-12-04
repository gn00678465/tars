import type { Database } from "bun:sqlite";
import type { VoiceFailure, VoiceFormat, WireStatus } from "@tars/protocol";
import { VOICE_DETAIL_CHARS, VOICE_TEXT_CHARS } from "@tars/protocol";
import type { Env, TarsPaths } from "../../core/paths.ts";
import type { SecretStore } from "../../core/secrets.ts";
import type { TarsConfig } from "../agent/config.ts";
import { reserveVoice, settleVoice } from "../agent/ledger.ts";
import type { Log } from "../agent/log.ts";
import { baseUrlFor, DATA_POLICY_DETAIL, scrubDetail } from "../agent/provider.ts";
import { wikiSpend } from "../wiki/db.ts";

/**
 * What a transcription is held to before it is sent, per minute of audio. A conservative
 * estimate, not a price: OpenRouter's documentation gives none for its transcription models,
 * and the row takes the provider's usage.cost once the answer comes.
 */
export const VOICE_RESERVE_USD_PER_MINUTE = 0.02;
/** OpenRouter's upstream gives up after about 60 seconds; this waits a little longer. */
export const VOICE_TIMEOUT_MS = 90_000;
/** Fewer bytes than this is a recording with nothing in it (WebKit can hand over 0 bytes). */
export const VOICE_MIN_BYTES = 1_000;
/**
 * The model's context: Traditional characters, English words as said. Only some upstreams take
 * a prompt (OpenRouter: OpenAI, Azure, Groq, Together); the others ignore it.
 */
export const VOICE_PROMPT =
  "以下是繁體中文的口述，可能夾雜英文指令、程式名稱與檔名，例如 git、tars、README.md。中文用繁體字輸出；英文照原字輸出，不翻譯、不改大小寫。";

export type VoiceStatus = NonNullable<WireStatus["voice"]>;

/** Whether this machine can take a recording now: OpenRouter on, its key in the keyring. */
export async function voiceStatus(
  config: TarsConfig,
  secrets: Pick<SecretStore, "get">,
): Promise<VoiceStatus> {
  if (config.providers.openrouter?.enabled !== true)
    return { ready: false, reason: "not_configured" };
  if ((await secrets.get("llm:openrouter")) === null) return { ready: false, reason: "no_key" };
  return { ready: true };
}

export interface VoiceDeps {
  readonly db: Database;
  /** The wiki's own spend counts against the same caps, as for a chat request. */
  readonly paths: TarsPaths;
  readonly env: Env;
  readonly secrets: Pick<SecretStore, "get">;
  readonly log: Log;
  config(): Promise<TarsConfig>;
  now(): number;
  warn(line: string): void;
  /** VOICE_TIMEOUT_MS unless a test says otherwise. */
  readonly timeoutMs?: number;
}

export interface VoiceRequest {
  readonly audio: string;
  readonly format: VoiceFormat;
  readonly durationMs: number;
  /** "" on a new conversation. */
  readonly convId: string;
}

export type VoiceOutcome =
  | { readonly ok: true; readonly text: string; readonly costUsd: number }
  | {
      readonly ok: false;
      readonly reason: VoiceFailure;
      readonly detail?: string;
      readonly costUsd?: number;
    };

type Settle = Parameters<typeof settleVoice>[2];

/**
 * One recording to text through OpenRouter's /audio/transcriptions, its JSON form: the audio
 * goes as the base64 the page sent. Booked like a chat request: reserved before it goes,
 * settled whatever happens. Throws only when the config or the keyring cannot be read.
 */
export async function transcribe(
  deps: VoiceDeps,
  req: VoiceRequest,
  signal: AbortSignal,
): Promise<VoiceOutcome> {
  const config = await deps.config();
  const cfg = config.providers.openrouter;
  if (cfg?.enabled !== true) return { ok: false, reason: "not_configured" };
  const apiKey = await deps.secrets.get("llm:openrouter");
  if (apiKey === null) return { ok: false, reason: "no_key" };
  if (decodedBytes(req.audio) < VOICE_MIN_BYTES) return { ok: false, reason: "no_audio" };
  const now = new Date(deps.now());
  const reserveUsd = (Math.max(req.durationMs, 1_000) / 60_000) * VOICE_RESERVE_USD_PER_MINUTE;
  let usageId: number;
  try {
    const other = wikiSpend(deps.paths, deps.db, "openrouter", cfg, now);
    if (other === undefined) return { ok: false, reason: "budget_unreadable" };
    const r = reserveVoice(deps.db, {
      provider: "openrouter",
      cfg,
      now,
      reserveUsd,
      other,
      convId: req.convId,
      model: config.voice.model,
      durationMs: req.durationMs,
    });
    if (!r.ok) return { ok: false, reason: r.reason };
    usageId = r.usageId;
  } catch (err) {
    deps.log.log("warning", { provider: "openrouter", ...errorName(err) });
    return { ok: false, reason: "budget_unreadable" };
  }
  const settle = (end: Settle) => settleVoice(deps.db, usageId, end);
  const fail = (reason: VoiceFailure, end: Settle, detail?: string): VoiceOutcome => {
    const costUsd = settle(end);
    deps.log.log("voice", { state: end.kind, voice: reason, costUsd, ...status });
    return { ok: false, reason, costUsd, ...(detail === undefined ? {} : { detail }) };
  };

  const body = {
    model: config.voice.model,
    input_audio: { data: req.audio, format: req.format },
    prompt: VOICE_PROMPT,
    ...(config.voice.language === "" ? {} : { language: config.voice.language }),
    // D27, as for chat: no upstream that keeps or trains on the content.
    provider: { data_collection: "deny" },
  };
  const timeout = AbortSignal.timeout(deps.timeoutMs ?? VOICE_TIMEOUT_MS);
  let res: Response;
  const status: { status?: number } = {};
  try {
    res = await fetch(`${baseUrlFor("openrouter", deps.env, deps.warn)}/audio/transcriptions`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, timeout]),
    });
  } catch {
    // Sent, maybe run: the reservation stays as the estimate.
    return fail(timeout.aborted ? "timeout" : "connection", { kind: "estimated" });
  }
  status.status = res.status;
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    if (timeout.aborted) return fail("timeout", { kind: "estimated" });
    return res.ok
      ? fail("bad_response", { kind: "estimated" })
      : fail(failureOf(res.status, ""), { kind: "voided" });
  }
  if (!res.ok) {
    const message = errorMessage(json);
    const reason = failureOf(res.status, message);
    // A status before any answer: refused, charged nothing (as ledger.recordFailure).
    if (reason === "data_policy") return fail(reason, { kind: "voided" }, DATA_POLICY_DETAIL);
    const detail =
      reason === "rejected" && message !== ""
        ? scrubDetail(message, apiKey, VOICE_DETAIL_CHARS)
        : undefined;
    return fail(reason, { kind: "voided" }, detail);
  }
  const out = json as { text?: unknown; usage?: Record<string, unknown> } | null;
  if (typeof out?.text !== "string") return fail("bad_response", { kind: "estimated" });
  const usage = out.usage ?? {};
  const costUsd = settle({
    kind: "final",
    ...(isAmount(usage.cost) ? { costUsd: usage.cost } : {}),
    ...(isCount(usage.input_tokens) ? { input: usage.input_tokens } : {}),
    ...(isCount(usage.output_tokens) ? { output: usage.output_tokens } : {}),
  });
  deps.log.log("voice", {
    state: isAmount(usage.cost) ? "final" : "estimated",
    costUsd,
    ...(isAmount(usage.cost) ? {} : { voice: "no_cost" as const }),
  });
  return { ok: true, text: out.text.trim().slice(0, VOICE_TEXT_CHARS), costUsd };
}

/** OpenRouter's statuses (api-reference/stt), the provider's words for a data policy refusal. */
export function failureOf(status: number, message: string): VoiceFailure {
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "credits";
  if (status === 413) return "too_large";
  if (status === 429) return "rate_limit";
  if (status === 404 && /data policy/i.test(message)) return "data_policy";
  if (status === 408 || status === 504 || status === 524) return "timeout";
  if (status >= 500) return "upstream";
  return "rejected";
}

function errorMessage(json: unknown): string {
  const m = (json as { error?: { message?: unknown } } | null)?.error?.message;
  return typeof m === "string" ? m : "";
}

const isAmount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;

/** The bytes a base64 string holds, without decoding it. */
const decodedBytes = (b64: string) =>
  (b64.length / 4) * 3 - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);

const errorName = (err: unknown) => {
  const name = err instanceof Error ? err.name.slice(0, 32) : undefined;
  return name !== undefined && /^\w+$/.test(name) ? { errorName: name } : {};
};
