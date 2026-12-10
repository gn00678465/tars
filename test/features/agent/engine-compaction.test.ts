// Compaction from the chat's side (contract 12): Pi compacts before a request past the line, and
// /compact runs the same compaction in its own turn; pi-compaction.test.ts covers attribution.
import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { failedEnd, type TurnOutcome } from "../../../src/features/agent/core/engine.ts";
import * as store from "../../../src/features/agent/store.ts";
import { readItems } from "../../../src/features/agent/store.ts";
import type { CompactionItem } from "../../../src/features/agent/types.ts";
import { text, toolUse, type FakeReply, type RecordedRequest } from "../../fakes/anthropic.ts";
import { compatText } from "../../fakes/openai-compat.ts";
import { writeWikiIndex } from "../wiki/wiki-fixture.ts";
import { compatHarness, enableCompat, GEMINI_ENTRY } from "./compat-fixture.ts";
import {
  configWith,
  engineHarness,
  historyProblems,
  MODEL_ID,
  type EngineHarness,
  type HarnessOptions,
} from "./engine-fixture.ts";

// A 30,750-token window, its compact line at 25,215. Pi judges a context by the provider's
// measure of its last request plus an estimate of what came after, so a test puts a context past
// the line by the usage an answer reports, not by its text.
const BASE = {
  max_input_tokens: 30750,
  context_warn_ratio: 0.8,
  context_compact_ratio: 0.82,
  compact_keep_recent_tokens: 1000,
  compact_max_output_tokens: 1024,
};
const LINE = Math.floor(30750 * 0.82);
/** The owner's: a 200k window, compacting at 75%. */
const OWNER = {
  max_input_tokens: 200000,
  context_warn_ratio: 0.6,
  context_compact_ratio: 0.75,
  tool_result_bytes: 1048576,
  turn_cap_usd: 5,
};
const OVERFLOW: FakeReply = {
  kind: "http_error",
  status: 400,
  type: "invalid_request_error",
  message: "prompt is too long: 213462 tokens > 200000 maximum",
};
/** Alphanumeric JSON rows, about 100 bytes each. */
const rows = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `row-${i}`,
    symbol: "ABCD",
    close: 123.45 + i,
    volume: 1000000 + i,
  }));
const U = "u".repeat(1200);
const A = "a".repeat(1200);

/** Pi's summary request and the user message that carries the summary afterwards. */
const SUMMARY_SYSTEM = "You are a context summarization assistant.";
const SUMMARY_PREFIX =
  "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";

const summaryReply = (marker = ""): FakeReply => text(`## Goal\n- goal ${marker}`);
const answer = (): FakeReply => ({
  kind: "message",
  blocks: [{ type: "text", text: A }],
  usage: { input: 100 },
});
/** An answer whose request the provider measured at `input` tokens. */
const measured = (input: number): FakeReply => ({
  kind: "message",
  blocks: [{ type: "text", text: "ok" }],
  usage: { input },
});

type Body = { system?: unknown; tools?: unknown; messages: unknown };

const isSummary = (r: RecordedRequest) =>
  ((r.body.system as { text: string }[] | undefined)?.[0]?.text ?? "").startsWith(SUMMARY_SYSTEM);
const firstText = (r: RecordedRequest) =>
  ((r.body.messages as { content: { text: string }[] }[])[0]?.content[0]?.text ?? "") as string;

/**
 * historyProblems less two user messages in a row: Pi keeps a failed turn's message without a
 * reply, and Anthropic joins consecutive user turns into one.
 */
const pairingProblems = (messages: unknown) => {
  const list = messages as { role: string }[];
  return historyProblems(messages).filter((p) => {
    const at = /^messages (\d+) and \d+ share a role$/.exec(p);
    return at === null || list[Number(at[1])]?.role !== "user";
  });
};

let harness: EngineHarness | undefined;
afterEach(async () => {
  await harness?.stop();
  harness = undefined;
});

async function setup(
  values: Record<string, string | number | boolean> = {},
  model = {},
  opts: Omit<HarnessOptions, "config" | "model"> = {},
) {
  harness = await engineHarness({ ...opts, config: configWith({ ...BASE, ...values }), model });
  return harness;
}

function run(h: EngineHarness, message: string, convId?: string, signal?: AbortSignal) {
  return h.engine.runTurn(
    {
      ...(convId === undefined ? {} : { convId }),
      provider: "anthropic",
      model: MODEL_ID,
      effort: "medium",
      text: message,
    },
    h.frontend,
    signal ?? new AbortController().signal,
  );
}

const ended = (out: TurnOutcome) => {
  if (out.kind !== "ended") throw new Error(`turn rejected: ${out.reason} ${out.message}`);
  return out;
};

/** `turns` completed turns of about 1,500 estimated tokens each. */
async function seed(h: EngineHarness, turns: number): Promise<string> {
  let convId: string | undefined;
  for (let i = 0; i < turns; i++) {
    h.fake.reply(answer());
    const out = ended(await run(h, U + i, convId));
    expect(out.state).toBe("completed");
    convId = out.convId;
  }
  return convId as string;
}

const compact = (h: EngineHarness, convId: string, focus?: string, signal?: AbortSignal) =>
  h.engine.compact(
    convId,
    { trigger: "manual", ...(focus === undefined ? {} : { focus }) },
    h.frontend,
    signal ?? new AbortController().signal,
  );

const compactions = (h: EngineHarness, convId: string) =>
  readItems(h.db, convId).filter((i): i is CompactionItem => i.kind === "compaction");

const turnsOf = (h: EngineHarness, convId: string) =>
  h.db
    .query("SELECT id, kind, state, reason, cost_usd FROM turns WHERE conv_id = ? ORDER BY rowid")
    .all(convId) as {
    id: string;
    kind: string;
    state: string;
    reason: string | null;
    cost_usd: number;
  }[];

const usageSteps = (h: EngineHarness, turnId: string) =>
  (
    h.db.query("SELECT step FROM usage WHERE turn_id = ? ORDER BY id").all(turnId) as {
      step: number;
    }[]
  ).map((r) => r.step);
const usageIdAt = (h: EngineHarness, turnId: string, step: number) =>
  (
    h.db.query("SELECT id FROM usage WHERE turn_id = ? AND step = ?").get(turnId, step) as {
      id: number;
    }
  ).id;

/** Aborts once the server has seen `count` message requests. */
function abortAt(h: EngineHarness, count: number, ctl: AbortController): void {
  const timer = setInterval(() => {
    if (h.fake.messages().length >= count) {
      clearInterval(timer);
      ctl.abort();
    }
  }, 2);
}

describe("automatic compaction: Pi's, before each request", () => {
  test("a measured context past the line compacts before the next request, inside the turn", async () => {
    const h = await setup();
    const convId = await seed(h, 1);
    // Little text, but the provider measured the request at the line.
    h.fake.reply(measured(LINE));
    ended(await run(h, "short", convId));
    h.fake.reply(summaryReply(), text("reply"));
    const out = ended(await run(h, "next", convId));
    expect(out.state).toBe("completed");

    const sent = h.fake.messages();
    expect(sent).toHaveLength(4);
    const summary = sent[2] as RecordedRequest;
    expect(isSummary(summary)).toBe(true);
    expect(summary.body.max_tokens).toBe(1024);
    expect(summary.body.tools).toBeUndefined();
    expect(turnsOf(h, convId).map((t) => t.kind)).toEqual(["chat", "chat", "chat"]);

    const [c] = compactions(h, convId);
    expect(c?.turnId).toBe(out.turnId);
    expect(c?.body).toMatchObject({ trigger: "auto", tokensBefore: LINE });
    expect(c?.body.replacedCount).toBeGreaterThan(0);
    expect(usageSteps(h, out.turnId)).toEqual([-1, 1]);
    expect(c?.body.usageId).toBe(usageIdAt(h, out.turnId, -1));
    // The summary opens the turn's own request; the first turn is in it no more.
    const messages = (sent[3] as RecordedRequest).body.messages;
    expect(pairingProblems(messages)).toEqual([]);
    expect(firstText(sent[3] as RecordedRequest)).toStartWith(SUMMARY_PREFIX);
    expect(JSON.stringify(messages)).not.toContain(`${U}0`);
    expect(h.frontend.events).toContainEqual({
      type: "notice",
      code: "compact_start",
      data: { trigger: "auto" },
    });
    // The context gauge reads the turn's own request, not the summary's.
    expect(store.getConversation(h.db, convId).lastTotalInputTokens).toBe(100);
  });

  test("the owner's case: 95.6k measured of a 200k window, its bytes mostly JSON, goes out unrefused", async () => {
    const h = await setup(OWNER);
    // About 240 KB of tool result and 60 KB of answer: by bytes, far past the old stop line.
    writeFileSync(join(h.paths.skills, "big.json"), JSON.stringify(rows(2400)));
    h.fake.reply(toolUse("r1", "file_read", { path: "big.json" }), {
      kind: "message",
      blocks: [{ type: "text", text: JSON.stringify(rows(600)) }],
      usage: { input: 95_600 },
    });
    const first = ended(await run(h, "list them"));
    expect(first.state).toBe("completed");
    h.fake.reply(text("reply"));
    const out = await run(h, "next", first.convId);
    expect(out).toMatchObject({ kind: "ended", state: "completed" });
    expect(h.fake.messages().some(isSummary)).toBe(false);
    expect(h.fake.messages()).toHaveLength(3);
  });

  test("a tool result past the line: Pi compacts before the turn's next request", async () => {
    const h = await setup();
    const convId = await seed(h, 2);
    h.fake.reply(
      { ...toolUse("t1", "skill_load", { name: "demo" }), usage: { input: LINE } } as FakeReply,
      summaryReply(),
      text("done"),
    );
    const out = ended(await run(h, "load it", convId));
    expect(out.state).toBe("completed");
    const sent = h.fake.messages();
    expect(sent.map(isSummary)).toEqual([false, false, false, true, false]);
    expect(turnsOf(h, convId).map((t) => t.kind)).toEqual(["chat", "chat", "chat"]);
    expect(usageSteps(h, out.turnId)).toEqual([1, -1, 2]);
    const items = readItems(h.db, convId).filter((i) => i.turnId === out.turnId);
    expect(items.map((i) => i.kind)).toEqual([
      "user",
      "assistant",
      "tool_call",
      "usage",
      "tool_result",
      "compaction",
      "usage",
      "assistant",
      "usage",
    ]);
    expect(items.find((i) => i.kind === "compaction")?.step).toBe(1);
    const last = sent[4] as RecordedRequest;
    expect(firstText(last)).toStartWith(SUMMARY_PREFIX);
    expect(pairingProblems(last.body.messages)).toEqual([]);
    // The call and its result are the recent part Pi keeps verbatim.
    expect(JSON.stringify(last.body.messages)).toContain('"tool_use_id":"t1"');
  });

  test("around Pi's compaction the system and tools stay byte for byte; the messages restart at the summary", async () => {
    const h = await setup();
    const convId = await seed(h, 2);
    h.fake.reply(
      { ...toolUse("t1", "skill_load", { name: "demo" }), usage: { input: LINE } } as FakeReply,
      summaryReply(),
      text("done"),
      text("after"),
    );
    ended(await run(h, "load it", convId));
    ended(await run(h, "after", convId));
    const [, , before, summary, after, next] = h.fake.messages().map((r) => r.body);
    const prefix = (b: unknown) => JSON.stringify([(b as Body).system, (b as Body).tools]);
    expect(prefix(after)).toBe(prefix(before));
    expect(prefix(next)).toBe(prefix(before));
    // The summary request is Pi's own: its own system, no tools, nothing marked for the cache.
    expect(prefix(summary)).not.toBe(prefix(before));
    expect((summary as Body).tools).toBeUndefined();
    expect(JSON.stringify(summary)).not.toContain("cache_control");
    // From the summary on, the next turn's request extends this one's: the cache can read it.
    const plain = (b: unknown) =>
      JSON.parse(
        JSON.stringify((b as Body).messages, (k, v) => (k === "cache_control" ? undefined : v)),
      );
    const kept = plain(after) as unknown[];
    expect((plain(next) as unknown[]).slice(0, kept.length - 1)).toEqual(kept.slice(0, -1));
  });

  test("the provider says the context overflowed: Pi compacts and sends once more", async () => {
    const h = await setup();
    const convId = await seed(h, 2);
    h.fake.reply(OVERFLOW, summaryReply(), text("reply"));
    const out = ended(await run(h, "next", convId));
    expect(out.state).toBe("completed");
    const sent = h.fake.messages();
    expect(sent.map(isSummary)).toEqual([false, false, false, true, false]);
    const [c] = compactions(h, convId);
    expect(c?.turnId).toBe(out.turnId);
    expect(c?.body.trigger).toBe("auto");
    expect(firstText(sent[4] as RecordedRequest)).toStartWith(SUMMARY_PREFIX);
    expect(pairingProblems((sent[4] as RecordedRequest).body.messages)).toEqual([]);
  });

  test("a threshold compaction, then an overflow: one more run compacts again and answers", async () => {
    const h = await setup();
    const convId = await seed(h, 3);
    h.fake.reply(measured(LINE));
    ended(await run(h, "trigger", convId));
    const before = h.fake.messages().length;
    h.fake.reply(summaryReply(), OVERFLOW, OVERFLOW, summaryReply("second"), text("success"));
    const out = ended(await run(h, "next", convId));
    expect(out.state).toBe("completed");
    expect(h.fake.messages().slice(before).map(isSummary)).toEqual([
      true,
      false,
      false,
      true,
      false,
    ]);
    // One user message, two summaries on the turn's books, each request on its own step.
    expect(
      readItems(h.db, convId).filter((i) => i.turnId === out.turnId && i.kind === "user"),
    ).toHaveLength(1);
    expect(compactions(h, convId).filter((c) => c.turnId === out.turnId)).toHaveLength(2);
    expect(usageSteps(h, out.turnId)).toEqual([-1, 1, 2, -2, 3]);
    const last = h.fake.messages().at(-1) as RecordedRequest;
    expect(firstText(last)).toStartWith(SUMMARY_PREFIX);
    expect(pairingProblems(last.body.messages)).toEqual([]);
  });

  // Requests in order: summary, model (overflow), model (overflow), summary, model. A limit that
  // stops any of the last three is what ended the turn, not the overflow before it.
  test.each([
    [2, "request_limit"],
    [3, "request_limit"],
    [4, "request_limit"],
    [5, "completed"],
  ])(
    "max_requests_per_turn = %d after a threshold compaction and an overflow: %s",
    async (max, end) => {
      const h = await setup({ max_requests_per_turn: max });
      const convId = await seed(h, 3);
      h.fake.reply(measured(LINE));
      ended(await run(h, "trigger", convId));
      h.fake.reply(summaryReply(), OVERFLOW, OVERFLOW, summaryReply("second"), text("success"));
      const out = ended(await run(h, "next", convId));
      if (end === "completed") expect(out.state).toBe("completed");
      else expect(out).toMatchObject({ state: "failed", reason: end });
    },
  );

  test("the budget at its stop line refuses the summary after an overflow: budget_stopped, not context_overflow", async () => {
    const h = await setup();
    const convId = await seed(h, 3);
    h.fake.reply(measured(LINE));
    ended(await run(h, "trigger", convId));
    const before = h.fake.messages().length;
    // Requests: summary, model (overflow), model (overflow); wiki sync's spend reaches the stop
    // line as the second overflow is answered, before Pi's summary for it.
    const replies = [summaryReply(), OVERFLOW, OVERFLOW];
    h.fake.handler = () => {
      const reply = replies.shift() as FakeReply;
      if (replies.length === 0) h.otherSpend = { period: 95, today: 0, rawToday: 0, rawMonth: 0 };
      return reply;
    };
    const out = ended(await run(h, "next", convId));
    expect(out).toMatchObject({ state: "failed", reason: "budget_stopped" });
    expect(h.fake.messages().slice(before).map(isSummary)).toEqual([true, false, false]);
    const turnEnd = h.frontend.events.findLast((e) => e.type === "turn_end");
    expect(turnEnd).toMatchObject({
      reason: "budget_stopped",
      data: { provider: "anthropic", stopUsd: 95, quotaUsd: 100 },
    });
    expect(JSON.stringify(turnEnd)).not.toContain("prompt is too long");
  });

  test("an overflow that two compactions cannot fix ends the turn as context_overflow, the provider's words kept", async () => {
    const h = await setup();
    const convId = await seed(h, 3);
    h.fake.reply(OVERFLOW, summaryReply(), OVERFLOW, OVERFLOW, summaryReply("second"), OVERFLOW);
    const out = ended(await run(h, "next", convId));
    expect(out).toMatchObject({ state: "failed", reason: "context_overflow" });
    expect(h.fake.messages().filter(isSummary)).toHaveLength(2);
    const turnEnd = h.frontend.events.findLast((e) => e.type === "turn_end");
    expect(JSON.stringify(turnEnd)).toContain("prompt is too long");
  });

  test("one message past the window: no cut to compact at, context_overflow; the next message compacts and goes on", async () => {
    const h = await setup();
    h.fake.reply(OVERFLOW);
    const failed = ended(await run(h, "x".repeat(50_000)));
    expect(failed).toMatchObject({ state: "failed", reason: "context_overflow" });
    expect(h.fake.messages().map(isSummary)).toEqual([false]);
    const turnEnd = h.frontend.events.findLast((e) => e.type === "turn_end");
    expect(JSON.stringify(turnEnd)).toContain("prompt is too long");

    h.fake.reply(OVERFLOW, summaryReply(), text("reply"));
    const out = ended(await run(h, "next", failed.convId));
    expect(out.state).toBe("completed");
    expect(h.fake.messages().map(isSummary)).toEqual([false, false, true, false]);
    expect(firstText(h.fake.messages().at(-1) as RecordedRequest)).toStartWith(SUMMARY_PREFIX);
  });

  test("auto_compact = false never compacts, and the request still goes", async () => {
    const h = await setup({ auto_compact: false });
    const convId = await seed(h, 1);
    h.fake.reply(measured(LINE));
    ended(await run(h, "short", convId));
    h.fake.reply(text("reply"));
    expect(ended(await run(h, "next", convId)).state).toBe("completed");
    expect(h.fake.messages().some(isSummary)).toBe(false);
  });

  test("a failed summary fails its turn with the reason; the next message compacts and goes on", async () => {
    const h = await setup();
    const convId = await seed(h, 1);
    h.fake.reply(measured(LINE));
    ended(await run(h, "short", convId));
    h.fake.reply({ kind: "http_error", status: 400, type: "invalid_request_error" });
    const failed = ended(await run(h, "next", convId));
    expect(failed).toMatchObject({ state: "failed", reason: "bad_request" });
    expect(compactions(h, convId)).toEqual([]);
    expect(h.frontend.events).toContainEqual({
      type: "notice",
      code: "compact_failed",
      data: { reason: "bad_request" },
    });

    h.fake.reply(summaryReply(), text("reply"));
    expect(ended(await run(h, "again", convId)).state).toBe("completed");
    expect(compactions(h, convId)).toHaveLength(1);
    const last = h.fake.messages().at(-1) as RecordedRequest;
    expect(firstText(last)).toStartWith(SUMMARY_PREFIX);
    expect(pairingProblems(last.body.messages)).toEqual([]);
  });

  test("aborting Pi's compaction aborts its turn", async () => {
    const h = await setup();
    const convId = await seed(h, 1);
    h.fake.reply(measured(LINE));
    ended(await run(h, "short", convId));
    h.fake.reply({ kind: "hang" });
    const ctl = new AbortController();
    abortAt(h, 3, ctl);
    const out = ended(await run(h, "dropped", convId, ctl.signal));
    expect(out.state).toBe("aborted");
    expect(isSummary(h.fake.messages()[2] as RecordedRequest)).toBe(true);
    expect(compactions(h, convId)).toEqual([]);
  });
});

describe("the summary request", () => {
  test("goes through the guard: capped at compact_max_output_tokens, no tools", async () => {
    const h = await setup();
    const convId = await seed(h, 2);
    h.fake.reply(summaryReply());
    expect((await compact(h, convId)).kind).toBe("compacted");
    const body = (h.fake.messages()[2] as RecordedRequest).body;
    expect(isSummary(h.fake.messages()[2] as RecordedRequest)).toBe(true);
    expect(body.max_tokens).toBe(1024);
    expect(body.tools).toBeUndefined();
  });

  test("a manual focus ends the prompt", async () => {
    const h = await setup();
    const convId = await seed(h, 2);
    h.fake.reply(summaryReply());
    await compact(h, convId, "keep the weather numbers");
    expect(firstText(h.fake.messages()[2] as RecordedRequest)).toEndWith(
      "\n\nAdditional focus: keep the weather numbers",
    );
  });
});

describe("after a compaction", () => {
  test("earlier items stay byte for byte the same", async () => {
    const h = await setup();
    const convId = await seed(h, 2);
    const rows = () =>
      h.db.query("SELECT * FROM items WHERE conv_id = ? ORDER BY seq").all(convId) as {
        seq: number;
        kind: string;
      }[];
    const before = rows();
    h.fake.reply(summaryReply());
    await compact(h, convId);
    const after = rows();
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.slice(before.length).map((r) => r.kind)).toEqual(["compaction", "usage"]);
  });

  test("a second compaction folds the first summary in; a third right after is skipped", async () => {
    const h = await setup();
    const convId = await seed(h, 2);
    h.fake.reply(summaryReply("FIRST"));
    expect((await compact(h, convId)).kind).toBe("compacted");
    h.fake.reply(answer());
    ended(await run(h, `${U}2`, convId));
    h.fake.reply(summaryReply("SECOND"));
    expect((await compact(h, convId)).kind).toBe("compacted");

    const prompt = firstText(h.fake.messages()[4] as RecordedRequest);
    expect(prompt).toContain(`<summary>\n## Goal\n- goal FIRST\n</summary>`);
    expect(prompt).not.toContain(`${U}0`);
    expect(prompt).toContain(`${U}2`);

    expect(await compact(h, convId)).toEqual({ kind: "skipped" });
    expect(h.fake.messages()).toHaveLength(5);
    expect(compactions(h, convId)).toHaveLength(2);
    // Only the latest summary reaches the model.
    h.fake.reply(text("reply"));
    ended(await run(h, "next", convId));
    const last = JSON.stringify((h.fake.messages()[5] as RecordedRequest).body.messages);
    expect(last).toContain("goal SECOND");
    expect(last).not.toContain("goal FIRST");
  });

  test("every way a turn ends keeps the next request valid", async () => {
    // Room for all seven endings under the compact line, so none starts a compaction of its own.
    const h = await setup({ max_input_tokens: 33750 });
    const convId = await seed(h, 2);
    h.fake.reply(summaryReply());
    await compact(h, convId);

    const endings: { reply: FakeReply[]; state: string; abort?: boolean }[] = [
      {
        reply: [toolUse("t1", "skill_load", { name: "demo" }, "reading"), text("ok")],
        state: "completed",
      },
      {
        reply: [{ kind: "http_error", status: 400, type: "invalid_request_error" }],
        state: "failed",
      },
      {
        reply: [{ kind: "disconnect", blocks: [{ type: "text", text: "partial" }] }],
        state: "failed",
      },
      { reply: [{ kind: "hang" }], state: "aborted", abort: true },
      {
        reply: [
          {
            kind: "message",
            blocks: [
              { type: "text", text: "cut" },
              { type: "tool_use", id: "t2", name: "tars", input: { argv: ["cost"] } },
            ],
            stop: "max_tokens",
          },
        ],
        state: "completed",
      },
      {
        reply: [toolUse("t3", "tars", { argv: ["memory", "remember", "x"] }), text("ok")],
        state: "completed",
      },
      { reply: [text("last")], state: "completed" },
    ];
    for (const [i, ending] of endings.entries()) {
      h.fake.reply(...ending.reply);
      const ctl = new AbortController();
      if (ending.abort === true) abortAt(h, h.fake.messages().length + 1, ctl);
      const out = ended(await run(h, `message ${i}`, convId, ctl.signal));
      expect(out.state as string).toBe(ending.state);
    }

    const chats = h.fake.messages().slice(3);
    expect(chats.length).toBeGreaterThanOrEqual(endings.length);
    for (const r of chats) {
      expect(pairingProblems(r.body.messages)).toEqual([]);
      expect(firstText(r)).toStartWith(SUMMARY_PREFIX);
    }
  });

  test("turns kept by a compaction are replayed without their thinking", async () => {
    const h = await setup();
    let convId: string | undefined;
    for (let i = 0; i < 3; i++) {
      h.fake.reply({
        kind: "message",
        blocks: [
          { type: "thinking", thinking: "", signature: `sig-${i}` },
          { type: "text", text: A },
        ],
      });
      convId = ended(await run(h, U + i, convId)).convId;
    }
    h.fake.reply(summaryReply());
    expect((await compact(h, convId as string)).kind).toBe("compacted");
    h.fake.reply(answer());
    ended(await run(h, "after", convId));
    const body = JSON.stringify(h.fake.messages().at(-1)?.body.messages);
    expect(body).toContain(A);
    expect(body).not.toContain("sig-");
  });
});

describe("the wiki index across a compaction", () => {
  const indexes = (h: EngineHarness, convId: string) =>
    readItems(h.db, convId).filter((i) => i.kind === "wiki_index");
  const indexCount = (r: RecordedRequest) =>
    JSON.stringify(r.body.messages).split("<wiki-index>").length - 1;

  test("the first turn after a manual compaction brings a new index", async () => {
    const h = await setup();
    writeWikiIndex(h.paths, ["王小明"]);
    const convId = await seed(h, 2);
    h.fake.reply(summaryReply());
    expect((await compact(h, convId)).kind).toBe("compacted");
    h.fake.reply(text("ok"));
    ended(await run(h, "next", convId));
    const [old, fresh] = indexes(h, convId);
    expect(fresh?.seq).toBeGreaterThan(compactions(h, convId)[0]?.seq as number);
    expect(old?.seq).toBeLessThan(compactions(h, convId)[0]?.seq as number);
    expect(indexCount(h.fake.messages().at(-1) as RecordedRequest)).toBe(1);
  });

  test("after Pi's automatic compaction the next turn brings a new index", async () => {
    const h = await setup();
    writeWikiIndex(h.paths, ["王小明"]);
    const convId = await seed(h, 1);
    h.fake.reply(measured(LINE));
    ended(await run(h, "short", convId));
    h.fake.reply(summaryReply(), text("reply"));
    ended(await run(h, "next", convId));
    h.fake.reply(text("ok"));
    const out = ended(await run(h, "after", convId));
    const all = indexes(h, convId);
    expect(all).toHaveLength(2);
    expect(all[1]?.turnId).toBe(out.turnId);
    expect(indexCount(h.fake.messages().at(-1) as RecordedRequest)).toBe(1);
  });
});

test("a summary whose end reports no usage: compacted, its row estimated, usage_missing shown", async () => {
  const h = await compatHarness({ config: enableCompat(configWith(BASE)) });
  harness = h;
  const ref = { provider: "gemini" as const, model: GEMINI_ENTRY.id };
  let convId: string | undefined;
  for (let i = 0; i < 2; i++) {
    h.gemini.reply(compatText(A));
    const out = ended(
      await h.engine.runTurn(
        { ...ref, effort: "medium", text: U + i, ...(convId === undefined ? {} : { convId }) },
        h.frontend,
        new AbortController().signal,
      ),
    );
    convId = out.convId;
  }
  h.gemini.reply(compatText("## Goal\n- goal", null));
  const r = await compact(h, convId as string);
  expect(r.kind).toBe("compacted");
  const row = h.db.query("SELECT state, cost_source FROM usage ORDER BY id DESC LIMIT 1").get() as {
    state: string;
    cost_source: string;
  };
  expect(row).toEqual({ state: "estimated", cost_source: "estimate" });
  expect(h.frontend.notices()).toContain("usage_missing");
});

describe("a failed turn's reason", () => {
  // As the guard ends an overflowed request: the provider's 400, its words after the reason.
  const words = "prompt is too long: 213462 tokens > 200000 maximum";
  const overflow = `tars:bad_request\n${words}`;
  const refusal = { reason: "budget_stopped", detail: undefined, requests: 3 } as const;

  test("the guard refused the last request: its reason, over Pi's overflow", () => {
    expect(failedEnd(overflow, refusal, 3)).toEqual({
      reason: "budget_stopped",
      detail: undefined,
    });
    expect(
      failedEnd(overflow, { reason: "request_limit", detail: undefined, requests: 4 }, 4),
    ).toEqual({
      reason: "request_limit",
      detail: undefined,
    });
  });

  test("a request sent after the refusal: the provider's reason, not the refusal", () => {
    expect(failedEnd(overflow, refusal, 4)).toEqual({
      reason: "context_overflow",
      detail: words,
    });
    expect(failedEnd("tars:stream_interrupted", refusal, 4)).toEqual({
      reason: "stream_interrupted",
      detail: undefined,
    });
  });

  test("the guard's record of a provider error does not outrank Pi's overflow", () => {
    expect(failedEnd(overflow, { reason: "bad_request", detail: "x" }, 3)).toMatchObject({
      reason: "context_overflow",
    });
  });
});
