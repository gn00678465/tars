// M5: the page's Auto runs the subcommands the owner listed in config.toml
// ([chat.auto_subcommands]) with no card and no approval before, whatever the script's effects
// and key. Anything else keeps story 3's rules.
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as approvals from "../../../src/features/agent/approvals.ts";
import { adjust } from "../../../src/features/agent/ledger.ts";
import { CONFIG_TEMPLATE, parseConfig } from "../../../src/features/agent/config.ts";
import type { TurnOutcome } from "../../../src/features/agent/core/engine.ts";
import { readItems } from "../../../src/features/agent/store.ts";
import { wireLookup } from "../../../src/features/serve/wire.ts";
import { tarsCall, text } from "../../fakes/anthropic.ts";
import { TEST_NOW, tempHome } from "../../helpers.ts";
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

const LISTED = '\n[chat.auto_subcommands]\nfava-ledger = ["query", "spending"]\n';
/** The template's [chat] table is last but for [wiki]: the list goes right after it. */
const withList = (list: string) => CONFIG_TEMPLATE.replace("\n[wiki]", `${list}\n[wiki]`);

async function harness(list = LISTED): Promise<EngineHarness> {
  const h = await engineHarness({ selfCommand: [RAN], config: withList(list) });
  harnesses.push(h);
  Object.assign(h.frontend, { via: "remote" });
  h.frontend.answer = async () => "approved";
  for (const name of ["fava-ledger", "other-ledger"])
    installSample(
      h.paths.scripts,
      name,
      sampleScript({
        name,
        tarsLines: [
          `name = "${name}"`,
          'summary = "讀寫帳本"',
          'secret = "ledger"',
          'domains = ["secret:url"]',
          'effects = "external-write"',
          'args = "query --bql <BQL> | spending --date <日> | add …"',
          'outputs = "JSON"',
          'exit = { 0 = "成功" }',
        ],
      }),
      VERSION,
    );
  return h;
}

let calls = 0;
async function call(h: EngineHarness, argv: string[], convId?: string, fullAccess?: true) {
  h.fake.reply(tarsCall(`tu${++calls}`, argv), text("好"));
  const out: TurnOutcome = await h.engine.runTurn(
    {
      provider: "anthropic",
      model: MODEL_ID,
      effort: "medium",
      text: "查",
      ...(convId === undefined ? {} : { convId }),
      ...(fullAccess === undefined ? {} : { fullAccess }),
    },
    h.frontend,
    new AbortController().signal,
  );
  if (out.kind !== "ended") throw new Error(JSON.stringify(out));
  const results = readItems(h.db, out.convId).flatMap((i) =>
    i.kind === "tool_result" ? [i.body] : [],
  );
  return { convId: out.convId, result: results.at(-1) };
}

const ledger = (...rest: string[]) => ["script", "run", "fava-ledger", ...rest];
const query = ledger("--", "query", "--bql", "SELECT sum(position)");
const rows = (db: Database) =>
  db
    .query("SELECT state, decided_via, auto_basis FROM approvals ORDER BY created_at, rowid")
    .all() as { state: string; decided_via: string; auto_basis: string | null }[];
const auto = (h: EngineHarness) => approvals.setMode(h.db, "auto", TEST_NOW);
/** Asked: a card, a person's approval and no auto row. */
const asked = (h: EngineHarness) => {
  expect(h.frontend.approvals).toHaveLength(1);
  expect(rows(h.db).map((r) => r.decided_via)).toEqual(["remote"]);
};

describe("Auto runs the owner's listed read-only subcommands (config.toml)", () => {
  test("a listed query in Auto: no card, the first time in a new conversation, recorded on the list", async () => {
    const h = await harness();
    auto(h);
    const { result } = await call(h, query);
    expect(result?.status).toBe("done");
    expect(h.frontend.approvals).toHaveLength(0);
    expect(rows(h.db)).toEqual([
      { state: "approved", decided_via: "auto", auto_basis: "allowlist:fava-ledger query" },
    ]);
    // The child is held to the version classify read (the existing --expect-version check).
    expect(result?.text).toContain(`ran script run fava-ledger --expect-version ${VERSION} `);
    const callId = (h.db.query("SELECT tool_call_id AS c FROM approvals").get() as { c: string }).c;
    expect(wireLookup(h.db).autoBasis(callId)).toBe("allowlist:fava-ledger query");
  });

  test("spending, and a --timeout before --, are listed too", async () => {
    const h = await harness();
    auto(h);
    await call(h, ledger("--timeout", "60", "--", "spending", "--date", "2026-11-26"));
    expect(h.frontend.approvals).toHaveLength(0);
    expect(rows(h.db).map((r) => r.auto_basis)).toEqual(["allowlist:fava-ledger spending"]);
  });

  test("Manual: a listed query still asks", async () => {
    const h = await harness();
    await call(h, query);
    asked(h);
  });

  test("the terminal's tars chat still asks", async () => {
    const h = await harness();
    Object.assign(h.frontend, { via: "tty" });
    auto(h);
    await call(h, query);
    expect(h.frontend.approvals).toHaveLength(1);
    expect(rows(h.db).map((r) => r.decided_via)).toEqual(["tty"]);
  });

  test.each([
    ["add, not listed", ledger("--", "add", "--amount", "100")],
    ["a prefix of a listed one's longer form", ledger("--", "query2")],
    ["a longer word starting with one", ledger("--", "querying")],
    ["the right word in another case", ledger("--", "Query")],
    ["a listed word that is not the first after --", ledger("--", "add", "query")],
    ["nothing after --", ledger("--")],
    ["add with --out, not listed", ledger("--out", "out/report", "--", "add")],
    ["another script, not listed", ["script", "run", "other-ledger", "--", "query"]],
  ])("Auto asks: %s", async (_, argv) => {
    const h = await harness();
    auto(h);
    await call(h, argv);
    asked(h);
  });

  test("a listed query with --out in Auto: no card, recorded on the list, --out read-only", async () => {
    const h = await harness();
    auto(h);
    const { result } = await call(h, ledger("--out", "out/report", "--", "query"));
    expect(h.frontend.approvals).toHaveLength(0);
    expect(rows(h.db)).toEqual([
      { state: "approved", decided_via: "auto", auto_basis: "allowlist:fava-ledger query" },
    ]);
    expect(result?.text).toMatch(/ran .* --out \S+\/out\/report --out-read-only -- query\n/);
  });

  test("Manual: a listed query with --out asks, and the person's approval leaves --out writable", async () => {
    const h = await harness();
    const { result } = await call(h, ledger("--out", "out/report", "--", "query"));
    asked(h);
    expect(result?.text).toMatch(/ran .* --out \S+\/out\/report -- query\n/);
  });

  test("full access lets a listed query with --out through before the list: --out writable", async () => {
    const h = await harness();
    auto(h);
    const { convId } = await call(h, [], undefined, true);
    const { result } = await call(h, ledger("--out", "out/report", "--", "query"), convId);
    expect(rows(h.db).map((r) => r.auto_basis)).toEqual(["full_access"]);
    expect(result?.text).toMatch(/ran .* --out \S+\/out\/report -- query\n/);
  });

  test.each([
    ["no --", ledger("query")],
    ["an option tars does not know before --", ledger("--json", "--", "query")],
  ])("refused as before, nothing approved: %s", async (_, argv) => {
    const h = await harness();
    auto(h);
    expect((await call(h, argv)).result?.status).toBe("refused");
    expect(h.frontend.approvals).toHaveLength(0);
    expect(rows(h.db)).toEqual([]);
  });

  test("a version under review is refused before any list applies", async () => {
    const h = await harness();
    auto(h);
    const dir = join(h.paths.scripts, "library", "fava-ledger");
    // current no longer resolves to an approved version: loadApprovedScript refuses.
    writeFileSync(join(dir, "versions", VERSION, "script.py"), "# not a tars script\n");
    expect((await call(h, query)).result?.status).toBe("refused");
    expect(rows(h.db)).toEqual([]);
  });

  test("over budget: refused before the list is looked at, nothing approved", async () => {
    const h = await harness();
    auto(h);
    adjust(h.db, "anthropic", 94.5, undefined, h.clock.now());
    h.clock.set(h.clock.now().getTime() + 1);
    h.fake.reply({
      kind: "message",
      usage: { output: 40000 },
      blocks: [{ type: "tool_use", id: "tu-b", name: "tars", input: { argv: query } }],
    });
    const out = await h.engine.runTurn(
      { provider: "anthropic", model: MODEL_ID, effort: "medium", text: "查" },
      h.frontend,
      new AbortController().signal,
    );
    expect(out).toMatchObject({ kind: "ended", state: "failed", reason: "budget_stopped" });
    expect(h.frontend.approvals).toHaveLength(0);
    expect(rows(h.db)).toEqual([]);
  });

  test("no list (the template): a query in Auto asks, as before", async () => {
    const h = await harness("");
    auto(h);
    await call(h, query);
    asked(h);
  });

  test("an empty table lists nothing", async () => {
    const h = await harness("\n[chat.auto_subcommands]\n");
    auto(h);
    await call(h, query);
    asked(h);
  });
});

// M1-D5: the owner lists update and accounts; delete stays off the list, so it always asks.
describe("M1-D5: fava-ledger with update and accounts listed, delete not", () => {
  const M1 =
    '\n[chat.auto_subcommands]\nfava-ledger = ["query", "spending", "update", "accounts"]\n';

  test.each([
    ["accounts", ledger("--", "accounts")],
    ["update", ledger("--", "update", "--key", "k", "--amount", "190", "--date", "2026-09-24")],
  ])("Auto runs %s with no card", async (sub, argv) => {
    const h = await harness(M1);
    auto(h);
    await call(h, argv);
    expect(h.frontend.approvals).toHaveLength(0);
    expect(rows(h.db).map((r) => r.auto_basis)).toEqual([`allowlist:fava-ledger ${sub}`]);
  });

  test("Auto asks for delete", async () => {
    const h = await harness(M1);
    auto(h);
    await call(h, ledger("--", "delete", "--key", "k"));
    asked(h);
  });

  test("Manual asks for accounts", async () => {
    const h = await harness(M1);
    await call(h, ledger("--", "accounts"));
    asked(h);
  });

  // The card is the owner's setting, not a property of delete: ledger-chat.md must not promise one.
  test("an owner who lists delete gets Auto running it with no card", async () => {
    const list = '\n[chat.auto_subcommands]\nfava-ledger = ["query", "delete"]\n';
    expect(parseConfig(Bun.TOML.parse(withList(list))).problems).toEqual([]);
    const h = await harness(list);
    auto(h);
    await call(h, ledger("--", "delete", "--key", "k"));
    expect(h.frontend.approvals).toHaveLength(0);
    expect(rows(h.db).map((r) => r.auto_basis)).toEqual(["allowlist:fava-ledger delete"]);
  });
});

describe("[chat.auto_subcommands] in config.toml", () => {
  const parse = (list: string) => parseConfig(Bun.TOML.parse(withList(list)));

  test("absent is empty", () => {
    expect(parseConfig(Bun.TOML.parse(CONFIG_TEMPLATE)).config.chat.auto_subcommands).toEqual({});
  });

  test("read as written", () => {
    const r = parse(LISTED);
    expect(r.problems).toEqual([]);
    expect(r.config.chat.auto_subcommands).toEqual({ "fava-ledger": ["query", "spending"] });
  });

  test.each([
    ['auto_subcommands = ["query"]', "[chat.auto_subcommands] must be a table"],
    ['[chat.auto_subcommands]\nFava = ["query"]', "Fava is not a script name"],
    ['[chat.auto_subcommands]\nfava-ledger = "query"', "fava-ledger must be a list"],
    ["[chat.auto_subcommands]\nfava-ledger = []", "fava-ledger must be a list"],
    ['[chat.auto_subcommands]\nfava-ledger = ["--bql"]', "starting with -"],
    ['[chat.auto_subcommands]\nfava-ledger = [""]', "none empty"],
    ["[chat.auto_subcommands]\nfava-ledger = [1]", "fava-ledger must be a list"],
    ['[chat.auto_subcommands]\nfava-ledger = ["query", "query"]', "lists a subcommand twice"],
  ])("%s is a problem, as any other config error", (list, problem) => {
    const r = parse(`\n${list}\n`);
    expect(r.problems.join("\n")).toContain(problem);
    expect(r.config.chat.auto_subcommands).toEqual({});
  });

  // auto_basis "allowlist:fava-ledger <sub>" is a protocol id, 64 characters at most.
  test("a script name and a subcommand over 53 characters together are a problem; 53 are not", () => {
    const over = parse(`\n[chat.auto_subcommands]\nfava-ledger = ["${"q".repeat(43)}"]\n`);
    expect(over.problems.join("\n")).toContain("is over 53 characters together");
    expect(over.config.chat.auto_subcommands).toEqual({});
    const most = parse(`\n[chat.auto_subcommands]\nfava-ledger = ["${"q".repeat(42)}"]\n`);
    expect(most.problems).toEqual([]);
    expect(`allowlist:fava-ledger ${"q".repeat(42)}`).toHaveLength(64);
  });

  test("a problem in the list fails the turn as config_invalid, before anything runs", async () => {
    const h = await harness('\n[chat.auto_subcommands]\nfava-ledger = ["query", "query"]\n');
    auto(h);
    const out = await h.engine.runTurn(
      { provider: "anthropic", model: MODEL_ID, effort: "medium", text: "查" },
      h.frontend,
      new AbortController().signal,
    );
    expect(out).toMatchObject({ kind: "rejected", reason: "config_invalid" });
    expect(rows(h.db)).toEqual([]);
  });
});

describe("only config.toml gives the list", () => {
  // The list reaches Auto as config.chat.auto_subcommands -> Setup.autoSubcommands, read from
  // config.toml each turn; no other source file names either, and the protocol names neither.
  const files = (dir: string): string[] =>
    readdirSync(dir, { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts"))
      .map((f) => join(dir, f));
  const root = join(import.meta.dir, "../../..");
  const naming = (word: string) =>
    [...files(join(root, "src")), ...files(join(root, "packages/protocol/src"))]
      .filter((f) => readFileSync(f, "utf8").includes(word))
      .map((f) => f.slice(root.length + 1))
      .toSorted();

  test("auto_subcommands is read only where config.toml is parsed", () => {
    expect(naming("auto_subcommands")).toEqual([
      "src/features/agent/config.ts",
      "src/features/agent/request.ts",
      "src/features/agent/types.ts",
    ]);
  });

  test("autoSubcommands is set only from that config, and used only by the approval step", () => {
    // The Pi engine's approval step is its gate and the tars tool's execute (core/).
    expect(naming("autoSubcommands")).toEqual([
      "src/features/agent/core/extension.ts",
      "src/features/agent/core/gate.ts",
      "src/features/agent/request.ts",
    ]);
  });
});
