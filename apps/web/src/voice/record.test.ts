import { MESSAGE_BYTES, VOICE_AUDIO_BYTES } from "@tars/protocol";
import { expect, test } from "vite-plus/test";
import { encode, nearLimit, pickFormat, toBase64, within } from "./record.ts";

test("WebM Opus first, then AAC in MP4 as m4a; Chromium's Opus-in-MP4 is not taken", () => {
  expect(pickFormat(() => true)).toEqual({ mime: "audio/webm;codecs=opus", format: "webm" });
  expect(pickFormat((m) => m === "audio/mp4;codecs=mp4a.40.2")).toEqual({
    mime: "audio/mp4;codecs=mp4a.40.2",
    format: "m4a",
  });
  expect(pickFormat((m) => m === "audio/mp4")).toBeUndefined();
});

test("a recording over the limit keeps the chunks before it, in order", () => {
  const blob = (n: number) => new Blob([new Uint8Array(n)]);
  const chunks = [blob(60_000), blob(60_000), blob(50_000), blob(20_000), blob(1)];
  const kept = within(chunks);
  expect(kept).toEqual(chunks.slice(0, 3));
  expect(kept.reduce((n, c) => n + c.size, 0)).toBeLessThanOrEqual(VOICE_AUDIO_BYTES);
  expect(within([blob(VOICE_AUDIO_BYTES + 1)])).toEqual([]);
});

test("recording stops when the next chunk could pass the limit", () => {
  expect(nearLimit(100_000, 3_000)).toBe(false);
  expect(nearLimit(VOICE_AUDIO_BYTES - 4_000, 3_000)).toBe(true);
});

test("base64 matches Node's for any byte, past one slice, and the limit's base64 fits one message", async () => {
  const bytes = new Uint8Array(100_000).map((_, i) => (i * 7) % 256);
  expect(toBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
  expect(toBase64(new Uint8Array(VOICE_AUDIO_BYTES)).length).toBeLessThan(MESSAGE_BYTES - 1_000);
  const parts = [new Blob([bytes.subarray(0, 40_000)]), new Blob([bytes.subarray(40_000)])];
  expect(await encode(parts)).toBe(Buffer.from(bytes).toString("base64"));
});
