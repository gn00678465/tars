// @vitest-environment jsdom
import type { WireApproval, WireQuestion } from "@tars/protocol";
import { act, type ComponentProps } from "react";
import { afterEach, expect, test } from "vite-plus/test";
import { button, render } from "../render.ts";
import type { Card, QuestionCard as Question } from "../state.ts";
import { Dock, type DockLayout, dockItems } from "./Dock.tsx";

afterEach(() => {
  document.body.innerHTML = "";
});

type ScriptApproval = Extract<WireApproval, { action: "run_script" }>;

const script = (n: number, conv: string): ScriptApproval => ({
  approvalId: `01a1fd71-be41-71e7-809a-4bb1e56800${String(n).padStart(2, "0")}`,
  conv,
  hash: "0123456789abcdef".repeat(4),
  action: "run_script",
  script: `push${n}`,
  version: "v1",
  summary: `動作 ${n}`,
  effects: "external-write",
  domains: ["api.example.com"],
  secret: null,
  argv: [],
  expiresAt: 1_800_000_600_000,
});
const card = (n: number, conv: string, over: Partial<Card> = {}): Card => ({
  approval: script(n, conv),
  arrived: n,
  ...over,
});
const question = (n: number, conv: string): Question => ({
  question: {
    questionId: `01a1fd71-be41-71e7-809a-4bb1e56801${String(n).padStart(2, "0")}`,
    conv,
    callId: `01a1fd71-be41-71e7-809a-4bb1e56802${String(n).padStart(2, "0")}`,
    title: `提問 ${n}`,
    questions: [{ question: `問題 ${n}？`, options: [{ label: "甲" }, { label: "乙" }] }],
    expiresAt: 1_800_000_600_000,
  } satisfies WireQuestion,
  arrived: n,
});

const TITLES: Record<string, string> = { here: "這個對話", a: "專案週報整理", b: "旅遊規劃" };

type Props = ComponentProps<typeof Dock>;
function dock(
  cards: readonly Card[],
  over: Partial<Props> & { questions?: readonly Question[] } = {},
) {
  const { questions = [], ...rest } = over;
  const conv = "conv" in rest ? rest.conv : "here";
  return (
    <Dock
      items={dockItems(cards, questions, conv)}
      conv={conv}
      phone
      titleOf={(c) => TITLES[c] ?? "另一個對話"}
      localNow={undefined}
      pageNow={0}
      onDecide={() => undefined}
      onAnswer={() => undefined}
      onJump={() => undefined}
      {...rest}
    />
  );
}
const title = (root: HTMLElement) => root.querySelector(".ctitle")?.textContent;
const num = (root: HTMLElement) => root.querySelector(".pager .num")?.textContent;
const next = (root: HTMLElement) =>
  root.querySelector<HTMLButtonElement>('[aria-label="下一張"]') as HTMLButtonElement;

test("dockItems: every waiting approval and this conversation's waiting questions, in the order they came", () => {
  const items = dockItems(
    [card(3, "a"), card(1, "here"), card(2, "b", { resolved: { state: "denied", here: true } })],
    [
      question(2, "here"),
      question(4, "a"),
      { ...question(5, "here"), resolved: { state: "answered" } },
    ],
    "here",
  );
  expect(items.map((i) => [i.kind, i.arrived])).toEqual([
    ["approval", 1],
    ["question", 2],
    ["approval", 3],
  ]);
});

test("one card of this conversation: no pager, no origin; the card is in the dock", async () => {
  const { root } = await render(dock([card(1, "here")]));
  expect(root.querySelector("section.dock")?.className).toBe("dock phone");
  expect(root.querySelector(".pager")).toBeNull();
  expect(root.textContent).not.toContain("待核准，來自");
  expect(title(root)).toBe("執行腳本：動作 1");
});

test("nothing waiting, no dock; a decided card leaves it", async () => {
  const { root, rerender } = await render(dock([card(1, "here")]));
  await rerender(dock([card(1, "here", { resolved: { state: "approved", here: true } })]));
  expect(root.querySelector(".dock")).toBeNull();
});

test("a phone's card from another conversation: 跳至該對話, × and where it is from", async () => {
  const jumped: string[] = [];
  const { root } = await render(dock([card(1, "a")], { onJump: (c) => jumped.push(c) }));
  const pager = root.querySelector(".pager") as HTMLElement;
  expect(
    [...pager.querySelectorAll("button")].map((b) => b.textContent || b.getAttribute("aria-label")),
  ).toEqual(["跳至該對話", "收合為通知條"]);
  expect(root.querySelector(".label.from")?.textContent).toBe("待核准，來自「專案週報整理」");
  await act(async () => button(root, "跳至該對話").click());
  expect(jumped).toEqual(["a"]);
});

test("desktop-02: a card from another conversation has no ×, only where it is from and 跳至該對話", async () => {
  const { root } = await render(dock([card(1, "a")], { phone: false }));
  expect(root.querySelector("section.dock")?.className).toBe("dock desk");
  expect(root.querySelector('[aria-label="收合為通知條"]')).toBeNull();
  expect(root.querySelector('[aria-label="下一張"]')).toBeNull();
  const pager = root.querySelector(".pager") as HTMLElement;
  expect(pager.textContent).toBe("待核准，來自「專案週報整理」跳至該對話");
  expect(root.querySelector(".btns")?.className).toBe("btns desk");
});

test("desktop with two or more: the pager's arrows, so no card is out of reach; still no ×", async () => {
  const { root } = await render(dock([card(1, "a"), card(2, "b")], { phone: false }));
  expect(num(root)).toBe("1／2");
  expect(root.querySelector('[aria-label="收合為通知條"]')).toBeNull();
  await act(async () => next(root).click());
  expect(root.querySelector(".label.from")?.textContent).toBe("待核准，來自「旅遊規劃」");
});

test("T124 (b): three cards from other conversations: one press of 下一張 shows the second", async () => {
  const cards = [card(1, "a"), card(2, "a"), card(3, "b")];
  const { root } = await render(dock(cards));
  expect([num(root), title(root)]).toEqual(["1／3", "執行腳本：動作 1"]);
  // Only the card shown is in the page.
  expect(root.querySelectorAll("article")).toHaveLength(1);
  const arrow = next(root);
  arrow.focus();
  await act(async () => arrow.click());
  expect([num(root), title(root)]).toEqual(["2／3", "執行腳本：動作 2"]);
  // The arrow pressed keeps the focus: a second press goes on to the third.
  expect(document.activeElement).toBe(arrow);
  expect(root.querySelector("[aria-live=polite]")?.textContent).toBe(
    "第 2 張，共 3 張：動作 2，push2 @ v1，待核准",
  );
  await act(async () => next(root).click());
  expect(num(root)).toBe("3／3");
  expect(next(root).getAttribute("aria-disabled")).toBe("true");
});

test("T124 (c): the card shown decided elsewhere: the next one shows at once; the last, the one before", async () => {
  const shows: string[] = [];
  const cards = [card(1, "a"), card(2, "a"), card(3, "b")];
  const view = (cs: readonly Card[]) => dock(cs, { onShow: (id) => shows.push(id) });
  const { root, rerender } = await render(view(cards));
  await act(async () => next(root).click());
  expect(title(root)).toBe("執行腳本：動作 2");
  const gone = (n: number) =>
    ({
      ...cards[n - 1],
      resolved: { state: "approved", here: false, source: "other_device" },
    }) as Card;
  // 2 decided on another device: 3 takes its place, the index kept, with no press.
  await rerender(view([cards[0] as Card, gone(2), cards[2] as Card]));
  expect([num(root), title(root)]).toEqual(["2／2", "執行腳本：動作 3"]);
  // 3 was the last: the one before it.
  await rerender(view([cards[0] as Card, gone(2), gone(3)]));
  expect(title(root)).toBe("執行腳本：動作 1");
  expect(root.querySelector(".pager .num")).toBeNull();
  // Each card put in another's place was not read: App is told, to hold its decision.
  expect(shows).toEqual([cards[1], cards[2], cards[0]].map((c) => c?.approval.approvalId));
});

test("T128: × folds the other conversations' cards into the bar; 檢視 opens them again; no card changes", async () => {
  const decided: string[] = [];
  const cards = [card(1, "a")];
  const { root } = await render(dock(cards, { onDecide: (_, d) => decided.push(d) }));
  const close = root.querySelector<HTMLButtonElement>(
    '[aria-label="收合為通知條"]',
  ) as HTMLButtonElement;
  close.focus();
  await act(async () => close.click());
  expect(root.querySelector("article")).toBeNull();
  const bar = root.querySelector(".dock-bar") as HTMLElement;
  expect(bar.querySelector(".what")?.textContent).toBe(
    "待核准（1）：來自「專案週報整理」 · api.example.com",
  );
  // The focus is not dropped on the page: it goes to 檢視.
  expect(document.activeElement).toBe(button(root, "檢視"));
  expect(decided).toEqual([]);
  expect(cards[0]).toEqual(card(1, "a"));
  await act(async () => button(root, "檢視").click());
  expect(root.querySelector(".dock-bar")).toBeNull();
  expect(title(root)).toBe("執行腳本：動作 1");
  expect(root.querySelector(".tags .tag")?.textContent).toBe("待核准");
});

test("folded, this conversation's cards stay; the bar counts the others", async () => {
  const { root } = await render(dock([card(1, "a"), card(2, "here"), card(3, "b")]));
  expect(num(root)).toBe("1／3");
  await act(async () =>
    root.querySelector<HTMLButtonElement>('[aria-label="收合為通知條"]')?.click(),
  );
  expect(root.querySelector(".dock-bar .what")?.textContent).toBe(
    "待核准（2）：來自「專案週報整理」 · api.example.com",
  );
  expect(title(root)).toBe("執行腳本：動作 2");
  expect(root.querySelector(".pager")).toBeNull();
});

test("a question of this conversation is in the dock, paged with the approvals in the order they came", async () => {
  const answered: unknown[] = [];
  const { root } = await render(
    dock([card(1, "a")], {
      questions: [question(2, "here"), question(3, "b")],
      onAnswer: (q, a) => answered.push([q.question.questionId, a]),
    }),
  );
  expect(num(root)).toBe("1／2");
  await act(async () => next(root).click());
  expect(root.querySelector(".qt")?.textContent).toBe("問題 2？");
  expect(root.textContent).not.toContain("待核准，來自");
  await act(async () => root.querySelectorAll<HTMLButtonElement>(".qopt")[1]?.click());
  expect(answered).toEqual([
    [question(2, "here").question.questionId, [{ kind: "choice", choices: [1] }]],
  ]);
});

test("decide goes to App with the card, the decision and the scope", async () => {
  const decided: unknown[] = [];
  const c = card(1, "here");
  const { root } = await render(dock([c], { onDecide: (k, d, s) => decided.push([k, d, s]) }));
  await act(async () => button(root, "允許一次").click());
  await act(async () => button(root, "拒絕（預設）").click());
  expect(decided).toEqual([
    [c, "approved", undefined],
    [c, "denied", undefined],
  ]);
});

test("the focus: deny of the card App names; sent, it stays on the card's frame, not on another's deny", async () => {
  const c = card(1, "here");
  const id = c.approval.approvalId;
  const { root, rerender } = await render(dock([c, card(2, "a")], { focus: id }));
  expect(document.activeElement).toBe(button(root, "拒絕（預設）"));
  await rerender(dock([{ ...c, deciding: "m1" }, card(2, "a")], { focus: id }));
  expect(document.activeElement).toBe(root.querySelector(".dock-page"));
  // Its result came: the next card is in its place, and the frame keeps the focus.
  await rerender(
    dock([{ ...c, resolved: { state: "approved", here: true } }, card(2, "a")], { focus: id }),
  );
  expect(title(root)).toBe("執行腳本：動作 2");
  expect(document.activeElement).toBe(root.querySelector(".dock-page"));
});

test("the layout goes to App after every render: whether it pages, which card, in what order", async () => {
  const layouts: DockLayout[] = [];
  const cards = [card(1, "a"), card(2, "b")];
  const { root } = await render(dock(cards, { onLayout: (l) => layouts.push(l) }));
  const ids = cards.map((c) => c.approval.approvalId);
  expect(layouts.at(-1)).toEqual({ paged: true, shown: ids[0], order: ids });
  await act(async () => next(root).click());
  expect(layouts.at(-1)).toEqual({ paged: true, shown: ids[1], order: ids });
});
