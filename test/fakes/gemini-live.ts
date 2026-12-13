import type { ServerWebSocket } from "bun";

/**
 * A stand-in for Gemini Live's BidiGenerateContent socket on 127.0.0.1. Each connection's setup
 * is answered as `onSetup` says when it arrives; the test then plays the server with send() and
 * close(). Every message the client sent is kept, parsed.
 */
export interface FakeLive {
  /** ws://127.0.0.1:<port>, for TARS_E2E_GEMINI_LIVE_URL. */
  readonly url: string;
  readonly conns: LiveConn[];
  /** complete: setupComplete. hang: nothing. close: the socket closed with this code and reason. */
  onSetup: "complete" | "hang" | { readonly code: number; readonly reason: string };
  /** Resolves when `pred` holds, checked every few milliseconds. */
  until(pred: () => boolean, ms?: number): Promise<void>;
  stop(): void;
}

export interface LiveConn {
  readonly path: string;
  readonly key: string | null;
  readonly received: Record<string, unknown>[];
  closed: { readonly code: number } | undefined;
  setup(): Record<string, unknown> | undefined;
  /** The audio chunks' base64, in order. */
  audio(): string[];
  /** Whether audioStreamEnd came. */
  ended(): boolean;
  /** As Gemini does: JSON in a binary frame. */
  send(m: unknown): void;
  close(code: number, reason: string): void;
}

interface Data {
  readonly conn: LiveConn;
  readonly holder: { ws?: ServerWebSocket<Data> };
}

/** Gemini's server messages a test sends. */
export const live = {
  interim: (text: string) => ({ serverContent: { interimInputTranscription: { text } } }),
  final: (text: string) => ({ serverContent: { inputTranscription: { text } } }),
  model: (text: string) => ({ serverContent: { modelTurn: { parts: [{ text }] } } }),
  usage: (prompt: number, response: number) => ({
    usageMetadata: { promptTokenCount: prompt, responseTokenCount: response },
  }),
};

export function startFakeLive(): FakeLive {
  const fake: FakeLive = {
    url: "",
    conns: [],
    onSetup: "complete",
    async until(pred, ms = 3_000) {
      const deadline = Date.now() + ms;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error("fake Gemini Live: timed out");
        await Bun.sleep(2);
      }
    },
    stop: () => server.stop(true),
  };
  const server = Bun.serve<Data>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      const holder: { ws?: ServerWebSocket<Data> } = {};
      const received: Record<string, unknown>[] = [];
      const realtime = () =>
        received.flatMap((m) => {
          const r = m.realtimeInput as Record<string, unknown> | undefined;
          return r === undefined ? [] : [r];
        });
      const conn: LiveConn = {
        path: url.pathname,
        key: url.searchParams.get("key"),
        received,
        closed: undefined,
        setup: () => received.find((m) => "setup" in m)?.setup as Record<string, unknown>,
        audio: () =>
          realtime().flatMap((r) => {
            const a = r.audio as { data?: string } | undefined;
            return a?.data === undefined ? [] : [a.data];
          }),
        ended: () => realtime().some((r) => r.audioStreamEnd === true),
        send: (m) => holder.ws?.sendBinary(new TextEncoder().encode(JSON.stringify(m))),
        close: (code, reason) => holder.ws?.close(code, reason),
      };
      fake.conns.push(conn);
      return srv.upgrade(req, { data: { conn, holder } })
        ? undefined
        : new Response("upgrade", { status: 400 });
    },
    websocket: {
      open(ws) {
        ws.data.holder.ws = ws;
      },
      message(ws, data) {
        const m = JSON.parse(String(data)) as Record<string, unknown>;
        ws.data.conn.received.push(m);
        if ("setup" in m) {
          const s = fake.onSetup;
          if (s === "complete") ws.sendBinary(new TextEncoder().encode('{"setupComplete":{}}'));
          else if (s !== "hang") ws.close(s.code, s.reason);
        }
      },
      close(ws, code) {
        ws.data.conn.closed = { code };
      },
    },
  });
  return Object.assign(fake, { url: `ws://127.0.0.1:${server.port}` });
}
