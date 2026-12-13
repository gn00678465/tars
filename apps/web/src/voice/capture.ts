// Only ever loaded by useVoice.ts's import() on the first microphone press, so the capture code
// stays off the first page load (bundle.test.ts checks): import it as a type only.

export const WORKLET_URL = "/voice-pcm.js";
export const WORKLET_NAME = "voice-pcm";

export const FLUSH_WAIT_MS = 200;

export interface Capture {
  flush(): Promise<void>;
  stop(): void;
}

interface Chunk {
  readonly pcm: ArrayBuffer;
  readonly level: number;
  readonly flushed?: true;
}

const isChunk = (d: unknown): d is Chunk =>
  typeof d === "object" &&
  d !== null &&
  "pcm" in d &&
  d.pcm instanceof ArrayBuffer &&
  "level" in d &&
  typeof d.level === "number";

/**
 * The worklet's output goes through a silent gain, since a node not connected toward the
 * destination is not run everywhere. Throws when the worklet cannot be loaded.
 */
export async function startCapture(
  ctx: AudioContext,
  media: MediaStream,
  on: (pcm: ArrayBuffer, level: number) => void,
): Promise<Capture> {
  await ctx.audioWorklet.addModule(WORKLET_URL);
  const source = ctx.createMediaStreamSource(media);
  const node = new AudioWorkletNode(ctx, WORKLET_NAME, {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 1,
    channelCountMode: "explicit",
  });
  const silent = ctx.createGain();
  silent.gain.value = 0;
  let flushed: (() => void) | undefined;
  node.port.onmessage = (e: MessageEvent<unknown>) => {
    if (!isChunk(e.data)) return;
    if (e.data.pcm.byteLength > 0) on(e.data.pcm, e.data.level);
    if (e.data.flushed === true) flushed?.();
  };
  source.connect(node);
  node.connect(silent);
  silent.connect(ctx.destination);
  return {
    flush: () =>
      new Promise<void>((done) => {
        const timer = setTimeout(done, FLUSH_WAIT_MS);
        flushed = () => {
          clearTimeout(timer);
          done();
        };
        node.port.postMessage("flush");
      }),
    stop() {
      node.port.onmessage = null;
      source.disconnect();
      node.disconnect();
      silent.disconnect();
    },
  };
}

/** Raw bytes to base64: btoa takes a binary string, built in slices to stay off the call stack. */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
