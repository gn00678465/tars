import type { Database } from "bun:sqlite";
import {
  VOICE_DETAIL_CHARS,
  VOICE_SAMPLE_RATE,
  VOICE_SESSION_MS,
  type ServerMessage,
  type VoiceFailure,
  type VoiceMode,
  type WireStatus,
} from "@tars/protocol";
import { Converter } from "opencc-js/cn2t";
import type { Env, TarsPaths } from "../../core/paths.ts";
import type { SecretStore } from "../../core/secrets.ts";
import type { ProviderConfig, TarsConfig } from "../agent/config.ts";
import { accrueVoice, reserveVoice, settleVoice } from "../agent/ledger.ts";
import { keyWithEndpoint } from "../agent/endpoints.ts";
import type { Log } from "../agent/log.ts";
import { loopbackUrl, maskKey, scrubDetail } from "../agent/provider.ts";
import { wikiSpend } from "../wiki/db.ts";
import { hear, NOTHING_HEARD, shown, type Heard, type Transcript } from "./transcript.ts";

/**
 * An estimate, not a price Gemini reports: the official pricing page's summary for Gemini 3.5
 * Transcribe Live is about 0.009 USD a minute of audio. A session reserves its longest length at
 * this rate and is settled at it for the audio it sent.
 */
export const VOICE_USD_PER_MINUTE = 0.009;

export const VOICE_PROMPT =
  "以下是口述內容，可能夾雜英文指令、程式名稱與檔名，例如 git、tars、README.md。優先使用繁體中文（台灣用字）輸出；夾雜的英文指令、程式名稱、檔名照原字輸出，不翻譯、不改大小寫。";

export const GEMINI_LIVE_ORIGIN = "wss://generativelanguage.googleapis.com";
export const GEMINI_LIVE_PATH =
  "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
/** Points the session at an e2e fake: ws://127.0.0.1:<port>, nothing else. */
export const E2E_GEMINI_LIVE_VAR = "TARS_E2E_GEMINI_LIVE_URL";

const PCM_BYTES_PER_SECOND = VOICE_SAMPLE_RATE * 2;
const costOf = (pcmBytes: number) => (pcmBytes / PCM_BYTES_PER_SECOND / 60) * VOICE_USD_PER_MINUTE;
const MAX_PCM_BYTES = (VOICE_SESSION_MS / 1000) * PCM_BYTES_PER_SECOND;
const MIME = `audio/pcm;rate=${VOICE_SAMPLE_RATE}`;

export interface VoiceTiming {
  /** From the connect to setupComplete. */
  readonly setupMs: number;
  /** After audioStreamEnd: the last words Gemini settles come in this long. */
  readonly flushMs: number;
  /** From setupComplete: the session stops itself before Gemini's 10 minutes. */
  readonly sessionMs: number;
}

export const VOICE_TIMING: VoiceTiming = {
  setupMs: 15_000,
  flushMs: 450,
  sessionMs: VOICE_SESSION_MS - 5_000,
};

export type VoiceStatus = NonNullable<WireStatus["voice"]>;

/** Gemini Live is at Google only: a key for an endpoint of the owner's must not go there. */
const takesVoice = (cfg: ProviderConfig | undefined): cfg is ProviderConfig =>
  cfg?.enabled === true && cfg.baseUrl === undefined;

export async function voiceStatus(
  config: TarsConfig,
  secrets: Pick<SecretStore, "get">,
): Promise<VoiceStatus> {
  if (!takesVoice(config.providers.gemini)) return { ready: false, reason: "not_configured" };
  if ((await secrets.get("llm:gemini")) === null) return { ready: false, reason: "no_key" };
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
  readonly timing?: Partial<VoiceTiming>;
}

export type VoiceEnd = Extract<ServerMessage, { kind: "voice.end" }>["p"];

export interface VoiceSink {
  ready(): void;
  text(text: string): void;
  /** Once, last. */
  end(end: VoiceEnd): void;
}

export interface VoiceSession {
  /** About 100 ms of PCM, as base64; dropped unless the session is live. */
  audio(data: string): void;
  /** The owner is done: Gemini gets audioStreamEnd and a moment to settle the last words. */
  stop(): void;
  /** The page is gone or tars serve stops: closed now, without waiting for the last words. */
  close(): void;
}

/**
 * Opens a session; its outcome, failures before Gemini included, comes through `sink`, never
 * before this returns.
 */
export function openVoice(
  deps: VoiceDeps,
  req: { readonly mode: VoiceMode; readonly convId: string },
  sink: VoiceSink,
): VoiceSession {
  const session = new GeminiVoice(deps, req, sink);
  void session.start().catch((err: unknown) => {
    deps.log.log("warning", { provider: "gemini", ...errorName(err) });
    session.fail("local_error");
  });
  return session;
}

type Settled =
  | { readonly kind: "unreserved" }
  | { readonly kind: "booked"; readonly costUsd: number }
  | { readonly kind: "settleFailed" };

type Phase =
  | { readonly kind: "preparing" }
  | { readonly kind: "connecting"; readonly ws: WebSocket }
  | { readonly kind: "live"; readonly ws: WebSocket }
  | { readonly kind: "flushing"; readonly ws: WebSocket }
  | { readonly kind: "ended" };

class GeminiVoice implements VoiceSession {
  private phase: Phase = { kind: "preparing" };
  private transcript: Transcript = NOTHING_HEARD;
  private said = "";
  private usageId: number | undefined;
  private apiKey = "";
  private audioBytes = 0;
  private tokens: { input?: number; output?: number } = {};
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly timing: VoiceTiming;
  private convert: (s: string) => string = (s) => s;

  constructor(
    private readonly deps: VoiceDeps,
    private readonly req: { readonly mode: VoiceMode; readonly convId: string },
    private readonly sink: VoiceSink,
  ) {
    this.timing = { ...VOICE_TIMING, ...deps.timing };
  }

  async start(): Promise<void> {
    const { deps } = this;
    const config = await deps.config();
    const cfg = config.providers.gemini;
    if (!takesVoice(cfg)) return this.fail("not_configured");
    const { key: apiKey, baseUrl } = await keyWithEndpoint(deps.paths, deps.secrets, "gemini");
    if (baseUrl !== undefined) return this.fail("not_configured");
    if (apiKey === null) return this.fail("no_key");
    const fake = loopbackUrl(E2E_GEMINI_LIVE_VAR, deps.env[E2E_GEMINI_LIVE_VAR], "ws");
    if (fake !== undefined) deps.warn(`${E2E_GEMINI_LIVE_VAR} 把 Gemini Live 導到 ${fake}`);
    if (this.phase.kind !== "preparing") return;
    this.apiKey = apiKey;
    // cn → twp only for Chinese (zh, or cmn as Gemini's docs list it): the converter would
    // rewrite Japanese kanji too.
    if (/^(zh|cmn)(-|$)/i.test(config.voice.language))
      this.convert = Converter({ from: "cn", to: "twp" });

    const now = new Date(deps.now());
    try {
      const other = wikiSpend(deps.paths, deps.db, "gemini", cfg, now);
      if (other === undefined) return this.fail("budget_unreadable");
      const r = reserveVoice(deps.db, {
        provider: "gemini",
        cfg,
        now,
        reserveUsd: costOf(MAX_PCM_BYTES),
        other,
        convId: this.req.convId,
        model: config.voice.model,
        durationMs: VOICE_SESSION_MS,
      });
      if (!r.ok) return this.fail(r.reason);
      this.usageId = r.usageId;
    } catch (err) {
      deps.log.log("warning", { provider: "gemini", ...errorName(err) });
      return this.fail("budget_unreadable");
    }

    // The key goes in the query, as Google's own SDK sends it; the URL is never logged or shown.
    const url = `${fake ?? GEMINI_LIVE_ORIGIN}${GEMINI_LIVE_PATH}?key=${encodeURIComponent(apiKey)}`;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      return this.fail("connection");
    }
    ws.binaryType = "arraybuffer";
    this.phase = { kind: "connecting", ws };
    this.wait(this.timing.setupMs, () => this.fail("timeout"));
    ws.onopen = () => {
      if (this.phase.kind !== "connecting") return;
      ws.send(JSON.stringify(setupMessage(config.voice, this.req.mode)));
    };
    ws.onmessage = (e: MessageEvent) => this.message(e.data);
    ws.onclose = (e: CloseEvent) => this.closed(e.code, e.reason);
  }

  audio(data: string): void {
    if (this.phase.kind !== "live") return;
    const bytes = this.audioBytes + decodedBytes(data);
    if (bytes > MAX_PCM_BYTES) return this.stop();
    if (!this.accrueBeforeSend(bytes)) return this.fail("local_error");
    this.phase.ws.send(JSON.stringify({ realtimeInput: { audio: { data, mimeType: MIME } } }));
    this.audioBytes = bytes;
  }

  stop(): void {
    const p = this.phase;
    if (p.kind === "preparing" || p.kind === "connecting") return this.finish({ state: "done" });
    if (p.kind !== "live") return;
    p.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
    this.phase = { kind: "flushing", ws: p.ws };
    this.wait(this.timing.flushMs, () => this.finish({ state: "done" }));
  }

  close(): void {
    this.finish({ state: "done" });
  }

  fail(reason: VoiceFailure, detail?: string): void {
    this.finish({ state: "failed", reason, ...(detail === undefined ? {} : { detail }) });
  }

  private message(data: unknown): void {
    if (this.phase.kind === "preparing" || this.phase.kind === "ended") return;
    const m = parseGemini(data);
    if (m === undefined) return;
    if (m.setupComplete && this.phase.kind === "connecting") {
      this.phase = { kind: "live", ws: this.phase.ws };
      this.wait(this.timing.sessionMs, () => this.stop());
      this.sink.ready();
    }
    if (m.usage !== undefined) this.tokens = m.usage;
    if (m.modelTurn) this.deps.log.log("voice", { state: "skipped", provider: "gemini" });
    for (const h of m.heard)
      this.transcript = hear(this.transcript, this.req.mode, { ...h, text: this.convert(h.text) });
    const text = this.pageText();
    if (text !== this.said) {
      this.said = text;
      this.sink.text(text);
    }
  }

  private closed(code: number, reason: string): void {
    const p = this.phase;
    if (p.kind === "ended" || p.kind === "preparing") return;
    // A normal close: the stream it was told had ended, or a session that reached its length.
    if ((p.kind === "flushing" || p.kind === "live") && code === 1000)
      return this.finish({ state: "done" });
    const why = failureOf(code, reason);
    const detail =
      why === "rejected" && reason !== ""
        ? scrubDetail(reason, this.apiKey, VOICE_DETAIL_CHARS)
        : undefined;
    this.deps.log.log("voice", { state: "closed", code, voice: why });
    this.fail(why, detail);
  }

  private wait(ms: number, then: () => void): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(then, ms);
  }

  private finish(end: Omit<VoiceEnd, "text" | "costUsd">): void {
    const p = this.phase;
    if (p.kind === "ended") return;
    this.phase = { kind: "ended" };
    clearTimeout(this.timer);
    if (p.kind !== "preparing" && p.ws.readyState !== WebSocket.CLOSED) p.ws.close(1000);
    const settled = this.settle();
    const text = this.pageText();
    this.sink.end({
      ...(settled.kind === "settleFailed" && end.state === "done"
        ? { state: "failed", reason: "local_error" }
        : end),
      ...(text === "" && end.state === "failed" ? {} : { text }),
      ...(settled.kind === "booked" ? { costUsd: settled.costUsd } : {}),
    });
  }

  private pageText(): string {
    return shown(this.transcript, (text) => maskKey(text, this.apiKey));
  }

  private accrueBeforeSend(bytes: number): boolean {
    if (this.usageId === undefined) return false;
    try {
      accrueVoice(this.deps.db, this.usageId, costOf(bytes));
      return true;
    } catch (err) {
      this.deps.log.log("warning", { provider: "gemini", ...errorName(err) });
      return false;
    }
  }

  private settle(): Settled {
    if (this.usageId === undefined) return { kind: "unreserved" };
    const state = this.audioBytes === 0 ? "voided" : "estimated";
    try {
      const costUsd = settleVoice(
        this.deps.db,
        this.usageId,
        state === "voided"
          ? { kind: "voided" }
          : { kind: "estimated", costUsd: costOf(this.audioBytes), ...this.tokens },
      );
      this.deps.log.log("voice", { state, provider: "gemini", costUsd });
      return { kind: "booked", costUsd };
    } catch (err) {
      this.deps.log.log("warning", { provider: "gemini", ...errorName(err) });
      return { kind: "settleFailed" };
    }
  }
}

/** BidiGenerateContent's first message (ai.google.dev live-transcribe), in camelCase. */
export function setupMessage(voice: TarsConfig["voice"], mode: VoiceMode) {
  return {
    setup: {
      model: voice.model.startsWith("models/") ? voice.model : `models/${voice.model}`,
      generationConfig: { responseModalities: ["TEXT"] },
      systemInstruction: { parts: [{ text: VOICE_PROMPT }] },
      inputAudioTranscription: { mode, languageCodes: [voice.language] },
    },
  };
}

interface GeminiMessage {
  readonly setupComplete: boolean;
  readonly heard: readonly Heard[];
  /** Measured not to come with TEXT out and transcription on; not shown when it does. */
  readonly modelTurn: boolean;
  readonly usage?: { readonly input?: number; readonly output?: number };
}

const decoder = new TextDecoder();

/** The parts of a server message a session uses; undefined for anything not JSON. */
export function parseGemini(data: unknown): GeminiMessage | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(
      typeof data === "string"
        ? data
        : data instanceof ArrayBuffer
          ? decoder.decode(data)
          : String(data),
    );
  } catch {
    return undefined;
  }
  if (!isRecord(raw)) return undefined;
  const content = isRecord(raw.serverContent) ? raw.serverContent : {};
  const heard: Heard[] = [];
  const interim = textOf(content.interimInputTranscription);
  if (interim !== undefined) heard.push({ kind: "interim", text: interim });
  const final = textOf(content.inputTranscription);
  if (final !== undefined) heard.push({ kind: "final", text: final });
  const u = isRecord(raw.usageMetadata) ? raw.usageMetadata : undefined;
  const input = isCount(u?.promptTokenCount) ? u.promptTokenCount : undefined;
  const output = isCount(u?.responseTokenCount) ? u.responseTokenCount : undefined;
  return {
    setupComplete: raw.setupComplete !== undefined,
    heard,
    modelTurn: content.modelTurn !== undefined,
    ...(u === undefined
      ? {}
      : {
          usage: {
            ...(input === undefined ? {} : { input }),
            ...(output === undefined ? {} : { output }),
          },
        }),
  };
}

/**
 * Gemini Live ends a refused session with a close frame whose reason is Google's error text;
 * its code alone does not say which (an invalid key closes with 1007, as a bad argument does).
 */
export function failureOf(code: number, reason: string): VoiceFailure {
  if (/api.?key|permission|unauthenticated|unauthori[sz]ed/i.test(reason)) return "auth";
  if (/quota|resource.?exhausted|rate.?limit/i.test(reason)) return "rate_limit";
  if (/deadline|timed? ?out/i.test(reason)) return "timeout";
  if (code === 1006) return "connection";
  if (code === 1003 || code === 1007 || code === 1008 || code === 1009 || code === 1000)
    return "rejected";
  return "upstream";
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
const textOf = (v: unknown) => (isRecord(v) && typeof v.text === "string" ? v.text : undefined);

/** The bytes a base64 string holds, without decoding it. */
const decodedBytes = (b64: string) =>
  (b64.length / 4) * 3 - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);

const errorName = (err: unknown) => {
  const name = err instanceof Error ? err.name.slice(0, 32) : undefined;
  return name !== undefined && /^\w+$/.test(name) ? { errorName: name } : {};
};
