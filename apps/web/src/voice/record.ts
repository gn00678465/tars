import { VOICE_AUDIO_BYTES, type VoiceFormat } from "@tars/protocol";

// Only ever loaded by useVoice.ts's import() on the first microphone press, so the recorder and
// its mime strings stay off the first page load (bundle.test.ts checks): import it as a type only.

/**
 * Low enough that 30 seconds fits one message as base64 (Chromium, measured: 24 kbps Opus is
 * about 91 KB in 30 s). Only a hint to the encoder; the byte count below is what holds.
 */
export const VOICE_BITS_PER_SECOND = 24_000;
/** Fewer bytes than this holds no speech; WebKit can hand over an empty recording silently. */
export const VOICE_MIN_BYTES = 1_000;
export const VOICE_MIN_MS = 500;

export interface Picked {
  readonly mime: string;
  readonly format: VoiceFormat;
}

/**
 * Opus in WebM first (Chromium, Firefox, Safari 18.4+); else AAC in MP4, sent as m4a. Chromium's
 * audio/mp4 holds Opus, which m4a would misname, so only the AAC one counts.
 */
export function pickFormat(isTypeSupported: (mime: string) => boolean): Picked | undefined {
  if (isTypeSupported("audio/webm;codecs=opus"))
    return { mime: "audio/webm;codecs=opus", format: "webm" };
  if (isTypeSupported("audio/mp4;codecs=mp4a.40.2"))
    return { mime: "audio/mp4;codecs=mp4a.40.2", format: "m4a" };
  return undefined;
}

/**
 * The chunks that fit VOICE_AUDIO_BYTES, in order: a recording that ran over keeps what came
 * before. Each chunk after the first is a later part of the same file, so dropping the tail
 * leaves the recording shorter, not broken.
 */
export function within(chunks: readonly Blob[], limit = VOICE_AUDIO_BYTES): Blob[] {
  const kept: Blob[] = [];
  let total = 0;
  for (const c of chunks) {
    if (total + c.size > limit) break;
    kept.push(c);
    total += c.size;
  }
  return kept;
}

/** Stop before the next chunk could pass the limit: chunks come about once a second. */
export const nearLimit = (bytes: number, largest: number, limit = VOICE_AUDIO_BYTES) =>
  bytes + largest * 1.5 > limit;

/** Raw bytes to base64: btoa takes a binary string, built in slices to stay off the call stack. */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** The chunks as one file, in base64. */
export async function encode(chunks: readonly Blob[]): Promise<string> {
  return toBase64(new Uint8Array(await new Blob([...chunks]).arrayBuffer()));
}

export interface RecorderEvents {
  /** The recorder ended (stop, the byte limit, or the stream ending); every chunk it gave. */
  stopped(chunks: Blob[]): void;
  failed(): void;
}

/**
 * Records `media` with one chunk a second and stops itself near the byte limit. Throws when the
 * recorder cannot be made or started (NotSupportedError when the stream went inactive after the
 * prompt); the caller owns the stream and lets its tracks go.
 */
export function startRecorder(
  media: MediaStream,
  picked: Picked,
  on: RecorderEvents,
): MediaRecorder {
  const rec = new MediaRecorder(media, {
    mimeType: picked.mime,
    audioBitsPerSecond: VOICE_BITS_PER_SECOND,
  });
  const chunks: Blob[] = [];
  let bytes = 0;
  let largest = 0;
  rec.ondataavailable = (e) => {
    if (e.data.size === 0) return;
    chunks.push(e.data);
    bytes += e.data.size;
    largest = Math.max(largest, e.data.size);
    if (nearLimit(bytes, largest) && rec.state !== "inactive") rec.stop();
  };
  rec.onerror = () => on.failed();
  rec.onstop = () => on.stopped(chunks);
  rec.start(1000);
  return rec;
}
