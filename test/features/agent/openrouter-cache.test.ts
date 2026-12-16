// T61: the layer-2 breakpoint on a fake OpenRouter endpoint, in the openai-completions body.
import { afterEach, describe, expect, test } from "bun:test";
import { E2E_BASE_URL_VARS } from "../../../src/features/agent/provider.ts";
import { compatText, startFakeCompat, type FakeCompat } from "../../fakes/openai-compat.ts";
import {
  enableCompat,
  GEMINI_ENTRY,
  OPENROUTER_ANTHROPIC_ENTRY,
  OPENROUTER_ENTRY,
} from "./compat-fixture.ts";
import {
  addScript,
  all,
  configWith,
  ended,
  piHarness,
  runArgv,
  type PiHarness,
} from "./pi-fixture.ts";
import { expectPrefixes, marks } from "./prefix.ts";

const stops: { stop(): Promise<void> }[] = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s.stop();
});

async function harness(mode: "openrouter" | "gemini"): Promise<{ h: PiHarness; api: FakeCompat }> {
  const api = startFakeCompat(mode);
  const h = await piHarness({
    config: enableCompat(configWith({ cache_ttl: "1h" })),
    extraModels: [GEMINI_ENTRY, OPENROUTER_ENTRY, OPENROUTER_ANTHROPIC_ENTRY],
    extraEnv: { [E2E_BASE_URL_VARS[mode]]: api.url },
    extraSecrets: mode === "gemini" ? { "llm:gemini": "gm-test" } : { "llm:openrouter": "or-test" },
  });
  stops.push(h, api);
  addScript(h, "weather", "read-only");
  h.runTars = async () => ({ exit: 0, stdout: "sunny\n", stderr: "", truncated: false }) as never;
  return { h, api };
}

/** Two turns, the second with one tool loop; the usage the fake endpoint reports for each request. */
const USAGE = { prompt: 900, cached: 600, cacheWrite: 200, completion: 7 };
async function twoTurns(
  h: PiHarness,
  api: FakeCompat,
  provider: "openrouter" | "gemini",
  model: string,
) {
  api.reply(
    compatText("hello", USAGE),
    {
      kind: "message",
      toolCalls: [{ id: "c1", name: "tars", args: { argv: runArgv("weather") } }],
      usage: USAGE,
    },
    compatText("sunny", USAGE),
  );
  const ref = { provider, model, effort: "low" } as const;
  const { convId } = ended(await h.turn("hi", ref));
  ended(await h.turn("weather?", { ...ref, convId }));
  expect(api.chats()).toHaveLength(3);
  return convId;
}

type Part = { type?: string; text?: string; cache_control?: unknown };
type Msg = { role: string; content: Part[] | string | null };
const parts = (m: Msg | undefined): Part[] => (Array.isArray(m?.content) ? m.content : []);
const TTL = { type: "ephemeral", ttl: "1h" };

describe("T61 the breakpoints on a fake OpenRouter endpoint", () => {
  test("T61(a) anthropic/*: four marks, where they belong, 1h each; prefix kept; openai format; usage", async () => {
    const { h, api } = await harness("openrouter");
    await twoTurns(h, api, "openrouter", OPENROUTER_ANTHROPIC_ENTRY.id);
    const bodies = api.chats().map((c) => c.body);
    for (const b of bodies) {
      const messages = b.messages as Msg[];
      const tools = b.tools as { cache_control?: unknown }[];
      expect(marks(b)).toBe(4);
      expect(messages[0]?.role).toBe("system");
      expect(parts(messages[0]).at(-1)?.cache_control).toEqual(TTL);
      expect(tools.at(-1)?.cache_control).toEqual(TTL);
      const context = parts(messages[1]).find((p) => p.text?.startsWith("<tars-context>\n"));
      expect(context?.cache_control).toEqual(TTL);
      const last = messages.at(-1);
      expect(["user", "assistant", "tool"]).toContain(last?.role ?? "?");
      expect(
        parts(last)
          .filter((p) => p.type === "text")
          .at(-1)?.cache_control,
      ).toEqual(TTL);
      // The rest is still the openai-completions body.
      expect(b.model).toBe(OPENROUTER_ANTHROPIC_ENTRY.id);
      expect(b.stream).toBe(true);
      expect(Array.isArray(b.tools)).toBe(true);
      expect(b).not.toHaveProperty("system");
    }
    expectPrefixes(bodies);
    // compatTap still reads the endpoint's usage into each request's row.
    expect(
      all<{
        uncached_input_tokens: number;
        cache_read_tokens: number;
        cache_write_tokens: number;
        output_tokens: number;
      }>(
        h.db,
        "SELECT uncached_input_tokens, cache_read_tokens, cache_write_tokens, output_tokens FROM usage ORDER BY id",
      ),
    ).toEqual(
      Array(3).fill({
        uncached_input_tokens: 100,
        cache_read_tokens: 600,
        cache_write_tokens: 200,
        output_tokens: 7,
      }),
    );
  });

  test("T61(b) another OpenRouter model: no mark at all", async () => {
    const { h, api } = await harness("openrouter");
    await twoTurns(h, api, "openrouter", OPENROUTER_ENTRY.id);
    for (const c of api.chats()) expect(marks(c.body)).toBe(0);
  });

  test("T61(c) Gemini: no mark at all", async () => {
    const { h, api } = await harness("gemini");
    await twoTurns(h, api, "gemini", GEMINI_ENTRY.id);
    for (const c of api.chats()) expect(marks(c.body)).toBe(0);
  });
});
