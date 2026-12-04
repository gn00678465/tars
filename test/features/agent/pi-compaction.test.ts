// Compaction turns on Pi (contract 12): attribution, budget, and a kill around Pi's summary.
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { readItems } from "../../../src/features/agent/store.ts";
import { startFakeAnthropic, text, type FakeAnthropic } from "../../fakes/anthropic.ts";
import type { ChildPlan } from "./pi-child.ts";
import {
  all,
  configWith,
  ended,
  piHarness,
  piHome,
  runChild,
  type PiHarness,
  type PiHarnessOptions,
} from "./pi-fixture.ts";

let fakes: FakeAnthropic[] = [];
const harnesses: PiHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.stop();
  for (const f of fakes.splice(0)) await f.stop();
});
async function harness(opts: PiHarnessOptions = {}): Promise<PiHarness> {
  const h = await piHarness(opts);
  harnesses.push(h);
  return h;
}

const KEEP = { compact_keep_recent_tokens: 1000 };
const LONG = (c: string) => c.repeat(8000);
const compactNow = (h: PiHarness, convId: string) =>
  h.engine.compact(convId, { trigger: "manual" }, h.frontend, new AbortController().signal);

/** Two long turns: a compaction keeping 1000 tokens replaces the first. */
async function twoTurns(h: PiHarness): Promise<string> {
  h.fake.reply(text("a"), text("b"));
  const { convId } = ended(await h.turn(`one ${LONG("x")}`));
  ended(await h.turn(`two ${LONG("y")}`, { convId }));
  return convId;
}

const compactionTurn = (h: PiHarness) =>
  all<{
    id: string;
    state: string;
    pi_task_id: number | null;
    pi_entry_start: number | null;
    compaction: string;
  }>(
    h.db,
    "SELECT id, state, pi_task_id, pi_entry_start, compaction FROM turns WHERE kind = 'compaction' ORDER BY started_at, id",
  );
const compactionEntries = (h: PiHarness) =>
  all<{ id: number }>(
    h.db,
    "SELECT id FROM pi_entries WHERE json_extract(record, '$.kind') = 'pi.compaction' ORDER BY id",
  );

describe("T16 compaction turns", () => {
  test("T16 manual: the summary's usage, Pi's task and the entry belong to the compaction turn", async () => {
    const seen: { taskBound: boolean; entries: number }[] = [];
    let h!: PiHarness;
    h = await harness({
      config: configWith(KEEP),
      engine: {
        faults: (at) => {
          if (at !== "bound") return;
          seen.push({
            taskBound: compactionTurn(h).at(-1)?.pi_task_id !== null,
            entries: compactionEntries(h).length,
          });
        },
      },
    });
    const convId = await twoTurns(h);
    h.fake.reply(text("the summary"));
    const out = await compactNow(h, convId);
    expect(out).toMatchObject({
      kind: "compacted",
      item: { body: { summary: "the summary", trigger: "manual" } },
    });
    expect(seen).toEqual([{ taskBound: true, entries: 0 }]);
    const [turn] = compactionTurn(h);
    expect(turn?.state).toBe("completed");
    const tasks = all<{ id: number }>(
      h.db,
      "SELECT id FROM pi_tasks WHERE json_extract(kind, '$') = 'pi.compaction'",
    );
    expect(tasks.map((t) => t.id)).toEqual([turn?.pi_task_id as number]);
    expect(turn?.pi_entry_start).toBe(compactionEntries(h)[0]?.id as number);
    const usage = all<{ turn_id: string }>(h.db, "SELECT turn_id FROM usage ORDER BY id");
    expect(usage.at(-1)?.turn_id).toBe(turn?.id as string);
    const item = readItems(h.db, convId).find((i) => i.kind === "compaction");
    expect(item?.turnId).toBe(turn?.id as string);
    expect(JSON.parse(turn?.compaction ?? "{}")).toMatchObject({ trigger: "manual" });
    expect(h.frontend.notices()).toContain("compact_start");
  });

  test("T16 auto: a long context compacts before the message, in its own turn", async () => {
    const h = await harness({ config: configWith(KEEP) });
    const convId = await twoTurns(h);
    writeFileSync(
      h.paths.configFile,
      configWith({ ...KEEP, context_warn_ratio: 0.01, context_compact_ratio: 0.02 }),
    );
    h.fake.reply(text("the summary"), text("c"));
    const out = ended(await h.turn("three", { convId }));
    expect(out.state).toBe("completed");
    const turns = compactionTurn(h);
    const done = turns.filter((t) => t.pi_task_id !== null);
    expect(done).toHaveLength(1);
    expect(JSON.parse(done[0]?.compaction ?? "{}")).toMatchObject({ trigger: "auto" });
    const item = readItems(h.db, convId).find((i) => i.kind === "compaction");
    expect(item?.turnId).toBe(done[0]?.id as string);
    // The summary request is the compaction turn's; the message's request is the chat turn's.
    const usage = all<{ turn_id: string }>(h.db, "SELECT turn_id FROM usage ORDER BY id");
    expect(usage.at(-2)?.turn_id).toBe(done[0]?.id as string);
    expect(usage.at(-1)?.turn_id).toBe(out.turnId);
  });

  test("T16 the turn cap does not apply to a compaction turn", async () => {
    const h = await harness({ config: configWith(KEEP) });
    const convId = await twoTurns(h);
    writeFileSync(h.paths.configFile, configWith({ ...KEEP, turn_cap_usd: 0.0001 }));
    h.fake.reply(text("the summary"));
    expect(await compactNow(h, convId)).toMatchObject({ kind: "compacted" });
  });

  test("T16 the daily cap stops a compaction: no HTTP request, compact_failed", async () => {
    const h = await harness({ config: configWith(KEEP) });
    const convId = await twoTurns(h);
    const before = h.fake.messages().length;
    writeFileSync(h.paths.configFile, configWith({ ...KEEP, daily_cap_usd: 0.0001 }));
    expect(await compactNow(h, convId)).toMatchObject({ kind: "failed", reason: "daily_cap" });
    expect(h.fake.messages()).toHaveLength(before);
  });

  test("T16 nothing to compact: pi_task_id stays NULL, skipped", async () => {
    const h = await harness();
    h.fake.reply(text("a"));
    const { convId } = ended(await h.turn("hi"));
    expect(await compactNow(h, convId)).toEqual({ kind: "skipped" });
    const [turn] = compactionTurn(h);
    expect(turn).toMatchObject({ pi_task_id: null, state: "completed" });
    expect(compactionEntries(h)).toHaveLength(0);
    expect(h.fake.messages()).toHaveLength(1);
  });
});

describe("T16b a kill around the summary", () => {
  /** Two long turns in this process; then a child compacts and dies at `kill`. */
  async function killedCompaction(summary: "pi" | "tars", kill: ChildPlan["kill"]) {
    const fake = startFakeAnthropic();
    fakes.push(fake);
    const home = piHome(fake.url, { config: configWith(KEEP) });
    const first = await piHarness({ home: home.home, fake });
    const convId = await twoTurns(first);
    // Asserted before the kill: the hook's transaction is committed, Pi's summary is not.
    await first.stop();
    if (summary === "pi") fake.reply(text("the summary"));
    const before = fake.messages().length;
    const child = await runChild(home, fake, { action: "compact", convId, kill, summary });
    expect(child).toMatchObject({ signal: "SIGKILL" });
    if (kill === "bound") expect(JSON.parse(child.stderr)).toEqual({ taskBound: 1, summaries: 0 });
    const h = await harness({ home: home.home, fake });
    return { h, convId, before, childRequests: fake.messages().length - before };
  }

  for (const summary of ["pi", "tars"] as const) {
    test(`T16b(1) ${summary}: killed after the hook bound the turn, before the summary`, async () => {
      const { h, convId } = await killedCompaction(summary, "bound");
      const [turn] = compactionTurn(h);
      expect(turn?.pi_task_id).not.toBeNull();
      expect(turn?.pi_entry_start).toBeNull();
      expect(turn?.state).toBe("interrupted");
      expect(compactionEntries(h)).toHaveLength(0);
      expect(readItems(h.db, convId).some((i) => i.kind === "compaction")).toBe(false);
      expect(readItems(h.db, convId).at(-1)?.kind).toBe("error");
    });

    for (const kill of ["watch", "compacted"] as const)
      test(`T16b(${kill === "watch" ? 2 : "3b"}) ${summary}: killed after Pi wrote the summary`, async () => {
        const { h, convId } = await killedCompaction(summary, kill);
        const [turn] = compactionTurn(h);
        const [entry] = compactionEntries(h);
        expect(entry).toBeDefined();
        expect(turn?.pi_entry_start).toBe(entry?.id as number);
        expect(turn?.state).toBe("interrupted");
        const items = readItems(h.db, convId);
        const at = items.findIndex((i) => i.kind === "compaction");
        expect(items[at]?.turnId).toBe(turn?.id as string);
        expect(items.slice(at + 1).filter((i) => i.kind !== "usage")).toMatchObject([
          { kind: "error", turnId: turn?.id },
        ]);
        // The next message is a new turn's, from the summary on.
        const requests = h.fake.messages().length;
        h.fake.reply(text("next"));
        const out = ended(await h.turn("after", { convId }));
        expect(out.state).toBe("completed");
        expect(h.fake.messages()).toHaveLength(requests + 1);
        const after = readItems(h.db, convId);
        expect(after.filter((i) => i.kind === "compaction")).toEqual([items[at] as never]);
        expect(after.at(-1)?.turnId).toBe(out.turnId);
        expect(JSON.stringify(h.fake.messages().at(-1)?.body.messages)).toContain(
          summary === "pi" ? "the summary" : "the tars summary",
        );
      });

    test(`T16b(3) ${summary}: killed right after compact() returned`, async () => {
      const { h, convId } = await killedCompaction(summary, "compact");
      const [turn] = compactionTurn(h);
      expect(turn?.state).toBe("interrupted");
      const entries = compactionEntries(h);
      const items = readItems(h.db, convId);
      if (entries.length > 0) {
        expect(turn?.pi_entry_start).toBe(entries[0]?.id as number);
        const at = items.findIndex((i) => i.kind === "compaction");
        expect(items.slice(at + 1).filter((i) => i.kind !== "usage")).toMatchObject([
          { kind: "error", turnId: turn?.id },
        ]);
      } else {
        expect(turn?.pi_entry_start).toBeNull();
        expect(items.some((i) => i.kind === "compaction")).toBe(false);
      }
      h.fake.reply(text("next"));
      const out = ended(await h.turn("after", { convId }));
      expect(out.state).toBe("completed");
      expect(readItems(h.db, convId).at(-1)?.turnId).toBe(out.turnId);
    });
  }

  test("T16b tars: the summary needs no HTTP request", async () => {
    const { childRequests } = await killedCompaction("tars", "compacted");
    expect(childRequests).toBe(0);
  });

  test("T16b(4) Pi's compact() without a tars turn is declined", async () => {
    const h = await harness({ config: configWith(KEEP) });
    const convId = await twoTurns(h);
    const before = h.fake.messages().length;
    const pi = all<{ pi_conv_id: number }>(
      h.db,
      "SELECT pi_conv_id FROM conversations WHERE id = ?",
      convId,
    )[0]?.pi_conv_id;
    const conv = await h.engine.harness().conversation(pi as never, BG);
    const task = await conv?.compact(undefined, BG);
    await h.engine.harness().waitForTask(task as never, BG);
    expect(compactionEntries(h)).toHaveLength(0);
    expect(h.fake.messages()).toHaveLength(before);
    expect(h.log().map((l) => l.event)).toContain("compaction_unattributed");
  });

  test("T16b(5) a summary whose turn lost its start entry is not projected to the turn before", async () => {
    const h = await harness({ config: configWith(KEEP) });
    const convId = await twoTurns(h);
    h.fake.reply(text("the summary"));
    expect(await compactNow(h, convId)).toMatchObject({ kind: "compacted" });
    const [turn] = compactionTurn(h);
    const [entry] = compactionEntries(h);
    const kept = all(
      h.db,
      "SELECT seq, turn_id, kind FROM items WHERE conv_id = ? ORDER BY seq",
      convId,
    );
    // Back to before the summary was projected, with the start entry unknown.
    h.db.run("DELETE FROM items WHERE conv_id = ? AND pi_entry >= ?", [
      convId,
      entry?.id as number,
    ]);
    h.db.run("UPDATE conversations SET pi_projected = ? WHERE id = ?", [
      (entry?.id as number) - 1,
      convId,
    ]);
    h.db.run("UPDATE turns SET pi_entry_start = NULL WHERE id = ?", [turn?.id as string]);
    await h.engine.flush(convId);
    const projected = all<{ pi_projected: number }>(
      h.db,
      "SELECT pi_projected FROM conversations",
    )[0];
    expect(projected?.pi_projected).toBe((entry?.id as number) - 1);
    expect(
      h.log().some((l) => l.event === "projection_unattributed" && l.entry === entry?.id),
    ).toBe(true);
    const now = all(
      h.db,
      "SELECT seq, turn_id, kind FROM items WHERE conv_id = ? ORDER BY seq",
      convId,
    );
    expect(now).toEqual(
      kept.filter(
        (r) =>
          (r as { kind: string }).kind !== "compaction" &&
          (r as { turn_id: string }).turn_id !== turn?.id,
      ),
    );
  });
});
