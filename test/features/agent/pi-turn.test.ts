// The Pi engine's turns: budgets, retries, keys, resent requests and the wiki index (contracts 2, 4, 5, 11).
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import type { Api, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { CoreDeps } from "../../../src/features/agent/core/deps.ts";
import { guardApi, TARS_ERROR } from "../../../src/features/agent/core/guard.ts";
import { readItems } from "../../../src/features/agent/store.ts";
import { text, type FakeReply } from "../../fakes/anthropic.ts";
import { writeWikiIndex } from "../wiki/wiki-fixture.ts";
import { expectPrefix } from "./prefix.ts";
import {
  all,
  configWith,
  counts,
  ended,
  MODEL_ENTRY,
  piHarness,
  type PiHarness,
  type PiHarnessOptions,
} from "./pi-fixture.ts";

const MODEL_PRICE = MODEL_ENTRY.price;

const harnesses: PiHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.stop();
});
async function harness(opts: PiHarnessOptions = {}): Promise<PiHarness> {
  const h = await piHarness(opts);
  harnesses.push(h);
  return h;
}

interface Block {
  type: string;
  text?: string;
}
type Sent = { system: { text: string }[]; messages: { role: string; content: Block[] | string }[] };
const sent = (h: PiHarness, i: number) => h.fake.messages()[i]?.body as unknown as Sent;
const blocks = (c: Block[] | string): Block[] =>
  typeof c === "string" ? [{ type: "text", text: c }] : c;
/** Each block's first line; a <tars-time> block as its tag alone. */
const heads = (bs: readonly Block[]) =>
  bs.map((b) => b.text?.split("\n")[0]?.replace(/^<tars-time>.*/, "<tars-time>"));

describe("T12 a request no turn owns", () => {
  test("T12 a request whose sessionId finds no turn is refused before the network", async () => {
    let calls = 0;
    const inner = () => {
      calls++;
      return createAssistantMessageEventStream();
    };
    const logged: string[] = [];
    const deps = { log: { log: (e: string) => void logged.push(e) } } as unknown as CoreDeps;
    const api = guardApi({ stream: inner, streamSimple: inner } as never, {
      deps,
      attribute: async () => undefined,
    });
    const model = { api: "anthropic-messages", provider: "anthropic", id: "m" } as Model<Api>;
    const stream = api.streamSimple(model, { messages: [] } as never, { sessionId: "nobody" });
    const result = await stream.result();
    expect(calls).toBe(0);
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toBe(`${TARS_ERROR}budget_unreadable`);
    expect(logged).toContain("request_unattributed");
  });
});

describe("T15 retries", () => {
  const usageRows = (h: PiHarness) =>
    all<{ step: number; attempt: number; state: string }>(
      h.db,
      "SELECT step, attempt, state FROM usage ORDER BY id",
    );
  const err = (status: number, type: string, more: Partial<FakeReply> = {}): FakeReply =>
    ({ kind: "http_error", status, type, ...more }) as FakeReply;

  test("T15 a 429 three times: waits 2000 and 8000 ms, then rate_limited", async () => {
    const h = await harness();
    h.fake.reply(
      err(429, "rate_limit_error"),
      err(429, "rate_limit_error"),
      err(429, "rate_limit_error"),
    );
    const out = ended(await h.turn("hi"));
    expect(out).toMatchObject({ state: "failed", reason: "rate_limited" });
    expect(h.fake.messages()).toHaveLength(3);
    expect(h.sleeps).toEqual([2000, 8000]);
    expect(usageRows(h).map((r) => [r.step, r.attempt])).toEqual([
      [1, 1],
      [1, 2],
      [1, 3],
    ]);
  });

  test("T15 a 529 three times: the same waits, then provider_error", async () => {
    const h = await harness();
    h.fake.reply(
      err(529, "overloaded_error"),
      err(529, "overloaded_error"),
      err(529, "overloaded_error"),
    );
    const out = ended(await h.turn("hi"));
    expect(out).toMatchObject({ state: "failed", reason: "provider_error" });
    expect(h.fake.messages()).toHaveLength(3);
    expect(h.sleeps).toEqual([2000, 8000]);
    expect(usageRows(h)).toHaveLength(3);
  });

  test("T15 a retry succeeds on the second attempt; both requests have usage rows", async () => {
    const h = await harness();
    h.fake.reply(err(429, "rate_limit_error"), text("ok"));
    const out = ended(await h.turn("hi"));
    expect(out.state).toBe("completed");
    expect(h.fake.messages()).toHaveLength(2);
    expect(usageRows(h).map((r) => [r.step, r.attempt])).toEqual([
      [1, 1],
      [1, 2],
    ]);
    expect(h.frontend.notices()).toContain("retrying");
  });

  test("T15 the spend-limit 429 is not retried: provider_spend_limit", async () => {
    const h = await harness();
    h.fake.reply(err(429, "rate_limit_error", { errorCode: "enforced_spend_limit_reached" }));
    const out = ended(await h.turn("hi"));
    expect(out).toMatchObject({ state: "failed", reason: "provider_spend_limit" });
    expect(h.fake.messages()).toHaveLength(1);
    expect(h.sleeps).toEqual([]);
    expect(usageRows(h)).toHaveLength(1);
  });

  test("T15 a 400 is not retried: bad_request with the provider's words", async () => {
    const h = await harness();
    h.fake.reply(err(400, "invalid_request_error", { message: "messages.0: unexpected role" }));
    const out = ended(await h.turn("hi"));
    expect(out).toMatchObject({ state: "failed", reason: "bad_request" });
    expect(h.fake.messages()).toHaveLength(1);
    const error = readItems(h.db, out.convId).find((i) => i.kind === "error");
    expect(error?.body).toMatchObject({
      code: "bad_request",
      detail: "messages.0: unexpected role",
    });
  });

  test("T15 retry-after is followed up to 60000 ms", async () => {
    const h = await harness();
    h.fake.reply(
      err(429, "rate_limit_error", { retryAfter: "3" }),
      err(429, "rate_limit_error", { retryAfter: "120" }),
      text("ok"),
    );
    expect(ended(await h.turn("hi")).state).toBe("completed");
    expect(h.sleeps).toEqual([3000, 60000]);
    expect(usageRows(h)).toHaveLength(3);
  });

  test("T15 every HTTP request has one usage row across steps", async () => {
    const h = await harness();
    h.fake.reply(
      {
        kind: "message",
        blocks: [{ type: "tool_use", id: "tu1", name: "skill_load", input: { name: "demo" } }],
      },
      err(529, "overloaded_error"),
      text("done"),
    );
    expect(ended(await h.turn("hi")).state).toBe("completed");
    expect(usageRows(h).map((r) => [r.step, r.attempt])).toEqual([
      [1, 1],
      [2, 1],
      [2, 2],
    ]);
    expect(usageRows(h)).toHaveLength(h.fake.messages().length);
  });
});

describe("T19 the API key", () => {
  const KEY = "sk-ant-T19-secret-value";

  test("T19 a decoy in the environment is not used; the secret is", async () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "decoy-env-key";
    try {
      const h = await harness({
        extraSecrets: { "llm:anthropic": KEY },
        extraEnv: { ANTHROPIC_API_KEY: "decoy-tars-env" },
      });
      h.fake.reply(text("ok"));
      ended(await h.turn("hi"));
      expect(h.fake.messages()[0]?.headers["x-api-key"]).toBe(KEY);
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = saved;
    }
  });

  test("T19 an error body with the key leaves it nowhere", async () => {
    const h = await harness({ extraSecrets: { "llm:anthropic": KEY } });
    const stderr: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    let out;
    try {
      h.fake.reply({
        kind: "http_error",
        status: 400,
        type: "invalid_request_error",
        message: `bad key ${KEY} in header`,
      });
      out = ended(await h.turn("hi"));
      expect(out).toMatchObject({ state: "failed", reason: "bad_request" });
      await h.engine.flush(out.convId);
    } finally {
      process.stderr.write = write;
    }
    const files = [h.paths.agentDb, `${h.paths.agentDb}-wal`, h.paths.agentLog];
    for (const f of files) {
      let bytes = "";
      try {
        bytes = readFileSync(f).toString("latin1");
      } catch {
        continue;
      }
      expect(bytes.includes(KEY)).toBe(false);
    }
    expect(JSON.stringify(h.frontend.events)).not.toContain(KEY);
    expect(stderr.join("")).not.toContain(KEY);
    expect(h.warnings.join("")).not.toContain(KEY);
    const error = readItems(h.db, out.convId).find((i) => i.kind === "error");
    expect(JSON.stringify(error?.body)).toContain("[redacted]");
  });
});

describe("T22 a resent requestId", () => {
  test("T22 sent again after the end: the same turn, one model request", async () => {
    const h = await harness();
    h.fake.reply(text("ok"));
    const a = ended(await h.turn("hi", { requestId: "req-1" }));
    const b = ended(await h.turn("hi", { requestId: "req-1" }));
    expect(b).toEqual(a);
    expect(h.fake.messages()).toHaveLength(1);
    expect(counts(h.db).turns).toBe(1);
  });

  test("T22 sent twice at once: one turn, one model request", async () => {
    const h = await harness();
    h.fake.reply(text("ok"));
    const [a, b] = await Promise.all([
      h.turn("hi", { requestId: "req-2" }),
      h.turn("hi", { requestId: "req-2" }),
    ]);
    expect(ended(a)).toEqual(ended(b));
    expect(a).toMatchObject({ state: "completed" });
    expect(h.fake.messages()).toHaveLength(1);
    expect(counts(h.db).turns).toBe(1);
  });

  test("T22 a turn this process lost is found through Pi's submission", async () => {
    let fail = true;
    const h = await harness({
      engine: {
        faults: (at) => {
          if (at === "B4" && fail) {
            fail = false;
            throw new Error("lost after B4");
          }
        },
      },
    });
    h.fake.reply(text("ok"));
    await expect(h.turn("hi", { requestId: "req-3" })).rejects.toThrow("lost after B4");
    const out = ended(await h.turn("hi", { requestId: "req-3" }));
    expect(out.state).toBe("completed");
    expect(h.fake.messages()).toHaveLength(1);
    expect(counts(h.db).turns).toBe(1);
  });

  test("T22 no submission in Pi: interrupted", async () => {
    let fail = true;
    const h = await harness({
      engine: {
        faults: (at) => {
          if (at === "B2" && fail) {
            fail = false;
            throw new Error("lost after B2");
          }
        },
      },
    });
    await expect(h.turn("hi", { requestId: "req-4" })).rejects.toThrow("lost after B2");
    const out = ended(await h.turn("hi", { requestId: "req-4" }));
    expect(out.state).toBe("interrupted");
    expect(h.fake.messages()).toHaveLength(0);
  });
});

describe("T34 the wiki index rides on the user message", () => {
  test("T34 the first message of a generation carries the index; the next does not", async () => {
    const h = await harness();
    writeWikiIndex(h.paths, ["王小明"]);
    h.fake.reply(text("ok"), text("ok"));
    const out = ended(await h.turn("hi"));
    const [entry] = all<{ record: string }>(
      h.db,
      "SELECT record FROM pi_entries WHERE json_extract(record, '$.kind') = 'tars.user' ORDER BY id",
    );
    const record = JSON.parse(entry?.record ?? "{}") as { model?: { content: Block[] }[] };
    expect(heads(record.model?.[0]?.content ?? [])).toEqual([
      "<tars-context>",
      "<wiki-index>",
      "hi",
      "<tars-status>",
      "<tars-time>",
    ]);
    const items = all<{ kind: string; sub: number }>(
      h.db,
      "SELECT kind, sub FROM items WHERE conv_id = ? ORDER BY seq",
      out.convId,
    );
    expect(items.slice(0, 2).map((i) => [i.kind, i.sub])).toEqual([
      ["wiki_index", 0],
      ["user", 1],
    ]);
    const start = h.frontend.events.find((e) => e.type === "turn_start");
    expect(start?.type === "turn_start" && start.items.map((i) => i.kind)).toEqual(["user"]);
    const first = sent(h, 0).messages[0];
    const firstBlocks = blocks(first?.content ?? []);
    expect(heads(firstBlocks)).toEqual([
      "<tars-context>",
      "<wiki-index>",
      "hi",
      "<tars-status>",
      "<tars-time>",
    ]);

    await h.turn("again", { convId: out.convId });
    const second = sent(h, 1).messages.at(-1);
    expect(heads(blocks(second?.content ?? []))).toEqual(["again", "<tars-status>", "<tars-time>"]);
    expect(readItems(h.db, out.convId).filter((i) => i.kind === "wiki_index")).toHaveLength(1);
    const kinds = all<{ kind: string }>(
      h.db,
      "SELECT json_extract(record, '$.kind') AS kind FROM pi_entries",
    ).map((r) => r.kind);
    expect(kinds.filter((k) => k === "tars.user")).toHaveLength(2);
    expect(kinds).not.toContain("tars.wiki-index");
  });

  test("T34 a sent form in a fresh generation keeps both the uiCall and the index", async () => {
    const h = await harness();
    h.fake.reply(text("ok"), text("ok"));
    const { convId } = ended(await h.turn("hi"));
    writeWikiIndex(h.paths, ["王小明"]);
    ended(await h.turn("表單內容", { convId, uiCall: "12:toolu_ui" }));
    const items = readItems(h.db, convId);
    const user = items.filter((i) => i.kind === "user").at(-1);
    expect(user?.body).toMatchObject({ text: "表單內容", uiCall: "12:toolu_ui" });
    expect(items.filter((i) => i.kind === "wiki_index")).toHaveLength(1);
    const last = sent(h, 1).messages.at(-1);
    expect(heads(blocks(last?.content ?? []))).toEqual([
      "<wiki-index>",
      "表單內容",
      "<tars-status>",
      "<tars-time>",
    ]);
  });
});

describe("T21 the cache and thinking", () => {
  const thinkingReply = (t: string): FakeReply => ({
    kind: "message",
    blocks: [
      { type: "thinking", thinking: "hmm" },
      { type: "text", text: t },
    ],
  });
  const hasThinking = (h: PiHarness, i: number) =>
    JSON.stringify(sent(h, i).messages).includes('"type":"thinking"');
  const compactNow = (h: PiHarness, convId: string) =>
    h.engine.compact(convId, { trigger: "manual" }, h.frontend, new AbortController().signal);
  const indexBlocks = (h: PiHarness, i: number) =>
    sent(h, i)
      .messages.flatMap((m) => blocks(m.content))
      .filter((b) => b.text?.startsWith("<wiki-index>")).length;

  test("T21(a) the system bytes do not change with the clock", async () => {
    const h = await harness();
    h.fake.reply(text("a"), text("b"));
    const { convId } = ended(await h.turn("hi"));
    h.clock.set(h.clock.now().getTime() + 3 * 86_400_000);
    ended(await h.turn("again", { convId }));
    expect(JSON.stringify(sent(h, 1).system)).toBe(JSON.stringify(sent(h, 0).system));
  });

  test("T21(b) one cache_control on the system, the tools; two on the messages (T43), with the ttl", async () => {
    const h = await harness({
      config: configWith({ cache_ttl: "1h" }),
      model: { price: { ...MODEL_PRICE, cacheWrite1h: 6 } },
    });
    h.fake.reply(text("a"), text("b"));
    const { convId } = ended(await h.turn("hi"));
    ended(await h.turn("again", { convId }));
    const body = h.fake.messages()[1]?.body as {
      system: { cache_control?: unknown }[];
      tools: { cache_control?: unknown }[];
      messages: { content: { cache_control?: unknown }[] }[];
    };
    const marks = (v: unknown) => (JSON.stringify(v).match(/cache_control/g) ?? []).length;
    expect(marks(body.system)).toBe(1);
    expect(body.system.at(-1)?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(marks(body.tools)).toBe(1);
    expect(body.tools.at(-1)?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(marks(body.messages)).toBe(2);
    expect(body.messages.at(-1)?.content.at(-1)?.cache_control).toEqual({
      type: "ephemeral",
      ttl: "1h",
    });
  });

  test("T21(b) the 5m ttl is the short retention", async () => {
    const h = await harness();
    h.fake.reply(text("a"));
    ended(await h.turn("hi"));
    const body = h.fake.messages()[0]?.body as { system: { cache_control?: unknown }[] };
    expect(body.system.at(-1)?.cache_control).toEqual({ type: "ephemeral" });
  });

  test("T21(c) a changed index.md inside a generation leaves the sent index alone", async () => {
    const h = await harness();
    writeWikiIndex(h.paths, ["王小明"]);
    h.fake.reply(text("a"), text("b"));
    const { convId } = ended(await h.turn("hi"));
    writeWikiIndex(h.paths, ["王小明", "陳大文"], "2026-11-20");
    ended(await h.turn("again", { convId }));
    expectPrefix(sent(h, 0), sent(h, 1));
    expect(JSON.stringify(sent(h, 1).messages)).not.toContain("陳大文");
  });

  test("T21(c) a compaction that summarizes the index away reads it again", async () => {
    const h = await harness({ config: configWith({ compact_keep_recent_tokens: 1000 }) });
    writeWikiIndex(h.paths, ["王小明"]);
    h.fake.reply(text("a"), text("b"), text("the summary"), text("c"));
    const { convId } = ended(await h.turn("hi"));
    ended(await h.turn(`long ${"y".repeat(8000)}`, { convId }));
    writeWikiIndex(h.paths, ["王小明", "陳大文"], "2026-11-20");
    expect(await compactNow(h, convId)).toMatchObject({ kind: "compacted" });
    ended(await h.turn("after", { convId }));
    const last = h.fake.messages().length - 1;
    expect(indexBlocks(h, last)).toBe(1);
    expect(JSON.stringify(sent(h, last).messages)).toContain("陳大文");
    expect(readItems(h.db, convId).filter((i) => i.kind === "wiki_index")).toHaveLength(2);
  });

  test("T21(c) a compaction that keeps the index message does not read it again", async () => {
    const h = await harness({ config: configWith({ compact_keep_recent_tokens: 1000 }) });
    h.fake.reply(text("a"), text("b"), text("the summary"), text("c"));
    const { convId } = ended(await h.turn(`long ${"x".repeat(8000)}`));
    writeWikiIndex(h.paths, ["王小明"]);
    ended(await h.turn(`long ${"y".repeat(8000)}`, { convId }));
    writeWikiIndex(h.paths, ["王小明", "陳大文"], "2026-11-20");
    expect(await compactNow(h, convId)).toMatchObject({ kind: "compacted" });
    ended(await h.turn("after", { convId }));
    const last = h.fake.messages().length - 1;
    expect(indexBlocks(h, last)).toBe(1);
    expect(JSON.stringify(sent(h, last).messages)).not.toContain("陳大文");
    expect(readItems(h.db, convId).filter((i) => i.kind === "wiki_index")).toHaveLength(1);
  });

  test("T21(d) a changed SOUL.md drops the old thinking; the API takes the request", async () => {
    const h = await harness();
    h.fake.reply(thinkingReply("a"), text("b"));
    const { convId } = ended(await h.turn("hi"));
    writeFileSync(h.paths.soul, "# Soul\nnew line\n");
    const out = ended(await h.turn("again", { convId }));
    expect(out.state).toBe("completed");
    expect(hasThinking(h, 1)).toBe(false);
  });

  test("T21(d) under the same key the thinking goes back with its signature", async () => {
    const h = await harness();
    h.fake.reply(thinkingReply("a"), text("b"));
    const { convId } = ended(await h.turn("hi"));
    ended(await h.turn("again", { convId }));
    expect(hasThinking(h, 1)).toBe(true);
  });

  test("T21(e) another Anthropic model in the same conversation drops the old thinking", async () => {
    const h = await harness({ extraModels: [{ ...MODEL_ENTRY, id: "model-b", default: false }] });
    h.fake.reply(thinkingReply("a"), text("b"));
    const { convId } = ended(await h.turn("hi"));
    const out = ended(await h.turn("again", { convId, model: "model-b" }));
    expect(out.state).toBe("completed");
    expect(sent(h, 1)).toMatchObject({ model: "model-b" });
    expect(hasThinking(h, 1)).toBe(false);
  });
});
