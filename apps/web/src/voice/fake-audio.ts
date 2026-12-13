// Test only: an AudioContext, AudioWorkletNode and getUserMedia that the test drives, so
// useVoice and capture.ts run as they do in a browser, short of the sound itself.

export interface FakeAudio {
  readonly contexts: FakeContext[];
  readonly nodes: FakeNode[];
  /** The worklet modules loaded. */
  readonly modules: string[];
  /** getUserMedia's calls and the constraints each asked for. */
  readonly asks: MediaStreamConstraints[];
  /** Tracks of every stream handed out, stopped or not. */
  readonly tracks: { stopped: boolean }[];
  /** Holds the next prompts until answer(); otherwise granted at once. */
  hold(): void;
  /** Answers the prompts held: granted, or refused with a DOMException of this name. */
  answer(deny?: string): void;
  /** The last node's worklet posts 100 ms of PCM, `bytes` long, at this loudness. */
  chunk(bytes?: number, level?: number): void;
  /** The bytes a worklet still holds when the page asks it to flush; "never": it does not answer. */
  tail: number | "never";
  live(): number;
}

export class FakeContext {
  state: "running" | "suspended" | "closed" = "suspended";
  readonly destination = {};
  constructor(private readonly audio: { modules: string[] }) {}
  readonly audioWorklet = {
    addModule: async (url: string) => void this.audio.modules.push(url),
  };
  resume = async () => {
    if (this.state !== "closed") this.state = "running";
  };
  close = async () => {
    this.state = "closed";
  };
  createMediaStreamSource = () => ({ connect: () => undefined, disconnect: () => undefined });
  createGain = () => ({
    gain: { value: 1 },
    connect: () => undefined,
    disconnect: () => undefined,
  });
}

export class FakeNode {
  readonly port: {
    onmessage: ((e: { data: unknown }) => void) | null;
    postMessage: (m: unknown) => void;
  } = { onmessage: null, postMessage: () => undefined };
  /** What the page posted to the worklet. */
  readonly asked: unknown[] = [];
  disconnected = false;
  constructor(
    readonly ctx: unknown,
    readonly name: string,
    readonly options: unknown,
  ) {}
  connect = () => undefined;
  disconnect = () => {
    this.disconnected = true;
  };
}

export function installFakeAudio(): FakeAudio {
  const held: ((deny?: string) => void)[] = [];
  let holding = false;
  const audio: FakeAudio = {
    contexts: [],
    nodes: [],
    modules: [],
    asks: [],
    tracks: [],
    hold: () => {
      holding = true;
    },
    answer: (deny) => {
      holding = false;
      for (const h of held.splice(0)) h(deny);
    },
    tail: 0,
    chunk: (bytes = 3_200, level = 0.5) => {
      const pcm = new Uint8Array(bytes).fill(7).buffer;
      audio.nodes.at(-1)?.port.onmessage?.({ data: { pcm, level } });
    },
    live: () => audio.tracks.filter((t) => !t.stopped).length,
  };
  const g = globalThis as Record<string, unknown>;
  g.AudioContext = class extends FakeContext {
    constructor() {
      super(audio);
      audio.contexts.push(this);
    }
  };
  g.AudioWorkletNode = class extends FakeNode {
    constructor(ctx: unknown, name: string, options: unknown) {
      super(ctx, name, options);
      audio.nodes.push(this);
      this.port.postMessage = (m: unknown) => {
        this.asked.push(m);
        const bytes = audio.tail;
        if (m !== "flush" || bytes === "never") return;
        queueMicrotask(() =>
          this.port.onmessage?.({
            data: { pcm: new Uint8Array(bytes).fill(9).buffer, level: 0.5, flushed: true },
          }),
        );
      };
    }
  };
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: (c: MediaStreamConstraints) =>
        new Promise((done, fail) => {
          audio.asks.push(c);
          const give = (deny?: string) => {
            if (deny !== undefined) return fail(new DOMException("no", deny));
            const mine = [{ stopped: false }];
            audio.tracks.push(...mine);
            done({ getTracks: () => mine.map((t) => ({ stop: () => void (t.stopped = true) })) });
          };
          if (holding) held.push(give);
          else give();
        }),
    },
  });
  return audio;
}

/** Takes the fakes away: a browser without AudioWorklet. */
export function removeFakeAudio(): void {
  const g = globalThis as Record<string, unknown>;
  delete g.AudioContext;
  delete g.AudioWorkletNode;
}
