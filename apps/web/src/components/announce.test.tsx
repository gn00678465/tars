// @vitest-environment jsdom
import type { WireApproval } from "@tars/protocol";
import { act } from "react";
import { afterEach, expect, test } from "vite-plus/test";
import { render } from "../render.ts";
import type { Card, QuestionCard as Question } from "../state.ts";
import { announceText, arrivalText, useAnnounce } from "./announce.ts";
import { type DockLayout, dockItems } from "./Dock.tsx";

afterEach(() => {
  document.body.innerHTML = "";
});

type ScriptApproval = Extract<WireApproval, { action: "run_script" }>;

const approval: ScriptApproval = {
  approvalId: "01a1fd71-be41-71e7-809a-4bb1e56800aa",
  conv: "conv-1",
  hash: "0123456789abcdef".repeat(4),
  action: "run_script",
  script: "push",
  version: "v1",
  summary: "推播一則通知",
  effects: "external-write",
  domains: ["api.example.com", "*"],
  secret: "bark",
  argv: [],
  expiresAt: 1_800_000_600_000,
};

const mcpApproval: Extract<WireApproval, { action: "mcp_call" }> = {
  approvalId: "01a1fd71-be41-71e7-809a-4bb1e56800bb",
  conv: "conv-1",
  hash: "fedcba9876543210".repeat(4),
  action: "mcp_call",
  server: "search",
  serverUrl: "https://mcp.example.com/mcp",
  tool: "delete_page",
  description: "",
  arguments: "{}",
  reasons: ["destructive", "not_read_only"],
  toolsSha256: "1".repeat(64),
  pinnedSha256: "1".repeat(64),
  expiresAt: 1_800_000_600_000,
};

const question: Question = {
  question: {
    questionId: "01a1fd71-be41-71e7-809a-4bb1e56800cc",
    conv: "conv-1",
    callId: "01a1fd71-be41-71e7-809a-4bb1e56800cd",
    title: "確認行程偏好",
    questions: [{ question: "哪個？", options: [{ label: "甲" }, { label: "乙" }] }],
    expiresAt: 1_800_000_600_000,
  },
  arrived: 3,
};

test("one card: script, effect and where it connects, and where the focus is", () => {
  expect(announceText(approval)).toBe(
    "需要核准：執行腳本 push，影響寫外部，連線 api.example.com、任意主機。預設焦點在拒絕按鈕。",
  );
  expect(announceText({ ...approval, effects: "read-only", domains: [] })).toBe(
    "需要核准：執行腳本 push，影響只讀，不連線。預設焦點在拒絕按鈕。",
  );
  expect(announceText({ ...approval, domains: ["*"] })).toBe(
    "需要核准：執行腳本 push，影響寫外部，連線任意主機。預設焦點在拒絕按鈕。",
  );
  const doing = { ...approval, actionText: "記帳：午餐 128 元" };
  expect(announceText(doing)).toBe(
    "需要核准：記帳：午餐 128 元：執行腳本 push，影響寫外部，連線 api.example.com、任意主機。預設焦點在拒絕按鈕。",
  );
  expect(announceText(mcpApproval)).toBe(
    "需要核准：呼叫 MCP 工具 search/delete_page，工具標示會刪改資料、工具沒有標示唯讀。預設焦點在拒絕按鈕。",
  );
  // Behind the pager: where it is, and no button named.
  expect(announceText(approval, { at: 2, of: 3, way: "下" })).toBe(
    "另有一張待核准（第 2 張，共 3 張）：執行腳本 push，影響寫外部，連線 api.example.com、任意主機。按下一張查看。",
  );
});

const items = (cards: readonly Card[], questions: readonly Question[] = []) =>
  dockItems(cards, questions, "conv-1");

test("T124 (a): two cards in one batch are one sentence: 需要核准 2 張 and both actions", () => {
  const doing = { ...approval, actionText: "推播午餐通知" };
  const batch = items([
    { approval: doing, arrived: 1 },
    { approval: mcpApproval, arrived: 2 },
  ]);
  expect(arrivalText(batch)).toBe(
    "需要核准 2 張：推播午餐通知：執行腳本 push，影響寫外部，連線 api.example.com、任意主機；呼叫 MCP 工具 search/delete_page，工具標示會刪改資料、工具沒有標示唯讀。預設焦點在拒絕按鈕。",
  );
  // One alone is said as before; a question joins the sentence.
  expect(arrivalText(items([{ approval, arrived: 1 }]))).toBe(announceText(approval));
  expect(arrivalText(items([], [question]))).toBe("需要回答：確認行程偏好。");
  expect(arrivalText(items([{ approval, arrived: 1 }], [question]))).toBe(
    "需要核准：執行腳本 push，影響寫外部，連線 api.example.com、任意主機。需要回答：確認行程偏好。預設焦點在拒絕按鈕。",
  );
});

function Alert(props: { cards: readonly Card[]; layout?: DockLayout }) {
  const text = useAnnounce(items(props.cards), () => props.layout);
  return <div role="alert">{text}</div>;
}
const tick = () => act(async () => new Promise((r) => setTimeout(r, 0)));
const said = (root: HTMLElement) => root.querySelector("[role=alert]")?.textContent;

test("T124 (a): cards that come in one task are said once, together; a card said is not said again", async () => {
  const two = [
    { approval, arrived: 1 },
    { approval: mcpApproval, arrived: 2 },
  ];
  const { root, rerender } = await render(<Alert cards={[]} />);
  // Two renders in one task (two messages, one batch): one sentence after it.
  await act(async () => {
    void rerender(<Alert cards={two.slice(0, 1)} />);
    void rerender(<Alert cards={two} />);
  });
  await tick();
  expect(said(root)).toMatch(/^需要核准 2 張：執行腳本 push.*；呼叫 MCP 工具 search\/delete_page/);
  // Resent after a reconnect: not new.
  await rerender(<Alert cards={[...two]} />);
  await tick();
  expect(said(root)).toMatch(/^需要核准 2 張/);
  // All gone: the alert empties.
  await rerender(<Alert cards={[]} />);
  await tick();
  expect(said(root)).toBe("");
});

test("one card behind the pager is said where it is", async () => {
  const first = { approval, arrived: 1 };
  const second = {
    approval: { ...approval, approvalId: "01a1fd71-be41-71e7-809a-4bb1e56800dd" },
    arrived: 2,
  };
  const { root, rerender } = await render(<Alert cards={[first]} />);
  await tick();
  expect(said(root)).toBe(announceText(approval));
  await rerender(
    <Alert
      cards={[first, second]}
      layout={{
        paged: true,
        shown: approval.approvalId,
        order: [approval.approvalId, second.approval.approvalId],
      }}
    />,
  );
  await tick();
  expect(said(root)).toBe(announceText(second.approval, { at: 2, of: 2, way: "下" }));
});
