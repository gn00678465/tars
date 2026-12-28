// Forks (contract 10): a new conversation from one reply, on the same or another provider.
import { afterEach, describe, expect, test } from "bun:test";
import type { ModelEntry } from "../../../src/features/agent/catalog.ts";
import { PI_SCHEMA_VERSION, VERIFIED_PI_VERSION } from "../../../src/features/agent/pi-version.ts";
import { adapterFor, E2E_BASE_URL_VARS } from "../../../src/features/agent/provider.ts";
import {
  getConversation,
  planDeletion,
  readItems,
  readItemsPage,
} from "../../../src/features/agent/store.ts";
import { openWikiDb } from "../../../src/features/wiki/db.ts";
import { runSync } from "../../../src/features/wiki/sync.ts";
import { START_ABORT_WAIT_MS } from "../../../src/features/agent/core/engine.ts";
import {
  startFakeAnthropic,
  tarsCall,
  text,
  type FakeAnthropic,
  type FakeReply,
} from "../../fakes/anthropic.ts";
import {
  compatHistoryProblems,
  compatText,
  startFakeCompat,
  type FakeCompat,
} from "../../fakes/openai-compat.ts";
import { captureIo } from "../../helpers.ts";
import { enableCompat, GEMINI_ENTRY, OPENROUTER_ENTRY } from "./compat-fixture.ts";
import {
  addScript,
  all,
  configWith,
  ended,
  MODEL_ENTRY,
  piHarness,
  piHome,
  runArgv,
  runChild,
  until,
  type PiHarness,
} from "./pi-fixture.ts";

const MODEL_B: ModelEntry = { ...MODEL_ENTRY, id: "model-b", label: "Model B", default: false };
const KEEP = { compact_keep_recent_tokens: 1000 };
const LONG = (c: string) => c.repeat(8000);

interface ForkHarness extends PiHarness {
  readonly gemini: FakeCompat;
  readonly openrouter: FakeCompat;
}

const harnesses: ForkHarness[] = [];
const others: { stop(): Promise<void> }[] = [];
afterEach(async () => {
  for (const o of others.splice(0)) await o.stop();
  for (const h of harnesses.splice(0)) {
    await h.stop();
    await h.gemini.stop();
    await h.openrouter.stop();
  }
});

async function harness(): Promise<ForkHarness> {
  const gemini = startFakeCompat("gemini");
  const openrouter = startFakeCompat("openrouter");
  const h = await piHarness({
    config: enableCompat(configWith(KEEP)),
    extraModels: [MODEL_B, GEMINI_ENTRY, OPENROUTER_ENTRY],
    extraEnv: {
      [E2E_BASE_URL_VARS.gemini]: gemini.url,
      [E2E_BASE_URL_VARS.openrouter]: openrouter.url,
    },
    extraSecrets: { "llm:gemini": "gm-test", "llm:openrouter": "or-test" },
  });
  const f = Object.assign(h, { gemini, openrouter });
  harnesses.push(f);
  addScript(h, "weather", "read-only");
  return f;
}

const thought = (t: string): FakeReply => ({
  kind: "message",
  blocks: [
    { type: "thinking", thinking: `thinking about ${t}` },
    { type: "text", text: t },
  ],
});

/** The replies' entries in this conversation's items, by their text. */
const replies = (h: PiHarness, convId: string) =>
  Object.fromEntries(
    all<{ entry: number; text: string }>(
      h.db,
      `SELECT pi_entry AS entry, json_extract(body, '$.text') AS text FROM items
       WHERE conv_id = ? AND kind = 'assistant' AND sub = 0 ORDER BY seq`,
      convId,
    ).map((r) => [r.text, r.entry]),
  );

const piConvOf = (h: PiHarness, convId: string) => getConversation(h.db, convId).piConvId ?? -1;

/** Pi's entries of one Pi conversation: id, kind and an assistant's stop reason. */
const piEntries = (h: PiHarness, piConv: number) =>
  all<{ id: number; kind: string; stop: string | null }>(
    h.db,
    `SELECT id, json_extract(record, '$.kind') AS kind,
            json_extract(record, '$.model[0].stopReason') AS stop
     FROM pi_entries WHERE conversation_id = ? ORDER BY id`,
    piConv,
  );

/** What a rejected fork must leave as it was. */
const footprint = (h: PiHarness) =>
  all(
    h.db,
    `SELECT (SELECT COUNT(*) FROM conversations) AS convs, (SELECT COUNT(*) FROM items) AS items,
            (SELECT COUNT(*) FROM turns) AS turns, (SELECT COUNT(*) FROM pi_conversations) AS pi`,
  )[0];

const lastBody = (h: PiHarness) => h.fake.messages().at(-1)?.body ?? {};
const flat = (v: unknown) => JSON.stringify(v);

/** Every key and block type in a request body, at any depth. */
function keysAndTypes(v: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(v)) v.forEach((x) => keysAndTypes(x, out));
  else if (v !== null && typeof v === "object")
    for (const [k, x] of Object.entries(v)) {
      out.add(k);
      if (k === "type" && typeof x === "string") out.add(`type:${x}`);
      keysAndTypes(x, out);
    }
  return out;
}

describe("T24 a fork to another model of the same provider", () => {
  test("T24 the parent is untouched; the fork asks the new model with history up to the fork", async () => {
    const h = await harness();
    h.fake.reply(thought("one"), thought("two"));
    const parent = ended(await h.turn("first")).convId;
    ended(await h.turn("second", { convId: parent }));
    const at = replies(h, parent).one as number;
    const piParent = piConvOf(h, parent);
    const before = piEntries(h, piParent);
    const parentItems = readItems(h.db, parent);

    h.fake.reply(text("three"));
    const out = ended(
      await h.turn("third", { model: MODEL_B.id, fork: { convId: parent, entry: at } }),
    );
    expect(out.state).toBe("completed");
    expect(out.convId).not.toBe(parent);
    const child = getConversation(h.db, out.convId);
    expect(child.fork).toEqual({ of: parent, entry: at });
    expect(child.model).toBe(MODEL_B.id);

    expect(piEntries(h, piParent)).toEqual(before);
    expect(readItems(h.db, parent)).toEqual(parentItems);
    const body = lastBody(h);
    expect(body.model).toBe(MODEL_B.id);
    const sent = flat(body.messages);
    expect(sent).toContain("first");
    expect(sent).toContain("one");
    expect(sent).toContain("third");
    expect(sent).not.toContain("second");
    expect(sent).not.toContain("two");
    // model-a's own second request sent its thinking back; model-b gets none of it.
    const thinking = (b: Record<string, unknown>) =>
      (b.messages as { content: unknown }[]).flatMap((m) =>
        Array.isArray(m.content)
          ? (m.content as { type: string }[]).filter((x) => x.type === "thinking")
          : [],
      );
    expect(thinking(h.fake.messages()[1]?.body ?? {}).length).toBeGreaterThan(0);
    expect(thinking(body)).toEqual([]);

    // The child's items: the parent's up to the fork, seq from 1, then its own.
    const items = all<{ seq: number; kind: string; from_conv: string | null; text: string }>(
      h.db,
      `SELECT seq, kind, from_conv, json_extract(body, '$.text') AS text FROM items
       WHERE conv_id = ? ORDER BY seq`,
      out.convId,
    );
    expect(items.map((i) => i.seq)).toEqual(items.map((_, i) => i + 1));
    const said = (from: string | null) =>
      items.filter((i) => i.from_conv === from && i.text !== null).map((i) => i.text);
    expect(said(parent)).toEqual(["first", "one"]);
    expect(said(null)).toEqual(["third", "three"]);
  });

  test("T24 without an entry: the last good reply; a failed last turn and its message stay out", async () => {
    const h = await harness();
    h.fake.reply(text("one"), { kind: "http_error", status: 400, type: "invalid_request_error" });
    const parent = ended(await h.turn("first")).convId;
    expect(ended(await h.turn("broken", { convId: parent })).state).toBe("failed");
    h.fake.reply(text("again"));
    const out = ended(await h.turn("retry", { model: MODEL_B.id, fork: { convId: parent } }));
    expect(getConversation(h.db, out.convId).fork?.entry).toBe(replies(h, parent).one as number);
    const sent = flat(lastBody(h).messages);
    expect(sent).toContain("one");
    expect(sent).not.toContain("broken");
  });
});

describe("T25 a fork to another provider", () => {
  async function toolConversation(h: ForkHarness) {
    h.fake.reply(thought("let me look"), tarsCall("tu1", runArgv("weather")), thought("sunny"));
    // The first reply is a plain answer; the second turn asks for a tool, then answers.
    const convId = ended(await h.turn("hello")).convId;
    ended(await h.turn("weather?", { convId }));
    return convId;
  }

  for (const target of [
    { provider: "gemini", entry: GEMINI_ENTRY },
    { provider: "openrouter", entry: OPENROUTER_ENTRY },
  ] as const)
    test(`T25 Anthropic to ${target.provider}: valid compatible history, nothing of Anthropic's`, async () => {
      const h = await harness();
      const parent = await toolConversation(h);
      const fake = target.provider === "gemini" ? h.gemini : h.openrouter;
      fake.reply(compatText("from the other side"));
      const out = ended(
        await h.turn("and tomorrow?", {
          provider: target.provider,
          model: target.entry.id,
          fork: { convId: parent },
        }),
      );
      expect(out.state).toBe("completed");
      const body = fake.chats().at(-1)?.body ?? {};
      expect(body.model).toBe(target.entry.id);
      expect(compatHistoryProblems(body.messages)).toEqual([]);
      const calls = (body.messages as { tool_calls?: { id: string }[] }[]).flatMap(
        (m) => m.tool_calls ?? [],
      );
      expect(calls).toHaveLength(1);
      const seen = keysAndTypes(body.messages);
      for (const anthropic of [
        "signature",
        "thinkingSignature",
        "type:thinking",
        "type:redacted_thinking",
        "type:tool_use",
        "type:tool_result",
      ])
        expect(seen.has(anthropic)).toBe(false);
      const sent = flat(body.messages);
      expect(sent).toContain("weather?");
      expect(sent).toContain("sunny");
      expect(sent).toContain("and tomorrow?");
    });
});

describe("T26 where a fork cannot start", () => {
  test("T26 entries that are not a finished reply in the source's context: fork_point_invalid", async () => {
    const h = await harness();
    // P: a tool call and its answer; a reply cut at max_tokens; a 400; an aborted reply.
    h.fake.reply(
      tarsCall("tu1", runArgv("weather")),
      text("sunny"),
      { kind: "message", blocks: [{ type: "text", text: "cut" }], stop: "max_tokens" },
      { kind: "http_error", status: 400, type: "invalid_request_error" },
      { kind: "hang" },
    );
    const P = ended(await h.turn("q1")).convId;
    await h.turn("q2", { convId: P });
    expect(ended(await h.turn("q3", { convId: P })).state).toBe("failed");
    const controller = new AbortController();
    const aborted = h.turn("q4", { convId: P }, controller.signal);
    await until(() => h.fake.messages().length === 5, "the hanging request");
    controller.abort();
    expect(ended(await aborted).state).toBe("aborted");
    // Q: another conversation's reply. K: a reply a compaction replaced.
    h.fake.reply(text("elsewhere"), text("a"), text("b"), text("the summary"));
    const Q = ended(await h.turn("other")).convId;
    const K = ended(await h.turn(`one ${LONG("x")}`)).convId;
    ended(await h.turn(`two ${LONG("y")}`, { convId: K }));
    expect(
      (await h.engine.compact(K, { trigger: "manual" }, h.frontend, new AbortController().signal))
        .kind,
    ).toBe("compacted");

    const entries = piEntries(h, piConvOf(h, P));
    const pick = (kind: string, stop?: string) =>
      entries.find((e) => e.kind === kind && (stop === undefined || e.stop === stop))?.id;
    const cases: [string, string, number | undefined][] = [
      ["a tool call", P, pick("pi.assistant", "toolUse")],
      ["a reply cut by length", P, pick("pi.assistant", "length")],
      ["a reply that ended in error", P, pick("pi.assistant", "error")],
      ["the owner's message", P, pick("tars.user")],
      ["another conversation's reply", P, replies(h, Q).elsewhere],
      ["a reply before the compaction", K, replies(h, K).a],
      ["no such entry", P, 1_000_000],
    ];
    // Pi 1.7.0 keeps no reply of an aborted request: q4 left only the owner's message.
    expect(entries.filter((e) => e.kind === "pi.assistant").map((e) => e.stop)).toEqual([
      "toolUse",
      "stop",
      "length",
      "error",
    ]);
    const before = footprint(h);
    for (const [what, convId, entry] of cases) {
      expect({ what, entry: entry === undefined ? "missing" : "found" }).toEqual({
        what,
        entry: "found",
      });
      const out = await h.turn("fork", {
        model: MODEL_B.id,
        fork: { convId, entry: entry as number },
      });
      expect({ what, reason: "reason" in out ? out.reason : out.kind }).toEqual({
        what,
        reason: "fork_point_invalid",
      });
    }
    expect(
      await h.turn("fork", { model: MODEL_B.id, fork: { convId: "no-such-conversation" } }),
    ).toMatchObject({ kind: "rejected", reason: "fork_point_invalid" });
    // A reply whose tars turn did not complete (condition 3).
    const sunny = replies(h, P).sunny as number;
    const turnOf = all<{ turn_id: string }>(
      h.db,
      "SELECT turn_id FROM items WHERE pi_entry = ? AND kind = 'assistant'",
      sunny,
    )[0]?.turn_id;
    h.db.run("UPDATE turns SET state = 'interrupted' WHERE id = ?", [turnOf ?? ""]);
    expect(
      await h.turn("fork", { model: MODEL_B.id, fork: { convId: P, entry: sunny } }),
    ).toMatchObject({ kind: "rejected", reason: "fork_point_invalid" });
    // Nothing left in P: without an entry there is none to fork from either.
    expect(await h.turn("fork", { model: MODEL_B.id, fork: { convId: P } })).toMatchObject({
      kind: "rejected",
      reason: "fork_point_invalid",
    });
    expect(footprint(h)).toEqual(before);
    expect(h.fake.messages()).toHaveLength(9);
  });

  test("T26 a source with a running turn: busy, nothing made", async () => {
    const h = await harness();
    h.fake.reply(text("one"), { kind: "hang" });
    const P = ended(await h.turn("first")).convId;
    const controller = new AbortController();
    const running = h.turn("slow", { convId: P }, controller.signal);
    await until(() => h.fake.messages().length === 2, "the hanging request");
    const before = footprint(h);
    expect(await h.turn("fork", { model: MODEL_B.id, fork: { convId: P } })).toMatchObject({
      kind: "rejected",
      reason: "busy",
    });
    expect(footprint(h)).toEqual(before);
    controller.abort();
    await running;
  });

  test("T26 a source in start()'s quarantine: busy, nothing made", async () => {
    const fake: FakeAnthropic = startFakeAnthropic();
    others.push(fake);
    const home = piHome(fake.url, { extraModels: [MODEL_B] });
    addScript(home, "weather", "read-only");
    const first = await piHarness({ home: home.home, fake });
    fake.reply(text("one"));
    const A = ended(await first.turn("first")).convId;
    await first.stop();
    // A child dies while A's tool runs; this process's abort of it outlasts start()'s wait.
    fake.reply(tarsCall("tu1", runArgv("weather")));
    const child = await runChild(home, fake, {
      action: "turn",
      kill: "running",
      text: "again",
      convId: A,
    });
    expect(child).toMatchObject({ signal: "SIGKILL" });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const h = await piHarness({
      home: home.home,
      fake,
      start: false,
      engine: { faults: async (at) => (at === "lost" ? held : undefined) },
    });
    others.unshift({ stop: async () => (release(), h.stop()) });
    const started = h.engine.start();
    await new Promise((r) => setTimeout(r, 100));
    await h.timers.advance(START_ABORT_WAIT_MS);
    expect((await started).quarantined).toEqual([A]);
    const before = footprint(h);
    expect(await h.turn("fork", { model: MODEL_B.id, fork: { convId: A } })).toMatchObject({
      kind: "rejected",
      reason: "busy",
    });
    expect(footprint(h)).toEqual(before);
  });
});

describe("T36 forks of forks keep a linear history", () => {
  interface Row {
    seq: number;
    turn_id: string;
    step: number;
    kind: string;
    body: string;
    pi_entry: number | null;
    sub: number | null;
    from_conv: string | null;
  }
  const rows = (h: PiHarness, convId: string) =>
    all<Row>(
      h.db,
      "SELECT seq, turn_id, step, kind, body, pi_entry, sub, from_conv FROM items WHERE conv_id = ? ORDER BY seq",
      convId,
    );
  const same = (r: Row) => [r.turn_id, r.step, r.kind, r.pi_entry, r.sub];

  test("T36 C0 compacted, C1 from C0, C2 from C1 at C0's entry", async () => {
    const h = await harness();
    h.fake.reply(text("a"), text("b"), text("the summary"), text("c"));
    const C0 = ended(await h.turn(`one ${LONG("x")}`)).convId;
    ended(await h.turn(`two ${LONG("y")}`, { convId: C0 }));
    expect(
      (await h.engine.compact(C0, { trigger: "manual" }, h.frontend, new AbortController().signal))
        .kind,
    ).toBe("compacted");
    ended(await h.turn("three", { convId: C0 }));
    const c = replies(h, C0).c as number;

    h.fake.reply(text("d"), text("e"));
    const C1 = ended(await h.turn("in C1", { fork: { convId: C0 } })).convId;
    const C2 = ended(await h.turn("in C2", { fork: { convId: C1, entry: c } })).convId;
    expect(getConversation(h.db, C1).fork).toEqual({ of: C0, entry: c });
    expect(getConversation(h.db, C2).fork).toEqual({ of: C1, entry: c });

    const r0 = rows(h, C0);
    for (const [convId, from] of [
      [C1, C0],
      [C2, C1],
    ] as const) {
      const r = rows(h, convId);
      expect(r.map((x) => x.seq)).toEqual(r.map((_, i) => i + 1));
      const copied = r.filter((x) => x.from_conv !== null);
      expect(copied.every((x) => x.from_conv === C0)).toBe(true);
      // Both forks are at c, so both copy C0's rows up to c's, in C0's order.
      const upTo = r0.filter(
        (x) => x.seq <= Math.max(...r0.filter((y) => y.pi_entry === c).map((y) => y.seq)),
      );
      expect(copied.map(same)).toEqual(upTo.map(same));
      expect(rows(h, from).length).toBeGreaterThanOrEqual(copied.length);
      // The copied compaction points at this conversation's own row of C0's first kept one.
      const kept0 = JSON.parse(r0.find((x) => x.kind === "compaction")?.body ?? "{}") as {
        firstKeptSeq: number;
      };
      const mine = JSON.parse(copied.find((x) => x.kind === "compaction")?.body ?? "{}") as {
        firstKeptSeq: number;
      };
      const target = r.find((x) => x.seq === mine.firstKeptSeq);
      expect(target === undefined ? undefined : same(target)).toEqual(
        same(r0.find((x) => x.seq === kept0.firstKeptSeq) as Row),
      );
      expect(r.filter((x) => x.from_conv === null).map((x) => JSON.parse(x.body).text)).toContain(
        convId === C1 ? "d" : "e",
      );
    }

    // Paging back with `before` crosses copied and own rows without gaps or repeats.
    const seen: number[] = [];
    let before: number | undefined;
    for (;;) {
      const page = readItemsPage(h.db, C2, {
        ...(before === undefined ? {} : { before }),
        limit: 2,
      });
      seen.unshift(...page.items.map((i) => i.seq));
      if (!page.more) break;
      before = page.items[0]?.seq;
    }
    expect(seen).toEqual(rows(h, C2).map((x) => x.seq));

    // The knowledge base takes each turn's rows from its own conversation only.
    h.fake.handler = () => text(JSON.stringify({ candidates: [] }));
    const sync = await runSync(
      {
        paths: h.paths,
        env: h.env,
        secrets: h.secrets,
        adapterFor,
        now: () => h.clock.now(),
        sleep: async () => {},
        io: captureIo(),
      },
      {},
      new AbortController().signal,
    );
    expect(sync).toEqual({ state: "completed" });
    const wiki = openWikiDb(h.paths, { readonly: true });
    if (wiki === undefined || wiki === "newer") throw new Error("no wiki.db");
    const own = all<{ n: number }>(
      h.db,
      `SELECT COUNT(*) AS n FROM items WHERE from_conv IS NULL AND kind IN ('user', 'assistant')
       AND json_extract(body, '$.text') != ''`,
    )[0]?.n;
    expect(all<{ n: number }>(wiki, "SELECT COUNT(*) AS n FROM raw_docs")[0]?.n).toBe(
      own as number,
    );
    wiki.close();

    // C0 archived long ago cannot go while C1, forked from it, has its content.
    h.db.run("UPDATE conversations SET archived_at = 1 WHERE id = ?", [C0]);
    const plan = planDeletion(h.db, 2, () => new Map(), {
      installed: VERIFIED_PI_VERSION,
      verified: VERIFIED_PI_VERSION,
      schemaVersion: PI_SCHEMA_VERSION,
    });
    expect(plan.take).toEqual([]);
    expect(plan.skip.map((s) => [s.conv.id, s.why])).toEqual([[C0, "fork"]]);
  });

  test("T36 a source whose seq does not start at 1: the copied compaction still points at the child's own row", async () => {
    const h = await harness();
    h.fake.reply(text("a"), text("b"), text("the summary"), text("c"), text("d"));
    const C0 = ended(await h.turn(`one ${LONG("x")}`)).convId;
    ended(await h.turn(`two ${LONG("y")}`, { convId: C0 }));
    expect(
      (await h.engine.compact(C0, { trigger: "manual" }, h.frontend, new AbortController().signal))
        .kind,
    ).toBe("compacted");
    ended(await h.turn("three", { convId: C0 }));
    // The child numbers from 1 whatever the source's numbers are; here they are off by 10.
    h.db.run("UPDATE items SET seq = -seq WHERE conv_id = ?", [C0]);
    h.db.run("UPDATE items SET seq = 10 - seq WHERE conv_id = ?", [C0]);
    h.db.run(
      `UPDATE items SET body = json_set(body, '$.firstKeptSeq', json_extract(body, '$.firstKeptSeq') + 10)
       WHERE conv_id = ? AND kind = 'compaction'`,
      [C0],
    );
    const C1 = ended(await h.turn("in C1", { fork: { convId: C0 } })).convId;
    const r0 = rows(h, C0);
    const r1 = rows(h, C1);
    expect(r1.map((x) => x.seq)).toEqual(r1.map((_, i) => i + 1));
    const kept = (r: Row[]) =>
      (JSON.parse(r.find((x) => x.kind === "compaction")?.body ?? "{}") as { firstKeptSeq: number })
        .firstKeptSeq;
    const target = r1.find((x) => x.seq === kept(r1));
    expect(target === undefined ? undefined : same(target)).toEqual(
      same(r0.find((x) => x.seq === kept(r0)) as Row),
    );
  });
});
