// reconcile settles an approved call as never run. That holds only if no path starts the child
// while the call is still approved: here the child itself reads its row from agent.db.
import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import * as approvals from "../../../src/features/agent/approvals.ts";
import type { TurnOutcome } from "../../../src/features/agent/engine.ts";
import { readItems } from "../../../src/features/agent/store.ts";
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
  const path = join(tempHome(), "child.ts");
  writeFileSync(
    path,
    [
      'import { Database } from "bun:sqlite";',
      "const db = new Database(`${process.env.TARS_DATA_DIR}/agent/agent.db`, { readonly: true });",
      'const rows = db.query("SELECT state FROM tool_calls ORDER BY rowid").all();',
      "console.log(`STATES ${JSON.stringify(rows.map((r) => r.state))}`);",
    ].join("\n"),
  );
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
  const h = await engineHarness({ selfCommand: [process.execPath, CHILD] });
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
async function call(h: EngineHarness, name: string, convId?: string) {
  h.fake.reply(tarsCall(`tu${++calls}`, ["script", "run", name, "--", "x"]), text("好"));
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
  const result = readItems(h.db, out.convId)
    .flatMap((i) => (i.kind === "tool_result" ? [i.body] : []))
    .at(-1);
  return { convId: out.convId, text: result?.text ?? "" };
}

/** The states the child saw, oldest call first; the last is its own. */
const seen = (text: string) => JSON.parse(/STATES (\[.*\])/.exec(text)?.[1] ?? "null") as string[];

describe("the child starts only after its call is running", () => {
  test("a free call", async () => {
    const h = await harness();
    expect(seen((await call(h, "free-read")).text)).toEqual(["running"]);
  });

  test("a call the owner approved on a card", async () => {
    const h = await harness();
    approvals.setMode(h.db, "manual", TEST_NOW);
    const r = await call(h, "writer");
    expect(h.frontend.approvals).toHaveLength(1);
    expect(seen(r.text)).toEqual(["running"]);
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
    expect(seen(again.text)).toEqual(["done", "running"]);
  });
});
