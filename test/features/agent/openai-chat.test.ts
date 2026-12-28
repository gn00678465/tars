import { afterEach, describe, expect, test } from "bun:test";
import type { ModelEntry } from "../../../src/features/agent/catalog.ts";
import { CONFIG_TEMPLATE } from "../../../src/features/agent/config.ts";
import { createTarsModels, piModel } from "../../../src/features/agent/core/models.ts";
import type { TurnOutcome } from "../../../src/features/agent/core/engine.ts";
import { replayable } from "../../../src/features/agent/core/openai-payload.ts";
import { saveProviders } from "../../../src/features/agent/endpoints.ts";
import { E2E_BASE_URL_VARS } from "../../../src/features/agent/provider.ts";
import type { ResolvedModel } from "../../../src/features/agent/catalog.ts";
import {
  outCall,
  outReasoning,
  outText,
  startFakeResponses,
  type FakeResponses,
} from "../../fakes/openai-responses.ts";
import { engineHarness, type EngineHarness } from "./engine-fixture.ts";

const GPT: ModelEntry = {
  provider: "openai",
  id: "gpt-x",
  label: "GPT X",
  status: "active",
  contextWindow: 100_000,
  maxOutput: 8000,
  effortLevels: ["low", "medium", "high"],
  firstSeen: "2026-11-19",
  lastSeen: "2026-11-19",
};
const CONFIG = CONFIG_TEMPLATE.replace(
  "[providers.openai]\nenabled = false",
  "[providers.openai]\nenabled = true",
);

const ended = (out: TurnOutcome) => {
  if (out.kind !== "ended") throw new Error(`${out.reason}: ${out.message}`);
  return out;
};

const open: { h: EngineHarness; api: FakeResponses }[] = [];
afterEach(async () => {
  for (const { h, api } of open.splice(0)) {
    await h.stop();
    await api.stop();
  }
});

async function setup(model: Partial<ModelEntry> = {}) {
  const api = startFakeResponses();
  const h = await engineHarness({
    config: CONFIG,
    extraModels: [{ ...GPT, ...model }],
    extraEnv: { [E2E_BASE_URL_VARS.openai]: api.url },
    extraSecrets: { "llm:openai": "sk-openai-test" },
  });
  open.push({ h, api });
  const turn = async (text: string, convId?: string) =>
    ended(
      await h.engine.runTurn(
        {
          provider: "openai",
          model: GPT.id,
          effort: "high",
          text,
          ...(convId === undefined ? {} : { convId }),
        },
        h.frontend,
        new AbortController().signal,
      ),
    );
  return { h, api, turn };
}

const SKILL = outCall("fc_1", "call_1", "skill_load", { name: "demo" });

describe("a conversation on OpenAI", () => {
  test("goes to /responses with the key, the effort and nothing stored; tokens are booked", async () => {
    const { h, api, turn } = await setup();
    api.reply({
      kind: "message",
      output: [outReasoning("rs_1", "enc"), outText("msg_1", "hello")],
      usage: {
        input_tokens: 100,
        input_tokens_details: { cached_tokens: 40 },
        output_tokens: 10,
        total_tokens: 110,
      },
    });
    expect((await turn("hi")).state).toBe("completed");
    const [r] = api.requests;
    expect([r?.path, r?.key]).toEqual(["/responses", "Bearer sk-openai-test"]);
    expect(r?.body).toMatchObject({ model: "gpt-x", store: false, reasoning: { effort: "high" } });
    expect(r?.body.reasoning).not.toHaveProperty("summary");
    expect(
      h.db
        .query(
          "SELECT uncached_input_tokens AS i, cache_read_tokens AS c, output_tokens AS o FROM usage",
        )
        .all(),
    ).toEqual([{ i: 60, c: 40, o: 10 }]);
  });

  test("a tool call goes back with the reasoning it came with", async () => {
    const { api, turn } = await setup();
    api.reply(
      { kind: "message", output: [outReasoning("rs_1", "enc"), SKILL] },
      { kind: "message", output: [outText("msg_1", "done")] },
    );
    expect((await turn("hi")).state).toBe("completed");
    const { input } = (api.requests[1] as FakeResponses["requests"][number]).body;
    expect(input).toContainEqual(expect.objectContaining({ id: "rs_1", encrypted_content: "enc" }));
    expect(input).toContainEqual(expect.objectContaining({ id: "fc_1", call_id: "call_1" }));
    expect(input).toContainEqual(
      expect.objectContaining({ type: "function_call_output", call_id: "call_1" }),
    );
  });

  test("reasoning without its encrypted content is left out, and the call stands without an id", async () => {
    const { api, turn } = await setup({ effortLevels: [] });
    api.reply(
      { kind: "message", output: [outReasoning("rs_1"), SKILL] },
      { kind: "message", output: [outText("msg_1", "done")] },
    );
    expect((await turn("hi")).state).toBe("completed");
    const { input, reasoning } = (api.requests[1] as FakeResponses["requests"][number]).body;
    expect(reasoning).toBeUndefined();
    expect(JSON.stringify(input)).not.toContain("rs_1");
    const call = input.find((i: { type?: string }) => i.type === "function_call");
    expect(call).toMatchObject({ call_id: "call_1" });
    expect(call).not.toHaveProperty("id");
  });

  test.each([
    [401, { message: "Incorrect API key", code: "invalid_api_key" }, "auth"],
    [
      429,
      { message: "You exceeded your quota", code: "insufficient_quota" },
      "provider_spend_limit",
    ],
    [400, { message: "Unknown parameter", code: "unknown_parameter" }, "bad_request"],
  ])("a %d is told apart: %o", async (status, error, reason) => {
    const { api, turn } = await setup();
    api.reply({ kind: "http_error", status, error });
    expect(await turn("hi")).toMatchObject({ state: "failed", reason });
    expect(api.requests).toHaveLength(1);
  });
});

test("replayable: an id only right after its own encrypted reasoning", () => {
  const user = { role: "user" };
  const call = { type: "function_call", id: "fc" };
  const bare = { type: "function_call" };
  const reasoned = { type: "reasoning", id: "rs", encrypted_content: "e" };
  expect(replayable([user, reasoned, call, call])).toEqual([user, reasoned, call, call]);
  expect(replayable([user, call])).toEqual([user, bare]);
  expect(replayable([reasoned, { type: "function_call_output" }, call])).toEqual([
    reasoned,
    { type: "function_call_output" },
    bare,
  ]);
});

describe("an endpoint of the owner's", () => {
  const model: ResolvedModel = {
    provider: "openai",
    id: "m",
    label: "M",
    contextWindow: 1000,
    maxOutput: 100,
    thinkingTypes: [],
    price: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };

  test("OpenAI's own is asked on Responses, another on Chat Completions", () => {
    expect(piModel(model, "https://api.openai.com/v1").api).toBe("openai-responses");
    expect(piModel(model, "https://llm.example.com/v1", true).api).toBe("openai-completions");
  });

  test("a key is not given once the endpoint is no longer the one the turn began with", async () => {
    const { h } = await setup();
    const { models, use } = createTarsModels(
      { paths: h.paths, secrets: h.secrets, env: {}, warn: () => {} },
      (api) => api,
    );
    const auth = async () => {
      const m = models.getModels("openai")[0];
      if (m === undefined) throw new Error("no model");
      return (await models.getAuth(m))?.auth.apiKey;
    };
    use(model);
    expect(await auth()).toBe("sk-openai-test");
    await saveProviders(h.paths, { openai: { baseUrl: "https://llm.example.com/v1" } });
    expect(await auth()).toBeUndefined();
    use(model, "https://llm.example.com/v1");
    expect(await auth()).toBe("sk-openai-test");
  });
});
