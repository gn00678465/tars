// What pi-ai's openai-completions API drops from Gemini's and OpenRouter's streams, read from the
// bytes as they pass to it: the usage tars settles by (openai-compat.ts usageOf), the received
// call bytes, and Gemini's thought signatures, which pi-ai neither keeps nor sends back.
import type { Context as PiContext } from "@earendil-works/pi-ai";
import { utf8Bytes } from "../bytes.ts";
import { usageOf, type CompatProvider } from "../openai-compat.ts";
import type { Usage } from "../types.ts";

type RawUsage = Parameters<typeof usageOf>[1];

interface RawToolCallDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
  extra_content?: { google?: { thought_signature?: unknown } };
}

interface RawChunk {
  choices?: {
    delta?: {
      content?: string | null;
      reasoning?: unknown;
      reasoning_content?: unknown;
      reasoning_details?: unknown;
      tool_calls?: RawToolCallDelta[];
    };
  }[];
  usage?: RawUsage | null;
}

export interface CompatTap {
  /** Wraps the fetch pi-ai is given: the response body passes through the tap. */
  fetch(inner: typeof fetch): typeof fetch;
  /** The headers arrived: the request was sent and not refused before the body. */
  readonly responded: boolean;
  /** A chunk arrived (the adapters' start: compatible endpoints report no input up front). */
  readonly receivedStart: boolean;
  readonly sawReasoning: boolean;
  /** Every call the model wrote is output, kept or not: its name and arguments as received. */
  readonly callBytes: number;
  /** Gemini's signature for each call id. */
  readonly signatures: ReadonlyMap<string, string>;
  /** The calls whose arguments are not JSON, by shape only (M4-G): no argument text. */
  invalidCalls(): InvalidCall[];
  /** The settled usage, or undefined when the response reported none tars can price by. */
  usage(): { usage: Usage; costUsd?: number } | undefined;
}

export interface InvalidCall {
  readonly name: string;
  readonly index: number;
  /** How many ids the index carried, and how many calls it was split into. */
  readonly ids: number;
  readonly calls: number;
  /** A second call came while the first's arguments were not yet JSON. */
  readonly interleaved: boolean;
  readonly bytes: number;
}

interface PartialCall {
  id: string;
  name: string;
  args: string;
  signature?: string;
  index: number;
}

interface Slot {
  call: PartialCall;
  readonly ids: Set<string>;
  calls: number;
  interleaved: boolean;
}

const isJson = (text: string) => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/** openai-compat.ts's callFor: a new id, or a new name without one, on an index is another call. */
function callFor(slots: Map<number, Slot>, calls: PartialCall[], tc: RawToolCallDelta) {
  const index = tc.index ?? 0;
  const slot = slots.get(index);
  const cur = slot?.call;
  const id = tc.id ?? "";
  const name = tc.function?.name ?? "";
  const another =
    cur !== undefined &&
    (id !== "" && cur.id !== ""
      ? id !== cur.id
      : id === "" && name !== "" && cur.name !== "" && name !== cur.name);
  if (cur !== undefined && !another) return cur;
  const call: PartialCall = { id: "", name: "", args: "", index };
  calls.push(call);
  if (slot === undefined) slots.set(index, { call, ids: new Set(), calls: 1, interleaved: false });
  else {
    if (!isJson(slot.call.args)) slot.interleaved = true;
    slot.call = call;
    slot.calls += 1;
  }
  return call;
}

export function compatTap(provider: CompatProvider): CompatTap {
  let responded = false;
  let receivedStart = false;
  let sawReasoning = false;
  let callBytes = 0;
  let raw: RawUsage | undefined;
  const slots = new Map<number, Slot>();
  const calls: PartialCall[] = [];
  const decoder = new TextDecoder();
  let buffer = "";

  const onEvent = (data: string) => {
    if (data === "[DONE]") return;
    let chunk: RawChunk;
    try {
      chunk = JSON.parse(data) as RawChunk;
    } catch {
      return;
    }
    if (chunk === null || typeof chunk !== "object") return;
    receivedStart = true;
    // Gemini sends the running totals on every chunk, OpenRouter once at the end: the last wins.
    if (chunk.usage != null) raw = chunk.usage;
    const delta = chunk.choices?.[0]?.delta;
    if (delta === undefined) return;
    if (
      [delta.reasoning, delta.reasoning_content].some((v) => typeof v === "string" && v !== "") ||
      (Array.isArray(delta.reasoning_details) && delta.reasoning_details.length > 0)
    )
      sawReasoning = true;
    for (const tc of delta.tool_calls ?? []) {
      callBytes += utf8Bytes(tc.function?.name ?? "") + utf8Bytes(tc.function?.arguments ?? "");
      const call = callFor(slots, calls, tc);
      if (tc.id) {
        call.id = tc.id;
        slots.get(call.index)?.ids.add(tc.id);
      }
      if (tc.function?.name) call.name = tc.function.name;
      if (tc.function?.arguments) call.args += tc.function.arguments;
      const signature = tc.extra_content?.google?.thought_signature;
      if (provider === "gemini" && typeof signature === "string") call.signature = signature;
    }
  };
  const onText = (text: string) => {
    buffer += text;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at).replace(/\r$/, "");
      buffer = buffer.slice(at + 1);
      if (line.startsWith("data:")) onEvent(line.slice(5).trim());
    }
  };

  return {
    fetch: (inner) =>
      (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const response = await inner(input, init);
        responded = true;
        if (!response.ok || response.body === null) return response;
        const body = response.body.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              onText(decoder.decode(chunk, { stream: true }));
              controller.enqueue(chunk);
            },
          }),
        );
        return new Response(body, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      }) as typeof fetch,
    get responded() {
      return responded;
    },
    get receivedStart() {
      return receivedStart;
    },
    get sawReasoning() {
      return sawReasoning;
    },
    get callBytes() {
      return callBytes;
    },
    get signatures() {
      return new Map(
        calls.flatMap((c) =>
          c.id !== "" && c.signature !== undefined ? [[c.id, c.signature] as const] : [],
        ),
      );
    },
    invalidCalls: () =>
      calls
        .filter((c) => c.id !== "" && c.name !== "" && !isJson(c.args))
        .map((c) => {
          const slot = slots.get(c.index) as Slot;
          return {
            name: c.name,
            index: c.index,
            ids: slot.ids.size,
            calls: slot.calls,
            interleaved: slot.interleaved,
            bytes: utf8Bytes(c.args),
          };
        }),
    usage: () => (raw === undefined ? undefined : usageOf(provider, raw)),
  };
}

/** The request body pi-ai built, with each call's Gemini signature put back where Gemini reads it. */
export function withSignatures(params: unknown, context: PiContext): unknown {
  const byId = new Map<string, string>();
  for (const m of context.messages)
    if (m.role === "assistant")
      for (const b of m.content)
        if (b.type === "toolCall" && b.thoughtSignature !== undefined)
          byId.set(b.id, b.thoughtSignature);
  if (byId.size === 0) return params;
  const p = params as { messages?: { tool_calls?: { id?: string }[] }[] };
  return {
    ...p,
    messages: p.messages?.map((m) =>
      m.tool_calls === undefined
        ? m
        : {
            ...m,
            tool_calls: m.tool_calls.map((tc) => {
              const signature = tc.id === undefined ? undefined : byId.get(tc.id);
              return signature === undefined
                ? tc
                : { ...tc, extra_content: { google: { thought_signature: signature } } };
            }),
          },
    ),
  };
}
