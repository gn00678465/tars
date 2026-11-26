import { describe, expect, test } from "bun:test";
import { parseSkillInvocation, shownUserText, skillInvocationText } from "../src/index.ts";

describe("parseSkillInvocation", () => {
  test("comes back from skillInvocationText, newlines and odd characters in the content", () => {
    for (const [name, content] of [
      ["beancount-ledger", "前一次認購永豐金控的成本是多少啊"],
      ["memory", "第一行\n\n第二行\n「引號」與 */ $ ` \\ <b>"],
      ["a.b_c-1", "x"],
      ["技能", "內容"],
    ] as const)
      expect(parseSkillInvocation(skillInvocationText(name, content))).toEqual({ name, content });
  });

  test("no content: /<skill> alone", () => {
    const text = skillInvocationText("beancount-ledger", "");
    expect(parseSkillInvocation(text)).toEqual({ name: "beancount-ledger", content: "" });
    expect(shownUserText(text)).toBe("/beancount-ledger");
  });

  test("a sentence typed to look like one is not taken", () => {
    const real = skillInvocationText("beancount-ledger", "成本");
    for (const typed of [
      "請用 skill「beancount-ledger」處理下面的內容。先用 skill_load 讀它。\n成本",
      "請用 skill「beancount-ledger」處理下面的內容。先用 skill_load 讀它。 成本",
      "請用 skill「beancount-ledger」處理下面的內容。先用 skill_load 讀它。\n\n 成本",
      "請用 skill「beancount-ledger」處理下面的內容。先用 skill_load 讀它。\n\n成本\n",
      "請用 skill「beancount-ledger」處理下面的內容。先用 skill_load 讀它。\n\n",
      "請用 skill「beancount-ledger」處理下面的內容。先用 skill_load 讀它\n\n成本",
      "請用skill「beancount-ledger」處理下面的內容。先用 skill_load 讀它。\n\n成本",
      "請用 skill 「beancount-ledger」處理下面的內容。先用 skill_load 讀它。\n\n成本",
      "請用 skill「beancount-ledger」處理下面的內容，先用 skill_load 讀它。\n\n成本",
      ` ${real}`,
      `前言\n${real}`,
      "請用 skill「beancount-ledger」幫我記帳",
    ])
      expect(parseSkillInvocation(typed)).toBeUndefined();
  });

  test("a name /<name> could not send is not taken", () => {
    for (const name of ["", "a b", "a/b", "a\nb", "a」b", "a「b", "\t"])
      expect(parseSkillInvocation(skillInvocationText(name, "x"))).toBeUndefined();
  });
});

describe("shownUserText", () => {
  test("a skill's message as typed; any other text as it is", () => {
    expect(
      shownUserText(skillInvocationText("beancount-ledger", "前一次認購永豐金控的成本是多少啊")),
    ).toBe("/beancount-ledger 前一次認購永豐金控的成本是多少啊");
    expect(shownUserText("今天花了多少？")).toBe("今天花了多少？");
  });
});
