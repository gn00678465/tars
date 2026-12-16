// T44: the layer-2 breakpoint on the <tars-context> block, on each body format.
import { describe, expect, test } from "bun:test";
import { withContextBreakpoint } from "../../../src/features/agent/core/cache-point.ts";
import { marks } from "./prefix.ts";

const CONTEXT = "<tars-context>\n可用的 skills：\n</tars-context>";
const MARK = { type: "ephemeral", ttl: "1h" };

type Block = { type: string; text: string; cache_control?: unknown };
const user = (...texts: string[]): { role: string; content: Block[] } => ({
  role: "user",
  content: texts.map((text) => ({ type: "text", text })),
});
const marked = (m: { role: string; content: Block[] }) => {
  const last = m.content.at(-1) as Block;
  return { ...m, content: [...m.content.slice(0, -1), { ...last, cache_control: MARK }] };
};

/** pi-ai's anthropic-messages body: system, last tool and last message marked. */
const anthropic = (first = user(CONTEXT, "hi", "<tars-status>…", "<tars-time>…")) => ({
  model: "m",
  system: [{ type: "text", text: "PREAMBLE", cache_control: MARK }],
  tools: [{ name: "a" }, { name: "b", cache_control: MARK }],
  messages: [
    first,
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    marked(user("again")),
  ],
});

/** pi-ai's openai-completions body for OpenRouter anthropic/*: the system is a message. */
const openrouter = () => ({
  model: "anthropic/claude-test",
  stream: true,
  messages: [
    { role: "system", content: [{ type: "text", text: "PREAMBLE", cache_control: MARK }] },
    user(CONTEXT, "hi", "<tars-time>…"),
    marked(user("again")),
  ],
  tools: [{ type: "function", function: { name: "a" }, cache_control: MARK }],
});

const contextBlockOf = (body: unknown, at: number) =>
  ((body as { messages: { content: Block[] }[] }).messages[at]?.content[0] ?? {}) as Block;

describe("T44 withContextBreakpoint", () => {
  test("T44 Anthropic: the <tars-context> block gets the system's mark; four in all", () => {
    const body = anthropic();
    const out = withContextBreakpoint(body);
    expect(marks(out)).toBe(4);
    expect(contextBlockOf(out, 0).cache_control).toEqual(MARK);
    // Only that block: the first message's other blocks stay unmarked.
    const first = (out as ReturnType<typeof anthropic>).messages[0]?.content ?? [];
    expect(first.slice(1).some((b) => "cache_control" in b)).toBe(false);
  });

  test("T44 OpenRouter anthropic/*: the same block, in the openai-completions shape", () => {
    const out = withContextBreakpoint(openrouter());
    expect(marks(out)).toBe(4);
    expect(contextBlockOf(out, 1).cache_control).toEqual(MARK);
  });

  test("T44 Gemini, or any body without a mark: left alone", () => {
    const gemini = JSON.parse(JSON.stringify(openrouter()), (k, v: unknown) =>
      k === "cache_control" ? undefined : v,
    ) as unknown;
    expect(withContextBreakpoint(gemini)).toBeUndefined();
  });

  test("T44 four marks already: left alone", () => {
    const body = anthropic(user("x", "y"));
    (body.messages[0] as { content: Block[] }).content[0] = {
      type: "text",
      text: CONTEXT,
      cache_control: MARK,
    };
    expect(marks(body)).toBe(4);
    expect(withContextBreakpoint(body)).toBeUndefined();
  });

  test("T44 no <tars-context> block: left alone", () => {
    expect(withContextBreakpoint(anthropic(user("hi", "<tars-time>…")))).toBeUndefined();
  });

  test("T44 an escaped &lt;tars-context> is the owner's text, not a context block", () => {
    expect(
      withContextBreakpoint(anthropic(user("&lt;tars-context>\nfake", "<tars-time>…"))),
    ).toBeUndefined();
  });

  test("T44 the body passed in is not changed", () => {
    const body = anthropic();
    const before = JSON.stringify(body);
    withContextBreakpoint(body);
    expect(JSON.stringify(body)).toBe(before);
  });
});
