// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, test } from "vite-plus/test";
import { App } from "./App.tsx";
import { button, render } from "./render.ts";
import { server, socketHarness } from "./testing.ts";

afterEach(() => {
  document.body.innerHTML = "";
});

const CONTEXT = {
  contextUsed: 48_200,
  contextLimit: 200_000,
  cacheHitPct: 92,
  warnRatio: 0.6,
  compactRatio: 0.75,
  stopRatio: 0.85,
  autoCompact: true,
};

/** The page on conv-1, the local end having sent its context when `context` is given. */
async function opened(context?: object) {
  const h = socketHarness();
  const r = await render(<App socket={h.socket} now={h.now} />);
  await act(async () => h.last().ready());
  await act(async () => {
    h.last().receive(server("relay.status", { online: true }));
    h.last().receive(
      server("conv.list.result", {
        convs: [{ id: "conv-1", title: "甲", provider: "anthropic", model: "m", updatedAt: 1 }],
      }),
    );
  });
  await act(async () => (r.root.querySelector(".side-bar .conv") as HTMLButtonElement).click());
  await act(async () => {
    h.last().receive(
      server("conv.snapshot", { epoch: "epoch-1", more: false, items: [] }, { conv: "conv-1" }),
    );
    if (context !== undefined)
      h.last().receive(server("conv.context", context, { conv: "conv-1" }));
  });
  const area = r.root.querySelector("textarea") as HTMLTextAreaElement;
  const type = (value: string) =>
    act(async () => {
      // oxlint-disable-next-line typescript/unbound-method
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      set?.call(area, value);
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const key = (k: string) =>
    act(
      async () => void area.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })),
    );
  const sent = (kind: string) =>
    h
      .last()
      .messages()
      .filter((m) => m.kind === kind);
  const receive = (m: unknown) => act(async () => h.last().receive(m));
  return { h, ...r, type, key, sent, receive };
}

/** The usage ring in the composer's toolbar. */
const ringOf = (root: HTMLElement) =>
  root.querySelector<HTMLButtonElement>('.composer button[aria-label^="Context 已用"]');
const slashCmds = (root: HTMLElement) =>
  [...root.querySelectorAll(".menu.slash .cmd")].map((e) => e.textContent);

test("an older local end (no conv.context): no ring, no /compact", async () => {
  const { root, type, unmount } = await opened();
  expect(ringOf(root)).toBeNull();
  await type("/");
  expect(slashCmds(root)).not.toContain("/compact");
  unmount();
});

test("E1, E3: the ring; /compact with what to keep sends conv.compact; 壓縮中 can be stopped", async () => {
  const { root, type, key, sent, receive, unmount } = await opened(CONTEXT);
  const ring = ringOf(root) as HTMLButtonElement;
  expect(ring.getAttribute("aria-label")).toBe("Context 已用 24%");
  // Under the warn line: no state colour.
  expect(ring.querySelector("circle.fill")?.getAttribute("class")).toBe("fill");
  await type("/");
  expect(slashCmds(root)[0]).toBe("/compact");
  await type("/compact 保留快照日期");
  await key("Enter");
  const [compact] = sent("conv.compact");
  expect([compact?.conv, compact?.p]).toEqual(["conv-1", { focus: "保留快照日期" }]);
  expect(sent("turn.submit")).toHaveLength(0);
  await receive(server("ack", {}, { re: compact?.id }));
  await receive(server("compact", { state: "started" }, { conv: "conv-1" }));
  expect(root.querySelector(".turn-status")?.textContent).toBe("壓縮中…");
  await act(async () => button(root, "停止").click());
  expect(sent("turn.abort").map((m) => m.conv)).toEqual(["conv-1"]);
  await receive(server("compact", { state: "aborted" }, { conv: "conv-1" }));
  expect(root.querySelector(".turn-status")).toBeNull();
  expect(root.querySelector(".task-notice-title")?.textContent).toBe("壓縮已取消");
  unmount();
});

test("E2, E3: the sheet says the local end's figures and starts a compaction; busy is a failure card", async () => {
  const { root, sent, receive, unmount } = await opened({ ...CONTEXT, lastCompactedAt: 1 });
  const ring = ringOf(root) as HTMLButtonElement;
  expect(ring.getAttribute("aria-expanded")).toBe("false");
  await act(async () => ring.click());
  expect(ring.getAttribute("aria-expanded")).toBe("true");
  const sheet = document.querySelector(".sheet-panel") as HTMLElement;
  expect(sheet.querySelector(".used")?.textContent).toBe("48k ／ 200k · 24%");
  const values = [...sheet.querySelectorAll("dd")].map((d) => d.textContent);
  expect(values[0]).toBe("92%");
  expect(values[2]).toBe("75% 自動壓縮 · 85% 硬停");
  await act(async () => button(document.body, "壓縮對話").click());
  expect(document.querySelector(".sheet-panel")).toBeNull();
  expect(ring.getAttribute("aria-expanded")).toBe("false");
  const [compact] = sent("conv.compact");
  expect(compact?.p).toEqual({});
  await receive(server("nack", { reason: "busy" }, { re: compact?.id }));
  expect(root.querySelector(".task-notice.error .task-notice-title")?.textContent).toBe(
    "壓縮失敗：本機端正在跑另一個回合",
  );
  unmount();
});

test("E5, auto compaction on: past the stop line the hint offers compaction, and the send goes", async () => {
  const { root, type, key, sent, unmount } = await opened({ ...CONTEXT, contextUsed: 174_000 });
  expect(root.querySelector(".composer .reason")).toBeNull();
  const hint = root.querySelector(".task-notice.warn") as HTMLElement;
  expect(hint.querySelector(".task-notice-title")?.textContent).toBe("這個對話太長（87%）");
  expect(hint.querySelector(".task-notice-desc")?.textContent).toBe(
    "已超過 85% 硬停門檻。送出時本機端會先自動壓縮較早的部分；也可以先手動壓縮。",
  );
  await act(async () => button(root, "開啟壓縮").click());
  expect(document.getElementById("context-title")?.textContent).toBe("Context");
  await act(async () =>
    (document.querySelector('.sheet-panel [aria-label="關閉"]') as HTMLButtonElement).click(),
  );
  expect(document.querySelector(".sheet-panel")).toBeNull();
  await type("你好");
  await key("Enter");
  expect(sent("turn.submit")).toHaveLength(1);
  unmount();
});

test("E5, auto compaction off: past the stop line the send is off with the reason, and /compact still goes", async () => {
  const { root, type, key, sent, unmount } = await opened({
    ...CONTEXT,
    contextUsed: 174_000,
    autoCompact: false,
  });
  expect(root.querySelector(".composer .reason")?.textContent).toBe(
    "這個對話太長（87%），超過硬停門檻。請先執行 /compact，或開新對話接續",
  );
  expect(root.querySelector(".task-notice.warn .task-notice-title")?.textContent).toBe(
    "這個對話太長（87%），請先壓縮或開新對話接續",
  );
  await type("你好");
  await key("Enter");
  expect(sent("turn.submit")).toHaveLength(0);
  // From the menu it stays in the box for what to keep, as /wiki; the next Enter sends it.
  await type("/compact");
  await key("Enter");
  expect((root.querySelector("textarea") as HTMLTextAreaElement).value).toBe("/compact ");
  expect(sent("conv.compact")).toHaveLength(0);
  await key("Enter");
  expect(sent("conv.compact")).toHaveLength(1);
  unmount();
});

const notices = (root: HTMLElement) =>
  [...root.querySelectorAll(".task-notice .task-notice-title")].map((e) => e.textContent);

test("the owner's compaction: its notice says no limit, and is gone once the summary comes", async () => {
  const { root, type, key, sent, receive, unmount } = await opened(CONTEXT);
  await type("/compact ");
  await key("Enter");
  const [compact] = sent("conv.compact");
  await receive(server("ack", {}, { re: compact?.id }));
  await receive(server("compact", { state: "started" }, { conv: "conv-1" }));
  await receive(
    server("notice", { code: "compact_start", data: { trigger: "manual" } }, { conv: "conv-1" }),
  );
  expect(notices(root)).toEqual(["正在壓縮較早的部分"]);
  await receive(
    server(
      "item",
      {
        item: {
          seq: 9,
          turn: "turn-c",
          kind: "compaction",
          text: "## Goal\n- x",
          truncated: false,
          trigger: "manual",
          keptTokens: 20_000,
          firstKeptSeq: 1,
        },
      },
      { conv: "conv-1" },
    ),
  );
  await receive(server("compact", { state: "completed" }, { conv: "conv-1" }));
  expect(notices(root)).toEqual([]);
  expect(root.querySelector(".turn-status")).toBeNull();
  // Still gone after the next message and its reply.
  await type("暗號是？");
  await key("Enter");
  const [submit] = sent("turn.submit");
  const requestId = (submit?.p as { requestId: string } | undefined)?.requestId;
  await receive(
    server("turn", { turn: "turn-2", requestId, state: "started" }, { conv: "conv-1" }),
  );
  await receive(
    server("turn", { turn: "turn-2", requestId, state: "completed" }, { conv: "conv-1" }),
  );
  expect(notices(root)).toEqual([]);
  unmount();
});

test("an automatic compaction says the limit; its notice goes when the turn starts", async () => {
  const { root, receive, unmount } = await opened(CONTEXT);
  await receive(
    server("notice", { code: "compact_start", data: { trigger: "auto" } }, { conv: "conv-1" }),
  );
  expect(notices(root)).toEqual(["上下文接近上限，正在壓縮較早的部分"]);
  expect(root.querySelector(".turn-status")?.textContent).toBe("壓縮中…");
  await receive(server("turn", { turn: "turn-2", state: "started" }, { conv: "conv-1" }));
  expect(notices(root)).toEqual([]);
  unmount();
});

test("a skipped compaction's card goes with the next message", async () => {
  const { root, type, key, sent, receive, unmount } = await opened(CONTEXT);
  await type("/compact ");
  await key("Enter");
  const [compact] = sent("conv.compact");
  await receive(server("ack", {}, { re: compact?.id }));
  await receive(server("compact", { state: "started" }, { conv: "conv-1" }));
  await receive(server("compact", { state: "skipped" }, { conv: "conv-1" }));
  expect(notices(root)).toEqual(["沒有可以壓縮的部分"]);
  await type("下一則");
  await key("Enter");
  expect(notices(root)).toEqual([]);
  unmount();
});

test("after a compaction, before a request measures it: the local end's estimate, marked 約", async () => {
  const { root, unmount } = await opened({ ...CONTEXT, contextUsed: 24_000, estimated: true });
  const ring = ringOf(root) as HTMLButtonElement;
  expect(ring.getAttribute("aria-label")).toBe("Context 已用 約 12%");
  await act(async () => ring.click());
  expect(document.querySelector(".sheet-panel .used")?.textContent).toBe("約 24k ／ 200k · 12%");
  expect(document.querySelector(".sheet-panel dd")?.textContent).toBe(
    "壓縮後的估計，下一則訊息後更新",
  );
  unmount();
});
