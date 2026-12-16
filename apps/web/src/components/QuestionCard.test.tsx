// @vitest-environment jsdom
import type { QuestionAnswer, WireQuestion } from "@tars/protocol";
import { act, type ComponentProps } from "react";
import { afterEach, expect, test } from "vite-plus/test";
import { button, render } from "../render.ts";
import type { QuestionCard as Question } from "../state.ts";
import { typeInto } from "../testing.ts";
import { QuestionCard } from "./QuestionCard.tsx";

afterEach(() => {
  document.body.innerHTML = "";
});

const question: WireQuestion = {
  questionId: "01a1fd71-be41-71e7-809a-4bb1e56800cc",
  conv: "conv-1",
  callId: "01a1fd71-be41-71e7-809a-4bb1e56800cd",
  title: "確認行程偏好",
  questions: [
    {
      question: "上高地這段你想走哪種交通與住宿節奏？",
      options: [
        {
          label: "住松本市區＋早班直達巴士",
          description: "車資較省、班次多，天候不佳也容易改行程。",
          recommended: true,
        },
        { label: "住上高地園內溫泉旅館一晚", description: "清晨人少拍照最好。" },
        { label: "松本租車到澤渡停車場轉接駁" },
      ],
    },
    {
      question: "預算上限？",
      options: [{ label: "一晚 1 萬日圓內" }, { label: "不設限" }],
    },
  ],
  expiresAt: 1_800_000_600_000,
};

const card = (over: Partial<Question> = {}, q: WireQuestion = question): Question => ({
  question: q,
  arrived: 1,
  ...over,
});

type Props = ComponentProps<typeof QuestionCard>;
const view = (over: Partial<Props> = {}) => (
  <QuestionCard card={card()} onAnswer={() => undefined} {...over} />
);

const options = (root: HTMLElement) => [...root.querySelectorAll<HTMLButtonElement>(".qopt")];
const foot = (root: HTMLElement) => root.querySelector(".qfoot > span")?.textContent;

test("T119 (a): drawn as mobile-13: ?, the question, fold; numbered options, 推薦, descriptions; the free row; the foot", async () => {
  const { root } = await render(view());
  const region = root.querySelector("article") as HTMLElement;
  expect([region.getAttribute("role"), region.getAttribute("aria-label")]).toEqual([
    "region",
    "提問卡：確認行程偏好",
  ]);
  expect(root.querySelector(".qmark")?.textContent).toBe("?");
  expect(root.querySelector(".qt")?.textContent).toBe("上高地這段你想走哪種交通與住宿節奏？");
  const fold = root.querySelector<HTMLButtonElement>(".qfold") as HTMLButtonElement;
  expect([fold.getAttribute("aria-label"), fold.getAttribute("aria-expanded")]).toEqual([
    "收合提問",
    "true",
  ]);
  const opts = options(root);
  expect(opts.map((o) => o.querySelector(".num-b")?.textContent)).toEqual(["1", "2", "3"]);
  expect(opts.map((o) => o.querySelector(".qrow")?.textContent)).toEqual([
    "住松本市區＋早班直達巴士推薦",
    "住上高地園內溫泉旅館一晚",
    "松本租車到澤渡停車場轉接駁",
  ]);
  expect(opts[0]?.className).toBe("qopt rec");
  expect(opts[0]?.querySelector(".tag")?.className).toBe("tag ok");
  expect(opts.map((o) => o.querySelector(".qdesc")?.textContent ?? null)).toEqual([
    "車資較省、班次多，天候不佳也容易改行程。",
    "清晨人少拍照最好。",
    null,
  ]);
  expect(button(root, "自填其他做法或補充條件…").className).toBe("qfree");
  expect(foot(root)).toBe("第 1 ／ 2 題 · 點選即送出");
  expect(button(root, "略過").className).toBe("btn ghost slim");
  expect([...root.querySelectorAll("button")].some((b) => b.textContent === "送出")).toBe(false);
  // Folded, only the head stays.
  await act(async () => fold.click());
  expect(root.querySelector(".qbody")?.hasAttribute("hidden")).toBe(true);
  expect(fold.getAttribute("aria-expanded")).toBe("false");
  expect(root.querySelector("[style], style")).toBeNull();
});

test("T119 (b): single choice, two questions: a press shows the second; the last sends two choices", async () => {
  const sent: QuestionAnswer[][] = [];
  const { root } = await render(view({ onAnswer: (a) => sent.push(a) }));
  await act(async () => options(root)[1]?.click());
  expect(sent).toEqual([]);
  expect(root.querySelector(".qt")?.textContent).toBe("預算上限？");
  expect(foot(root)).toBe("第 2 ／ 2 題 · 點選即送出");
  // The new question's text has the focus, not the option in the place just pressed.
  expect(document.activeElement).toBe(root.querySelector(".qt"));
  await act(async () => options(root)[0]?.click());
  expect(sent).toEqual([
    [
      { kind: "choice", choices: [1] },
      { kind: "choice", choices: [0] },
    ],
  ]);
});

test("T119 (c): multiple choice: options toggle, 送出 sends them in order, off with none", async () => {
  const sent: QuestionAnswer[][] = [];
  const multi: WireQuestion = {
    ...question,
    questions: [
      { ...(question.questions[0] as WireQuestion["questions"][number]), multiple: true },
    ],
  };
  const { root } = await render(view({ card: card({}, multi), onAnswer: (a) => sent.push(a) }));
  expect(foot(root)).toBe("第 1 ／ 1 題 · 可複選");
  const send = button(root, "送出");
  expect(send.disabled).toBe(true);
  await act(async () => options(root)[2]?.click());
  await act(async () => options(root)[0]?.click());
  await act(async () => options(root)[1]?.click());
  await act(async () => options(root)[1]?.click());
  expect(options(root).map((o) => o.getAttribute("aria-pressed"))).toEqual([
    "true",
    "false",
    "true",
  ]);
  expect(sent).toEqual([]);
  await act(async () => send.click());
  expect(sent).toEqual([[{ kind: "choice", choices: [0, 2] }]]);
});

test("T119 (d): the free row becomes a field; Enter sends the words as text, not during IME", async () => {
  const sent: QuestionAnswer[][] = [];
  const one: WireQuestion = { ...question, questions: question.questions.slice(0, 1) };
  const { root } = await render(view({ card: card({}, one), onAnswer: (a) => sent.push(a) }));
  await act(async () => button(root, "自填其他做法或補充條件…").click());
  const field = root.querySelector<HTMLInputElement>("input.qfree-input") as HTMLInputElement;
  expect(document.activeElement).toBe(field);
  expect(field.maxLength).toBe(500);
  await typeInto(field, "  第二天下午再進去  ");
  await act(async () => {
    field.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true }),
    );
  });
  expect(sent).toEqual([]);
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(sent).toEqual([[{ kind: "text", text: "第二天下午再進去" }]]);
});

test("T119 (e): 略過 skips one question; each answer kept in its place", async () => {
  const sent: QuestionAnswer[][] = [];
  const { root } = await render(view({ onAnswer: (a) => sent.push(a) }));
  await act(async () => button(root, "略過").click());
  expect(foot(root)).toBe("第 2 ／ 2 題 · 點選即送出");
  await act(async () => options(root)[1]?.click());
  expect(sent).toEqual([[{ kind: "skip" }, { kind: "choice", choices: [1] }]]);
});

test("sending, sent or offline: every control is off; the card's error is one warning line", async () => {
  for (const over of [{ answering: "m1" }, { acked: true }] as const) {
    const { root, unmount } = await render(view({ card: card(over) }));
    for (const b of root.querySelectorAll<HTMLButtonElement>(".qbody button"))
      expect(b.disabled).toBe(true);
    unmount();
  }
  const offline = await render(view({ blocked: "離線，無法送出回答" }));
  expect(button(offline.root, "略過").disabled).toBe(true);
  expect(offline.root.textContent).toContain("離線，無法送出回答");
  offline.unmount();
  const failed = await render(view({ card: card({ error: "回答沒有送出，請再試一次" }) }));
  const line = failed.root.querySelector(".card-err");
  expect([line?.textContent, line?.getAttribute("role")]).toEqual([
    "回答沒有送出，請再試一次",
    "alert",
  ]);
  expect(button(failed.root, "略過").disabled).toBe(false);
});

test("a send that did not go starts the card again from the first question", async () => {
  const sent: QuestionAnswer[][] = [];
  const { root } = await render(view({ onAnswer: (a) => sent.push(a) }));
  await act(async () => options(root)[0]?.click());
  await act(async () => options(root)[0]?.click());
  expect(sent).toHaveLength(1);
  // Nothing marked it as sending (the send failed): the first question again, all on.
  expect(foot(root)).toBe("第 1 ／ 2 題 · 點選即送出");
  expect(options(root)[0]?.disabled).toBe(false);
});

test("the owner's words are untrusted: markup stays text, the unseen shows", async () => {
  const odd: WireQuestion = {
    ...question,
    questions: [
      { question: "<b>選</b>\u202e哪個", options: [{ label: "<i>a</i>" }, { label: "b\u200b" }] },
    ],
  };
  const { root } = await render(view({ card: card({}, odd) }));
  expect(root.querySelector(".qt")?.textContent).toBe("<b>選</b>\\u202e哪個");
  expect(options(root).map((o) => o.querySelector(".qrow")?.textContent)).toEqual([
    "<i>a</i>",
    "b\\u200b",
  ]);
  expect(root.querySelector(".qbody b, .qbody i, .qhead b")).toBeNull();
});
