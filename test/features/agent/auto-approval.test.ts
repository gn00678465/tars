// M5 story 3: the page's Auto mode. Auto lets an action the owner already approved in the same
// conversation (the same argv hash) run without a card; an action that writes outside still asks.
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as approvals from "../../../src/features/agent/approvals.ts";
import type { TurnOutcome } from "../../../src/features/agent/core/engine.ts";
import { readItems } from "../../../src/features/agent/store.ts";
import { wireLookup } from "../../../src/features/serve/wire.ts";
import { tarsCall, text } from "../../fakes/anthropic.ts";
import { scriptFields, TEST_NOW, tempHome } from "../../helpers.ts";
import { installSample, sampleScript } from "../script/sample.ts";
import { engineHarness, MODEL_ID, type EngineHarness } from "./engine-fixture.ts";

const harnesses: EngineHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.stop();
});

const VERSION = "0123456789abcdef";
const RAN = (() => {
  const path = join(tempHome(), "fake-tars");
  writeFileSync(path, '#!/bin/sh\necho "ran $*"\n', { mode: 0o755 });
  return path;
})();

async function harness(via: "remote" | "tty" = "remote"): Promise<EngineHarness> {
  const h = await engineHarness({ selfCommand: [RAN] });
  harnesses.push(h);
  Object.assign(h.frontend, { via });
  h.frontend.answer = async () => "approved";
  for (const [name, effects, secret, domains] of [
    ["note", "local-write", undefined, '["api.example.com"]'],
    ["push", "external-write", undefined, '["api.example.com"]'],
    ["fetch", "local-write", "demo-key", '["api.example.com"]'],
    // Two hosts: a read-only script with one exact host runs with no card at all.
    ["lookup", "read-only", "demo-key", '["api.example.com", "maps.example.com"]'],
  ] as const)
    installSample(
      h.paths.scripts,
      name,
      sampleScript({
        name,
        tarsLines: [
          `name = "${name}"`,
          'summary = "記一筆"',
          ...(secret === undefined ? [] : [`secret = "${secret}"`]),
          `domains = ${domains}`,
          `effects = "${effects}"`,
          'args = "--city <名稱>"',
          'outputs = "一行 JSON"',
          'exit = { 0 = "成功" }',
        ],
      }),
      VERSION,
    );
  return h;
}

let calls = 0;
/** One turn whose model calls tars with this argv once. */
async function call(h: EngineHarness, argv: string[], convId?: string) {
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
  const results = readItems(h.db, out.convId).flatMap((i) =>
    i.kind === "tool_result" ? [i.body.status] : [],
  );
  return { convId: out.convId, status: results.at(-1) };
}

const run = (name: string, city = "Taipei") => ["script", "run", name, "--", "--city", city];
const rows = (db: Database) =>
  db
    .query("SELECT id, state, decided_via, auto_basis FROM approvals ORDER BY created_at, rowid")
    .all() as { id: string; state: string; decided_via: string; auto_basis: string | null }[];
const auto = (h: EngineHarness) => approvals.setMode(h.db, "auto", TEST_NOW);

describe("Auto mode (M5 story 3)", () => {
  test("Manual, the default: the same action asks every time, as before", async () => {
    const h = await harness();
    expect(approvals.mode(h.db)).toBe("manual");
    const { convId } = await call(h, run("note"));
    expect((await call(h, run("note"), convId)).status).toBe("done");
    expect(h.frontend.approvals).toHaveLength(2);
    expect(rows(h.db).map((r) => [r.state, r.decided_via, r.auto_basis])).toEqual([
      ["approved", "remote", null],
      ["approved", "remote", null],
    ]);
  });

  test("Auto: the same argv approved before in this conversation runs with no card, recorded as auto on that approval", async () => {
    const h = await harness();
    auto(h);
    const { convId } = await call(h, run("note"));
    expect(h.frontend.approvals).toHaveLength(1);
    expect((await call(h, run("note"), convId)).status).toBe("done");
    expect((await call(h, run("note"), convId)).status).toBe("done");
    expect(h.frontend.approvals).toHaveLength(1);
    const [first, ...rest] = rows(h.db);
    if (first === undefined) throw new Error("no approval");
    expect(first).toMatchObject({ state: "approved", decided_via: "remote", auto_basis: null });
    // Both rely on the owner's own approval, not on the auto one before them.
    expect(rest.map((r) => [r.state, r.decided_via, r.auto_basis])).toEqual([
      ["approved", "auto", first.id],
      ["approved", "auto", first.id],
    ]);
  });

  test("Auto: the same words for another version of the script are a new action and ask", async () => {
    const h = await harness();
    auto(h);
    const { convId } = await call(h, run("note"));
    // The script approved again, as an update makes it: current points at a new version.
    const dir = join(h.paths.scripts, "library", "note");
    const next = "fedcba9876543210";
    mkdirSync(join(dir, "versions", next), { recursive: true });
    writeFileSync(
      join(dir, "versions", next, "script.py"),
      sampleScript({
        name: "note",
        tarsLines: [
          'name = "note"',
          'summary = "記一筆"',
          'domains = ["api.example.com"]',
          'effects = "local-write"',
          'args = "--city <名稱>"',
          'outputs = "一行 JSON"',
          'exit = { 0 = "成功" }',
        ],
      }),
    );
    unlinkSync(join(dir, "current"));
    symlinkSync(join("versions", next), join(dir, "current"));
    await call(h, run("note"), convId);
    expect(h.frontend.approvals.map((a) => scriptFields(a.fields).version)).toEqual([
      VERSION,
      next,
    ]);
    expect(rows(h.db).map((r) => r.decided_via)).toEqual(["remote", "remote"]);
  });

  test("the page is told which call Auto let run, and on which approval; a card's call says nothing", async () => {
    const h = await harness();
    auto(h);
    const { convId } = await call(h, run("note"));
    await call(h, run("note"), convId);
    const [first, second] = rows(h.db);
    const callOf = (id: string | undefined) =>
      (
        h.db.query("SELECT tool_call_id AS c FROM approvals WHERE id = ?").get(id ?? "") as {
          c: string;
        }
      ).c;
    const lookup = wireLookup(h.db);
    expect(lookup.autoBasis(callOf(second?.id))).toBe(first?.id);
    expect(lookup.autoBasis(callOf(first?.id))).toBeUndefined();
  });

  test("Auto: other arguments are a new action and ask", async () => {
    const h = await harness();
    auto(h);
    const { convId } = await call(h, run("note"));
    await call(h, run("note", "Tainan"), convId);
    expect(h.frontend.approvals).toHaveLength(2);
    expect(rows(h.db).every((r) => r.auto_basis === null)).toBe(true);
  });

  test("Auto: an external-write action with the same argv hash still asks (writing outside always asks)", async () => {
    const h = await harness();
    auto(h);
    const { convId } = await call(h, run("push"));
    await call(h, run("push"), convId);
    expect(h.frontend.approvals).toHaveLength(2);
    expect(rows(h.db).map((r) => r.decided_via)).toEqual(["remote", "remote"]);
  });

  test.each(["fetch", "lookup"])(
    "Auto: %s uses a key (it may spend money): the same argv hash still asks",
    async (name) => {
      const h = await harness();
      auto(h);
      const { convId } = await call(h, run(name));
      await call(h, run(name), convId);
      expect(h.frontend.approvals).toHaveLength(2);
      expect(scriptFields(h.frontend.approvals[0]?.fields).secret).toBe("demo-key");
      expect(rows(h.db).map((r) => r.decided_via)).toEqual(["remote", "remote"]);
    },
  );

  // The decisions are made in Manual (in Auto the second same action would not ask), then Auto.
  test.each([
    [["approved", "denied"], 3],
    [["denied", "approved"], 2],
    [["approved", "denied", "approved"], 3],
  ] as const)(
    "Auto: the last decision counts: after %j in Manual, the same action in Auto makes %i cards in all",
    async (answers, cards) => {
      const h = await harness();
      let convId: string | undefined;
      for (const a of answers) {
        h.frontend.answer = async () => a;
        convId = (await call(h, run("note"), convId)).convId;
      }
      auto(h);
      h.frontend.answer = async () => "approved";
      await call(h, run("note"), convId);
      expect(h.frontend.approvals).toHaveLength(cards);
      const all = rows(h.db);
      const last = all.at(-1);
      if (cards === answers.length) {
        // Auto's row relies on the latest approval, not on one a denial took back.
        const approved = all.filter((r) => r.decided_via === "remote" && r.state === "approved");
        expect(last).toMatchObject({ decided_via: "auto", auto_basis: approved.at(-1)?.id });
      } else expect(last?.decided_via).toBe("remote");
    },
  );

  test("Auto: an approval that expired after one approved takes it back", async () => {
    const h = await harness();
    const { convId } = await call(h, run("note"));
    // The owner answers only after the gate woke at expires_at and expired the card.
    h.frontend.answer = async () => {
      await h.timers.advance(601_000);
      return "approved";
    };
    await call(h, run("note"), convId);
    expect(rows(h.db).map((r) => r.state)).toEqual(["approved", "expired"]);
    auto(h);
    h.frontend.answer = async () => "approved";
    await call(h, run("note"), convId);
    expect(h.frontend.approvals).toHaveLength(3);
  });

  test("Auto: an action refused (off the whitelist) is refused every time, no approval made", async () => {
    const h = await harness();
    auto(h);
    const { convId, status } = await call(h, ["rm", "-rf", "/"]);
    expect(status).toBe("refused");
    expect((await call(h, ["rm", "-rf", "/"], convId)).status).toBe("refused");
    expect(h.frontend.approvals).toHaveLength(0);
    expect(rows(h.db)).toEqual([]);
  });

  test("Auto: an approval from another conversation does not count", async () => {
    const h = await harness();
    auto(h);
    await call(h, run("note"));
    await call(h, run("note"));
    expect(h.frontend.approvals).toHaveLength(2);
    expect(rows(h.db).map((r) => r.decided_via)).toEqual(["remote", "remote"]);
  });

  test("Auto: a denied action is not a basis; asked again", async () => {
    const h = await harness();
    auto(h);
    h.frontend.answer = async () => "denied";
    const { convId } = await call(h, run("note"));
    h.frontend.answer = async () => "approved";
    await call(h, run("note"), convId);
    expect(h.frontend.approvals).toHaveLength(2);
    expect(rows(h.db).map((r) => r.state)).toEqual(["denied", "approved"]);
  });

  test("Auto is the page's: the terminal's tars chat still asks", async () => {
    const h = await harness("tty");
    auto(h);
    const { convId } = await call(h, run("note"));
    await call(h, run("note"), convId);
    expect(h.frontend.approvals).toHaveLength(2);
  });

  test("the mode is in agent.db: after a restart Auto is still on and still applies", async () => {
    const h = await harness();
    auto(h);
    const { convId } = await call(h, run("note"));
    await h.restart();
    expect(approvals.mode(h.db)).toBe("auto");
    await call(h, run("note"), convId);
    expect(h.frontend.approvals).toHaveLength(1);
    expect(rows(h.db).map((r) => r.decided_via)).toEqual(["remote", "auto"]);
  });

  test("only a person's approval is a basis: Auto's own rows are not", async () => {
    const h = await harness();
    auto(h);
    const { convId } = await call(h, run("note"));
    const [first] = rows(h.db);
    const fields = JSON.parse(
      (h.db.query("SELECT fields FROM approvals").get() as { fields: string }).fields,
    );
    expect(approvals.basisFor(h.db, convId, fields)).toBe(first?.id);
    // The owner's row as if Auto had written it: nothing a person approved is left.
    h.db.run("UPDATE approvals SET decided_via = 'auto', auto_basis = id");
    expect(approvals.basisFor(h.db, convId, fields)).toBeUndefined();
  });

  test("each switch is recorded once; switching to the mode already on records nothing", async () => {
    const h = await harness();
    expect(approvals.setMode(h.db, "manual", 1)).toBe(false);
    expect(approvals.setMode(h.db, "auto", 2)).toBe(true);
    expect(approvals.setMode(h.db, "auto", 3)).toBe(false);
    expect(approvals.setMode(h.db, "manual", 4)).toBe(true);
    expect(h.db.query("SELECT at, mode, via FROM approval_modes ORDER BY id").all()).toEqual([
      { at: 2, mode: "auto", via: "remote" },
      { at: 4, mode: "manual", via: "remote" },
    ]);
    expect(approvals.mode(h.db)).toBe("manual");
  });
});
