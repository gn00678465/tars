export type ResponsesReply =
  | {
      readonly kind: "message";
      /** Output items as OpenAI ends them: reasoning, message, function_call. */
      readonly output: readonly Record<string, unknown>[];
      readonly usage?: Record<string, unknown>;
    }
  | { readonly kind: "http_error"; readonly status: number; readonly error: object };

export interface FakeResponses {
  readonly url: string;
  readonly requests: { readonly path: string; readonly key: string; readonly body: any }[];
  reply(...replies: ResponsesReply[]): void;
  stop(): Promise<void>;
}

const text = (t: string) => ({ type: "output_text", text: t, annotations: [] });
export const outText = (id: string, t: string) => ({
  type: "message",
  id,
  role: "assistant",
  status: "completed",
  content: [text(t)],
});
export const outCall = (id: string, callId: string, name: string, args: object) => ({
  type: "function_call",
  id,
  call_id: callId,
  name,
  arguments: JSON.stringify(args),
  status: "completed",
});
export const outReasoning = (id: string, encrypted?: string) => ({
  type: "reasoning",
  id,
  summary: [],
  ...(encrypted === undefined ? {} : { encrypted_content: encrypted }),
});

export function startFakeResponses(): FakeResponses {
  const requests: FakeResponses["requests"] = [];
  const queue: ResponsesReply[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      requests.push({
        path: new URL(req.url).pathname,
        key: req.headers.get("authorization") ?? "",
        body: await req.json(),
      });
      const next = queue.shift();
      if (next === undefined) return new Response("no reply queued", { status: 500 });
      if (next.kind === "http_error")
        return Response.json({ error: next.error }, { status: next.status });
      return new Response(events(next), { headers: { "content-type": "text/event-stream" } });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    reply: (...r) => void queue.push(...r),
    stop: () => server.stop(true),
  };
}

function events(r: Extract<ResponsesReply, { kind: "message" }>): string {
  const response = { id: "resp_1", status: "in_progress", output: [] };
  const usage = r.usage ?? { input_tokens: 100, output_tokens: 10, total_tokens: 110 };
  return [
    { type: "response.created", response },
    ...r.output.flatMap((item, output_index) => [
      {
        type: "response.output_item.added",
        output_index,
        item: { ...item, ...("content" in item ? { content: [] } : {}), status: "in_progress" },
      },
      ...("content" in item ? contentEvents(item, output_index) : []),
      { type: "response.output_item.done", output_index, item },
    ]),
    {
      type: "response.completed",
      response: { ...response, status: "completed", output: r.output, usage },
    },
  ]
    .map(
      (e, sequence_number) =>
        `event: ${e.type}\ndata: ${JSON.stringify({ ...e, sequence_number })}\n\n`,
    )
    .join("");
}

function contentEvents(item: Record<string, unknown>, output_index: number) {
  const part = (item.content as { text: string }[])[0];
  const at = { item_id: item.id, output_index, content_index: 0 };
  return [
    { type: "response.content_part.added", ...at, part: text("") },
    { type: "response.output_text.delta", ...at, delta: part?.text ?? "" },
  ];
}
