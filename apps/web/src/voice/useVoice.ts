import { type ServerMessage, VOICE_SESSION_MS, type VoiceMode } from "@tars/protocol";
import { useEffect, useRef, useState } from "react";
import type * as CaptureModule from "./capture.ts";
import {
  CONNECTION_LOST,
  DISCARDED,
  failureText,
  HEARD_NOTHING,
  micError,
  NO_END,
  NOT_LOADED,
  NOT_SENT_OFFLINE,
  refusedText,
  UNSUPPORTED,
} from "./text.ts";

export type VoiceKind = "voice.start" | "voice.audio" | "voice.stop";

export type VoicePhase =
  | { readonly kind: "idle" }
  /** From the press until audio flows: the local end connects to Gemini, the microphone opens. */
  | { readonly kind: "connecting" }
  | { readonly kind: "listening" }
  /** voice.stop sent: the last words are on their way. */
  | { readonly kind: "stopping" }
  /** Said once, nothing to do: heard nothing, discarded, the button is off. */
  | { readonly kind: "note"; readonly text: string }
  | { readonly kind: "failed"; readonly text: string };

export interface VoiceOptions {
  /** Why the microphone cannot be used now; undefined when it can. */
  readonly off: string | undefined;
  /** The connection is open and the local end online. */
  readonly live: boolean;
  /** Taken at each press. */
  readonly mode?: VoiceMode;
  /** How long after the press the microphone is asked for; 0 by default. */
  readonly micDelayMs?: number;
  /** One voice.* message; its id, or undefined when it could not go. */
  send(kind: VoiceKind, p: object): string | undefined;
  /** Every message from the local end, until the returned function is called. */
  subscribe(on: (m: ServerMessage) => void): () => void;
  /** The whole text heard so far in this session; never sent. final: voice.end done. */
  onText(session: string, text: string, final: boolean): void;
  /** The session is over, after its last onText. */
  onEnd(session: string): void;
  readonly now?: () => number;
}

export interface Voice {
  readonly phase: VoicePhase;
  /** Whole seconds listened. */
  readonly elapsed: number;
  /** The microphone's loudness, 0 to 1, about ten times a second while listening. */
  readonly level: number;
  /** Starts a session: its id, or undefined when none began (the phase says why). */
  readonly start: () => string | undefined;
  readonly stop: () => void;
  /**
   * The page left the conversation the session began in: the session ends at once (DISCARDED
   * says so), or with none, a failure said for that conversation goes.
   */
  readonly left: () => void;
  /** Clears a note or failure. */
  readonly dismiss: () => void;
}

/** The page stops before the local end (595 s) and Gemini (600 s) would. */
export const AUTO_STOP_MS = VOICE_SESSION_MS - 10_000;
export const END_WAIT_MS = 10_000;
const IDLE: VoicePhase = { kind: "idle" };

type Capture = typeof CaptureModule;
let loading: Promise<Capture> | undefined;
function loadCapture(): Promise<Capture> {
  loading ??= import("./capture.ts").catch((err: unknown) => {
    loading = undefined;
    throw err;
  });
  return loading;
}

const stopTracks = (media: MediaStream | undefined) => {
  for (const t of media?.getTracks() ?? []) t.stop();
};
/** A DOMException's name; jsdom's DOMException is not an Error. */
const errorName = (err: unknown) =>
  typeof err === "object" && err !== null && "name" in err && typeof err.name === "string"
    ? err.name
    : undefined;

export function useVoice(o: VoiceOptions): Voice {
  const [phase, setPhase] = useState<VoicePhase>(IDLE);
  const [elapsed, setElapsed] = useState(0);
  const [level, setLevel] = useState(0);
  const latest = useRef(o);
  latest.current = o;
  const [c] = useState(() => controller(latest, { setPhase, setElapsed, setLevel }));

  const { live } = o;
  useEffect(() => latest.current.subscribe(c.message), [c]);
  useEffect(() => c.liveChanged(live), [c, live]);
  useEffect(() => {
    // To the background while listening (iOS stops the microphone there): what was said stays.
    const hidden = () => {
      if (document.visibilityState === "hidden") c.stop();
    };
    document.addEventListener("visibilitychange", hidden);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      c.dispose();
    };
  }, [c]);

  return {
    phase,
    elapsed,
    level,
    start: c.start,
    stop: c.stop,
    left: c.left,
    dismiss: c.dismiss,
  };
}

interface Session {
  readonly id: string;
  readonly ctx: AudioContext;
  readonly capture: Promise<Capture>;
  micTimer?: ReturnType<typeof setTimeout>;
  media?: MediaStream;
  running?: CaptureModule.Capture;
  ready: boolean;
  piping: boolean;
  stopping: boolean;
  stopSent: boolean;
  wrote: boolean;
}

/** The microphone's state across renders; React sees only phase, elapsed and level. */
function controller(
  opts: { readonly current: VoiceOptions },
  set: {
    setPhase(p: VoicePhase): void;
    setElapsed(s: number): void;
    setLevel(l: number): void;
  },
) {
  let shown: VoicePhase = IDLE;
  const show = (p: VoicePhase) => {
    shown = p;
    set.setPhase(p);
  };
  const now = () => (opts.current.now ?? Date.now)();
  /** The session under way; a message or callback for any other is let go. */
  let current: Session | undefined;
  let ticker: ReturnType<typeof setInterval> | undefined;
  let endWait: ReturnType<typeof setTimeout> | undefined;

  const releaseAudio = (s: Session) => {
    clearTimeout(s.micTimer);
    clearInterval(ticker);
    ticker = undefined;
    s.running?.stop();
    s.running = undefined;
    stopTracks(s.media);
    s.media = undefined;
    if (s.ctx.state !== "closed") void s.ctx.close().catch(() => undefined);
    set.setLevel(0);
  };
  const end = (s: Session, p: VoicePhase) => {
    if (current !== s) return;
    current = undefined;
    clearTimeout(endWait);
    releaseAudio(s);
    show(p);
    opts.current.onEnd(s.id);
  };
  const sendStopOnce = (s: Session): boolean => {
    if (s.stopSent) return true;
    const o = opts.current;
    s.stopSent = o.live && o.send("voice.stop", { session: s.id }) !== undefined;
    return s.stopSent;
  };
  const abandon = (s: Session, p: VoicePhase) => {
    if (current !== s) return;
    sendStopOnce(s);
    end(s, p);
  };

  const pipe = async (s: Session) => {
    if (!s.ready || s.media === undefined || s.piping) return;
    s.piping = true;
    let cap: Capture;
    try {
      cap = await s.capture;
    } catch {
      return abandon(s, { kind: "failed", text: NOT_LOADED });
    }
    if (current !== s || s.media === undefined) return;
    let running: CaptureModule.Capture;
    try {
      // Not held back while stopping: stop() flushes the worklet's last part-chunk through here.
      running = await cap.startCapture(s.ctx, s.media, (pcm, level) => {
        if (current !== s) return;
        opts.current.send("voice.audio", {
          session: s.id,
          data: cap.toBase64(new Uint8Array(pcm)),
        });
        set.setLevel(level);
      });
    } catch (err) {
      return abandon(s, { kind: "failed", text: micError(errorName(err)) });
    }
    if (current !== s || s.stopping) return running.stop();
    s.running = running;
    const startedAt = now();
    set.setElapsed(0);
    show({ kind: "listening" });
    ticker = setInterval(() => {
      const ms = now() - startedAt;
      set.setElapsed(Math.floor(ms / 1000));
      if (ms >= AUTO_STOP_MS) stop();
    }, 250);
  };

  const askMic = (s: Session) => {
    navigator.mediaDevices
      .getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      })
      .then(
        (media) => {
          if (current !== s || s.stopping) return stopTracks(media);
          s.media = media;
          void pipe(s);
        },
        (err: unknown) => abandon(s, { kind: "failed", text: micError(errorName(err)) }),
      );
  };

  const refuse = (p: VoicePhase) => {
    show(p);
    return undefined;
  };
  const start = (): string | undefined => {
    const o = opts.current;
    if (current !== undefined) return undefined;
    if (o.off !== undefined) return refuse({ kind: "note", text: o.off });
    if (
      typeof AudioContext === "undefined" ||
      typeof AudioWorkletNode === "undefined" ||
      !("mediaDevices" in navigator)
    )
      return refuse({ kind: "note", text: UNSUPPORTED });
    // Made in the press itself: iOS lets only a context from a user gesture run.
    let ctx: AudioContext;
    try {
      ctx = new AudioContext();
    } catch {
      return refuse({ kind: "note", text: UNSUPPORTED });
    }
    void ctx.resume().catch(() => undefined);
    const id = o.live ? o.send("voice.start", { mode: o.mode ?? "SMART" }) : undefined;
    if (id === undefined) {
      void ctx.close().catch(() => undefined);
      return refuse({ kind: "failed", text: NOT_SENT_OFFLINE });
    }
    const s: Session = {
      id,
      ctx,
      capture: loadCapture(),
      ready: false,
      piping: false,
      stopping: false,
      stopSent: false,
      wrote: false,
    };
    // A load that fails is said once audio would start (pipe).
    s.capture.catch(() => undefined);
    current = s;
    set.setElapsed(0);
    show({ kind: "connecting" });
    const delay = o.micDelayMs ?? 0;
    if (delay > 0) s.micTimer = setTimeout(() => askMic(s), delay);
    else askMic(s);
    return id;
  };

  const stop = () => {
    const s = current;
    if (s === undefined || s.stopping) return;
    s.stopping = true;
    show({ kind: "stopping" });
    void (s.running?.flush() ?? Promise.resolve()).then(() => {
      if (current !== s) return;
      releaseAudio(s);
      if (!sendStopOnce(s)) return end(s, { kind: "failed", text: CONNECTION_LOST });
      clearTimeout(endWait);
      endWait = setTimeout(() => end(s, { kind: "failed", text: NO_END }), END_WAIT_MS);
    });
  };

  const write = (s: Session, text: string, final: boolean) => {
    s.wrote = true;
    opts.current.onText(s.id, text, final);
  };

  return {
    start,
    stop,
    left: () => {
      if (current !== undefined) abandon(current, { kind: "note", text: DISCARDED });
      else if (shown.kind === "failed") show(IDLE);
    },
    dismiss: () => {
      if (shown.kind === "note" || shown.kind === "failed") show(IDLE);
    },

    message: (m: ServerMessage) => {
      const s = current;
      if (s === undefined || m.re !== s.id) return;
      switch (m.kind) {
        case "nack":
          return end(s, { kind: "failed", text: refusedText(m.p.reason) });
        case "voice.ready":
          s.ready = true;
          return void pipe(s);
        case "voice.text":
          return write(s, m.p.text, false);
        case "voice.end": {
          const text = m.p.text ?? "";
          if (text !== "") write(s, text, m.p.state === "done");
          if (m.p.state === "failed")
            return end(s, { kind: "failed", text: failureText(m.p.reason, m.p.detail) });
          return end(s, s.wrote ? IDLE : { kind: "note", text: HEARD_NOTHING });
        }
        default:
          return;
      }
    },

    liveChanged(live: boolean) {
      if (!live && current !== undefined) end(current, { kind: "failed", text: CONNECTION_LOST });
    },

    dispose() {
      if (current !== undefined) abandon(current, IDLE);
    },
  };
}
