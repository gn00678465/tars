// @vitest-environment jsdom
import { VOICE_AUDIO_BYTES, VOICE_SECONDS } from "@tars/protocol";
import { act } from "react";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vite-plus/test";
import { render } from "../render.ts";
import { DISCARDED, EMPTY, TOO_SHORT, UNSUPPORTED } from "./text.ts";
import {
  type Recording,
  useVoice,
  type Voice,
  type VoiceOptions,
  type VoiceReply,
} from "./useVoice.ts";

/** A MediaRecorder the test drives: chunks are what it hands over, stop() flushes them. */
class FakeRecorder {
  static last: FakeRecorder | undefined;
  static supported = new Set(["audio/webm;codecs=opus"]);
  static isTypeSupported = (m: string) => FakeRecorder.supported.has(m);
  /** Where it throws, as when the stream went inactive after the prompt. */
  static refuse: "construct" | "start" | undefined;
  state: "inactive" | "recording" = "inactive";
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  timeslice: number | undefined;
  constructor(
    readonly stream: unknown,
    readonly options: { mimeType: string; audioBitsPerSecond: number },
  ) {
    if (FakeRecorder.refuse === "construct") throw new DOMException("no", "NotSupportedError");
    FakeRecorder.last = this;
  }
  start(timeslice?: number) {
    if (FakeRecorder.refuse === "start") throw new DOMException("inactive", "NotSupportedError");
    this.timeslice = timeslice;
    this.state = "recording";
  }
  emit(bytes: number) {
    this.ondataavailable?.({ data: new Blob([new Uint8Array(bytes).fill(1)]) });
  }
  stop() {
    if (this.state === "inactive") return;
    this.state = "inactive";
    queueMicrotask(() => this.onstop?.());
  }
}

/** getUserMedia that waits for the test; every stream has two tracks that say if they stopped. */
function media() {
  const waiting: ((deny?: string) => void)[] = [];
  const tracks: { stopped: boolean }[] = [];
  let asked = 0;
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: () =>
        new Promise((done, fail) => {
          asked++;
          waiting.push((deny) => {
            if (deny !== undefined) return fail(new DOMException("no", deny));
            const mine = [{ stopped: false }, { stopped: false }];
            tracks.push(...mine);
            done({ getTracks: () => mine.map((t) => ({ stop: () => void (t.stopped = true) })) });
          });
        }),
    },
  });
  return {
    asked: () => asked,
    tracks,
    live: () => tracks.filter((t) => !t.stopped).length,
    /** Answers every prompt open, then lets the recorder start. */
    answer: async (deny?: string) => {
      await until(() => waiting.length > 0);
      await act(async () => waiting.splice(0).forEach((w) => w(deny)));
      await flush();
    },
  };
}

let clock = 0;
let voice: Voice;
let m: ReturnType<typeof media>;

function Probe({ o }: { o: VoiceOptions }) {
  voice = useVoice(o);
  return null;
}

type Props = Pick<VoiceOptions, "off" | "live" | "view" | "reply">;

async function setup(initial: Partial<Props> = {}) {
  const sent: Recording[] = [];
  const texts: string[] = [];
  let props: Props = { off: undefined, live: true, view: 0, reply: undefined, ...initial };
  const el = () => (
    <Probe
      o={{
        ...props,
        now: () => clock,
        send: (r) => {
          sent.push(r);
          return `v-${sent.length}`;
        },
        onText: (t) => texts.push(t),
      }}
    />
  );
  const r = await render(el());
  return {
    sent,
    texts,
    unmount: r.unmount,
    set: async (p: Partial<Props>) => {
      props = { ...props, ...p };
      await r.rerender(el());
    },
  };
}

const flush = () => act(async () => new Promise((r) => setTimeout(r, 0)));
/** Turns the event loop until `done`: the first press loads record.ts with import(). */
async function until(done: () => boolean) {
  for (let i = 0; i < 100 && !done(); i++) await flush();
  expect(done()).toBe(true);
}
const press = () => act(async () => voice.toggle());
const kind = () => voice.phase.kind;
const text = () => ("text" in voice.phase ? voice.phase.text : "");

/** Press, grant, then record `ms` with one chunk of `bytes` and press again. */
async function record(bytes = 4_000, ms = 3_000) {
  await press();
  await m.answer();
  expect(kind()).toBe("recording");
  FakeRecorder.last?.emit(bytes);
  clock += ms;
  await press();
  await flush();
  await flush();
}

const ok = (re: string, t: string): VoiceReply => ({
  re,
  result: { state: "ok", text: t, costUsd: 0.001 },
});

beforeAll(async () => {
  await import("./record.ts");
});

beforeEach(() => {
  clock = 1_000;
  FakeRecorder.last = undefined;
  FakeRecorder.refuse = undefined;
  FakeRecorder.supported = new Set(["audio/webm;codecs=opus"]);
  (globalThis as { MediaRecorder?: unknown }).MediaRecorder = FakeRecorder;
  m = media();
});

afterEach(() => {
  vi.useRealTimers();
});

test("T131 success: one press records webm/opus at 24 kbps in 1 s chunks; the text goes to onText and is not sent", async () => {
  const h = await setup();
  await press();
  expect(kind()).toBe("asking");
  await m.answer();
  expect(kind()).toBe("recording");
  expect(FakeRecorder.last?.options).toEqual({
    mimeType: "audio/webm;codecs=opus",
    audioBitsPerSecond: 24_000,
  });
  expect(FakeRecorder.last?.timeslice).toBe(1000);
  FakeRecorder.last?.emit(4_000);
  clock += 3_000;
  await press();
  await until(() => h.sent.length === 1);
  expect(h.sent[0]).toMatchObject({ format: "webm", durationMs: 3_000 });
  expect(atob(h.sent[0]!.audio)).toHaveLength(4_000);
  expect(m.live()).toBe(0);
  expect(kind()).toBe("transcribing");
  await h.set({ reply: ok("v-1", "跑 git status") });
  expect(h.texts).toEqual(["跑 git status"]);
  expect(kind()).toBe("idle");
});

test("T131 m4a: without webm/opus it records AAC in MP4 and sends it as m4a", async () => {
  FakeRecorder.supported = new Set(["audio/mp4;codecs=mp4a.40.2"]);
  const h = await setup();
  await record();
  expect(FakeRecorder.last?.options.mimeType).toBe("audio/mp4;codecs=mp4a.40.2");
  expect(h.sent[0]?.format).toBe("m4a");
});

test("T131 no format: a browser with neither says so and never asks for the microphone", async () => {
  FakeRecorder.supported = new Set();
  await setup();
  await press();
  await until(() => kind() === "note");
  expect(text()).toBe(UNSUPPORTED);
  expect(m.asked()).toBe(0);
});

test("T131(b) two presses while the permission prompt is open: getUserMedia is called once", async () => {
  const h = await setup();
  await press();
  await until(() => m.asked() === 1);
  await press();
  await act(async () => {
    voice.toggle();
    voice.toggle();
  });
  await flush();
  expect(m.asked()).toBe(1);
  await m.answer();
  expect(kind()).toBe("recording");
  expect(m.live()).toBe(2);
  FakeRecorder.last?.emit(4_000);
  clock += 2_000;
  await press();
  await until(() => h.sent.length === 1);
  expect(m.live()).toBe(0);
});

test("T131(b) another conversation while the prompt is open, then a press: one prompt, one stream, it records", async () => {
  const h = await setup();
  await press();
  await until(() => m.asked() === 1);
  await h.set({ view: 1 });
  expect(voice.phase).toEqual({ kind: "note", text: DISCARDED });
  await press();
  await flush();
  expect(kind()).toBe("asking");
  await m.answer();
  expect(m.asked()).toBe(1);
  expect(kind()).toBe("recording");
  expect(m.live()).toBe(2);
});

test("T131(b) the prompt answered after another conversation opened, or after unmount: the stream is stopped", async () => {
  const h = await setup();
  await press();
  await until(() => m.asked() === 1);
  await h.set({ view: 1 });
  await m.answer();
  expect(m.live()).toBe(0);
  expect(FakeRecorder.last).toBeUndefined();

  await press();
  await until(() => m.asked() === 2);
  h.unmount();
  await m.answer();
  expect(m.live()).toBe(0);
});

test("T131(c) start throws: every track of the stream is stopped and the button works again", async () => {
  FakeRecorder.refuse = "start";
  await setup();
  await press();
  await m.answer();
  expect(m.tracks).toHaveLength(2);
  expect(m.tracks.every((t) => t.stopped)).toBe(true);
  expect(voice.phase).toEqual({
    kind: "failed",
    text: "無法開始錄音（NotSupportedError）。",
    retry: false,
  });
  FakeRecorder.refuse = undefined;
  await press();
  await m.answer();
  expect(kind()).toBe("recording");
});

test("T131(c) new MediaRecorder throws: every track of the stream is stopped", async () => {
  FakeRecorder.refuse = "construct";
  await setup();
  await press();
  await m.answer();
  expect(m.tracks.every((t) => t.stopped)).toBe(true);
  expect(kind()).toBe("failed");
});

test("T131(d) another conversation while recording: the recording is dropped, nothing is sent", async () => {
  const h = await setup();
  await press();
  await m.answer();
  FakeRecorder.last?.emit(4_000);
  clock += 2_000;
  await h.set({ view: 1 });
  await flush();
  await flush();
  expect(h.sent).toEqual([]);
  expect(m.live()).toBe(0);
  expect(voice.phase).toEqual({ kind: "note", text: DISCARDED });
});

test("T131(e) another conversation while transcribing: the result is dropped, said so, onText not called", async () => {
  const h = await setup();
  await record();
  expect(kind()).toBe("transcribing");
  await h.set({ view: "conv-2" });
  expect(kind()).toBe("transcribing");
  await h.set({ reply: ok("v-1", "不該出現") });
  expect(h.texts).toEqual([]);
  expect(kind()).toBe("note");
  expect(text()).toContain("已捨棄（已計費）");
});

test("T131(f) at 30 seconds it stops by itself and sends", async () => {
  // Only the ticker's interval: flush and until turn the loop on real timeouts.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const h = await setup();
  await press();
  await m.answer();
  FakeRecorder.last?.emit(4_000);
  clock += (VOICE_SECONDS - 1) * 1000;
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(voice.elapsed).toBe(VOICE_SECONDS - 1);
  expect(FakeRecorder.last?.state).toBe("recording");
  clock += 1000;
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(FakeRecorder.last?.state).toBe("inactive");
  expect(voice.elapsed).toBe(VOICE_SECONDS);
  vi.useRealTimers();
  await until(() => h.sent.length === 1);
  expect(h.sent[0]?.durationMs).toBe(VOICE_SECONDS * 1000);
});

test("T131 byte limit: near 180 KB it stops by itself and sends what fits", async () => {
  const h = await setup();
  await press();
  await m.answer();
  const rec = FakeRecorder.last!;
  for (let i = 0; i < 20 && rec.state === "recording"; i++) rec.emit(24_000);
  expect(rec.state).toBe("inactive");
  clock += 7_000;
  await until(() => h.sent.length === 1);
  expect(atob(h.sent[0]!.audio).length).toBeLessThanOrEqual(VOICE_AUDIO_BYTES);
});

test("T131 too short: under 500 ms or under 1000 bytes nothing is sent", async () => {
  const h = await setup();
  await record(4_000, 400);
  expect(voice.phase).toEqual({ kind: "note", text: TOO_SHORT });
  await record(999, 3_000);
  expect(voice.phase).toEqual({ kind: "note", text: TOO_SHORT });
  await record(0, 3_000);
  expect(voice.phase).toEqual({ kind: "note", text: EMPTY });
  expect(h.sent).toEqual([]);
  expect(m.live()).toBe(0);
});

test("T131 background: the page going hidden stops the recording and sends what was said", async () => {
  const h = await setup();
  await press();
  await m.answer();
  FakeRecorder.last?.emit(4_000);
  clock += 2_000;
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
  try {
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  } finally {
    Reflect.deleteProperty(document, "visibilityState");
  }
  expect(FakeRecorder.last?.state).toBe("inactive");
  await until(() => h.sent.length === 1);
  expect(m.live()).toBe(0);
});

test("T131 permission refused: says where to allow it, nothing records", async () => {
  await setup();
  await press();
  await m.answer("NotAllowedError");
  expect(kind()).toBe("failed");
  expect(text()).toContain("網站設定");
  expect(FakeRecorder.last).toBeUndefined();
});

test("T131 off: a press says why and does not ask", async () => {
  await setup({ off: "本機端沒有 OpenRouter 金鑰：在電腦執行 tars llm key set openrouter。" });
  await press();
  expect(text()).toContain("tars llm key set openrouter");
  expect(m.asked()).toBe(0);
});

test("T131 retry: a retryable failure keeps the recording and sends the same audio again", async () => {
  const h = await setup();
  await record();
  await h.set({ reply: { re: "v-1", result: { state: "failed", reason: "rate_limit" } } });
  expect(voice.phase).toMatchObject({ kind: "failed", retry: true });
  await act(async () => voice.retry());
  expect(h.sent).toHaveLength(2);
  expect(h.sent[1]).toEqual(h.sent[0]);
  await h.set({ reply: ok("v-2", "好") });
  expect(h.texts).toEqual(["好"]);
});

test("T131 busy: the local end is still on the last one", async () => {
  const h = await setup();
  await record();
  await h.set({ reply: { re: "v-1", nack: "busy" } });
  expect(text()).toBe("上一段語音還在轉文字。");
});
