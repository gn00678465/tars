import { z } from "zod";
import { id } from "./envelope.ts";

/**
 * Voice input streams to the local end while the owner speaks: voice.start opens a session,
 * voice.audio carries about 100 ms of 16 kHz 16-bit little-endian mono PCM at a time, voice.stop
 * ends it. The local end answers with voice.ready, voice.text and voice.end, each with re = the
 * voice.start's id, only to the page that started it.
 */
export const VOICE_SAMPLE_RATE = 16_000;
/** Gemini Live closes a session after 10 minutes; the page stops a little before. */
export const VOICE_SESSION_MS = 600_000;
/** One voice.audio's raw bytes: half a second, five times what the page sends. */
export const VOICE_CHUNK_BYTES = 16_000;
export const VOICE_CHUNK_CHARS = Math.ceil(VOICE_CHUNK_BYTES / 3) * 4;
/** The text so far: ten minutes of speech is a few thousand characters. */
export const VOICE_TEXT_CHARS = 10_000;
/** voice.end's detail: the provider's own words for a refusal, cut. */
export const VOICE_DETAIL_CHARS = 300;

/** SMART: Gemini tidies the text as it goes. VERBATIM: word for word. */
export const VOICE_MODES = ["SMART", "VERBATIM"] as const;
export type VoiceMode = (typeof VOICE_MODES)[number];

export const voiceStart = z.strictObject({ mode: z.enum(VOICE_MODES) });

export const voiceAudio = z.strictObject({
  session: id,
  data: z
    .string()
    .min(4)
    .max(VOICE_CHUNK_CHARS)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/)
    .refine((a) => a.length % 4 === 0, "not base64")
    .refine((a) => {
      const bytes = (a.length / 4) * 3 - (a.endsWith("==") ? 2 : a.endsWith("=") ? 1 : 0);
      return bytes <= VOICE_CHUNK_BYTES && bytes % 2 === 0;
    }, "not whole 16-bit samples within VOICE_CHUNK_BYTES"),
});

export const voiceStop = z.strictObject({ session: id });

/** Why a session ended without its text, or before it began. */
export const VOICE_FAILURES = [
  "not_configured",
  "no_key",
  "budget_stopped",
  "daily_cap",
  "budget_unreadable",
  "auth",
  "rate_limit",
  "upstream",
  "timeout",
  "connection",
  "rejected",
  "bad_response",
  /** The local end could not read its config or the keyring, or could not book the cost. */
  "local_error",
] as const;
export type VoiceFailure = (typeof VOICE_FAILURES)[number];

/** The whole text so far, the provisional tail included: it replaces the last one. */
export const voiceText = z.strictObject({ text: z.string().max(VOICE_TEXT_CHARS) });

/**
 * The session is over. done: the final text, "" when nothing was heard. failed: why, and the text
 * heard before it, if any. costUsd: what it was booked at.
 */
export const voiceEnd = z.strictObject({
  state: z.enum(["done", "failed"]),
  text: z.string().max(VOICE_TEXT_CHARS).optional(),
  reason: z.enum(VOICE_FAILURES).optional(),
  detail: z.string().max(VOICE_DETAIL_CHARS).optional(),
  costUsd: z.number().optional(),
});

/** status.voice: the local end takes voice.start, ready or why not. */
export const wireVoiceStatus = z.strictObject({
  ready: z.boolean(),
  reason: z.enum(["not_configured", "no_key"]).optional(),
});
