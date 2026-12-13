// @vitest-environment node
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { VOICE_SAMPLE_RATE } from "@tars/protocol";
import { expect, test } from "vite-plus/test";
import { WORKLET_NAME, WORKLET_URL } from "./capture.ts";

interface Posted {
  readonly pcm: ArrayBuffer;
  readonly level: number;
  readonly flushed?: true;
}

/** public/voice-pcm.js run at `rate` with the worklet scope's globals faked. */
function worklet(rate: number) {
  const code = readFileSync(join(import.meta.dirname, "../../public", WORKLET_URL), "utf8");
  const posted: Posted[] = [];
  let made:
    | {
        process(inputs: Float32Array[][]): boolean;
        port: { onmessage: ((e: { data: unknown }) => void) | null };
      }
    | undefined;
  let name = "";
  class Processor {
    readonly port = {
      postMessage: (m: Posted) => void posted.push(m),
      onmessage: null,
    };
  }
  runInNewContext(code, {
    AudioWorkletProcessor: Processor,
    registerProcessor: (n: string, ctor: new () => NonNullable<typeof made>) => {
      name = n;
      made = new ctor();
    },
    sampleRate: rate,
  });
  /** `seconds` of `fn(t)`, in the render quantum's 128-sample blocks. */
  const feed = (seconds: number, fn: (t: number) => number) => {
    const total = Math.round(seconds * rate);
    for (let i = 0; i < total; i += 128) {
      const block = Float32Array.from({ length: Math.min(128, total - i) }, (_, k) =>
        fn((i + k) / rate),
      );
      expect(made?.process([[block]])).toBe(true);
    }
  };
  const flush = () => made?.port.onmessage?.({ data: "flush" });
  return { posted, feed, flush, name: () => name };
}

test.each([48_000, 44_100, 16_000])(
  "at %i Hz: 100 ms chunks of 16 kHz 16-bit LE PCM, about ten a second",
  (rate) => {
    const w = worklet(rate);
    expect(w.name()).toBe(WORKLET_NAME);
    w.feed(1, () => 0.5);
    expect(w.posted.length).toBeGreaterThanOrEqual(9);
    expect(w.posted.length).toBeLessThanOrEqual(10);
    for (const p of w.posted) {
      expect(p.pcm.byteLength).toBe((VOICE_SAMPLE_RATE / 10) * 2);
      const view = new DataView(p.pcm);
      expect(view.getInt16(0, true)).toBe(Math.trunc(0.5 * 0x7fff));
      expect(view.getInt16(p.pcm.byteLength - 2, true)).toBe(Math.trunc(0.5 * 0x7fff));
      expect(p.level).toBeCloseTo(0.5, 5);
    }
  },
);

test("a 440 Hz tone keeps its shape across the render blocks; silence is level 0; past full scale is clipped", () => {
  const w = worklet(48_000);
  w.feed(0.1, (t) => Math.sin(2 * Math.PI * 440 * t));
  const first = w.posted[0];
  if (first === undefined) throw new Error("no chunk");
  const pcm = new Int16Array(first.pcm);
  for (let i = 0; i < pcm.length; i += 37)
    expect(
      Math.abs((pcm[i] ?? 0) / 0x7fff - Math.sin((2 * Math.PI * 440 * i) / 16_000)),
    ).toBeLessThan(0.01);
  expect(first.level).toBeCloseTo(Math.SQRT1_2, 2);
  const quiet = worklet(48_000);
  quiet.feed(0.1, () => 0);
  expect(quiet.posted[0]?.level).toBe(0);
  const loud = worklet(16_000);
  loud.feed(0.2, () => 2);
  expect(new Int16Array(loud.posted[0]?.pcm ?? new ArrayBuffer(2))[0]).toBe(0x7fff);
});

test("flush: the samples short of a whole chunk go at once, marked flushed; with none, an empty one", () => {
  const w = worklet(48_000);
  w.feed(0.07, () => 0.5);
  expect(w.posted).toEqual([]);
  w.flush();
  expect(w.posted).toHaveLength(1);
  const tail = w.posted[0];
  expect(tail?.flushed).toBe(true);
  expect(tail?.pcm.byteLength).toBe(1_120 * 2);
  expect(new Int16Array(tail?.pcm ?? new ArrayBuffer(2))[0]).toBe(Math.trunc(0.5 * 0x7fff));
  expect(tail?.level).toBeCloseTo(0.5, 5);
  w.flush();
  expect(w.posted[1]).toMatchObject({ level: 0, flushed: true });
  expect(w.posted[1]?.pcm.byteLength).toBe(0);
  w.feed(0.1, () => 0.5);
  expect(w.posted.slice(2).map((p) => p.pcm.byteLength)).toEqual([(VOICE_SAMPLE_RATE / 10) * 2]);
});

test.each([16_000, 44_100, 48_000])(
  "at %i Hz: one second, then flush, is 16,000 samples, the last one included",
  (rate) => {
    const w = worklet(rate);
    w.feed(1, () => 0.5);
    w.flush();
    expect(w.posted.reduce((n, p) => n + p.pcm.byteLength / 2, 0)).toBe(VOICE_SAMPLE_RATE);
  },
);
