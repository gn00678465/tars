// A tars process killed with SIGKILL, then started again on the same agent.db (contracts 2, 6, 8).
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { afterEach, describe, expect, test } from "bun:test";
import { INTERRUPTED } from "../../../src/features/agent/reconcile.ts";
import { readItems } from "../../../src/features/agent/store.ts";
import { startFakeAnthropic, tarsCall, text, type FakeAnthropic } from "../../fakes/anthropic.ts";
import type { ChildPlan } from "./pi-child.ts";
import {
  addScript,
  all,
  ended,
  piHarness,
  piHome,
  runArgv,
  runChild,
  toolResults,
  type PiHarness,
  type PiHome,
} from "./pi-fixture.ts";

let fake: FakeAnthropic | undefined;
const harnesses: PiHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.stop();
  await fake?.stop();
  fake = undefined;
});

/** A HOME with two scripts, a child killed at `kill`, then this process started on it. */
async function crashed(
  plan: Omit<ChildPlan, "home" | "url">,
  setup: (home: PiHome, fake: FakeAnthropic) => void,
): Promise<{ h: PiHarness; home: PiHome; requests: number }> {
  fake = startFakeAnthropic();
  const home = piHome(fake.url);
  addScript(home, "weather", "read-only");
  addScript(home, "push", "external-write");
  setup(home, fake);
  const child = await runChild(home, fake, plan);
  if (child.signal !== "SIGKILL")
    throw new Error(`the child was not killed: ${JSON.stringify(child)}`);
  const requests = fake.messages().length;
  const h = await piHarness({ home: home.home, fake });
  harnesses.push(h);
  return { h, home, requests };
}

const convOf = (h: PiHarness) =>
  all<{ id: string }>(h.db, "SELECT id FROM conversations")[0]?.id ?? "";

/** The next message goes through and the model reads `want` as the call's result. */
async function nextReads(h: PiHarness, convId: string, want: string) {
  h.fake.reply(text("ok"));
  const out = ended(await h.turn("next", { convId }));
  expect(out.state).toBe("completed");
  const messages = h.fake.messages().at(-1)?.body.messages as {
    content: { type: string; content?: { text: string }[] | string }[];
  }[];
  const results = messages.flatMap((m) =>
    (Array.isArray(m.content) ? m.content : []).filter((b) => b.type === "tool_result"),
  );
  expect(JSON.stringify(results)).toContain(JSON.stringify(want).slice(1, -1));
}

describe("T18 a tool call cut off at each write", () => {
  const cases: {
    name: string;
    kill: ChildPlan["kill"];
    script: string;
    approve?: boolean;
    row: string | undefined;
    status: string;
    text: string;
  }[] = [
    {
      name: "before its row",
      kill: "call",
      script: "weather",
      row: undefined,
      status: "skipped",
      text: "程式中斷，這個動作沒有執行",
    },
    {
      name: "received",
      kill: "received",
      script: "weather",
      row: "skipped",
      status: "skipped",
      text: "程式中斷，這個動作沒有執行",
    },
    {
      name: "waiting for approval",
      kill: "pending",
      script: "push",
      row: "expired",
      status: "expired",
      text: "等待核准時程式中斷，沒有執行",
    },
    {
      name: "approved",
      kill: "execute",
      script: "push",
      approve: true,
      row: "skipped",
      status: "skipped",
      text: "核准後程式中斷，沒有執行",
    },
    {
      name: "running",
      kill: "running",
      script: "weather",
      row: "interrupted",
      status: "interrupted",
      text: INTERRUPTED,
    },
    {
      name: "done",
      kill: "ran",
      script: "weather",
      row: "done",
      status: "done",
      text: "這個動作已執行完畢（結束碼 0），但結果在程式中斷時遺失，沒有自動重跑",
    },
  ];
  for (const c of cases)
    test(`T18 killed ${c.name}: tool_calls ${c.row ?? "none"}, the result says so`, async () => {
      const { h, requests } = await crashed(
        { action: "turn", kill: c.kill, ...(c.approve === true ? { approve: true } : {}) },
        (_, f) => f.reply(tarsCall("tu1", runArgv(c.script))),
      );
      const convId = convOf(h);
      const calls = all<{ state: string }>(h.db, "SELECT state FROM tool_calls");
      expect(calls.map((r) => r.state)).toEqual(c.row === undefined ? [] : [c.row]);
      const results = toolResults(h.db, convId);
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ status: c.status, text: c.text });
      const items = readItems(h.db, convId);
      expect(items.at(-1)?.kind).toBe("error");
      expect(all<{ state: string }>(h.db, "SELECT state FROM turns")[0]?.state).toBe("interrupted");
      // Nothing ran again on start.
      expect(h.fake.messages()).toHaveLength(requests);
      expect(h.runs).toHaveLength(0);
      await nextReads(h, convId, c.text);
    });

  test("T18 a pending approval after restart is expired by restart", async () => {
    const { h } = await crashed({ action: "turn", kill: "pending" }, (_, f) =>
      f.reply(tarsCall("tu1", runArgv("push"))),
    );
    expect(all(h.db, "SELECT state, decided_via FROM approvals")).toEqual([
      { state: "expired", decided_via: "restart" },
    ]);
  });
});

describe("T18 a cut-off tars run that Pi recovers itself", () => {
  test("T18 running: Pi's recovery before start()'s aborts does not run the child again (invariant 4)", async () => {
    fake = startFakeAnthropic();
    const home = piHome(fake.url);
    addScript(home, "weather", "read-only");
    fake.reply(tarsCall("tu1", runArgv("weather")));
    const child = await runChild(home, fake, { action: "turn", kill: "running" });
    expect(child).toMatchObject({ signal: "SIGKILL" });
    fake.reply(text("after"));
    let h: PiHarness | undefined;
    h = await piHarness({
      home: home.home,
      fake,
      start: false,
      engine: {
        // Pi resumes the left task before tars aborts it: only the tool's replay policy decides.
        faults: async (at) => {
          if (at !== "inspect" || h === undefined) return;
          const pi = h.engine.harness();
          pi.resume();
          await pi.waitForIdle(BG);
        },
      },
    });
    harnesses.push(h);
    await h.engine.start();
    expect(h.runs).toHaveLength(0);
    // A rerun would find no live turn and say so; the model must read the interruption instead.
    expect(toolResults(h.db, convOf(h))).toMatchObject([
      { status: "interrupted", text: INTERRUPTED },
    ]);
  });
});

describe("T39(c) a done call whose result Pi never wrote", () => {
  test("T39(c) one tool_result row after the restart", async () => {
    const { h } = await crashed({ action: "turn", kill: "ran" }, (_, f) =>
      f.reply(tarsCall("tu1", runArgv("weather"))),
    );
    const rows = all<{ n: number }>(
      h.db,
      "SELECT COUNT(*) AS n FROM items WHERE kind = 'tool_result'",
    );
    expect(rows[0]?.n).toBe(1);
  });
});

describe("T23 the windows of a turn's creation", () => {
  const points = ["A", "B1", "B2", "B3", "B4"] as const;
  for (const kill of points)
    test(`T23 killed after ${kill}: no second model request; the requestId gives the same turn`, async () => {
      const { h, requests } = await crashed(
        { action: "turn", kill, requestId: "req-T23" },
        (_, f) => f.reply(text("never")),
      );
      if (kill !== "B3" && kill !== "B4") expect(requests).toBe(0);
      const turns = all<{ id: string; state: string; pi_entry_start: number | null }>(
        h.db,
        "SELECT id, state, pi_entry_start FROM turns",
      );
      expect(turns).toHaveLength(1);
      expect(turns[0]?.state).toBe("interrupted");
      const again = ended(await h.turn("hi", { requestId: "req-T23" }));
      expect(again).toMatchObject({ turnId: turns[0]?.id, state: "interrupted" });
      expect(h.fake.messages()).toHaveLength(requests);
      const entries = all<{ n: number }>(h.db, "SELECT COUNT(*) AS n FROM pi_entries")[0]?.n ?? 0;
      if (kill === "A" || kill === "B1" || kill === "B2") expect(entries).toBe(0);
      if (kill === "B1")
        expect(all(h.db, "SELECT pi_conv_id FROM conversations")).toEqual([{ pi_conv_id: null }]);
      if (kill === "B3" || kill === "B4") {
        // start() found the input entry by the exact requestId and projected it to this turn.
        expect(turns[0]?.pi_entry_start).not.toBeNull();
        const user = readItems(h.db, convOf(h)).find((i) => i.kind === "user");
        expect(user?.turnId).toBe(turns[0]?.id as string);
      }
    });
});

describe("T35(b) a start entry recorded only by start()", () => {
  test("T35(b) killed between B3 and B4: start() finds the input by requestId, its rows are the turn's", async () => {
    fake = startFakeAnthropic();
    const home = piHome(fake.url);
    const first = await piHarness({ home: home.home, fake });
    fake.reply(text("one"));
    const one = ended(await first.turn("first"));
    await first.stop();
    fake.reply(text("never"));
    const child = await runChild(home, fake, {
      action: "turn",
      kill: "B3",
      convId: one.convId,
      text: "second",
    });
    expect(child.signal).toBe("SIGKILL");
    const h = await piHarness({ home: home.home, fake });
    harnesses.push(h);
    const turns = all<{ id: string; s: number | null }>(
      h.db,
      "SELECT id, pi_entry_start AS s FROM turns ORDER BY started_at, id",
    );
    expect(turns).toHaveLength(2);
    expect(turns[1]?.s).not.toBeNull();
    const items = readItems(h.db, one.convId);
    for (const i of items)
      expect(i.turnId).toBe(
        i.seq < (items.find((x) => x.turnId === turns[1]?.id)?.seq ?? 0)
          ? one.turnId
          : (turns[1]?.id as string),
      );
    expect(
      items.find((i) => i.kind === "user" && (i.body as { text: string }).text === "second")
        ?.turnId,
    ).toBe(turns[1]?.id as string);
  });
});
