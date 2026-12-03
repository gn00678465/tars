// M5 G1, G3b, G4: each script run gets a TARS_IDEMPOTENCY_KEY of its own, except a run of the
// same action after one whose end is unknown (interrupted, timed out, killed by a signal) with no
// done since: that run reuses the key, and its card always asks, Auto or not.
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as approvals from "../../../src/features/agent/approvals.ts";
import { CONFIG_TEMPLATE } from "../../../src/features/agent/config.ts";
import type { TurnOutcome } from "../../../src/features/agent/core/engine.ts";
import { REFUSE_NOTE, REUSED_NOTE } from "../../../src/features/agent/idempotency.ts";
import { readItems } from "../../../src/features/agent/store.ts";
import { tarsCall, text } from "../../fakes/anthropic.ts";
import { scriptFields, TEST_NOW, tempHome } from "../../helpers.ts";
import { installSample, sampleScript } from "../script/sample.ts";
import { engineHarness, MODEL_ID, type EngineHarness } from "./engine-fixture.ts";

const harnesses: EngineHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.stop();
});

const VERSION = "0123456789abcdef";
const dir = tempHome();
/** Each run's key, one a line, as the child got it. */
const KEYS = join(dir, "keys");
/** The exit code the next run ends with. */
const EXIT = join(dir, "exit");
const FAKE = join(dir, "fake-tars");
writeFileSync(
  FAKE,
  `#!/bin/sh\necho "\${TARS_IDEMPOTENCY_KEY:-none}" >> '${KEYS}'\necho ran\nexit "$(cat '${EXIT}')"\n`,
  { mode: 0o755 },
);
const keys = () => readFileSync(KEYS, "utf8").trim().split("\n");

const LISTED = '\n[chat.auto_subcommands]\nledger = ["query"]\n';

async function harness(): Promise<EngineHarness> {
  writeFileSync(KEYS, "");
  writeFileSync(EXIT, "0");
  const h = await engineHarness({
    selfCommand: [FAKE],
    config: CONFIG_TEMPLATE.replace("\n[wiki]", `${LISTED}\n[wiki]`),
  });
  harnesses.push(h);
  Object.assign(h.frontend, { via: "remote" });
  h.frontend.answer = async () => "approved";
  for (const [name, effects, secret, domains] of [
    ["push", "external-write", undefined, '["api.example.com"]'],
    ["note", "local-write", undefined, '["api.example.com"]'],
    ["ledger", "external-write", "ledger", '["api.example.com"]'],
    // Read-only with a key: a card, so a key worth keeping, if it wrote.
    ["reader", "read-only", "ledger", '["api.example.com"]'],
    // One exact host and read-only: no card at all.
    ["weather", "read-only", undefined, '["api.example.com"]'],
  ] as const)
    installSample(
      h.paths.scripts,
      name,
      sampleScript({
        name,
        tarsLines: [
          `name = "${name}"`,
          'summary = "做一件事"',
          ...(secret === undefined ? [] : [`secret = "${secret}"`]),
          `domains = ${domains}`,
          `effects = "${effects}"`,
          'args = "add --what <事> | query --what <事>"',
          'outputs = "一行 JSON"',
          'exit = { 0 = "成功" }',
          ...(name === "push" ? ["[tool.tars.cards]", 'add = "新增 {what}"'] : []),
        ],
      }),
      VERSION,
    );
  return h;
}

let calls = 0;
/** One turn whose model calls tars once; the run ends with `exit`. */
async function call(h: EngineHarness, argv: string[], exit: number, convId?: string) {
  writeFileSync(EXIT, String(exit));
  h.fake.reply(tarsCall(`tu${++calls}`, argv), text("好"));
  const out: TurnOutcome = await h.engine.runTurn(
    {
      provider: "anthropic",
      model: MODEL_ID,
      effort: "medium",
      text: "做",
      ...(convId === undefined ? {} : { convId }),
    },
    h.frontend,
    new AbortController().signal,
  );
  if (out.kind !== "ended") throw new Error(JSON.stringify(out));
  const result = readItems(h.db, out.convId).flatMap((i) =>
    i.kind === "tool_result" ? [i.body] : [],
  );
  return { convId: out.convId, result: result.at(-1) };
}

const run = (name: string, sub = "add", what = "午餐") => [
  "script",
  "run",
  name,
  "--",
  sub,
  "--what",
  what,
];
const cards = (h: EngineHarness) =>
  h.frontend.approvals.map((a) => scriptFields(a.fields).actionText);
const HEAD = `${REUSED_NOTE}；${REFUSE_NOTE}。`;
/** A crash after the run started, as reconcile leaves it: the last call is interrupted. */
const crashed = (h: EngineHarness) =>
  h.db.run(
    "UPDATE tool_calls SET state = 'interrupted' WHERE rowid = (SELECT MAX(rowid) FROM tool_calls)",
  );

describe("the run's key (G1)", () => {
  test("each run gets a key of its own, 32 hex, and the child gets it", async () => {
    const h = await harness();
    const { convId } = await call(h, run("push"), 0);
    await call(h, run("push"), 0, convId);
    const [a, b] = keys();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(b).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
    const stored = h.db
      .query("SELECT idempotency_key AS k FROM tool_calls ORDER BY rowid")
      .all() as { k: string }[];
    expect(stored.map((r) => r.k)).toEqual(keys());
  });

  test("after a timeout (124) the same action reuses the key; its card says so", async () => {
    const h = await harness();
    const first = await call(h, run("push"), 124);
    expect(first.result?.status).toBe("interrupted");
    expect(first.result?.text).toStartWith("結果不明：執行逾時");
    await call(h, run("push"), 0, first.convId);
    const [a, b] = keys();
    expect(b).toBe(a);
    expect(cards(h)).toEqual(["新增 「午餐」", `${HEAD}本次：新增 「午餐」`]);
  });

  test("after a signal (128+9) too; after the done that follows, a key of its own again", async () => {
    const h = await harness();
    const { convId } = await call(h, run("push"), 137);
    await call(h, run("push"), 0, convId);
    await call(h, run("push"), 0, convId);
    const [a, b, c] = keys();
    expect(b).toBe(a);
    expect(c).not.toBe(a);
  });

  test("a failure after the unknown end keeps the key: only a done ends it", async () => {
    const h = await harness();
    const { convId } = await call(h, run("push"), 124);
    expect((await call(h, run("push"), 4, convId)).result?.status).toBe("failed");
    await call(h, run("push"), 0, convId);
    expect(new Set(keys()).size).toBe(1);
  });

  test("a failure alone (exit 1 or a script's own code) reuses nothing", async () => {
    const h = await harness();
    const one = await call(h, run("push"), 1);
    expect(one.result?.status).toBe("failed");
    await call(h, run("push"), 4, one.convId);
    await call(h, run("push"), 0, one.convId);
    expect(new Set(keys()).size).toBe(3);
    expect(cards(h).some((c) => c?.startsWith(REUSED_NOTE))).toBe(false);
  });

  test("other arguments, another script, another conversation: not the same action", async () => {
    const h = await harness();
    const { convId } = await call(h, run("push"), 124);
    await call(h, run("push", "add", "晚餐"), 0, convId);
    await call(h, run("note"), 0, convId);
    await call(h, run("push"), 0);
    expect(new Set(keys()).size).toBe(4);
  });

  test("a run with no card (read-only, one host) never reuses: reading again is harmless", async () => {
    const h = await harness();
    const { convId } = await call(h, run("weather", "query"), 124);
    await call(h, run("weather", "query"), 0, convId);
    const [a, b] = keys();
    expect(b).not.toBe(a);
    expect(h.frontend.approvals).toHaveLength(0);
  });

  test("an approval left from before the key (no action_hash) reuses nothing", async () => {
    const h = await harness();
    const { convId } = await call(h, run("push"), 124);
    h.db.run("UPDATE tool_calls SET action_hash = NULL, idempotency_key = NULL");
    await call(h, run("push"), 0, convId);
    const [a, b] = keys();
    expect(b).not.toBe(a);
  });
});

// M5 D4: only a script that writes outside may have written before it stopped.
describe("an unknown end is only an external-write run's (D4)", () => {
  test.each([
    ["local-write", "note", "add"],
    ["read-only with a card (a key)", "reader", "query"],
    ["read-only with no card", "weather", "query"],
  ])(
    "%s: a timeout is failed, said as before, and the next run gets its own key",
    async (_what, name, sub) => {
      const h = await harness();
      const first = await call(h, run(name, sub), 124);
      expect(first.result?.status).toBe("failed");
      expect(first.result?.text).toStartWith("exit 124\n");
      await call(h, run(name, sub), 0, first.convId);
      const [a, b] = keys();
      expect(b).not.toBe(a);
      expect(cards(h).some((c) => c?.startsWith(REUSED_NOTE))).toBe(false);
    },
  );

  // M5 E2: the owner listed the subcommand as one that only reads, so its end is not unknown.
  test.each([124, 137])(
    "a listed read-only subcommand of an external-write script: exit %d is failed, said as before",
    async (exit) => {
      const h = await harness();
      const first = await call(h, run("ledger", "query"), exit);
      expect(first.result?.status).toBe("failed");
      expect(first.result?.text).toStartWith(`exit ${exit}\n`);
      await call(h, run("ledger", "query"), 0, first.convId);
      const [a, b] = keys();
      expect(b).not.toBe(a);
    },
  );

  test("an external-write run killed by a signal is unknown", async () => {
    const h = await harness();
    const r = await call(h, run("push"), 137);
    expect(r.result?.status).toBe("interrupted");
    expect(r.result?.text).toStartWith("結果不明：執行被訊號 9 結束");
  });
});

describe("a reused key always asks (G3b)", () => {
  test("under Auto the reused key's card is shown: an external-write run is never Auto's", async () => {
    const h = await harness();
    approvals.setMode(h.db, "auto", TEST_NOW);
    const { convId } = await call(h, run("push"), 0);
    crashed(h);
    await call(h, run("push"), 0, convId);
    expect(h.frontend.approvals).toHaveLength(2);
    expect(cards(h)[1]).toBe(`${HEAD}本次：新增 「午餐」`);
    const [first, second] = keys();
    expect(second).toBe(first);
  });

  // M5 E3: a cut-off run (a crash as reconcile leaves it, or the owner's stop) whose writes stay
  // on this machine was not seen by any service: the next one gets its own key and no reuse card.
  test("a local-write run cut off reuses nothing: Auto runs it again on the earlier approval", async () => {
    const h = await harness();
    approvals.setMode(h.db, "auto", TEST_NOW);
    const { convId } = await call(h, run("note"), 0);
    await call(h, run("note"), 0, convId);
    crashed(h);
    await call(h, run("note"), 0, convId);
    expect(h.frontend.approvals).toHaveLength(1);
    const [, second, third] = keys();
    expect(third).not.toBe(second);
  });

  test("in Manual, a cut-off local-write run's next card has no reuse line", async () => {
    const h = await harness();
    const { convId } = await call(h, run("note"), 0);
    crashed(h);
    await call(h, run("note"), 0, convId);
    expect(cards(h).some((c) => c?.startsWith(REUSED_NOTE))).toBe(false);
    const [a, b] = keys();
    expect(b).not.toBe(a);
  });

  // M5 D3: the owner checked that a listed subcommand only reads; reading again needs no old key.
  test("a subcommand on the owner's read-only list reuses nothing: Auto lets it run as listed", async () => {
    const h = await harness();
    approvals.setMode(h.db, "auto", TEST_NOW);
    const { convId } = await call(h, run("ledger", "query"), 124);
    await call(h, run("ledger", "query"), 0, convId);
    expect(h.frontend.approvals).toHaveLength(0);
    const [a, b] = keys();
    expect(b).not.toBe(a);
  });

  test("a listed subcommand cut off (a crash, the owner's stop) reuses nothing either", async () => {
    const h = await harness();
    approvals.setMode(h.db, "auto", TEST_NOW);
    const { convId } = await call(h, run("ledger", "query"), 0);
    crashed(h);
    await call(h, run("ledger", "query"), 0, convId);
    expect(h.frontend.approvals).toHaveLength(0);
    const [a, b] = keys();
    expect(b).not.toBe(a);
  });

  test("in Manual too: the card asks as ever, with no reuse line and a key of its own", async () => {
    const h = await harness();
    const { convId } = await call(h, run("ledger", "query"), 124);
    await call(h, run("ledger", "query"), 0, convId);
    expect(cards(h).some((c) => c?.startsWith(REUSED_NOTE))).toBe(false);
    const [a, b] = keys();
    expect(b).not.toBe(a);
  });

  // M5 D1: a no is the owner saying they know how the unknown run ended.
  test("the owner's no to a reused key's card ends the reuse: the next run gets its own key and an ordinary card", async () => {
    const h = await harness();
    const { convId } = await call(h, run("push"), 124);
    h.frontend.answer = async () => "denied";
    expect((await call(h, run("push"), 0, convId)).result?.status).toBe("denied");
    h.frontend.answer = async () => "approved";
    await call(h, run("push"), 0, convId);
    const [a, b] = keys();
    expect(b).not.toBe(a);
    expect(cards(h)).toEqual(["新增 「午餐」", `${HEAD}本次：新增 「午餐」`, "新增 「午餐」"]);
  });

  test("an unknown end after that starts a reuse of its own key", async () => {
    const h = await harness();
    const { convId } = await call(h, run("push"), 124);
    h.frontend.answer = async () => "denied";
    await call(h, run("push"), 0, convId);
    h.frontend.answer = async () => "approved";
    await call(h, run("push"), 137, convId);
    await call(h, run("push"), 0, convId);
    const [a, b, c] = keys();
    expect(b).not.toBe(a);
    expect(c).toBe(b);
  });

  test.each([
    ["an expiry", "expired"],
    ["no terminal to ask on (recorded as denied, not the owner's no)", "unanswered"],
  ] as const)("%s ends nothing: the next run still reuses the key", async (_what, answer) => {
    const h = await harness();
    const { convId } = await call(h, run("push"), 124);
    // Nobody answers an expiring card: the gate wakes at expires_at and expires it (contract 7).
    h.frontend.answer = async () => {
      if (answer === "unanswered") return answer;
      await h.timers.advance(600_000);
      return "ignored";
    };
    const second = await call(h, run("push"), 0, convId);
    expect(second.result?.status).toBe(answer === "expired" ? "expired" : "denied");
    h.frontend.answer = async () => "approved";
    await call(h, run("push"), 0, convId);
    expect(keys()).toHaveLength(2);
    const [a, b] = keys();
    expect(b).toBe(a);
    expect(cards(h)[2]).toStartWith(HEAD);
  });

  test("the reuse line keeps both notes when the action is too long for the card", async () => {
    const h = await harness();
    // Three 40-character values: the action alone fits, behind the two notes it does not.
    const long = ["script", "run", "push", "--", "add"];
    for (const c of "甲乙丙") long.push("--what", c.repeat(40));
    const { convId } = await call(h, long, 124);
    await call(h, long, 0, convId);
    const [plain, line] = cards(h) as [string, string];
    expect(plain.length).toBeLessThanOrEqual(200);
    expect(HEAD.length + "本次：".length + plain.length).toBeGreaterThan(200);
    expect(line).toBe(`${HEAD}本次動作見細節`);
  });
});
