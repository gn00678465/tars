// @vitest-environment jsdom
import { PROTOCOL_VERSION, type ServerMessage, type VoiceMode } from "@tars/protocol";
import { act } from "react";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vite-plus/test";
import { render } from "../render.ts";
import { FLUSH_WAIT_MS, WORKLET_NAME, WORKLET_URL } from "./capture.ts";
import { type FakeAudio, installFakeAudio, removeFakeAudio } from "./fake-audio.ts";
import {
  CONNECTION_LOST,
  DISCARDED,
  failureText,
  HEARD_NOTHING,
  micError,
  NO_END,
  NOT_SENT_OFFLINE,
  refusedText,
  UNSUPPORTED,
} from "./text.ts";
import {
  AUTO_STOP_MS,
  END_WAIT_MS,
  useVoice,
  type Voice,
  type VoiceKind,
  type VoiceOptions,
} from "./useVoice.ts";

let clock = 0;
let voice: Voice;
let audio: FakeAudio;

function Probe({ o }: { o: VoiceOptions }) {
  voice = useVoice(o);
  return null;
}

type Props = Pick<VoiceOptions, "off" | "mode" | "micDelayMs"> & { readonly live: boolean };

async function setup(initial: Partial<Props> = {}) {
  const sent: { kind: VoiceKind; p: Record<string, unknown>; id: string }[] = [];
  const texts: [string, boolean][] = [];
  let ended = 0;
  const subscribers = new Set<(m: ServerMessage | undefined) => void>();
  let props: Props = { off: undefined, live: true, ...initial };
  const of = (kind: VoiceKind) => sent.filter((s) => s.kind === kind);
  const startId = () => of("voice.start").at(-1)?.id ?? "";
  // App's side: the last session started may write, until the page leaves it.
  let left: string | undefined;
  let visit = 0;
  const el = () => (
    <Probe
      o={{
        ...props,
        state: () => ({
          live: props.live,
          writer: startId() === left ? undefined : startId() || undefined,
          visit,
        }),
        now: () => clock,
        send: (kind, p) => {
          const id = `v-${sent.length + 1}`;
          sent.push({ kind, p: p as Record<string, unknown>, id });
          return id;
        },
        subscribe: (on) => {
          subscribers.add(on);
          return () => void subscribers.delete(on);
        },
        onText: (_, t, final) => void texts.push([t, final]),
        onEnd: () => void ended++,
      }}
    />
  );
  const r = await render(el());
  const hear = (m: Record<string, unknown>) =>
    act(async () => {
      const full = {
        v: PROTOCOL_VERSION,
        id: `s-${Math.random()}`,
        re: startId(),
        ...m,
      } as ServerMessage;
      for (const on of subscribers) on(full);
    });
  return {
    sent,
    of,
    texts,
    started: () => of("voice.start").length,
    ended: () => ended,
    startId,
    hear,
    ready: () => hear({ kind: "voice.ready", p: {} }),
    text: (t: string) => hear({ kind: "voice.text", p: { text: t } }),
    end: (p: Record<string, unknown>) => hear({ kind: "voice.end", p }),
    unmount: r.unmount,
    /** App's state changes with one event, which the hook is told of. */
    set: async (p: Partial<Props>) => {
      props = { ...props, ...p };
      await r.rerender(el());
      await act(async () => {
        for (const on of subscribers) on(undefined);
      });
    },
    leave: async (p: Partial<Props> = {}) => {
      props = { ...props, ...p };
      left = startId();
      visit += 1;
      await r.rerender(el());
      await act(async () => {
        for (const on of subscribers) on(undefined);
      });
    },
  };
}

const flush = () => act(async () => new Promise((r) => setTimeout(r, 0)));
async function until(done: () => boolean) {
  for (let i = 0; i < 100 && !done(); i++) await flush();
  expect(done()).toBe(true);
}
const press = () =>
  act(async () => {
    if (["connecting", "listening", "stopping"].includes(voice.phase.kind)) voice.stop();
    else voice.start();
  });
const kind = () => voice.phase.kind;
const said = () => ("text" in voice.phase ? voice.phase.text : "");

async function listening(v: Awaited<ReturnType<typeof setup>>) {
  await press();
  await v.ready();
  await until(() => kind() === "listening");
}

beforeAll(async () => {
  await import("./capture.ts");
});

beforeEach(() => {
  clock = 1_000;
  audio = installFakeAudio();
});

afterEach(() => {
  vi.useRealTimers();
});

test("a press: voice.start with the mode, an AudioContext made in the press, the microphone asked for at once", async () => {
  const v = await setup({ mode: "VERBATIM" });
  await press();
  expect(v.of("voice.start").map((s) => s.p)).toEqual([{ mode: "VERBATIM" }]);
  expect(audio.contexts).toHaveLength(1);
  expect(kind()).toBe("connecting");
  await until(() => audio.micRequests.length === 1);
  expect(audio.micRequests[0]).toEqual({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });
});

test.each([undefined, "SMART"] as const)("mode %s: SMART goes", async (mode?: VoiceMode) => {
  const v = await setup(mode === undefined ? {} : { mode });
  await press();
  expect(v.of("voice.start")[0]?.p).toEqual({ mode: "SMART" });
});

test("micDelayMs holds the prompt that long; nothing flows before voice.ready", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  const v = await setup({ micDelayMs: 500 });
  await press();
  expect(audio.micRequests).toHaveLength(0);
  await act(async () => vi.advanceTimersByTime(499));
  expect(audio.micRequests).toHaveLength(0);
  await act(async () => vi.advanceTimersByTime(1));
  expect(audio.micRequests).toHaveLength(1);
  vi.useRealTimers();
  await flush();
  expect(audio.modules).toEqual([]);
  await v.ready();
  await until(() => kind() === "listening");
});

test.each(["stop", "leave", "offline"] as const)(
  "%s while the press waits for the halo: the microphone is never asked for, the audio closed",
  async (how) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const v = await setup({ micDelayMs: 500 });
    await press();
    await act(async () => vi.advanceTimersByTime(200));
    if (how === "stop") await press();
    else if (how === "leave") await v.leave();
    else await v.set({ live: false });
    await act(async () => vi.advanceTimersByTime(1000));
    vi.useRealTimers();
    await flush();
    expect(audio.micRequests).toHaveLength(0);
    expect(audio.contexts.every((c) => c.state === "closed")).toBe(true);
  },
);

test("listening: the same-origin worklet, its chunks as voice.audio in base64, its loudness as level", async () => {
  const v = await setup();
  await listening(v);
  expect(audio.modules).toEqual([WORKLET_URL]);
  expect(audio.nodes.map((n) => n.name)).toEqual([WORKLET_NAME]);
  await act(async () => audio.chunk(3_200, 0.25));
  expect(v.of("voice.audio").map((s) => s.p)).toEqual([
    { session: v.startId(), data: btoa(String.fromCharCode(...new Uint8Array(3_200).fill(7))) },
  ]);
  expect(voice.level).toBe(0.25);
});

test("text comes into the box as it is heard; voice.end done gives the final text and lets the microphone go", async () => {
  const v = await setup();
  await listening(v);
  await v.text("午餐");
  await v.text("午餐一百");
  await press();
  expect(kind()).toBe("stopping");
  expect(v.of("voice.stop").map((s) => s.p)).toEqual([{ session: v.startId() }]);
  await act(async () => audio.chunk());
  expect(v.of("voice.audio")).toEqual([]);
  expect(audio.live()).toBe(0);
  expect(audio.contexts[0]?.state).toBe("closed");
  expect(voice.level).toBe(0);
  await v.end({ state: "done", text: "午餐一百二十元", costUsd: 0.001 });
  expect(v.texts).toEqual([
    ["午餐", false],
    ["午餐一百", false],
    ["午餐一百二十元", true],
  ]);
  expect(kind()).toBe("idle");
});

test("stop: the worklet's last part-chunk goes as voice.audio before voice.stop", async () => {
  const v = await setup();
  await listening(v);
  audio.tail = 1_000;
  await press();
  expect(audio.nodes[0]?.asked).toEqual(["flush"]);
  await until(() => v.of("voice.stop").length === 1);
  expect(v.sent.slice(-2).map((s) => s.kind)).toEqual(["voice.audio", "voice.stop"]);
  expect(v.of("voice.audio").map((s) => s.p)).toEqual([
    { session: v.startId(), data: btoa(String.fromCharCode(...new Uint8Array(1_000).fill(9))) },
  ]);
  expect(audio.live()).toBe(0);
  expect(kind()).toBe("stopping");
});

test("stop with nothing left in the worklet sends no empty audio; a worklet that never answers holds voice.stop only FLUSH_WAIT_MS", async () => {
  const v = await setup();
  await listening(v);
  await press();
  await until(() => v.of("voice.stop").length === 1);
  expect(v.of("voice.audio")).toEqual([]);
  await v.end({ state: "done", text: "", costUsd: 0 });
  audio.tail = "never";
  await listening(v);
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  await press();
  expect(kind()).toBe("stopping");
  expect(v.of("voice.stop")).toHaveLength(1);
  await act(async () => vi.advanceTimersByTime(FLUSH_WAIT_MS));
  expect(v.of("voice.stop")).toHaveLength(2);
  expect(audio.live()).toBe(0);
});

test("nothing heard: a note, the box untouched", async () => {
  const v = await setup();
  await listening(v);
  await press();
  await v.end({ state: "done", text: "", costUsd: 0 });
  expect(v.texts).toEqual([]);
  expect([kind(), said()]).toEqual(["note", HEARD_NOTHING]);
});

test("a failure says why; what was heard before it stays, not final", async () => {
  const v = await setup();
  await listening(v);
  await v.text("先說的");
  await v.end({ state: "failed", reason: "upstream", text: "先說的", costUsd: 0.0001 });
  expect(v.texts.at(-1)).toEqual(["先說的", false]);
  expect(v.ended()).toBe(1);
  expect([kind(), said()]).toEqual(["failed", failureText("upstream", undefined)]);
  expect(audio.live()).toBe(0);
});

test("dismissed: a failure or a note goes back to idle; a session under way is not touched", async () => {
  const v = await setup();
  await listening(v);
  await act(async () => voice.dismiss());
  expect(kind()).toBe("listening");
  await v.end({ state: "failed", reason: "upstream", costUsd: 0 });
  await act(async () => voice.dismiss());
  expect(kind()).toBe("idle");
});

test("no voice.end in time after the stop: said, the text left in the box", async () => {
  const v = await setup();
  await listening(v);
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval"] });
  await press();
  await act(async () => vi.advanceTimersByTime(END_WAIT_MS));
  expect([kind(), said()]).toEqual(["failed", NO_END]);
  await v.end({ state: "done", text: "晚到", costUsd: 0 });
  expect(v.texts).toEqual([]);
});

test.each([
  ["busy", refusedText("busy")],
  ["bad_message", refusedText("bad_message")],
] as const)("voice.start refused (%s): said, the microphone let go", async (reason, words) => {
  const v = await setup();
  await press();
  await until(() => audio.tracks.length === 1);
  await v.hear({ kind: "nack", p: { reason } });
  expect([kind(), said()]).toEqual(["failed", words]);
  expect(audio.live()).toBe(0);
  expect(refusedText("bad_message")).toContain("版本較舊");
});

test("DISCARDED says the text heard so far stays where it was said", () => {
  expect(DISCARDED).toBe("切換了對話，語音已停止；已轉寫的文字留在原對話。");
});

test.each<[string, Record<string, unknown>]>([
  ["voice.text", { kind: "voice.text", p: { text: "說到一半之後" } }],
  ["voice.end done", { kind: "voice.end", p: { state: "done", text: "說完了", costUsd: 0.001 } }],
  [
    "voice.end failed",
    { kind: "voice.end", p: { state: "failed", reason: "connection", text: "說" } },
  ],
  ["nack", { kind: "nack", p: { reason: "bad_message" } }],
])(
  "another conversation mid-session: over at once, voice.stop, the microphone let go; a later %s changes nothing",
  async (_, m) => {
    const v = await setup();
    await listening(v);
    expect(v.started()).toBe(1);
    await v.text("說到一半");
    await v.leave();
    expect(v.of("voice.stop")).toHaveLength(1);
    expect([kind(), said()]).toEqual(["note", DISCARDED]);
    expect(audio.live()).toBe(0);
    expect(v.ended()).toBe(1);
    await v.hear(m);
    expect(v.texts).toEqual([["說到一半", false]]);
    expect(v.ended()).toBe(1);
    expect([kind(), said()]).toEqual(["note", DISCARDED]);
  },
);

test("another conversation and the connection lost together: over at once, no voice.stop", async () => {
  const v = await setup();
  await listening(v);
  await v.leave({ live: false });
  expect(v.ended()).toBe(1);
  expect(v.of("voice.stop")).toHaveLength(0);
});

test("a new session after leaving one: the old one's messages do not touch it", async () => {
  const v = await setup();
  await listening(v);
  const first = v.startId();
  await v.leave();
  await listening(v);
  expect(v.started()).toBe(2);
  await v.hear({ kind: "voice.text", re: first, p: { text: "舊的" } });
  await v.hear({ kind: "voice.end", re: first, p: { state: "done", text: "舊的", costUsd: 0 } });
  await v.hear({ kind: "nack", re: first, p: { reason: "busy" } });
  expect(v.texts).toEqual([]);
  expect(v.ended()).toBe(1);
  expect(kind()).toBe("listening");
  await v.text("新的");
  expect(v.texts).toEqual([["新的", false]]);
});

test("the connection goes: failed, the microphone let go; offline at the press, nothing starts", async () => {
  const v = await setup();
  await listening(v);
  await v.set({ live: false });
  expect([kind(), said()]).toEqual(["failed", CONNECTION_LOST]);
  expect(audio.live()).toBe(0);
  await press();
  expect([kind(), said()]).toEqual(["failed", NOT_SENT_OFFLINE]);
  expect(v.of("voice.start")).toHaveLength(1);
});

test("the microphone refused: voice.stop so the local end closes Gemini, and where to allow it", async () => {
  audio.hold();
  const v = await setup();
  await press();
  await act(async () => audio.answer("NotAllowedError"));
  await flush();
  expect([kind(), said()]).toEqual(["failed", micError("NotAllowedError")]);
  expect(v.of("voice.stop").map((s) => s.p)).toEqual([{ session: v.startId() }]);
});

test("leaving with no session: a failure said for the conversation left goes, a note stays", async () => {
  audio.hold();
  const v = await setup();
  await press();
  await act(async () => audio.answer("NotAllowedError"));
  await flush();
  expect(kind()).toBe("failed");
  await v.leave();
  expect(kind()).toBe("idle");
  expect(v.of("voice.stop")).toHaveLength(1);
  await listening(v);
  await v.hear({ kind: "voice.end", re: v.startId(), p: { state: "done", text: "", costUsd: 0 } });
  expect(kind()).toBe("note");
  await v.leave();
  expect(kind()).toBe("note");
});

test("stopped while connecting: voice.stop, a grant after it is let go at once", async () => {
  audio.hold();
  const v = await setup();
  await press();
  await press();
  expect(kind()).toBe("stopping");
  await act(async () => audio.answer());
  await flush();
  expect(audio.live()).toBe(0);
  await v.end({ state: "done", text: "", costUsd: 0 });
  expect(kind()).toBe("note");
});

test("near the limit the page stops by itself", async () => {
  vi.useFakeTimers({ toFake: ["setInterval"] });
  const v = await setup();
  await listening(v);
  clock += AUTO_STOP_MS - 1;
  await act(async () => vi.advanceTimersByTime(250));
  expect(kind()).toBe("listening");
  clock += 1;
  await act(async () => vi.advanceTimersByTime(250));
  expect(kind()).toBe("stopping");
  expect(v.of("voice.stop")).toHaveLength(1);
});

test("no AudioWorklet: a note, nothing sent; off: its reason", async () => {
  removeFakeAudio();
  const v = await setup();
  await press();
  expect([kind(), said()]).toEqual(["note", UNSUPPORTED]);
  expect(v.sent).toEqual([]);
  audio = installFakeAudio();
  await v.set({ off: "語音未設定" });
  await press();
  expect([kind(), said()]).toEqual(["note", "語音未設定"]);
});

test("unmounted mid-session: voice.stop goes", async () => {
  const v = await setup();
  await listening(v);
  v.unmount();
  expect(v.of("voice.stop")).toHaveLength(1);
  expect(audio.live()).toBe(0);
});

type V = Awaited<ReturnType<typeof setup>>;
const stops = (v: V) => v.of("voice.stop").length;
const fakeTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "setInterval"] });
async function stopWithFlushAnswered(v: V) {
  await listening(v);
  audio.tail = 100;
  await press();
  await until(() => stops(v) === 1);
}
async function stopWithFlushHanging(v: V) {
  await listening(v);
  audio.tail = "never";
  fakeTimers();
  await press();
  expect(stops(v)).toBe(0);
}
const wait = (ms: number) => act(async () => vi.advanceTimersByTime(ms));

const endPaths: [path: string, stops: number, run: (v: V) => Promise<void>][] = [
  ["the stop button", 1, stopWithFlushAnswered],
  [
    "the stop button pressed again while flushing",
    1,
    async (v) => {
      await stopWithFlushHanging(v);
      await press();
      await wait(FLUSH_WAIT_MS);
    },
  ],
  [
    "the stop button pressed again after voice.stop",
    1,
    async (v) => {
      await stopWithFlushAnswered(v);
      await press();
    },
  ],
  [
    "the auto-stop at 9:50",
    1,
    async (v) => {
      vi.useFakeTimers({ toFake: ["setInterval"] });
      await listening(v);
      clock += AUTO_STOP_MS;
      await act(async () => vi.advanceTimersByTime(250));
      await until(() => stops(v) === 1);
    },
  ],
  [
    "the flush waited out (FLUSH_WAIT_MS)",
    1,
    async (v) => {
      await stopWithFlushHanging(v);
      await wait(FLUSH_WAIT_MS - 1);
      expect(stops(v)).toBe(0);
      await wait(1);
    },
  ],
  [
    "unmounted while flushing",
    1,
    async (v) => {
      await stopWithFlushHanging(v);
      v.unmount();
      await wait(FLUSH_WAIT_MS);
    },
  ],
  [
    "unmounted after voice.stop",
    1,
    async (v) => {
      await stopWithFlushAnswered(v);
      v.unmount();
    },
  ],
  [
    "unmounted after voice.end",
    1,
    async (v) => {
      await stopWithFlushAnswered(v);
      await v.end({ state: "done", text: "", costUsd: 0 });
      v.unmount();
    },
  ],
  [
    "unmounted while listening",
    1,
    async (v) => {
      await listening(v);
      v.unmount();
    },
  ],
  [
    "another conversation while listening",
    1,
    async (v) => {
      await listening(v);
      await v.leave();
    },
  ],
  [
    "another conversation while flushing",
    1,
    async (v) => {
      await stopWithFlushHanging(v);
      await v.leave();
      await wait(FLUSH_WAIT_MS);
    },
  ],
  [
    "another conversation after voice.stop",
    1,
    async (v) => {
      await stopWithFlushAnswered(v);
      await v.leave();
    },
  ],
  [
    "the connection lost while flushing",
    0,
    async (v) => {
      await stopWithFlushHanging(v);
      await v.set({ live: false });
      await wait(FLUSH_WAIT_MS);
    },
  ],
  [
    "the connection lost after voice.stop",
    1,
    async (v) => {
      await stopWithFlushAnswered(v);
      await v.set({ live: false });
    },
  ],
  [
    "the microphone refused after the stop",
    1,
    async (v) => {
      audio.hold();
      await press();
      await press();
      await until(() => stops(v) === 1);
      await act(async () => audio.answer("NotAllowedError"));
      await flush();
    },
  ],
  [
    "the microphone granted after the stop",
    1,
    async (v) => {
      audio.hold();
      await press();
      await press();
      await until(() => stops(v) === 1);
      await act(async () => audio.answer());
      await flush();
    },
  ],
];

test.each(endPaths)(
  "end path, %s: voice.stop goes %i time(s); the microphone, worklet and AudioContext are let go",
  async (_, count, run) => {
    const v = await setup();
    await run(v);
    expect(v.of("voice.stop").map((s) => s.p)).toEqual(
      Array.from({ length: count }, () => ({ session: v.startId() })),
    );
    expect(audio.live()).toBe(0);
    expect(audio.nodes.every((n) => n.disconnected)).toBe(true);
    expect(audio.contexts.map((c) => c.state)).toEqual(["closed"]);
  },
);
