// Contract 3: items as the projection of Pi's entries, and who writes items.
import type { EntryRecord } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { applyEntries } from "../../../src/features/agent/core/project.ts";
import { createLog } from "../../../src/features/agent/log.ts";
import { reconcileRows } from "../../../src/features/agent/reconcile.ts";
import * as store from "../../../src/features/agent/store.ts";
import { text, toolUse, type FakeReply } from "../../fakes/anthropic.ts";
import { REPO } from "./engine-fixture.ts";
import {
  all,
  configWith,
  ended,
  piHarness,
  type PiHarness,
  type PiHarnessOptions,
} from "./pi-fixture.ts";

const harnesses: PiHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.stop();
});
async function harness(opts: PiHarnessOptions = {}): Promise<PiHarness> {
  const h = await piHarness(opts);
  harnesses.push(h);
  return h;
}

type Row = {
  seq: number;
  turn_id: string;
  step: number;
  kind: string;
  body: string;
  pi_entry: number | null;
  sub: number | null;
};
const rows = (h: PiHarness, convId: string) =>
  all<Row>(
    h.db,
    "SELECT seq, turn_id, step, kind, body, pi_entry, sub FROM items WHERE conv_id = ? ORDER BY seq",
    convId,
  );
const piProjected = (h: PiHarness, convId: string) =>
  all<{ p: number | null }>(
    h.db,
    "SELECT pi_projected AS p FROM conversations WHERE id = ?",
    convId,
  )[0]?.p;
const lastEntry = (h: PiHarness, convId: string) =>
  all<{ id: number }>(
    h.db,
    "SELECT MAX(e.id) AS id FROM pi_entries e JOIN conversations c ON c.pi_conv_id = e.conversation_id WHERE c.id = ?",
    convId,
  )[0]?.id;

const THREE_CALLS: FakeReply = {
  kind: "message",
  blocks: [
    { type: "thinking", thinking: "plan" },
    { type: "text", text: "looking" },
    { type: "tool_use", id: "tu1", name: "skill_load", input: { name: "demo" } },
    { type: "tool_use", id: "tu2", name: "skill_load", input: { name: "demo" } },
    { type: "tool_use", id: "tu3", name: "skill_load", input: { name: "demo" } },
  ],
};

/** A turn with thinking, text, three calls and one retry, then an answer. */
async function richTurn(h: PiHarness) {
  h.fake.reply(
    { kind: "http_error", status: 529, type: "overloaded_error" },
    THREE_CALLS,
    text("done"),
  );
  return ended(await h.turn("hi"));
}

describe("T28 the projection", () => {
  test("T28(a) one assistant entry: assistant, three calls, two usage rows, three results", async () => {
    const h = await harness();
    const out = await richTurn(h);
    const r = rows(h, out.convId);
    const first = r.find((x) => x.kind === "assistant");
    const entry = first?.pi_entry;
    expect(r.filter((x) => x.pi_entry === entry).map((x) => [x.kind, x.sub])).toEqual([
      ["assistant", 0],
      ["tool_call", 1],
      ["tool_call", 2],
      ["tool_call", 3],
      ["usage", 1001],
      ["usage", 1002],
    ]);
    expect(JSON.parse(first?.body ?? "{}")).toMatchObject({ text: "looking", state: "complete" });
    const results = r.filter((x) => x.kind === "tool_result");
    expect(results).toHaveLength(3);
    const ids = all<{ id: string }>(h.db, "SELECT id FROM tool_calls ORDER BY id").map((x) => x.id);
    const callIds = r
      .filter((x) => x.kind === "tool_call")
      .map((x) => JSON.parse(x.body).callId as string);
    expect(callIds.toSorted()).toEqual(ids);
    expect(results.map((x) => JSON.parse(x.body).callId as string).toSorted()).toEqual(ids);
    // One pi.assistant per step.
    const assistants = all<{ n: number }>(
      h.db,
      "SELECT COUNT(*) AS n FROM pi_entries WHERE json_extract(record, '$.kind') = 'pi.assistant'",
    )[0]?.n;
    const maxStep = Math.max(...r.map((x) => x.step));
    expect(assistants).toBe(maxStep);
  });

  test("T28(b) projecting again, twice in a row or at once, changes nothing", async () => {
    const h = await harness();
    const out = await richTurn(h);
    const before = rows(h, out.convId);
    await h.engine.flush(out.convId);
    await h.engine.flush(out.convId);
    await Promise.all([h.engine.flush(out.convId), h.engine.flush(out.convId)]);
    // Even from a cursor reset to the start, the unique key keeps every row once.
    h.db.run("UPDATE conversations SET pi_projected = NULL WHERE id = ?", [out.convId]);
    await Promise.all([h.engine.flush(out.convId), h.engine.flush(out.convId)]);
    expect(rows(h, out.convId)).toEqual(before);
  });

  test("T28(c) a throw after the n-th row rolls the whole projection back", async () => {
    let failAt: number | undefined;
    const h = await harness({
      engine: {
        projection: {
          afterRow: (n) => {
            if (n === failAt) throw new Error(`fail at row ${n}`);
          },
        },
      },
    });
    const out = await richTurn(h);
    const once = rows(h, out.convId);
    h.db.run("DELETE FROM items WHERE conv_id = ?", [out.convId]);
    h.db.run("UPDATE conversations SET pi_projected = NULL WHERE id = ?", [out.convId]);
    failAt = 4;
    await expect(h.engine.flush(out.convId)).rejects.toThrow("fail at row 4");
    expect(rows(h, out.convId)).toEqual([]);
    expect(piProjected(h, out.convId)).toBeNull();
    failAt = undefined;
    await h.engine.flush(out.convId);
    expect(rows(h, out.convId)).toEqual(once);
  });

  test("T28(e) a watch revision delivered twice writes nothing twice", async () => {
    const h = await harness({
      engine: {
        schedule: (run) =>
          queueMicrotask(() => {
            run();
            run();
          }),
      },
    });
    const out = await richTurn(h);
    const r = rows(h, out.convId);
    const keys = r.filter((x) => x.pi_entry !== null).map((x) => `${x.pi_entry}:${x.sub}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(r.filter((x) => x.kind === "tool_result")).toHaveLength(3);
  });

  test("T28(f) field paths of each entry kind", async () => {
    const h = await harness({ start: false });
    const db = h.db;
    const convId = store.newId();
    const chat = store.newId();
    const compaction = store.newId();
    store.createConversation(db, {
      id: convId,
      text: "x",
      provider: "anthropic",
      model: "model-a",
      effort: "low",
      now: 0,
    });
    store.linkPi(db, convId, 77);
    store.beginTurn(db, { id: chat, convId, kind: "chat", effort: null, now: 0 });
    store.setEntryStart(db, chat, 1);
    const e = (id: number, kind: string, model: unknown, more: Record<string, unknown> = {}) =>
      ({ id, kind, conversationId: 77, model: [model], ...more }) as unknown as EntryRecord;
    const assistant = (
      id: number,
      stopReason: string,
      content: unknown[] = [{ type: "text", text: `s${id}` }],
    ) => e(id, "pi.assistant", { role: "assistant", content, stopReason });
    const entries = [
      e(
        1,
        "tars.user",
        {
          role: "user",
          content: [
            { type: "text", text: "INDEX" },
            { type: "text", text: "hello" },
          ],
        },
        {
          data: { wikiIndex: { indexSha256: "abc", pages: 2, listed: 2 }, uiCall: "9:tu" },
        },
      ),
      e(2, "pi.user", { role: "user", content: "plain string" }),
      e(3, "pi.user", {
        role: "user",
        content: [{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }],
      }),
      assistant(4, "toolUse", [
        { type: "thinking", thinking: "t" },
        { type: "toolCall", id: "c1", name: "tars", arguments: { argv: ["cost"] } },
      ]),
      e(
        5,
        "pi.tool-result",
        {
          role: "toolResult",
          toolCallId: "c1",
          content: [
            { type: "text", text: "the output" },
            { type: "text", text: "<harness>\n[x]\n</harness>" },
          ],
          details: { truncated: true, exit: 3 },
          isError: false,
        },
        { data: { diagnostics: [{ code: "aborted" }] } },
      ),
      assistant(6, "stop"),
      assistant(7, "length"),
      assistant(8, "aborted"),
      assistant(9, "error"),
      e(10, "pi.system", { role: "user", content: "ignored" }),
    ];
    const log = createLog(h.paths.agentLog, () => new Date(0));
    applyEntries(db, convId, 77, entries, 0, log);
    store.finishTurn(db, { id: chat, convId, state: "completed", now: 0 });
    store.beginTurn(db, { id: compaction, convId, kind: "compaction", effort: null, now: 1 });
    store.setTurnCompaction(db, compaction, { trigger: "manual", tokensBefore: 500 });
    store.setEntryStart(db, compaction, 11);
    applyEntries(
      db,
      convId,
      77,
      [
        e(
          11,
          "pi.compaction",
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "The conversation history before this point was compacted into the following summary:\n\n<summary>\nSUM\n</summary>",
              },
            ],
          },
          { head: 6 },
        ),
      ],
      0,
      log,
    );
    const items = store.readItems(db, convId);
    const body = (kind: string, i = 0) => items.filter((x) => x.kind === kind)[i]?.body as unknown;
    expect(body("wiki_index")).toEqual({ text: "INDEX", indexSha256: "abc", pages: 2, listed: 2 });
    expect(body("user", 0)).toEqual({ text: "hello", uiCall: "9:tu" });
    expect(body("user", 1)).toEqual({ text: "plain string" });
    expect(body("user", 2)).toEqual({ text: "a\nb" });
    expect(body("tool_call")).toEqual({
      callId: "4:c1",
      providerCallId: "c1",
      name: "tars",
      input: { argv: ["cost"] },
    });
    expect(body("tool_result")).toEqual({
      callId: "4:c1",
      status: "skipped",
      text: "the output",
      truncated: true,
      exit: 3,
    });
    expect(
      items.filter((x) => x.kind === "assistant").map((x) => (x.body as { state: string }).state),
    ).toEqual(["complete", "complete", "truncated", "aborted", "incomplete"]);
    expect(body("compaction")).toMatchObject({
      summary: "SUM",
      tokensBefore: 500,
      trigger: "manual",
    });
    expect((body("compaction") as { firstKeptSeq: number }).firstKeptSeq).toBe(
      items.find((x) => (x.body as { text?: string }).text === "s6")?.seq as number,
    );
    expect(items.filter((x) => x.kind === "compaction")[0]?.turnId).toBe(compaction);
    expect(piProjectedOf(db, convId)).toBe(11);
  });
});

const piProjectedOf = (db: PiHarness["db"], convId: string) =>
  (
    db.query("SELECT pi_projected AS p FROM conversations WHERE id = ?").get(convId) as {
      p: number;
    }
  ).p;

describe("T35 which turn an entry belongs to", () => {
  test("T35(a) turn 1's entries projected while turn 2 runs stay turn 1's", async () => {
    let convId = "";
    let rewound = false;
    const h = await harness({
      engine: {
        faults: (at) => {
          if (at !== "B4" || convId === "" || rewound) return;
          rewound = true;
          // As if turn 1's projection had waited until now.
          h.db.run("DELETE FROM items WHERE conv_id = ?", [convId]);
          h.db.run("UPDATE conversations SET pi_projected = NULL WHERE id = ?", [convId]);
        },
      },
    });
    h.fake.reply(toolUse("tu1", "skill_load", { name: "demo" }), text("one"), text("two"));
    const one = ended(await h.turn("first"));
    convId = one.convId;
    const before = rows(h, convId);
    const two = ended(await h.turn("second", { convId }));
    expect(rewound).toBe(true);
    const after = rows(h, convId);
    const start2 = all<{ s: number }>(
      h.db,
      "SELECT pi_entry_start AS s FROM turns WHERE id = ?",
      two.turnId,
    )[0]?.s as number;
    for (const r of after.filter((x) => x.pi_entry !== null))
      expect(r.turn_id).toBe((r.pi_entry as number) < start2 ? one.turnId : two.turnId);
    expect(
      after.filter((x) => x.turn_id === one.turnId).map((x) => [x.kind, x.pi_entry, x.sub]),
    ).toEqual(before.map((x) => [x.kind, x.pi_entry, x.sub]));
  });

  test("T35(c) a turn with several tools and a compaction turn each keep their rows", async () => {
    const h = await harness({ config: configWith({ compact_keep_recent_tokens: 1000 }) });
    h.fake.reply(THREE_CALLS, text("a"), text("b"), text("the summary"));
    const one = ended(await h.turn(`one ${"x".repeat(8000)}`));
    const two = ended(await h.turn(`two ${"y".repeat(8000)}`, { convId: one.convId }));
    const c = await h.engine.compact(
      one.convId,
      { trigger: "manual" },
      h.frontend,
      new AbortController().signal,
    );
    expect(c.kind).toBe("compacted");
    const ct = all<{ id: string; s: number }>(
      h.db,
      "SELECT id, pi_entry_start AS s FROM turns WHERE kind = 'compaction'",
    )[0];
    const starts = all<{ id: string; s: number }>(
      h.db,
      "SELECT id, pi_entry_start AS s FROM turns ORDER BY s",
    );
    const owner = (entry: number) => starts.filter((t) => t.s <= entry).at(-1)?.id;
    const r = rows(h, one.convId);
    for (const x of r.filter((y) => y.pi_entry !== null))
      expect(x.turn_id).toBe(owner(x.pi_entry as number) as string);
    expect(r.filter((x) => x.turn_id === one.turnId && x.kind === "tool_result")).toHaveLength(3);
    expect(r.filter((x) => x.turn_id === two.turnId).map((x) => x.kind)).toContain("assistant");
    expect(r.filter((x) => x.turn_id === ct?.id).map((x) => x.kind)).toEqual([
      "compaction",
      "usage",
    ]);
  });

  test("T35(d) a running turn without its start entry: the projection writes nothing", async () => {
    let fail = false;
    const h = await harness({
      engine: {
        faults: (at) => {
          if (at === "B3" && fail) {
            fail = false;
            throw new Error("start entry lost");
          }
        },
      },
    });
    h.fake.reply(text("one"), text("two"));
    const { convId } = ended(await h.turn("first"));
    const before = rows(h, convId);
    fail = true;
    await expect(h.turn("second", { convId })).rejects.toThrow("start entry lost");
    for (let i = 0; i < 100 && h.fake.messages().length < 2; i++)
      await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 50));
    expect(await h.engine.flush(convId)).toEqual([]);
    expect(rows(h, convId)).toEqual(before);
    // It waits for the start entry: nothing is taken as unattributed.
    expect(h.log().map((l) => l.event)).not.toContain("projection_unattributed");
  });

  test("T35(e) a turn ends after the barrier: pi_projected is the conversation's last entry", async () => {
    const h = await harness();
    const out = await richTurn(h);
    expect(piProjected(h, out.convId)).toBe(lastEntry(h, out.convId) as number);
  });
});

describe("T39 the writers of items", () => {
  test("T39(a) INSERT INTO items only in the projection and the error row", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith(".ts")) files.push(p);
      }
    };
    walk(join(REPO, "src"));
    const sites: string[] = [];
    for (const f of files) {
      const lines = readFileSync(f, "utf8").split("\n");
      let fn = "";
      lines.forEach((line) => {
        const m = /^export function (\w+)|^function (\w+)/.exec(line);
        if (m !== null) fn = m[1] ?? m[2] ?? "";
        if (line.includes("INSERT INTO items")) sites.push(`${f.slice(REPO.length + 1)}#${fn}`);
      });
    }
    // appendItems is the old engine's until G5 removes it with that engine.
    expect(sites.toSorted()).toEqual([
      "src/features/agent/core/project.ts#applyEntries",
      "src/features/agent/core/project.ts#copyForkHistory",

      "src/features/agent/store.ts#insertErrorItem",
    ]);
  });

  test("T39(b) finishTurn twice writes one error row", async () => {
    const h = await harness({ start: false });
    const convId = store.newId();
    const turnId = store.newId();
    store.createConversation(h.db, {
      id: convId,
      text: "x",
      provider: "anthropic",
      model: "model-a",
      effort: "low",
      now: 0,
    });
    store.beginTurn(h.db, { id: turnId, convId, kind: "chat", effort: null, now: 0 });
    const end = () =>
      store.finishTurn(h.db, {
        id: turnId,
        convId,
        state: "failed",
        reason: "provider_error",
        error: { code: "provider_error", message: "x" },
        now: 1,
      });
    expect(end()).toBe(true);
    expect(end()).toBe(false);
    expect(store.readItems(h.db, convId).filter((i) => i.kind === "error")).toHaveLength(1);
  });

  test("T39(d) reconcileRows writes no item", async () => {
    const h = await harness({ start: false });
    const convId = store.newId();
    const turnId = store.newId();
    store.createConversation(h.db, {
      id: convId,
      text: "x",
      provider: "anthropic",
      model: "model-a",
      effort: "low",
      now: 0,
    });
    store.beginTurn(h.db, { id: turnId, convId, kind: "chat", effort: null, now: 0 });
    for (const [id, state] of [
      ["1:a", "received"],
      ["1:b", "running"],
    ] as const) {
      store.receiveToolCall(h.db, {
        id,
        turnId,
        convId,
        step: 1,
        providerCallId: id,
        name: "tars",
        input: {},
        piTaskId: 1,
        now: 0,
      });
      if (state === "running") store.setToolCallState(h.db, id, "running", { now: 0 });
    }
    const report = reconcileRows(h.db, new Date(1), () => {});
    expect(report.toolCalls).toBe(2);
    expect(all(h.db, "SELECT COUNT(*) AS n FROM items")).toEqual([{ n: 0 }]);
    expect(all(h.db, "SELECT state FROM tool_calls ORDER BY id")).toEqual([
      { state: "skipped" },
      { state: "interrupted" },
    ]);
  });
});
