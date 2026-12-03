/**
 * A stand-in for OpenRouter's POST /audio/transcriptions on 127.0.0.1, its JSON form. Each request
 * takes the next scripted reply; with none left it answers 500. Every request is recorded.
 */

export type SttReply =
  | { readonly status?: number; readonly body: unknown; readonly delayMs?: number }
  /** A body that is not JSON. */
  | { readonly status?: number; readonly raw: string }
  /** Never answers: the request waits until the client gives up. */
  | { readonly hang: true }
  /** Answers `next` once `until` settles: a test holds the request in flight. */
  | { readonly until: Promise<void>; readonly next: SttReply };

export interface SttRequest {
  readonly path: string;
  readonly authorization: string | null;
  readonly body: Record<string, unknown>;
}

export interface FakeStt {
  readonly url: string;
  readonly requests: SttRequest[];
  reply(...r: SttReply[]): void;
  stop(): void;
}

export const sttText = (text: string, cost?: number): SttReply => ({
  body: {
    text,
    usage: {
      seconds: 3,
      input_tokens: 40,
      output_tokens: 12,
      total_tokens: 52,
      ...(cost === undefined ? {} : { cost }),
    },
  },
});

export const sttError = (status: number, message = "nope"): SttReply => ({
  status,
  body: { error: { code: status, message } },
});

export function startFakeStt(): FakeStt {
  const queue: SttReply[] = [];
  const requests: SttRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      // serve also asks OpenRouter's GET /key after a spend (openrouter-key.ts): not a
      // transcription, no body, not recorded.
      if (req.method !== "POST")
        return Response.json({ error: { message: "not found" } }, { status: 404 });
      requests.push({
        path,
        authorization: req.headers.get("authorization"),
        body: (await req.json()) as Record<string, unknown>,
      });
      let r = queue.shift();
      while (r !== undefined && "until" in r) {
        await r.until;
        r = r.next;
      }
      if (r === undefined)
        return Response.json({ error: { message: "no reply" } }, { status: 500 });
      if ("hang" in r) return new Promise<Response>(() => undefined);
      if ("raw" in r) return new Response(r.raw, { status: r.status ?? 200 });
      if (r.delayMs !== undefined) await Bun.sleep(r.delayMs);
      return Response.json(r.body, { status: r.status ?? 200 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    reply: (...r) => void queue.push(...r),
    stop: () => void server.stop(true),
  };
}
