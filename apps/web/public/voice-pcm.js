// The microphone as Gemini Live takes it: 16 kHz 16-bit little-endian mono, posted every 100 ms
// with its loudness (RMS, 0 to 1). A file of its own: the page's CSP (script-src 'self') refuses
// a worklet from a blob: URL. Loaded by src/voice/capture.ts.
const TARGET_RATE = 16000;
const CHUNK = 1600;

class VoicePcm extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / TARGET_RATE;
    this.pos = 0;
    this.last = 0;
    this.out = new Int16Array(CHUNK);
    this.n = 0;
    this.squares = 0;
    this.port.onmessage = (e) => {
      if (e.data === "flush") this.post(true);
    };
  }

  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    if (input === undefined || input.length === 0) return true;
    let pos = this.pos;
    while (pos <= input.length - 1) {
      const i = Math.floor(pos);
      const a = i < 0 ? this.last : input[i];
      this.push(pos === i ? a : a + (input[i + 1] - a) * (pos - i));
      pos += this.ratio;
    }
    this.pos = pos - input.length;
    this.last = input[input.length - 1];
    return true;
  }

  push(sample) {
    const s = Math.max(-1, Math.min(1, sample));
    this.out[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
    this.squares += s * s;
    if (this.n === CHUNK) this.post(false);
  }

  post(flushed) {
    const pcm = this.out.slice(0, this.n).buffer;
    const level = this.n === 0 ? 0 : Math.sqrt(this.squares / this.n);
    this.port.postMessage(flushed ? { pcm, level, flushed } : { pcm, level }, [pcm]);
    this.n = 0;
    this.squares = 0;
  }
}

registerProcessor("voice-pcm", VoicePcm);
