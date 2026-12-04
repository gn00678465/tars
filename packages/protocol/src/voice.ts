import { z } from "zod";

/**
 * voice.transcribe: one recording, sent whole as base64 in one message. The raw bytes stop at
 * VOICE_AUDIO_BYTES so the base64, at 4/3, plus the envelope still fits MESSAGE_BYTES with room.
 */
export const VOICE_AUDIO_BYTES = 180_000;
export const VOICE_AUDIO_CHARS = Math.ceil(VOICE_AUDIO_BYTES / 3) * 4;
export const VOICE_SECONDS = 30;
/** voice.result's text: 30 seconds of speech is a few hundred characters. */
export const VOICE_TEXT_CHARS = 10_000;
/** voice.result's detail: the provider's own words for a refusal, cut. */
export const VOICE_DETAIL_CHARS = 300;

export const VOICE_FORMATS = ["webm", "m4a"] as const;
export type VoiceFormat = (typeof VOICE_FORMATS)[number];

export const voiceTranscribe = z.strictObject({
  audio: z
    .string()
    .min(4)
    .max(VOICE_AUDIO_CHARS)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/)
    .refine((a) => a.length % 4 === 0, "not base64"),
  format: z.enum(VOICE_FORMATS),
  durationMs: z
    .number()
    .int()
    .positive()
    .max((VOICE_SECONDS + 5) * 1000),
});

/**
 * Why a voice.transcribe gave no text. The retryable ones (rate_limit, upstream, timeout,
 * connection) may succeed with the same recording; the page keeps it for them.
 */
export const VOICE_FAILURES = [
  "not_configured",
  "no_key",
  "budget_stopped",
  "daily_cap",
  "budget_unreadable",
  "no_audio",
  "auth",
  "credits",
  "too_large",
  "rate_limit",
  "upstream",
  "timeout",
  "connection",
  "data_policy",
  "rejected",
  "bad_response",
  /** The local end could not read its config or the keyring. */
  "local_error",
] as const;
export type VoiceFailure = (typeof VOICE_FAILURES)[number];
export const VOICE_RETRYABLE: ReadonlySet<VoiceFailure> = new Set([
  "rate_limit",
  "upstream",
  "timeout",
  "connection",
]);

/**
 * The answer to voice.transcribe, only to the page that asked. ok with text "" is a recording the
 * service heard nothing in. detail is the provider's refusal, for rejected.
 */
export const voiceResult = z.strictObject({
  state: z.enum(["ok", "failed"]),
  text: z.string().max(VOICE_TEXT_CHARS).optional(),
  reason: z.enum(VOICE_FAILURES).optional(),
  detail: z.string().max(VOICE_DETAIL_CHARS).optional(),
  costUsd: z.number().optional(),
});

/** status.voice: the local end takes voice.transcribe, ready or why not. */
export const wireVoiceStatus = z.strictObject({
  ready: z.boolean(),
  reason: z.enum(["not_configured", "no_key"]).optional(),
});
