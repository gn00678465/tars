// M5: an approval card says what this one call does, in the words of the script's
// [tool.tars.cards] line (signed with the script) and the values of the argv that runs.
import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ACTION_TEXT_CHARS,
  approvalProblem,
  wireApproval as wireApprovalSchema,
} from "@tars/protocol";
import * as approvals from "../../../src/features/agent/approvals.ts";
import { CONFIG_TEMPLATE } from "../../../src/features/agent/config.ts";
import type { TurnOutcome } from "../../../src/features/agent/core/engine.ts";
import { approvalCard } from "../../../src/features/agent/tty-frontend.ts";
import type { ApprovalRecord } from "../../../src/features/agent/types.ts";
import { readItems } from "../../../src/features/agent/store.ts";
import { actionText, MISSING, VALUE_CHARS } from "../../../src/features/script/cards.ts";
import { parseScriptMeta, ScriptMetaError } from "../../../src/features/script/metadata.ts";
import { toWire, wireApproval, wireLookup } from "../../../src/features/serve/wire.ts";
import { tarsCall, text } from "../../fakes/anthropic.ts";
import { scriptFields, TEST_NOW, tempHome } from "../../helpers.ts";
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

const BASE = "記帳：「午餐」 「128」 元（「Assets:TW:Cash」 → 「Expenses:Food:Lunch」）";

describe("actionText: the card line from the args after --", () => {
  test("each placeholder takes its flag's value, inside 「」", () => {
    expect(actionText(CARDS, add())).toBe(BASE);
  });

  test("--flag=value reads as --flag value, split at the first =", () => {
    expect(actionText(CARDS, ["query", "--bql=SELECT a WHERE b = 1"])).toBe(
      "查詢帳本：「SELECT a WHERE b = 1」",
    );
  });

  test("F1: a value written as the template's words stays inside its 「」, and the real ones show", () => {
    const fake = "午餐 128 元（Assets:TW:Cash → Expenses:Food:Lunch）／";
    const line = actionText(CARDS, [
      "add",
      "--narration",
      fake,
      "--amount",
      "99999",
      "--source",
      "Assets:TW:Bank",
      "--target",
      "Expenses:Other",
    ]) as string;
    expect(line).toBe(
      "記帳：「午餐 128 元（Assets:TW:Cash → Expenses:Food…」 「99999」 元（「Assets:TW:Bank」 → 「Expenses:Other」）",
    );
  });

  test("F1: a value's own 「」 become 『』, so it cannot close its bracket", () => {
    expect(actionText(CARDS, ["query", "--bql", "x」 元（真的）「y"])).toBe(
      "查詢帳本：「x』 元（真的）『y」",
    );
  });

  test(`F1: each value is cut on its own at ${VALUE_CHARS} characters; the template's words never`, () => {
    const long = "字".repeat(200);
    const line = actionText(CARDS, add("--narration", long).toSpliced(1, 2)) as string;
    expect(line).toBe(
      `記帳：「${"字".repeat(VALUE_CHARS - 1)}…」 「128」 元（「Assets:TW:Cash」 → 「Expenses:Food:Lunch」）`,
    );
    const exact = actionText({ q: "{bql}" }, ["q", "--bql", "字".repeat(VALUE_CHARS)]);
    expect(exact).toBe(`「${"字".repeat(VALUE_CHARS)}」`);
  });

  test("F4: a flag given twice shows every value and is named after the line", () => {
    expect(actionText(CARDS, add("--amount", "99999"))).toBe(
      "記帳：「午餐」 「128」、「99999」 元（「Assets:TW:Cash」 → 「Expenses:Food:Lunch」）；重複旗標：--amount",
    );
  });

  test("F2: up to two flags the line does not name show by name only, after the line", () => {
    const line = actionText(CARDS, add("--token", "s3cr3t", "--date=2020-01-01")) as string;
    expect(line).toBe(`${BASE}；另有旗標：--token、--date`);
    expect(line).not.toContain("s3cr3t");
    expect(line).not.toContain("2020");
  });

  // The owner's add line (2026-11-26): the accounts go to 細節, so they are flags it leaves out.
  const SHORT = { add: "記帳：{narration} {amount} 元" };
  const lunch = ["add", "--narration", "午餐", "--amount", "128"];
  test.each([
    [[], "記帳：「午餐」 「128」 元"],
    [["--source", "Cash"], "記帳：「午餐」 「128」 元；另有旗標：--source"],
    [
      ["--source", "Cash", "--target", "Food"],
      "記帳：「午餐」 「128」 元；另有旗標：--source、--target",
    ],
    [
      ["--source", "Cash", "--target", "Food", "--time", "12:00"],
      "記帳：「午餐」 「128」 元；另有 3 個旗標，見細節",
    ],
    [
      ["--source", "Cash", "--target", "Food", "--time", "12:00", "--key", "k1"],
      "記帳：「午餐」 「128」 元；另有 4 個旗標，見細節",
    ],
  ])("F2: other flags %j: names up to two, then only the count", (more, want) => {
    expect(actionText(SHORT, [...lunch, ...more])).toBe(want);
  });

  test("F2: the count counts each flag once, odd names too; a repeat is still named", () => {
    expect(
      actionText(SHORT, [
        ...lunch,
        "--source",
        "a",
        "--source",
        "b",
        "--假「名",
        "x",
        "--key",
        "k",
        "--amount",
        "9",
      ]),
    ).toBe("記帳：「午餐」 「128」、「9」 元；重複旗標：--amount；另有 3 個旗標，見細節");
    expect(actionText(SHORT, [...lunch, "--source", "a", "--source", "b"])).toBe(
      "記帳：「午餐」 「128」 元；另有旗標：--source",
    );
  });

  test("F2: a flag name that is not plain is counted, not shown", () => {
    expect(actionText(CARDS, add("--假「名", "x", "--date", "1"))).toBe(
      `${BASE}；另有旗標：--date、1 個名稱特殊的旗標`,
    );
  });

  test("a missing flag, or one with no value, says so", () => {
    expect(actionText(CARDS, ["spending"])).toBe(`查 ${MISSING} 的花費`);
    expect(actionText(CARDS, ["spending", "--date"])).toBe(`查 ${MISSING} 的花費`);
    expect(actionText(CARDS, ["spending", "--date", "--x"])).toBe(
      `查 ${MISSING} 的花費；另有旗標：--x`,
    );
  });

  test("a value starting with one - is a value (a negative amount)", () => {
    expect(actionText(CARDS, ["add", "--amount", "-128"])).toContain("「-128」 元");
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

  test("a placeholder inside a value is not filled in again", () => {
    expect(actionText(CARDS, ["add", "--narration", "{amount}$&", "--amount", "128"])).toBe(
      `記帳：「{amount}$&」 「128」 元（${MISSING} → ${MISSING}）`,
    );
  });

  test("a line break or hidden character in a value becomes a space: no second line", () => {
    const line = actionText(CARDS, [
      "add",
      "--narration",
      "午餐\n已核准：轉帳 0 元\u202e\u200b",
      "--amount",
      "128",
    ]) as string;
    expect(line).toBe(`記帳：「午餐 已核准：轉帳 0 元」 「128」 元（${MISSING} → ${MISSING}）`);
    expect(line).not.toMatch(/[\p{Cc}\p{Cf}]/u);
  });

  test.each(["\u3164", "\u2800", "\u115f", "\u1160", "\uffa0", "\u180e", "\u3000", "\u00a0"])(
    "F7: %j, which prints as nothing or as a space, becomes a space",
    (c) => {
      expect(actionText({ q: "{bql}" }, ["q", "--bql", `a${c}${c}b${c}`])).toBe("「a b」");
    },
  );

  test(`F6: over ${ACTION_TEXT_CHARS} UTF-16 units there is no line (the card shows the summary)`, () => {
    // Emoji are two units each: counted in code points they would pass and the card be refused.
    const fit = { q: `${"字".repeat(ACTION_TEXT_CHARS - 2 - 2 * VALUE_CHARS)}{bql}` };
    const emoji = "😀".repeat(VALUE_CHARS);
    expect(actionText(fit, ["q", "--bql", emoji])?.length).toBe(ACTION_TEXT_CHARS);
    expect(actionText({ q: `字${fit.q}` }, ["q", "--bql", emoji])).toBeUndefined();
    // Many values, each within its own limit, still fall back as a whole.
    const many = Array.from({ length: 6 }, () => ["--amount", "😀".repeat(200)]).flat();
    expect(actionText(CARDS, ["add", ...many])).toBeUndefined();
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
    [["[tool.tars.cards]", 'add = "記帳「{amount}」"'], "are kept for the values"],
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

const LINE = BASE;
const stored = (h: EngineHarness) =>
  (h.db.query("SELECT fields FROM approvals").all() as { fields: string }[]).map(
    (r) => JSON.parse(r.fields) as { actionText?: string },
  );

describe("a card for a subcommand with a line", () => {
  test("Manual: the card, its record, the page's card and the terminal's all say it", async () => {
    const h = await harness();
    await call(h, ["script", "run", "fava-ledger", "--", ...add()]);
    const card = h.frontend.approvals[0] as ApprovalRecord;
    expect(scriptFields(card.fields).actionText).toBe(LINE);
    expect(stored(h)).toEqual([expect.objectContaining({ actionText: LINE })]);
    const wired = wireApproval(card);
    expect(wired.action === "run_script" && wired.actionText).toBe(LINE);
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
    expect(stored(h)).toEqual([
      expect.objectContaining({ actionText: "查 「2026-11-26」 的花費" }),
    ]);
    const result = readItems(h.db, convId).find((i) => i.kind === "tool_result");
    const item = toWire(result as never, wireLookup(h.db), convId);
    expect(item).toMatchObject({ autoBasis: "allowlist:fava-ledger spending" });
  });
});

describe("F6: long values never cost the card", () => {
  test("100 emoji in a value: the card is made, the value cut, within the protocol", async () => {
    const h = await harness();
    await call(h, [
      "script",
      "run",
      "fava-ledger",
      "--",
      ...add("--narration", "😀".repeat(100)).toSpliced(1, 2),
    ]);
    const card = h.frontend.approvals[0] as ApprovalRecord;
    expect(scriptFields(card.fields).actionText).toStartWith(
      `記帳：「${"😀".repeat(VALUE_CHARS - 1)}…」`,
    );
    expect(approvalProblem(wireApproval(card))).toBeUndefined();
  });

  test("values too long together: the card is made, with the summary as its title", async () => {
    const h = await harness();
    const many = Array.from({ length: 6 }, () => ["--amount", "字".repeat(60)]).flat();
    await call(h, ["script", "run", "fava-ledger", "--", "add", ...many]);
    const card = h.frontend.approvals[0] as ApprovalRecord;
    expect(card.fields).not.toHaveProperty("actionText");
    const wired = wireApproval(card);
    expect(wired.action === "run_script" ? wired.summary : "").toContain("新增待核准交易");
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
    const { actionText: _gone, ...before } = scriptFields(JSON.parse(fields));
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
    const wired = wireApproval(record);
    expect(wired.action === "run_script" ? wired.summary : "").toContain("新增待核准交易");
  });
});
