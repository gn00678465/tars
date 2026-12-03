// reconcile settles an approved call as never run. That holds only if no path starts the child
// while the call is still approved: Bun.spawn is watched, and each start reads the calls' states
// from agent.db at that moment.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import * as approvals from "../../../src/features/agent/approvals.ts";
import type { TurnOutcome } from "../../../src/features/agent/core/engine.ts";
import { tarsCall, text } from "../../fakes/anthropic.ts";
import { TEST_NOW, tempHome } from "../../helpers.ts";
import { installSample, sampleScript } from "../script/sample.ts";
import { engineHarness, MODEL_ID, type EngineHarness } from "./engine-fixture.ts";

const harnesses: EngineHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.stop();
});

const VERSION = "0123456789abcdef";
const CHILD = (() => {
  const path = join(tempHome(), "child.sh");
  writeFileSync(path, "#!/bin/sh\necho ran\n", { mode: 0o755 });
  return path;
})();

function install(h: EngineHarness, name: string, lines: string[]) {
  installSample(
    h.paths.scripts,
    name,
    sampleScript({
      name,
      tarsLines: [
        `name = "${name}"`,
        'summary = "s"',
        ...lines,
        'args = "a"',
        'outputs = "JSON"',
        'exit = { 0 = "成功" }',
      ],
    }),
    VERSION,
  );
}

async function harness(): Promise<EngineHarness> {
  const h = await engineHarness({ selfCommand: [CHILD] });
  harnesses.push(h);
  Object.assign(h.frontend, { via: "remote" });
  h.frontend.answer = async () => "approved";
  install(h, "free-read", ['domains = ["api.example.com"]', 'effects = "read-only"']);
  install(h, "two-hosts", [
    'domains = ["a.example.com", "b.example.com"]',
    'effects = "read-only"',
  ]);
  install(h, "writer", ['domains = ["api.example.com"]', 'effects = "external-write"']);
  return h;
}

let calls = 0;
/** Runs one turn calling `name`; resolves to the states each spawn saw, oldest call first. */
async function call(h: EngineHarness, name: string, convId?: string) {
  h.fake.reply(tarsCall(`tu${++calls}`, ["script", "run", name, "--", "x"]), text("好"));
  const seen: string[][] = [];
  const spawn = Bun.spawn;
  const spy = spyOn(Bun, "spawn").mockImplementation(((...args: Parameters<typeof spawn>) => {
    const rows = h.db.query("SELECT state FROM tool_calls ORDER BY rowid").all() as {
      state: string;
    }[];
    seen.push(rows.map((r) => r.state));
    return spawn(...args);
  }) as typeof spawn);
  let out: TurnOutcome;
  try {
    out = await h.engine.runTurn(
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
  } finally {
    spy.mockRestore();
  }
  if (out.kind !== "ended") throw new Error(JSON.stringify(out));
  return { convId: out.convId, seen };
}

describe("every spawn finds its call already running", () => {
  test("a free call", async () => {
    const h = await harness();
    expect((await call(h, "free-read")).seen).toEqual([["running"]]);
  });

  test("a call the owner approved on a card", async () => {
    const h = await harness();
    approvals.setMode(h.db, "manual", TEST_NOW);
    const r = await call(h, "writer");
    expect(h.frontend.approvals).toHaveLength(1);
    expect(r.seen).toEqual([["running"]]);
  });

  test("a call Auto approved by itself", async () => {
    const h = await harness();
    approvals.setMode(h.db, "auto", TEST_NOW);
    const { convId } = await call(h, "two-hosts");
    const again = await call(h, "two-hosts", convId);
    expect(h.frontend.approvals).toHaveLength(1);
    expect(
      (
        h.db.query("SELECT decided_via FROM approvals ORDER BY rowid").all() as {
          decided_via: string;
        }[]
      ).map((r) => r.decided_via),
    ).toEqual(["remote", "auto"]);
    expect(again.seen).toEqual([["done", "running"]]);
  });
});
