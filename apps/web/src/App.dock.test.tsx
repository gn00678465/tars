// @vitest-environment jsdom
// The dock through App (M5 The Dock Rule): what a card or a question in it sends, what a refusal
// leaves there, and where a decided one goes (its record line in the thread). The Dock alone is
// in components/Dock.test.tsx; the pager and the decision's guards in App.pager.test.tsx and
// App.decide.test.tsx.
import type { ServerMessage } from "@tars/protocol";
import { act } from "react";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { App } from "./App.tsx";
import { render, button } from "./render.ts";
import { frame, press, server, socketHarness } from "./testing.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

const CONVS = ["conv-1", "conv-2"].map((id, i) => ({
  id,
  title: `對話 ${i + 1}`,
  provider: "anthropic",
  model: "claude-sonnet-5-5",
  updatedAt: 1_000 - i,
}));
const TURN = "turn-1";
const ASK = "call-ask-1";

const approval = (n: number, conv: string, over: Record<string, unknown> = {}) =>
  server("approval.request", {
    approval: {
      approvalId: `approval-${n}`,
      conv,
      hash: String(n).repeat(64).slice(0, 64),
      action: "run_script",
      script: `s${n}`,
      version: "v1",
      summary: "做一件事",
      effects: "local-write",
      domains: [],
      secret: null,
      argv: [],
      expiresAt: 600_000,
      ...over,
    },
  });

const TITLE = "選哪一個方案";
const question = server("question.request", {
  question: {
    questionId: "question-1",
    conv: "conv-1",
    callId: ASK,
    title: TITLE,
    questions: [{ question: "要用哪個方案？", options: [{ label: "甲" }, { label: "乙" }] }],
    expiresAt: 600_000,
  },
});

/** The page on a new conversation, or open on 對話 1 with a turn that called ask_owner. */
async function page(open: boolean) {
  const h = socketHarness();
  const r = await render(<App socket={h.socket} now={h.now} />);
  const receive = (m: ServerMessage) => act(async () => h.last().receive(m));
  await act(async () => h.last().ready());
  await receive(server("relay.status", { online: true }));
  await receive(server("conv.list.result", { convs: CONVS }));
  if (open) {
    await act(async () =>
      (
        [...r.root.querySelectorAll<HTMLButtonElement>(".side-bar .conv")].find((b) =>
          b.textContent?.startsWith("對話 1"),
        ) as HTMLButtonElement
      ).click(),
    );
    const items = [
      { seq: 1, turn: TURN, kind: "user", text: "幫我挑一個", truncated: false },
      {
        seq: 2,
        turn: TURN,
        kind: "tool_call",
        callId: ASK,
        name: "ask_owner",
        input: JSON.stringify({ title: TITLE }),
        truncated: false,
      },
    ];
    await receive(
      server("conv.snapshot", { epoch: "epoch-1", more: false, items }, { conv: "conv-1" }),
    );
  }
  const sent = (kind: string) =>
    h
      .last()
      .messages()
      .filter((m) => m.kind === kind);
  const dock = () => r.root.querySelector<HTMLElement>("section.dock");
  const records = () =>
    [...r.root.querySelectorAll(".thread-scroll .record .what")].map((e) => e.textContent);
  return { h, ...r, receive, sent, dock, records };
}

describe("an approval in the dock", () => {
  test("T118 (a) 此對話皆允許 sends approval.decide with scope conversation", async () => {
    const t = await page(true);
    await t.receive(approval(1, "conv-1", { allowConversation: true }));
    const caret = t.dock()?.querySelector<HTMLElement>('[aria-label="展開更多允許選項"]');
    expect(caret).toBeDefined();
    await press(caret as HTMLElement);
    await frame();
    const item = document.querySelector<HTMLElement>("[role=menuitem]") as HTMLElement;
    expect(item.querySelector("b")?.textContent).toBe("此對話皆允許");
    await press(item);
    expect(t.sent("approval.decide").map((m) => m.p)).toEqual([
      {
        approvalId: "approval-1",
        decision: "approved",
        hash: "1".repeat(64),
        scope: "conversation",
      },
    ]);
    t.unmount();
  });

  test("T126 (e) not_allowed for a scope: the card stays, with the warn line", async () => {
    const t = await page(true);
    await t.receive(approval(1, "conv-1", { allowConversation: true }));
    await press(t.dock()?.querySelector('[aria-label="展開更多允許選項"]') as HTMLElement);
    await frame();
    await press(document.querySelector("[role=menuitem]") as HTMLElement);
    const [decide] = t.sent("approval.decide");
    await t.receive({ ...server("nack", { reason: "not_allowed" }), re: decide?.id });
    const card = t.dock()?.querySelector("article.approval");
    expect(card).not.toBeNull();
    expect(card?.querySelector(".card-err")?.textContent).toBe(
      "沒有套用「此對話皆允許」，這張卡仍待核准。",
    );
    // It waits for either decision again.
    expect(card?.querySelector(".tags .tag:last-child")?.textContent).toBe("待核准");
    expect(button(t.root, "允許一次").disabled).toBe(false);
    expect(button(t.root, "拒絕（預設）").disabled).toBe(false);
    t.unmount();
  });

  test("T128 a phone: × folds a card from another conversation into the bar; 檢視 shows it again; nothing is sent", async () => {
    vi.stubGlobal("matchMedia", (q: string) => ({
      matches: /max-width/.test(q),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    const t = await page(false);
    await t.receive(approval(1, "conv-2"));
    expect(t.dock()?.className).toBe("dock phone");
    expect(t.dock()?.querySelector(".label.from")?.textContent).toBe("待核准，來自「對話 2」");
    const fold = t.dock()?.querySelector<HTMLButtonElement>('[aria-label="收合為通知條"]');
    fold?.focus();
    await act(async () => fold?.click());
    expect(t.dock()?.querySelector("article.approval")).toBeNull();
    expect(t.dock()?.querySelector(".dock-bar .what")?.textContent).toBe(
      "待核准（1）：來自「對話 2」 · 不連線",
    );
    // The focus is not dropped on the page.
    expect(document.activeElement).toBe(button(t.root, "檢視"));
    await act(async () => button(t.root, "檢視").click());
    expect(t.dock()?.querySelector(".dock-bar")).toBeNull();
    expect(t.dock()?.querySelector("article.approval .csub")?.textContent).toBe("s1 @ v1");
    expect(t.dock()?.querySelector(".tags .tag:last-child")?.textContent).toBe("待核准");
    expect(t.sent("approval.decide")).toEqual([]);
    t.unmount();
  });
});

describe("a question in the dock", () => {
  test("T119 (b) answering sends question.answer", async () => {
    const t = await page(true);
    await t.receive(question);
    expect(t.dock()?.querySelector(".question .qt")?.textContent).toBe("要用哪個方案？");
    await act(async () => t.dock()?.querySelectorAll<HTMLButtonElement>(".qopt")[1]?.click());
    expect(t.sent("question.answer").map((m) => m.p)).toEqual([
      { questionId: "question-1", answers: [{ kind: "choice", choices: [1] }] },
    ]);
    t.unmount();
  });

  test("T119 (h) already_decided turns the card into its record", async () => {
    const t = await page(true);
    await t.receive(question);
    await act(async () => t.dock()?.querySelector<HTMLButtonElement>(".qopt")?.click());
    const [answer] = t.sent("question.answer");
    expect(t.records()).toEqual([]);
    // The wire's nack has no "answered" state: a question's already_decided comes without one.
    await t.receive({
      ...server("nack", { reason: "already_decided", source: "other_device" }),
      re: answer?.id,
    });
    expect(t.dock()).toBeNull();
    expect(t.records()).toEqual([`已由其他裝置回答：${TITLE}`]);
    t.unmount();
  });

  test("T119 (f) answered on another device: the card goes, and the thread says so", async () => {
    const t = await page(true);
    await t.receive(question);
    expect(t.dock()?.querySelector(".question")).not.toBeNull();
    await t.receive(
      server("question.resolved", {
        questionId: "question-1",
        state: "answered",
        source: "other_device",
      }),
    );
    expect(t.dock()).toBeNull();
    expect(t.records()).toEqual([`已由其他裝置回答：${TITLE}`]);
    t.unmount();
  });
});
