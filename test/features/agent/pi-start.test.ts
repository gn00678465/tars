// start() after a dead process (contract 8): the quarantine, and conversations whose content is gone.
import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { CONFIG_TEMPLATE } from "../../../src/features/agent/config.ts";
import {
  QUARANTINE_POLL_MS,
  START_ABORT_WAIT_MS,
} from "../../../src/features/agent/core/engine.ts";
import { deleteCommand } from "../../../src/features/agent/delete-command.ts";
import { INTERRUPTED } from "../../../src/features/agent/reconcile.ts";
import { readItems } from "../../../src/features/agent/store.ts";
import { startFakeAnthropic, tarsCall, text, type FakeAnthropic } from "../../fakes/anthropic.ts";
import { fakeSecrets, testDeps, TEST_NOW } from "../../helpers.ts";
import {
  addScript,
  all,
  ended,
  piHarness,
  piHome,
  runArgv,
  runChild,
  type PiHarness,
  type PiHarnessOptions,
  type PiHome,
} from "./pi-fixture.ts";

const fakes: FakeAnthropic[] = [];
const harnesses: PiHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.stop();
  for (const f of fakes.splice(0)) await f.stop();
});

/**
 * A child dies with two turns running: B waits on the model, A's tars run is in its child.
 * Returns this process's harness on the same files, not started.
 */
async function deadWithTwo(opts: PiHarnessOptions = {}) {
  const fake = startFakeAnthropic();
  fakes.push(fake);
  const home = piHome(fake.url);
  addScript(home, "weather", "read-only");
  fake.reply({ kind: "hang" }, tarsCall("tu1", runArgv("weather")));
  const child = await runChild(home, fake, {
    action: "turn",
    kill: "running",
    text: "A",
    parallel: "B",
  });
  expect(child).toMatchObject({ signal: "SIGKILL" });
  const h = await piHarness({ ...opts, home: home.home, fake, start: false });
  harnesses.push(h);
  const A = all<{ conv_id: string }>(h.db, "SELECT conv_id FROM tool_calls")[0]?.conv_id ?? "";
  const B = all<{ id: string }>(h.db, "SELECT id FROM conversations WHERE id != ?", A)[0]?.id ?? "";
  return { h, home, fake, A, B };
}

const errorRows = (h: PiHarness, convId: string) =>
  readItems(h.db, convId).filter((i) => i.kind === "error");

describe("T38 the quarantine of start()", () => {
  test("T38(a)(c) an abort that outlasts the wait: quarantined, busy, then released in order", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const { h, A, B } = await deadWithTwo({
      engine: { faults: async (at) => (at === "lost" ? held : undefined) },
    });
    expect(A).not.toBe("");
    expect(B).not.toBe("");
    const started = h.engine.start();
    await new Promise((r) => setTimeout(r, 100));
    await h.timers.advance(START_ABORT_WAIT_MS);
    const report = await started;
    expect(report.quarantined).toEqual([A]);
    expect(h.engine.quarantined()).toEqual([A]);
    // At start()'s return: B, not quarantined, has its error row; A has none yet.
    expect(errorRows(h, B)).toHaveLength(1);
    expect(errorRows(h, A)).toHaveLength(0);
    expect(await h.turn("again", { convId: A })).toMatchObject({
      kind: "rejected",
      reason: "busy",
    });
    h.fake.reply(text("B is fine"));
    expect(ended(await h.turn("again", { convId: B })).state).toBe("completed");

    // The abort finishes late: Pi writes the result, the next poll lifts the quarantine.
    release();
    await new Promise((r) => setTimeout(r, 100));
    await h.timers.advance(QUARANTINE_POLL_MS);
    await new Promise((r) => setTimeout(r, 50));
    expect(h.engine.quarantined()).toEqual([]);
    const items = readItems(h.db, A);
    const result = items.find((i) => i.kind === "tool_result");
    const errors = errorRows(h, A);
    expect(errors).toHaveLength(1);
    expect(result?.body).toMatchObject({ status: "interrupted", text: INTERRUPTED });
    expect(result?.seq as number).toBeLessThan(errors[0]?.seq as number);
    h.fake.reply(text("A is back"));
    expect(ended(await h.turn("again", { convId: A })).state).toBe("completed");
  });

  test("T38(b) a task in an owned Pi conversation quarantines the root's tars conversation", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const { h, A } = await deadWithTwo({
      engine: { faults: async (at) => (at === "lost" ? held : undefined) },
    });
    // A Pi conversation owned by A's, with a running task of its own.
    const piA = all<{ pi_conv_id: number }>(
      h.db,
      "SELECT pi_conv_id FROM conversations WHERE id = ?",
      A,
    )[0]?.pi_conv_id as number;
    const conv = all<{ record: string }>(
      h.db,
      "SELECT record FROM pi_conversations WHERE id = ?",
      piA,
    )[0];
    const child = 9000;
    const record = { ...JSON.parse(conv?.record ?? "{}"), id: child, ownerConversationId: piA };
    h.db.run(
      "INSERT INTO pi_conversations (id, owner_conversation_id, owner_task_id, record) VALUES (?, ?, NULL, ?)",
      [child, piA, JSON.stringify(record)],
    );
    h.db.run("UPDATE pi_tasks SET conversation_id = ? WHERE json_extract(kind, '$') = 'pi.tool'", [
      child,
    ]);
    const started = h.engine.start();
    await new Promise((r) => setTimeout(r, 100));
    await h.timers.advance(START_ABORT_WAIT_MS);
    const report = await started.catch((err: unknown) => ({ quarantined: [String(err)] }));
    release();
    expect(report.quarantined).toEqual([A]);
  });

  test("T38(d) inspect throws: start() throws", async () => {
    const { h } = await deadWithTwo({
      engine: {
        faults: (at) => {
          if (at === "inspect") throw new Error("inspect failed");
        },
      },
    });
    await expect(h.engine.start()).rejects.toThrow("inspect failed");
  });

  test("T38(e) a task of a Pi conversation no tars conversation links blocks nothing", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const { h, A } = await deadWithTwo({
      engine: { faults: async (at) => (at === "lost" ? held : undefined) },
    });
    h.db.run("UPDATE conversations SET pi_conv_id = NULL WHERE id = ?", [A]);
    const started = h.engine.start();
    await new Promise((r) => setTimeout(r, 100));
    await h.timers.advance(START_ABORT_WAIT_MS);
    const report = await started;
    release();
    expect(report.quarantined).toEqual([]);
    expect(h.log().map((l) => l.event)).toContain("pi_abort_slow_orphan");
  });
});

describe("T37(b) a conversation whose content was deleted", () => {
  test("T37(b) start() leaves it alone; the others go on", async () => {
    const fake = startFakeAnthropic();
    fakes.push(fake);
    const home: PiHome = piHome(fake.url, {
      config: CONFIG_TEMPLATE.replace(
        /^# delete_archived_after_days = 90 .*$/m,
        "delete_archived_after_days = 30",
      ),
    });
    const first = await piHarness({ home: home.home, fake });
    fake.reply(text("a"), text("b"));
    const A = ended(await first.turn("A")).convId;
    const B = ended(await first.turn("B")).convId;
    first.db.run("UPDATE conversations SET archived_at = ? WHERE id = ?", [
      TEST_NOW - 40 * 86_400_000,
      A,
    ]);
    await first.stop();

    const d = testDeps({ env: home.env, secrets: fakeSecrets(), signals: new EventEmitter() });
    const code = await deleteCommand(
      { yes: true },
      { ...d, approveCommand: () => "", selfCommand: d.selfCommand },
      home.paths,
      async () => 1e12,
    );
    expect(code).toBe(0);

    const h = await piHarness({ home: home.home, fake });
    harnesses.push(h);
    expect(h.startReport?.quarantined).toEqual([]);
    expect(readItems(h.db, A)).toEqual([]);
    expect(h.log().some((l) => l.event === "session_unreadable" && l.conv === A)).toBe(false);
    expect(h.log().some((l) => l.event === "projection_failed")).toBe(false);
    fake.reply(text("again"));
    expect(ended(await h.turn("again", { convId: B })).state).toBe("completed");
  });
});
