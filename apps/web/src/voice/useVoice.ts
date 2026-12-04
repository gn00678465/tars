import {
  type NackReason,
  type ServerMessage,
  VOICE_RETRYABLE,
  VOICE_SECONDS,
  type VoiceFormat,
} from "@tars/protocol";
import { useEffect, useRef, useState } from "react";
import type * as RecordModule from "./record.ts";
import {
  CONNECTION_LOST,
  DISCARDED,
  DROPPED,
  EMPTY,
  failureText,
  HEARD_NOTHING,
  INTERRUPTED,
  micError,
  NO_ANSWER,
  NOT_LOADED,
  NOT_SENT_OFFLINE,
  TOO_SHORT,
  UNSUPPORTED,
} from "./text.ts";

/** voice.transcribe's p. */
export interface Recording {
  readonly audio: string;
  readonly format: VoiceFormat;
  readonly durationMs: number;
}

export type VoiceResult = Extract<ServerMessage, { kind: "voice.result" }>["p"];

/** The answer to a voice.transcribe: re is the id send returned. */
export type VoiceReply =
  | { readonly re: string; readonly result: VoiceResult }
  /** The local end refused the message itself (busy: this connection is on another one). */
  | { readonly re: string; readonly nack: NackReason };

export type VoicePhase =
  | { readonly kind: "idle" }
  /** From the press until the microphone is granted (the recorder loads meanwhile). */
  | { readonly kind: "asking" }
  | { readonly kind: "recording" }
  | { readonly kind: "transcribing" }
  /** Said once, nothing to do: heard nothing, discarded, the button is off. */
  | { readonly kind: "note"; readonly text: string }
  /** retry: the recording is kept and retry() sends it again. */
  | { readonly kind: "failed"; readonly text: string; readonly retry: boolean };

export interface VoiceOptions {
  /** Why the microphone cannot be used now; undefined when it can. */
  readonly off: string | undefined;
  /** The connection is open and the local end online. */
  readonly live: boolean;
  /** Changes each time another conversation is opened: a recording or result for the one left is dropped. */
  readonly view: number | string;
  readonly reply: VoiceReply | undefined;
  /** voice.transcribe; its message id, or undefined when it could not go. */
  send(r: Recording): string | undefined;
  /** The text, to go into the box. Never sent from here. */
  onText(text: string): void;
  readonly now?: () => number;
}

export interface Voice {
  readonly phase: VoicePhase;
  /** Whole seconds recorded, up to VOICE_SECONDS. */
  readonly elapsed: number;
  /** Starts recording, or stops and sends; a press while asking or transcribing does nothing. */
  readonly toggle: () => void;
  /** Stops a recording under way and sends it. */
  readonly stop: () => void;
  /** Sends the kept recording again after a failure with retry. */
  readonly retry: () => void;
  /** Clears a note or failure. */
  readonly dismiss: () => void;
}

/** The page's wait for voice.result: past the local end's own 90 seconds. */
const VOICE_ANSWER_MS = 120_000;
const IDLE: VoicePhase = { kind: "idle" };

type Recorder = typeof RecordModule;
let loading: Promise<Recorder> | undefined;
/** record.ts, loaded on the first press; a load that failed is tried again on the next. */
function loadRecorder(): Promise<Recorder> {
  loading ??= import("./record.ts").catch((err: unknown) => {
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
  const latest = useRef(o);
  latest.current = o;
  const [c] = useState(() => controller(latest, setPhase, setElapsed));

  const { reply, live, view } = o;
  useEffect(() => c.answered(reply), [c, reply]);
  useEffect(() => c.liveChanged(live), [c, live]);
  useEffect(() => c.viewChanged(view), [c, view]);
  useEffect(() => {
    // To the background while recording (iOS stops the microphone there): what was said goes.
    const hidden = () => {
      if (document.visibilityState === "hidden") c.stop();
    };
    document.addEventListener("visibilitychange", hidden);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      c.dispose();
    };
  }, [c]);

  return { phase, elapsed, toggle: c.toggle, stop: c.stop, retry: c.retry, dismiss: c.dismiss };
}

interface Pending {
  readonly id: string;
  readonly view: number | string;
  readonly format: VoiceFormat;
}

/** The microphone's state across renders; React sees only phase and elapsed. */
function controller(
  opts: { readonly current: VoiceOptions },
  setPhase: (p: VoicePhase) => void,
  setElapsed: (s: number) => void,
) {
  let shown: VoicePhase = IDLE;
  const show = (p: VoicePhase) => {
    shown = p;
    setPhase(p);
  };
  const now = () => (opts.current.now ?? Date.now)();

  let recorder: MediaRecorder | undefined;
  let stream: MediaStream | undefined;
  let startedAt = 0;
  let ticker: ReturnType<typeof setInterval> | undefined;
  let answer: ReturnType<typeof setTimeout> | undefined;
  let pending: Pending | undefined;
  /** The last recording sent, kept for retry until a text comes back for it. */
  let last: Recording | undefined;
  let view = opts.current.view;
  /**
   * Each press is numbered; owner is the one that may hold the microphone, 0 for none. A press
   * given up (another conversation, unmount) loses it, and whatever it gets later is let go.
   */
  let presses = 0;
  let owner = 0;
  /**
   * The getUserMedia under way: a press while its prompt is open waits on it, never a second.
   * ownerAsk is the one the owner waits on: a stream that comes to a press no longer the owner
   * is handed on only when the owner waits on the same prompt, else stopped.
   */
  let asking: Promise<MediaStream> | undefined;
  let ownerAsk: Promise<MediaStream> | undefined;

  const release = () => {
    clearInterval(ticker);
    ticker = undefined;
    stopTracks(stream);
    stream = undefined;
    recorder = undefined;
  };
  const stop = () => {
    if (recorder !== undefined && recorder.state !== "inactive") recorder.stop();
  };
  const giveUp = () => {
    owner = 0;
    ownerAsk = undefined;
    stop();
    release();
  };

  const send = (r: Recording) => {
    last = r;
    const o = opts.current;
    const id = o.live ? o.send(r) : undefined;
    if (id === undefined) return show({ kind: "failed", text: NOT_SENT_OFFLINE, retry: true });
    pending = { id, view: o.view, format: r.format };
    show({ kind: "transcribing" });
    clearTimeout(answer);
    answer = setTimeout(() => {
      if (pending?.id !== id) return;
      pending = undefined;
      show({ kind: "failed", text: NO_ANSWER, retry: true });
    }, VOICE_ANSWER_MS);
  };

  const finish = async (
    rec: Recorder,
    id: number,
    pressView: number | string,
    chunks: Blob[],
    format: VoiceFormat,
  ) => {
    // Given up: released then, and the variables may already be a later press's.
    if (owner !== id) return;
    const durationMs = Math.min(now() - startedAt, (VOICE_SECONDS + 5) * 1000);
    release();
    const kept = rec.within(chunks);
    const bytes = kept.reduce((n, b) => n + b.size, 0);
    if (bytes < rec.VOICE_MIN_BYTES || durationMs < rec.VOICE_MIN_MS) {
      owner = 0;
      return show({ kind: "note", text: bytes === 0 ? EMPTY : TOO_SHORT });
    }
    const audio = await rec.encode(kept);
    if (owner !== id) return;
    owner = 0;
    // Another conversation rendered while this was encoding, before its effect gave this up.
    if (opts.current.view !== pressView) return show({ kind: "note", text: DISCARDED });
    send({ audio, format, durationMs: Math.max(1, Math.round(durationMs)) });
  };

  const start = async () => {
    const o = opts.current;
    if (o.off !== undefined) return show({ kind: "note", text: o.off });
    if (typeof MediaRecorder === "undefined" || !("mediaDevices" in navigator))
      return show({ kind: "note", text: UNSUPPORTED });
    const id = ++presses;
    owner = id;
    ownerAsk = undefined;
    const pressView = o.view;
    show({ kind: "asking" });
    let rec: Recorder;
    try {
      rec = await loadRecorder();
    } catch {
      if (owner !== id) return;
      owner = 0;
      return show({ kind: "failed", text: NOT_LOADED, retry: false });
    }
    if (owner !== id) return;
    const picked = rec.pickFormat((m) => MediaRecorder.isTypeSupported(m));
    if (picked === undefined) {
      owner = 0;
      return show({ kind: "note", text: UNSUPPORTED });
    }
    const ask = (asking ??= navigator.mediaDevices.getUserMedia({ audio: true }).finally(() => {
      asking = undefined;
    }));
    ownerAsk = ask;
    let media: MediaStream;
    try {
      media = await ask;
    } catch (err) {
      if (owner !== id) return;
      owner = 0;
      return show({ kind: "failed", text: micError(errorName(err)), retry: false });
    }
    if (owner !== id) {
      if (ownerAsk !== ask) stopTracks(media);
      return;
    }
    stream = media;
    try {
      recorder = rec.startRecorder(media, picked, {
        stopped: (chunks) => void finish(rec, id, pressView, chunks, picked.format),
        failed: () => {
          if (owner !== id) return;
          giveUp();
          show({ kind: "failed", text: INTERRUPTED, retry: false });
        },
      });
    } catch (err) {
      giveUp();
      return show({ kind: "failed", text: micError(errorName(err)), retry: false });
    }
    startedAt = now();
    setElapsed(0);
    show({ kind: "recording" });
    ticker = setInterval(() => {
      const s = Math.floor((now() - startedAt) / 1000);
      setElapsed(Math.min(s, VOICE_SECONDS));
      if (s >= VOICE_SECONDS) stop();
    }, 250);
  };

  return {
    toggle: () => {
      if (recorder !== undefined) return stop();
      if (owner !== 0 || pending !== undefined) return;
      void start();
    },
    stop,
    retry: () => {
      if (last !== undefined && owner === 0 && pending === undefined) send(last);
    },
    dismiss: () => {
      if (shown.kind === "note" || shown.kind === "failed") show(IDLE);
    },

    answered(r: VoiceReply | undefined) {
      const p = pending;
      if (r === undefined || p === undefined || r.re !== p.id) return;
      pending = undefined;
      clearTimeout(answer);
      const elsewhere = p.view !== opts.current.view;
      if ("nack" in r) {
        // Refused before any cost: in another conversation there is nothing to say.
        if (elsewhere) return show(IDLE);
        return show({
          kind: "failed",
          text:
            r.nack === "busy"
              ? "上一段語音還在轉文字。"
              : r.nack === "auth_expired"
                ? "登入已過期，請重新整理後再錄。"
                : `語音沒有送出（${r.nack}）。`,
          retry: r.nack !== "auth_expired",
        });
      }
      // A retry from here would go to the conversation now open, not the one recorded in.
      if (elsewhere) last = undefined;
      const res = r.result;
      if (res.state === "failed")
        return show({
          kind: "failed",
          text: failureText(res.reason, res.detail, p.format),
          retry: !elsewhere && res.reason !== undefined && VOICE_RETRYABLE.has(res.reason),
        });
      if (elsewhere) return show({ kind: "note", text: DROPPED });
      const text = res.text ?? "";
      if (text === "") return show({ kind: "note", text: HEARD_NOTHING });
      last = undefined;
      show(IDLE);
      opts.current.onText(text);
    },

    /** The connection went while waiting: no answer will come on it. */
    liveChanged(live: boolean) {
      if (live || pending === undefined) return;
      pending = undefined;
      clearTimeout(answer);
      show({ kind: "failed", text: CONNECTION_LOST, retry: true });
    },

    /**
     * Another conversation: a recording under way is dropped, not sent to the wrong one. One
     * transcribing keeps waiting, and answered() drops its text.
     */
    viewChanged(v: number | string) {
      if (v === view) return;
      view = v;
      if (owner !== 0) {
        giveUp();
        return show({ kind: "note", text: DISCARDED });
      }
      if (pending !== undefined) return;
      last = undefined;
      if (shown.kind === "failed") show(IDLE);
    },

    dispose() {
      giveUp();
      clearTimeout(answer);
      pending = undefined;
    },
  };
}
