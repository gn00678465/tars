// Compaction turns from the chat's side (contract 12): when tars compacts, what the turn and the
// next request see. Pi writes the summary; pi-compaction.test.ts covers its attribution.
import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import type { TurnOutcome } from "../../../src/features/agent/core/engine.ts";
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

// A 22,750-token window: the system prompt and tools are about 6,700 estimated tokens, the
// context's first entry carries them again, and a seeded turn is about 1,500, so a few turns stay
// under the compact line (18,655) and the stop line (19,338). overLine() lowers the line under
// what two seeded turns hold.
const BASE = {
  max_input_tokens: 22750,
  context_warn_ratio: 0.8,
  context_compact_ratio: 0.82,
  context_stop_ratio: 0.85,
  compact_keep_recent_tokens: 1000,
  compact_max_output_tokens: 1024,
};
const LOW_LINE = { context_warn_ratio: 0.1, context_compact_ratio: 0.2 };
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

/** Rewrites config.toml; the next turn reads it. */
const reconfigure = (h: EngineHarness, values: Record<string, string | number | boolean>) =>
  writeFileSync(h.paths.configFile, configWith({ ...BASE, ...values }));
const overLine = (h: EngineHarness, values: Record<string, string | number | boolean> = {}) =>
  reconfigure(h, { ...LOW_LINE, ...values });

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

const rowCounts = (h: EngineHarness) =>
  ["turns", "items", "usage", "conversations"].map(
    (t) => (h.db.query(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n,
  );

const firstUsage = (h: EngineHarness, turnId: string) =>
  h.db.query("SELECT * FROM usage WHERE turn_id = ? ORDER BY id LIMIT 1").get(turnId) as {
    state: string;
  };

/** Aborts once the server has seen `count` message requests. */
function abortAt(h: EngineHarness, count: number, ctl: AbortController): void {
  const timer = setInterval(() => {
    if (h.fake.messages().length >= count) {
      clearInterval(timer);
      ctl.abort();
    }
  }, 2);
}

describe("automatic compaction", () => {
  test("crossing the compact line compacts before the next reply", async () => {
    const h = await setup();
    const convId = await seed(h, 2);
    overLine(h);
    h.fake.reply(summaryReply(), text("reply"));
    const out = ended(await run(h, "next", convId));
    expect(out.state).toBe("completed");

    const sent = h.fake.messages();
    expect(sent).toHaveLength(4);
    expect(isSummary(sent[2] as RecordedRequest)).toBe(true);
    const turns = turnsOf(h, convId);
    expect(turns.map((t) => t.kind)).toEqual(["chat", "chat", "compaction", "chat"]);
    expect(turns[2]?.state).toBe("completed");

    const [c] = compactions(h, convId);
    expect(c?.body.trigger).toBe("auto");
    expect(c?.body.replacedCount).toBeGreaterThan(0);
    expect(c?.body.tokensBefore).toBeGreaterThan(0);
    // Pi may cut inside a turn; the first turn's message is replaced either way.
    const first = readItems(h.db, convId).find((i) => i.kind === "user");
    expect(c?.body.firstKeptSeq).toBeGreaterThan(first?.seq as number);

    // The summary opens the next request; the first turn is in it no more.
    const messages = (sent[3] as RecordedRequest).body.messages;
    expect(pairingProblems(messages)).toEqual([]);
    expect(firstText(sent[3] as RecordedRequest)).toStartWith(SUMMARY_PREFIX);
    expect(JSON.stringify(messages)).not.toContain(`${U}0`);
    expect(h.frontend.notices()).toContain("compact_start");
  });

  test("auto_compact = false never compacts", async () => {
    const h = await setup();
    const convId = await seed(h, 2);
    overLine(h, { auto_compact: false });
    h.fake.reply(text("reply"));
    expect(ended(await run(h, "next", convId)).state).toBe("completed");
    expect(h.fake.messages().some(isSummary)).toBe(false);
    expect(turnsOf(h, convId).map((t) => t.kind)).toEqual(["chat", "chat", "chat"]);
  });

  test("a failed compaction leaves no summary and the turn goes on", async () => {
    const h = await setup();
    const convId = await seed(h, 2);
    overLine(h);
    h.fake.reply({ kind: "http_error", status: 400, type: "invalid_request_error" }, text("reply"));
    expect(ended(await run(h, "next", convId)).state).toBe("completed");

    expect(compactions(h, convId)).toEqual([]);
    expect(turnsOf(h, convId)[2]).toMatchObject({
      kind: "compaction",
      state: "failed",
      reason: "bad_request",
    });
    expect(h.frontend.events).toContainEqual({
      type: "notice",
      code: "compact_failed",
      data: { reason: "bad_request" },
    });
    expect(h.sleeps).toEqual([]);
    const sent = h.fake.messages();
    expect(sent).toHaveLength(4);
    const messages = (sent[3] as RecordedRequest).body.messages;
    expect(pairingProblems(messages)).toEqual([]);
    expect(JSON.stringify(messages)).not.toContain("<summary>");
  });

  test("over the daily cap the compaction is refused and writes nothing", async () => {
    const h = await setup();
    const convId = await seed(h, 2);
    // The two seeded turns already spent about 0.0009 USD today.
    overLine(h, { daily_cap_usd: 0.001 });
    const before = rowCounts(h);
    const out = await run(h, "next", convId);
    expect(h.frontend.events).toContainEqual({
      type: "notice",
      code: "compact_failed",
      data: { reason: "daily_cap" },
    });
    // The turn went on to its own reservation, which the same cap refuses.
    expect(out).toMatchObject({ kind: "rejected", reason: "daily_cap" });
    expect(rowCounts(h)).toEqual(before);
    expect(h.fake.messages()).toHaveLength(2);
  });

  test("aborting the automatic compaction drops the message", async () => {
    const h = await setup();
    const convId = await seed(h, 2);
    overLine(h);
    h.fake.reply({ kind: "hang" });
    const ctl = new AbortController();
    abortAt(h, 3, ctl);
    const out = await run(h, "dropped message", convId, ctl.signal);
    expect(out).toMatchObject({ kind: "rejected", reason: "aborted" });

    const turns = turnsOf(h, convId);
    expect(turns.map((t) => [t.kind, t.state])).toEqual([
      ["chat", "completed"],
      ["chat", "completed"],
      ["compaction", "aborted"],
    ]);
    expect(firstUsage(h, turns[2]?.id as string).state).toBe("estimated");
    expect(compactions(h, convId)).toEqual([]);
    expect(JSON.stringify(readItems(h.db, convId))).not.toContain("dropped message");
  });

  test("when that compaction fails over the stop line, the message is stopped unsent", async () => {
    const h = await setup();
    const convId = await seed(h, 2);
    // A stop line of about 14,800 tokens: the summary request, without the system, fits; the turn, with
    // a SOUL.md of about 6,000 tokens, does not.
    writeFileSync(h.paths.soul, `# Soul\n${"s".repeat(10000)}\n`);
    overLine(h, { context_stop_ratio: 0.65 });
    h.fake.reply({ kind: "http_error", status: 400, type: "invalid_request_error" });
    const out = await run(h, "short", convId);
    expect(out).toMatchObject({ kind: "rejected", reason: "conv_too_long" });
    expect(h.frontend.events).toContainEqual({
      type: "notice",
      code: "compact_failed",
      data: { reason: "bad_request" },
    });
    expect(h.fake.messages().filter((r) => !isSummary(r))).toHaveLength(2);
  });

  test("a larger SOUL.md is counted: the turn compacts, then stops instead of going out", async () => {
    const h = await setup();
    const convId = await seed(h, 3);
    // About 18,000 estimated tokens of SOUL.md: with the system and tools, over the stop line
    // whatever the summary keeps.
    writeFileSync(h.paths.soul, `# Soul\n${"s".repeat(30000)}\n`);
    h.fake.reply(summaryReply());
    const out = await run(h, "short", convId);
    expect(out).toMatchObject({ kind: "rejected", reason: "conv_too_long" });
    expect(h.fake.messages().filter(isSummary)).toHaveLength(1);
    expect(h.fake.messages().filter((r) => !isSummary(r))).toHaveLength(3);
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
    const h = await setup({ max_input_tokens: 25750 });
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

  test("an automatic compaction stores one new index in the same turn, sent once", async () => {
    const h = await setup();
    writeWikiIndex(h.paths, ["王小明"]);
    const convId = await seed(h, 2);
    overLine(h);
    h.fake.reply(summaryReply(), text("reply"));
    const out = ended(await run(h, "next", convId));
    const all = indexes(h, convId);
    expect(all).toHaveLength(2);
    expect(all[1]?.turnId).toBe(out.turnId);
    const sent = h.fake.messages();
    expect(isSummary(sent[2] as RecordedRequest)).toBe(true);
    expect(indexCount(sent[3] as RecordedRequest)).toBe(1);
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
