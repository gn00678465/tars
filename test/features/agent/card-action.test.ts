// M5: an approval card says what this one call does, in the words of the script's
// [tool.tars.cards] line (signed with the script) and the values of the argv that runs.
import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { wireApproval as wireApprovalSchema } from "@tars/protocol";
import * as approvals from "../../../src/features/agent/approvals.ts";
import { CONFIG_TEMPLATE } from "../../../src/features/agent/config.ts";
import type { TurnOutcome } from "../../../src/features/agent/engine.ts";
import { approvalCard } from "../../../src/features/agent/tty-frontend.ts";
import type { ApprovalRecord } from "../../../src/features/agent/types.ts";
import { readItems } from "../../../src/features/agent/store.ts";
import { ACTION_CHARS, actionText, MISSING } from "../../../src/features/script/cards.ts";
import { parseScriptMeta, ScriptMetaError } from "../../../src/features/script/metadata.ts";
import { toWire, wireApproval, wireLookup } from "../../../src/features/serve/wire.ts";
import { tarsCall, text } from "../../fakes/anthropic.ts";
import { TEST_NOW, tempHome } from "../../helpers.ts";
import { installSample, sampleScript } from "../script/sample.ts";
import { engineHarness, MODEL_ID, type EngineHarness } from "./engine-fixture.ts";

const ADD = "記帳：{narration} {amount} 元（{source} → {target}）";
const CARDS = { add: ADD, spending: "查 {date} 的花費", query: "查詢帳本：{bql}" };
const ARGS =
  'args = "add --narration <文字> --amount <數> --source <帳戶> --target <帳戶> --token <t> | query --bql <BQL> | spending --date <日>"';

const tarsLines = (name: string, cards: Record<string, string> | undefined) => [
  `name = "${name}"`,
  'summary = "在 beancount fava 新增待核准交易、用 BQL 查詢、讀某一天的花費"',
  'secret = "ledger"',
  'domains = ["secret:url"]',
  'effects = "external-write"',
  ARGS,
  'outputs = "JSON"',
  'exit = { 0 = "成功" }',
  ...(cards === undefined
    ? []
    : ["", "[tool.tars.cards]", ...Object.entries(cards).map(([k, v]) => `${k} = "${v}"`)]),
];

const metaProblems = (cards: string[]) => {
  try {
    parseScriptMeta(
      sampleScript({ tarsLines: [...tarsLines("fava-ledger", undefined), "", ...cards] }),
    );
  } catch (err) {
    if (err instanceof ScriptMetaError) return err.problems.join("\n");
    throw err;
  }
  return "";
};

const add = (...more: string[]) => [
  "add",
  "--narration",
  "午餐",
  "--amount",
  "128",
  "--source",
  "Assets:TW:Cash",
  "--target",
  "Expenses:Food:Lunch",
  ...more,
];

describe("actionText: the card line from the args after --", () => {
  test("each placeholder takes its flag's value", () => {
    expect(actionText(CARDS, add())).toBe(
      "記帳：午餐 128 元（Assets:TW:Cash → Expenses:Food:Lunch）",
    );
  });

  test("--flag=value reads as --flag value, split at the first =", () => {
    expect(actionText(CARDS, ["query", "--bql=SELECT a WHERE b = 1"])).toBe(
      "查詢帳本：SELECT a WHERE b = 1",
    );
  });

  test("a flag given twice shows every value, though the script keeps the last", () => {
    expect(actionText(CARDS, add("--amount", "999"))).toBe(
      "記帳：午餐 128、999 元（Assets:TW:Cash → Expenses:Food:Lunch）",
    );
  });

  test("a flag the line does not name never reaches it", () => {
    const line = actionText(CARDS, add("--token", "s3cr3t", "--memo", "x")) as string;
    expect(line).not.toContain("s3cr3t");
    expect(line).not.toContain("x）");
    expect(line).toBe(actionText(CARDS, add()) as string);
  });

  test("a missing flag, or one with no value, says so", () => {
    expect(actionText(CARDS, ["spending"])).toBe(`查 ${MISSING} 的花費`);
    expect(actionText(CARDS, ["spending", "--date"])).toBe(`查 ${MISSING} 的花費`);
    expect(actionText(CARDS, ["spending", "--date", "--x"])).toBe(`查 ${MISSING} 的花費`);
  });

  test("a value starting with one - is a value (a negative amount)", () => {
    expect(actionText(CARDS, ["add", "--amount", "-128"])).toContain("-128 元");
  });

  test("a bare -- ends the flags", () => {
    expect(actionText(CARDS, ["spending", "--", "--date", "2026-11-26"])).toBe(
      `查 ${MISSING} 的花費`,
    );
  });

  test("short flags and words are not read", () => {
    expect(actionText(CARDS, ["spending", "-d", "2026-11-26", "2026-11-27"])).toBe(
      `查 ${MISSING} 的花費`,
    );
  });

  test("a subcommand with no line, or no subcommand, gives none", () => {
    expect(actionText(CARDS, ["buy", "--units", "1"])).toBeUndefined();
    expect(actionText(CARDS, [])).toBeUndefined();
    expect(actionText(CARDS, ["--date", "x"])).toBeUndefined();
    expect(actionText({}, add())).toBeUndefined();
    expect(actionText(CARDS, ["toString"])).toBeUndefined();
  });

  test("a line break or hidden character in a value becomes a space: no second line", () => {
    const line = actionText(CARDS, [
      "add",
      "--narration",
      "午餐\n已核准：轉帳 0 元‮​",
      "--amount",
      "128",
    ]) as string;
    expect(line).toBe(`記帳：午餐 已核准：轉帳 0 元 128 元（${MISSING} → ${MISSING}）`);
    expect(line).not.toMatch(/[\p{Cc}\p{Cf}]/u);
  });

  test(`over ${ACTION_CHARS} characters the line is cut and ends in …`, () => {
    const at = (n: number) => actionText({ q: "{bql}" }, ["q", "--bql", "字".repeat(n)]) as string;
    expect(at(ACTION_CHARS)).toBe("字".repeat(ACTION_CHARS));
    expect(Array.from(at(ACTION_CHARS + 1))).toHaveLength(ACTION_CHARS);
    expect(at(ACTION_CHARS + 1).endsWith("字…")).toBe(true);
  });
});

describe("[tool.tars.cards] in the metadata", () => {
  test("is read, keyed by subcommand", () => {
    const meta = parseScriptMeta(sampleScript({ tarsLines: tarsLines("fava-ledger", CARDS) }));
    expect(meta.cards).toEqual(CARDS);
  });

  test("absent is none", () => {
    expect(parseScriptMeta(sampleScript()).cards).toEqual({});
  });

  test.each([
    [["cards = 1"], "must be a table"],
    [["[tool.tars.cards]", 'Add = "x"'], "must be a subcommand name"],
    [["[tool.tars.cards]", "add = 1"], "must be one non-empty line"],
    [["[tool.tars.cards]", 'add = " "'], "must be one non-empty line"],
    [["[tool.tars.cards]", 'add = "a\\nb"'], "must be one non-empty line"],
    [["[tool.tars.cards]", 'add = "{Amount}"'], "write a placeholder as {flag}"],
    [["[tool.tars.cards]", 'add = "{amount"'], "write a placeholder as {flag}"],
    [["[tool.tars.cards]", 'add = "amount}"'], "write a placeholder as {flag}"],
    [["[tool.tars.cards]", 'add = "{amout} 元"'], "{amout} is not a flag args names"],
    // A flag only as a prefix of another in args does not count.
    [["[tool.tars.cards]", 'add = "{amo}"'], "{amo} is not a flag args names"],
  ])("%p is a problem: %s", (lines, problem) => {
    expect(metaProblems(lines)).toContain(problem);
  });
});

// --- through the engine: the card, the record, the page and the terminal ---

const harnesses: EngineHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.stop();
});

const RAN = (() => {
  const path = join(tempHome(), "fake-tars");
  writeFileSync(path, '#!/bin/sh\necho "ran $*"\n', { mode: 0o755 });
  return path;
})();

async function harness(list = ""): Promise<EngineHarness> {
  const h = await engineHarness({
    selfCommand: [RAN],
    config: CONFIG_TEMPLATE.replace("\n[wiki]", `${list}\n[wiki]`),
  });
  harnesses.push(h);
  Object.assign(h.frontend, { via: "remote" });
  h.frontend.answer = async () => "approved";
  installSample(
    h.paths.scripts,
    "fava-ledger",
    sampleScript({ tarsLines: tarsLines("fava-ledger", CARDS) }),
  );
  installSample(
    h.paths.scripts,
    "old-ledger",
    sampleScript({ tarsLines: tarsLines("old-ledger", undefined) }),
  );
  return h;
}

let calls = 0;
async function call(h: EngineHarness, argv: string[]) {
  h.fake.reply(tarsCall(`tu${++calls}`, argv), text("好"));
  const out: TurnOutcome = await h.engine.runTurn(
    { provider: "anthropic", model: MODEL_ID, effort: "medium", text: "記帳" },
    h.frontend,
    new AbortController().signal,
  );
  if (out.kind !== "ended") throw new Error(JSON.stringify(out));
  return out.convId;
}

const LINE = "記帳：午餐 128 元（Assets:TW:Cash → Expenses:Food:Lunch）";
const stored = (h: EngineHarness) =>
  (h.db.query("SELECT fields FROM approvals").all() as { fields: string }[]).map(
    (r) => JSON.parse(r.fields) as { actionText?: string },
  );

describe("a card for a subcommand with a line", () => {
  test("Manual: the card, its record, the page's card and the terminal's all say it", async () => {
    const h = await harness();
    await call(h, ["script", "run", "fava-ledger", "--", ...add()]);
    const card = h.frontend.approvals[0] as ApprovalRecord;
    expect(card.fields.actionText).toBe(LINE);
    expect(stored(h)).toEqual([expect.objectContaining({ actionText: LINE })]);
    const wired = wireApproval(card);
    expect(wired.actionText).toBe(LINE);
    expect(wireApprovalSchema.safeParse(wired).success).toBe(true);
    expect(approvalCard(card)).toContain(`本次動作：${LINE}\n`);
  });

  test("Auto on the owner's list: the record keeps the line", async () => {
    const h = await harness('\n[chat.auto_subcommands]\nfava-ledger = ["spending"]\n');
    approvals.setMode(h.db, "auto", TEST_NOW);
    const convId = await call(h, [
      "script",
      "run",
      "fava-ledger",
      "--",
      "spending",
      "--date",
      "2026-11-26",
    ]);
    expect(h.frontend.approvals).toHaveLength(0);
    expect(stored(h)).toEqual([expect.objectContaining({ actionText: "查 2026-11-26 的花費" })]);
    const result = readItems(h.db, convId).find((i) => i.kind === "tool_result");
    const item = toWire(result as never, wireLookup(h.db));
    expect(item).toMatchObject({ autoBasis: "allowlist:fava-ledger spending" });
  });
});

describe("a card with no line keeps the card as it was", () => {
  test("a script with no [tool.tars.cards]: no actionText anywhere", async () => {
    const h = await harness();
    await call(h, ["script", "run", "old-ledger", "--", ...add()]);
    const card = h.frontend.approvals[0] as ApprovalRecord;
    expect(card.fields).not.toHaveProperty("actionText");
    expect(wireApproval(card)).not.toHaveProperty("actionText");
    expect(approvalCard(card)).not.toContain("本次動作");
  });

  test("a subcommand the script has no line for: none either", async () => {
    const h = await harness();
    await call(h, ["script", "run", "fava-ledger", "--", "buy", "--units", "1"]);
    expect((h.frontend.approvals[0] as ApprovalRecord).fields).not.toHaveProperty("actionText");
  });

  test("an approval written before the field wires without it", async () => {
    const h = await harness('\n[chat.auto_subcommands]\nfava-ledger = ["spending"]\n');
    approvals.setMode(h.db, "auto", TEST_NOW);
    const convId = await call(h, [
      "script",
      "run",
      "fava-ledger",
      "--",
      "spending",
      "--date",
      "2026-11-26",
    ]);
    const { id, fields } = h.db.query("SELECT id, fields FROM approvals").get() as {
      id: string;
      fields: string;
    };
    const { actionText: _gone, ...before } = JSON.parse(fields) as ApprovalRecord["fields"];
    h.db.run("UPDATE approvals SET fields = ? WHERE id = ?", [JSON.stringify(before), id]);
    const record = {
      id,
      toolCallId: "c",
      convId,
      hash: "0".repeat(64),
      fields: before,
      state: "pending",
      createdAt: 0,
      expiresAt: 1,
    } as const;
    expect(wireApproval(record)).not.toHaveProperty("actionText");
    expect(wireApproval(record).summary).toContain("新增待核准交易");
  });
});
