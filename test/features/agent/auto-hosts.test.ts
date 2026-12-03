// M5 hosts registry: a script's domains = ["host:<name>"] resolves through config.toml [hosts],
// read each turn. The owner's [chat.auto_subcommands] list keeps working for such a script, and
// Auto's "same action again" never carries an approval over to a host the name now points to.
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as approvals from "../../../src/features/agent/approvals.ts";
import { CONFIG_TEMPLATE } from "../../../src/features/agent/config.ts";
import type { TurnOutcome } from "../../../src/features/agent/core/engine.ts";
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
const RAN = (() => {
  const path = join(tempHome(), "fake-tars");
  writeFileSync(path, '#!/bin/sh\necho "ran $*"\n', { mode: 0o755 });
  return path;
})();

const FAVA = "fava.example.org";
const MEMOS = "192.168.1.10:5230";
const MOVED = "memos-moved.lan";
// What the card and actionHash hold: host[:port] and path, without the scheme.
const FAVA_SHOWN = `${FAVA}/beancount`;
const MEMOS_SHOWN = `${MEMOS}/base`;
const MOVED_SHOWN = `${MOVED}/base`;
const hostsTable = (memos: string) =>
  `\n[hosts]\nfava = "https://${FAVA}/beancount"\nmemos = "http://${memos}/base"\n`;
const LISTED = '\n[chat.auto_subcommands]\nfava-ledger = ["query", "spending"]\n';
const config = (memos = MEMOS) =>
  `${CONFIG_TEMPLATE.replace("\n[wiki]", `${LISTED}\n[wiki]`)}${hostsTable(memos)}`;

function install(h: EngineHarness, name: string, lines: string[], args = 'args = "a"') {
  installSample(
    h.paths.scripts,
    name,
    sampleScript({
      name,
      tarsLines: [
        `name = "${name}"`,
        'summary = "s"',
        ...lines,
        args,
        'outputs = "JSON"',
        'exit = { 0 = "成功" }',
        ...(name === "memos-cards" ? ["", "[tool.tars.cards]", 'list = "列出 {limit} 筆"'] : []),
      ],
    }),
    VERSION,
  );
}

async function harness(): Promise<EngineHarness> {
  const h = await engineHarness({ selfCommand: [RAN], config: config() });
  harnesses.push(h);
  Object.assign(h.frontend, { via: "remote" });
  h.frontend.answer = async () => "approved";
  install(h, "fava-ledger", [
    'secret = "fava"',
    'domains = ["host:fava"]',
    'effects = "external-write"',
  ]);
  // No key and no outside write: Auto may reuse an approval of the same action.
  install(h, "memos-read", ['domains = ["host:memos"]', 'effects = "read-only"']);
  install(h, "unlisted", ['domains = ["host:nowhere"]', 'effects = "read-only"']);
  install(
    h,
    "memos-cards",
    ['domains = ["host:memos"]', 'effects = "read-only"'],
    'args = "list --limit <數>"',
  );
  approvals.setMode(h.db, "auto", TEST_NOW);
  return h;
}

let calls = 0;
async function call(h: EngineHarness, argv: string[], convId?: string) {
  h.fake.reply(tarsCall(`tu${++calls}`, argv), text("好"));
  const out: TurnOutcome = await h.engine.runTurn(
    {
      provider: "anthropic",
      model: MODEL_ID,
      effort: "medium",
      text: "查",
      ...(convId === undefined ? {} : { convId }),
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

const rows = (db: Database) =>
  db
    .query(
      "SELECT state, decided_via, auto_basis, fields FROM approvals ORDER BY created_at, rowid",
    )
    .all() as { state: string; decided_via: string; auto_basis: string | null; fields: string }[];
const fava = (...rest: string[]) => ["script", "run", "fava-ledger", "--", ...rest];
const memos = ["script", "run", "memos-read", "--", "list"];

describe("[chat.auto_subcommands] with a host: script", () => {
  test("a listed query and spending run with no card", async () => {
    const h = await harness();
    const { convId, result } = await call(h, fava("query", "--bql", "SELECT 1"));
    await call(h, fava("spending", "--date", "2026-11-26"), convId);
    expect(result?.status).toBe("done");
    expect(h.frontend.approvals).toHaveLength(0);
    expect(rows(h.db).map((r) => r.auto_basis)).toEqual([
      "allowlist:fava-ledger query",
      "allowlist:fava-ledger spending",
    ]);
  });

  test("add, not listed, still asks, and its card shows the host fava points to", async () => {
    const h = await harness();
    await call(h, fava("add", "--amount", "100"));
    expect(h.frontend.approvals).toHaveLength(1);
    expect(scriptFields(h.frontend.approvals[0]?.fields).domains).toEqual([FAVA_SHOWN]);
    expect(rows(h.db).map((r) => r.decided_via)).toEqual(["remote"]);
  });
});

describe("Auto's same action again, for a host: name", () => {
  test("is reused while the name points to the same host", async () => {
    const h = await harness();
    const { convId } = await call(h, memos);
    await call(h, memos, convId);
    expect(h.frontend.approvals).toHaveLength(1);
    expect(rows(h.db).map((r) => r.decided_via)).toEqual(["remote", "auto"]);
  });

  test("is not reused once config.toml points the name somewhere else", async () => {
    const h = await harness();
    const { convId } = await call(h, memos);
    writeFileSync(h.paths.configFile, config(MOVED));
    await call(h, memos, convId);
    expect(h.frontend.approvals).toHaveLength(2);
    expect(scriptFields(h.frontend.approvals[1]?.fields).domains).toEqual([MOVED_SHOWN]);
    expect(rows(h.db).map((r) => r.decided_via)).toEqual(["remote", "remote"]);
  });

  test("is not reused once the name points to another path on the same host", async () => {
    const h = await harness();
    const { convId } = await call(h, memos);
    writeFileSync(h.paths.configFile, config(`${MEMOS}/other`));
    await call(h, memos, convId);
    expect(h.frontend.approvals.map((a) => scriptFields(a.fields).domains)).toEqual([
      [MEMOS_SHOWN],
      [`${MEMOS}/other/base`],
    ]);
    expect(rows(h.db).map((r) => r.decided_via)).toEqual(["remote", "remote"]);
  });

  test("agent.db keeps the resolved host and path the owner approved", async () => {
    const h = await harness();
    await call(h, memos);
    expect(JSON.parse(rows(h.db)[0]?.fields ?? "{}").domains).toEqual([MEMOS_SHOWN]);
  });
});

describe("config.toml changed while the owner decides", () => {
  test("the run is refused as changed, not sent to the new host", async () => {
    const h = await harness();
    approvals.setMode(h.db, "manual", TEST_NOW);
    h.frontend.answer = async () => {
      writeFileSync(h.paths.configFile, config(MOVED));
      return "approved";
    };
    const { result } = await call(h, memos);
    expect(result?.status).toBe("refused");
    expect(result?.text).not.toContain("ran ");
  });
});

describe("an unregistered host: name", () => {
  test("is refused with the line to add, and no card", async () => {
    const h = await harness();
    const { result } = await call(h, ["script", "run", "unlisted"]);
    expect(h.frontend.approvals).toHaveLength(0);
    expect(result?.text).toContain(
      `請使用者在 ${h.paths.configFile} 加：[hosts] nowhere = "https://<你的主機>"`,
    );
  });
});

describe("what the model is sent", () => {
  test("never holds the resolved host of a card, only the host: name it already knew", async () => {
    const h = await harness();
    approvals.setMode(h.db, "manual", TEST_NOW);
    const { convId } = await call(h, memos);
    await call(h, fava("add", "--amount", "1"), convId);
    expect(h.frontend.approvals).toHaveLength(2);
    const sent = JSON.stringify(h.fake.messages().map((r) => r.body));
    expect(sent).toContain("memos-read");
    for (const host of [MEMOS, FAVA, "192.168.1.10"]) expect(sent).not.toContain(host);
    // The same rows the card was built from do hold it: the check above is not vacuous.
    expect(readFileSync(h.paths.configFile, "utf8")).toContain(MEMOS);
    expect(rows(h.db).map((r) => JSON.parse(r.fields).domains)).toEqual([
      [MEMOS_SHOWN],
      [FAVA_SHOWN],
    ]);
  });
});

describe("a problem in [hosts]", () => {
  test("fails the turn as config_invalid before anything runs; the next turn reads the fix", async () => {
    const h = await harness();
    writeFileSync(h.paths.configFile, config("user:pass@memos.example.org"));
    const out = await h.engine.runTurn(
      { provider: "anthropic", model: MODEL_ID, effort: "medium", text: "查" },
      h.frontend,
      new AbortController().signal,
    );
    expect(out).toMatchObject({ kind: "rejected", reason: "config_invalid" });
    expect(JSON.stringify(out)).toContain("[hosts] memos must not hold a user or password");
    expect(rows(h.db)).toEqual([]);
    writeFileSync(h.paths.configFile, config());
    await call(h, memos);
    expect(h.frontend.approvals).toHaveLength(1);
  });
});

describe("a card with both 本次動作 and a host: name (m5-card-action with [hosts])", () => {
  const listed = ["script", "run", "memos-cards", "--", "list", "--limit", "5"];

  test("fields keep both; Auto reuses it for the same host and asks again for a new one", async () => {
    const h = await harness();
    const { convId } = await call(h, listed);
    await call(h, listed, convId);
    writeFileSync(h.paths.configFile, config(MOVED));
    await call(h, listed, convId);
    expect(
      h.frontend.approvals.map((a) => [
        scriptFields(a.fields).actionText,
        scriptFields(a.fields).domains,
      ]),
    ).toEqual([
      ["列出 「5」 筆", [MEMOS_SHOWN]],
      ["列出 「5」 筆", [MOVED_SHOWN]],
    ]);
    expect(rows(h.db).map((r) => r.decided_via)).toEqual(["remote", "auto", "remote"]);
    const stored = rows(h.db).map((r) => JSON.parse(r.fields));
    expect(stored.map((f) => [f.actionText, f.domains])).toEqual([
      ["列出 「5」 筆", [MEMOS_SHOWN]],
      ["列出 「5」 筆", [MEMOS_SHOWN]],
      ["列出 「5」 筆", [MOVED_SHOWN]],
    ]);
    // actionHash: the same argv and 本次動作, a different host, a different action.
    const [first, , moved] = stored;
    expect(approvals.actionHash(first)).not.toBe(approvals.actionHash(moved));
    expect(approvals.actionHash(first)).toBe(
      approvals.actionHash({ ...moved, domains: [MEMOS_SHOWN] }),
    );
  });
});
