// @vitest-environment jsdom
import {
  skillInvocationText,
  type WireApproval,
  type WireItem,
  type WireQuestion,
  type WireStatus,
} from "@tars/protocol";
import { act } from "react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { render } from "../render.ts";
import { type Card, initial, type QuestionCard, type State } from "../state.ts";
import { effortName } from "./RunSetup.tsx";
import { type TarsPose, tarsMarkSelector } from "./TarsMark.tsx";
import { forkTarget, Thread as Rows } from "./Thread.tsx";
import { inScroller, noticeTone } from "../testing.ts";

/** The thread's rows are the scroller's (App.tsx). */
const Thread = (props: Parameters<typeof Rows>[0]) => inScroller(<Rows {...props} />);

afterEach(() => {
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const T = "turn-00000001";
/** 2026-12-04 06:05 UTC: 14:05 in Taipei. */
const AT = Date.UTC(2026, 11, 4, 6, 5);
const STATUS = (timeZone?: string) =>
  ({
    now: AT,
    providers: [],
    ...(timeZone === undefined ? {} : { timeZone }),
  }) as unknown as WireStatus;

const base = (over: Partial<State>): State => ({
  ...initial,
  connection: "open",
  conv: "conv-1",
  status: STATUS("UTC"),
  ...over,
});

const user = (seq: number, text = "幫我整理", turn = T): WireItem => ({
  seq,
  turn,
  kind: "user",
  text,
  truncated: false,
});
const reply = (seq: number, extra: Record<string, unknown> = {}, turn = T): WireItem =>
  ({
    seq,
    turn,
    kind: "assistant",
    text: "已整理。",
    truncated: false,
    state: "complete",
    ...extra,
  }) as WireItem;
const call = (
  seq: number,
  callId: string,
  name = "tars",
  input = '{"argv":["memory","remember","x"]}',
) =>
  ({ seq, turn: T, kind: "tool_call", callId, name, input, truncated: false, at: AT }) as WireItem;
const result = (seq: number, callId: string, status: string, extra: Record<string, unknown> = {}) =>
  ({
    seq,
    turn: T,
    kind: "tool_result",
    callId,
    status,
    text: "結果",
    truncated: false,
    ...extra,
  }) as WireItem;

/** One tool call per status the local end ends a call with (ToolCallEndState), plus one running. */
function steps(statuses: readonly (string | undefined)[]): State {
  const items: WireItem[] = statuses.flatMap((status, i) => {
    const callId = `call-0000000${i}`;
    const c = call(i * 2 + 1, callId);
    return status === undefined ? [c] : [c, result(i * 2 + 2, callId, status)];
  });
  return base({ items });
}

const click = (el: Element | null | undefined) =>
  act(async () => (el as HTMLButtonElement).click());

/** Opens the turn's timeline from its process line. */
const openSteps = (root: HTMLElement) => click(root.querySelector("button.proc.summary"));

/** A tool step's line: who, its result in words, the words' tone, its leading icon. */
/** A step's icon: lucide's name for it, or the rolling TARS while it runs. */
const stepIcon = (e: Element) =>
  e.querySelector(`.tool-step-summary ${tarsMarkSelector("rolling")}`) !== null
    ? "TarsMark rolling"
    : e
        .querySelector(".tool-step-summary svg")
        ?.getAttribute("class")
        ?.match(/lucide-[a-z-]+/)?.[0];
const stepLine = (e: Element) => {
  const r = e.querySelector(".tool-step-result");
  return [
    e.querySelector(".tool-step-name")?.textContent,
    r?.textContent,
    [...(r?.classList ?? [])].filter((c) => c !== "tool-step-result" && c !== "sr-only").join(" "),
    stepIcon(e),
  ];
};

// P3b, C6: 失敗 alone has the error tone; a call the local end stopped is 結果不明 (warn), never
// 中斷. Each result is said in words, a done one too (behind its check).
test("T121 (a): each end state of a tool call in words; an interrupted call is 結果不明 (warn); a refused call reads 已擋下", async () => {
  const ends = [
    "done",
    "failed",
    "denied",
    "expired",
    "cancelled",
    "skipped",
    "refused",
    "interrupted",
  ];
  const { root } = await render(<Thread state={steps([...ends, undefined])} />);
  expect(root.querySelector(".steps")).toBeNull();
  await openSteps(root);
  const lines = [...root.querySelectorAll(".steps .tool-step")].map(stepLine);
  expect(lines).toEqual([
    ["已執行 tars 指令", "完成", "ok", "lucide-square-terminal"],
    ["執行 tars 指令", "失敗", "error", "lucide-square-terminal"],
    ["執行 tars 指令", "已拒絕", "", "lucide-square-terminal"],
    ["執行 tars 指令", "已過期", "", "lucide-square-terminal"],
    ["執行 tars 指令", "已取消", "", "lucide-square-terminal"],
    ["執行 tars 指令", "已略過", "", "lucide-square-terminal"],
    ["已擋下", "沒有執行", "warn", "lucide-square-terminal"],
    ["執行 tars 指令", "結果不明", "warn", "lucide-square-terminal"],
    ["正在執行 tars 指令", "執行中", "", "TarsMark rolling"],
  ]);
  expect(root.textContent).not.toContain("中斷");
});

test("a status this page does not know is shown as sent, not dropped", async () => {
  const { root } = await render(<Thread state={steps(["later_status"])} />);
  await openSteps(root);
  expect(root.querySelector(".tool-step .tool-step-result")?.textContent).toBe("later_status");
});

test("the process line counts the calls by tool, in the order they came, with ok once the turn is done", async () => {
  const items = [
    user(1),
    call(2, "c1", "skill_load", '{"name":"web-md"}'),
    call(3, "c2", "file_read", '{"path":"a.md"}'),
    call(4, "c3", "skill_load", '{"name":"other"}'),
    call(5, "c4", "file_read", '{"path":"b.md"}'),
    call(6, "c5", "file_read", '{"path":"c.md"}'),
    reply(7),
  ];
  const turnTimes = { [T]: { startedAt: AT, endedAt: AT + 42_000, state: "completed" } };
  const { root } = await render(<Thread state={base({ items, turnTimes })} />);
  const proc = root.querySelector("button.proc.summary") as HTMLElement;
  expect(proc.querySelector(".what")?.textContent).toBe("載入 skill 2 次、讀檔 3 次");
  expect(proc.querySelector(".t-ok")?.getAttribute("class")).toContain("lucide-check");
  // The turn row and the process line open the same timeline.
  const row = root.querySelector("button.turn") as HTMLElement;
  expect([row.getAttribute("aria-expanded"), proc.getAttribute("aria-expanded")]).toEqual([
    "false",
    "false",
  ]);
  await click(row);
  expect([row.getAttribute("aria-expanded"), proc.getAttribute("aria-expanded")]).toEqual([
    "true",
    "true",
  ]);
  expect(row.getAttribute("aria-controls")).toBe(root.querySelector(".steps")?.id);
  expect([...root.querySelectorAll(".steps .tool-step-target")].map((e) => e.textContent)).toEqual([
    "web-md",
    "a.md",
    "other",
    "b.md",
    "c.md",
  ]);
  await click(proc);
  expect(root.querySelector(".steps")).toBeNull();
});

const usage = (extra: Record<string, unknown>): State =>
  base({
    items: [
      {
        seq: 1,
        turn: T,
        kind: "usage",
        inputTokens: 19_340,
        outputTokens: 216,
        costUsd: 0.0104,
        costSource: "table",
        ...extra,
      } as WireItem,
    ],
  });

const usageOpen = async (state: State) => {
  const { root } = await render(<Thread state={state} />);
  const line = root.querySelector("button.usage") as HTMLElement;
  const text = line.querySelector(".num")?.textContent;
  await click(line);
  return {
    text,
    spans: [...root.querySelectorAll(".msg-usage-line span")].map((e) => e.textContent),
  };
};

test("A1, mobile-01: the usage line in short; opened, cache reads are taken out of 輸入 and shown even at 0", async () => {
  expect(
    await usageOpen(usage({ cacheReadTokens: 18_920, thinkingTokens: 92, effort: "medium" })),
  ).toEqual({
    text: "in 19.3k · out 216 · $0.010 估",
    spans: [
      "輸入 420",
      "快取讀 18,920",
      "輸出 216（含思考 92）",
      `推理：${effortName("medium")}`,
      "0.010 USD 估",
    ],
  });
  document.body.innerHTML = "";
  expect(
    await usageOpen(
      usage({
        inputTokens: 3_200,
        outputTokens: 410,
        costUsd: 0.004,
        cacheReadTokens: 0,
        costSource: "provider",
      }),
    ),
  ).toEqual({
    text: "in 3.2k · out 410 · $0.004",
    spans: ["輸入 3,200", "快取讀 0", "輸出 410", "0.004 USD"],
  });
});

test("A1: a local end older than the fields: no 快取讀, no thinking, no effort, never a made-up 0", async () => {
  expect((await usageOpen(usage({}))).spans).toEqual(["輸入 19,340", "輸出 216", "0.010 USD 估"]);
});

const withResult = (extra: Record<string, unknown>): State => {
  const s = steps(["done"]);
  return {
    ...s,
    items: s.items.map((i) =>
      i.kind === "tool_result" ? ({ ...i, exit: 0, ...extra } as WireItem) : i,
    ),
  };
};

test("A2: the time in seconds replaces 結束碼 in the step; the code moves into the output", async () => {
  const { root } = await render(<Thread state={withResult({ durationMs: 840 })} />);
  await openSteps(root);
  const time = root.querySelector(".tool-step-time")?.textContent;
  expect(time).toBe("0.84 s");
  await click(root.querySelector(".tool-step-summary"));
  expect(root.querySelector(".tool-step-body")?.textContent).toContain("· 結束碼 0");
});

test("A2: without a time (an older local end) the step keeps 結束碼", async () => {
  const { root } = await render(<Thread state={withResult({})} />);
  await openSteps(root);
  expect(root.querySelector(".tool-step-time")?.textContent).toBe("結束碼 0");
});

test("B3: a refused call says why when the local end does; 沒有執行 when it does not", async () => {
  const tags = async (refusal: string | undefined) => {
    document.body.innerHTML = "";
    const s = steps(["refused"]);
    const state = {
      ...s,
      items: s.items.map((i) =>
        i.kind === "tool_result" && refusal !== undefined ? ({ ...i, refusal } as WireItem) : i,
      ),
    };
    const { root } = await render(<Thread state={state} />);
    await openSteps(root);
    return root.querySelector(".tool-step .tool-step-result")?.textContent;
  };
  expect(await tags("not_offered")).toBe("這個入口不提供");
  expect(await tags("changed")).toBe("腳本已變更，沒有執行");
  expect(await tags("budget")).toBe("預算已到上限，沒有執行");
  expect(await tags(undefined)).toBe("沒有執行");
});

const turnState = (turn: State["turn"], items: WireItem[] = [], over: Partial<State> = {}): State =>
  base({ items, ...(turn === undefined ? {} : { turn }), ...over });

test("D1: a started turn with nothing to count says its phase in the process line, spoken as it changes", async () => {
  const line = async (turn: State["turn"]) => {
    document.body.innerHTML = "";
    const { root } = await render(<Thread state={turnState(turn, [user(1)])} />);
    const what = root.querySelector(".proc.summary .what");
    return [what?.textContent ?? null, what?.getAttribute("aria-live") ?? null];
  };
  expect(await line({ state: "started", turn: T, phase: "thinking" })).toEqual([
    "正在處理：思考中…",
    "polite",
  ]);
  expect(await line({ state: "started", turn: T, phase: "running_script" })).toEqual([
    "正在處理：執行腳本",
    "polite",
  ]);
  // An older local end sends no phase.
  expect(await line({ state: "started", turn: T })).toEqual(["正在處理：回覆中…", "polite"]);
  expect(await line({ state: "completed", turn: T })).toEqual([null, null]);
});

test("mobile-02: a running turn's timeline has its steps, the loader on the one running, and where it thought", async () => {
  const items = [
    user(1),
    call(2, "c1", "mcp_call", '{"server":"search","tool":"web"}'),
    result(3, "c1", "done"),
    call(4, "c2", "mcp_call", '{"server":"calendar","tool":"list_events"}'),
  ];
  const state = turnState({ state: "started", turn: T, phase: "running_script" }, items, {
    turnTimes: { [T]: { startedAt: AT, state: "started" } },
    thoughts: [
      { turn: T, after: -1 },
      { turn: T, after: 3 },
      { turn: "turn-other", after: 3 },
    ],
  });
  const { root } = await render(<Thread state={state} localNow={() => AT + 12_000} />);
  expect(root.querySelector(".proc.summary .what")?.textContent).toBe("正在處理：呼叫 MCP 2 次");
  await openSteps(root);
  const rows = [...root.querySelectorAll(".steps > *")].map((e) =>
    e.classList.contains("thought")
      ? `思考:${e.tagName}`
      : `${e.querySelector(".tool-step-name")?.textContent} ${e.querySelector(".tool-step-target")?.textContent}:${stepIcon(e)}`,
  );
  // A thought is a line, not a button: nothing to open.
  expect(rows).toEqual([
    "思考:DIV",
    "已呼叫 MCP search/web:lucide-globe",
    "思考:DIV",
    "正在呼叫 MCP calendar/list_events:TarsMark rolling",
  ]);
  expect(root.querySelector(".thought svg")?.getAttribute("class")).toContain("lucide-lightbulb");
});

test("a page with nothing running shows no thought: they are not kept, and a reload has none", async () => {
  const state = turnState(
    { state: "completed", turn: T },
    [user(1), call(2, "c1"), result(3, "c1", "done")],
    {
      thoughts: [{ turn: T, after: -1 }],
    },
  );
  const { root } = await render(<Thread state={state} />);
  await openSteps(root);
  expect(root.querySelector(".thought")).toBeNull();
});

const turnText = (root: HTMLElement) => root.querySelector(".turn .turn-text")?.textContent;

test("T115: the turn row: 已完成 · 42s, 處理中 counting each second on the local end's clock, 中斷 only for a restart", async () => {
  const items = [user(1), reply(2)];
  const done = await render(
    <Thread
      state={base({
        items,
        turnTimes: { [T]: { startedAt: AT, endedAt: AT + 42_000, state: "completed" } },
      })}
    />,
  );
  expect(turnText(done.root)).toBe("已完成 · 42s");
  expect(done.root.querySelector(`.turn ${tarsMarkSelector("still")}`)).not.toBeNull();
  expect(done.root.querySelector(`.turn ${tarsMarkSelector("rolling")}`)).toBeNull();
  done.unmount();

  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(AT + 12_000);
  // The local end's clock is 5 s ahead of the phone's: the row counts on its clock.
  const skew = 5_000;
  const running = await render(
    <Thread
      state={turnState({ state: "started", turn: T }, [user(1)], {
        turnTimes: { [T]: { startedAt: AT + skew, state: "started" } },
      })}
      localNow={() => Date.now() + skew}
    />,
  );
  expect(turnText(running.root)).toBe("處理中 · 12s");
  expect(running.root.querySelector(`.turn ${tarsMarkSelector("rolling")}`)).not.toBeNull();
  await act(async () => void vi.advanceTimersByTime(1_000));
  expect(turnText(running.root)).toBe("處理中 · 13s");
  running.unmount();
  vi.useRealTimers();

  const ended = async (state: string, error?: string) => {
    document.body.innerHTML = "";
    const errorItem =
      error === undefined ? [] : [{ seq: 3, turn: T, kind: "error", code: error } as WireItem];
    const { root } = await render(
      <Thread
        state={base({
          items: [user(1), ...errorItem],
          turnTimes: { [T]: { startedAt: AT, endedAt: AT + 14_000, state } },
        })}
      />,
    );
    return turnText(root);
  };
  expect(await ended("interrupted")).toBe("中斷 · 14s");
  expect(await ended("aborted")).toBe("已中止 · 14s");
  expect(await ended("failed", "turn_failed")).toBe("失敗 · 14s");
  // An older local end without the turn's times: its error item's restart says 中斷, no length.
  document.body.innerHTML = "";
  const old = await render(
    <Thread
      state={base({
        items: [user(1), { seq: 2, turn: T, kind: "error", code: "interrupted" } as WireItem],
      })}
    />,
  );
  expect(turnText(old.root)).toBe("中斷");
});

test("T115: a turn's length past a minute and past an hour", async () => {
  const row = async (ms: number) => {
    document.body.innerHTML = "";
    const { root } = await render(
      <Thread
        state={base({
          items: [user(1), reply(2)],
          turnTimes: { [T]: { startedAt: AT, endedAt: AT + ms, state: "completed" } },
        })}
      />,
    );
    return turnText(root);
  };
  expect(await row(185_000)).toBe("已完成 · 3m 05s");
  expect(await row(3_720_000)).toBe("已完成 · 1h 02m");
});

test("T115: the reply's actions: copy, fork, HH:MM in the local end's time zone; no ※", async () => {
  const items = [user(1), reply(2, { at: AT, entry: 7 })];
  const acts = async (timeZone: string) => {
    document.body.innerHTML = "";
    const { root } = await render(
      <Thread state={base({ items, status: STATUS(timeZone) })} onFork={() => undefined} />,
    );
    return root;
  };
  const taipei = await acts("Asia/Taipei");
  expect(
    [...taipei.querySelectorAll(".acts > *")].map(
      (e) => e.getAttribute("aria-label") ?? e.textContent,
    ),
  ).toEqual(["複製回覆", "從此處分叉", "14:05"]);
  expect(taipei.textContent).not.toContain("※");
  expect((await acts("UTC")).querySelector(".acts .t")?.textContent).toBe("06:05");
  // No time from the local end: none drawn.
  document.body.innerHTML = "";
  const none = await render(<Thread state={base({ items: [user(1), reply(2)] })} />);
  expect(none.root.querySelector(".acts .t")).toBeNull();
});

test("a step that only called tools has no copy or fork; the reply after it has them", async () => {
  const items = [
    user(1),
    reply(2, { text: "", at: AT, entry: 3 }),
    call(3, "c1"),
    result(4, "c1", "done"),
    reply(5, { at: AT, entry: 6 }),
  ];
  const { root } = await render(<Thread state={base({ items })} onFork={() => undefined} />);
  expect(root.querySelectorAll(".acts")).toHaveLength(1);
  expect(root.querySelector("[data-fork-entry]")?.getAttribute("data-fork-entry")).toBe("6");
  expect(forkTarget([user(1), reply(2, { text: "  ", entry: 3 })])).toBeUndefined();
});

test("複製回覆 copies the reply's text as written", async () => {
  const written: string[] = [];
  vi.stubGlobal("navigator", {
    clipboard: { writeText: async (t: string) => void written.push(t) },
  });
  const { root } = await render(
    <Thread state={base({ items: [user(1), reply(2, { text: "**粗**" })] })} />,
  );
  await click(root.querySelector('[aria-label="複製回覆"]'));
  expect(written).toEqual(["**粗**"]);
});

test("T116 (a): a complete reply with its entry forks from its button; others have none", async () => {
  const forked: [number, string | null][] = [];
  const items = [
    user(1),
    reply(2, { entry: 3 }),
    reply(3, { state: "aborted", entry: 4 }),
    reply(4, { state: "complete" }),
  ];
  const { root } = await render(
    <Thread
      state={base({ items })}
      onFork={(entry, anchor) => forked.push([entry, anchor.getAttribute("aria-label")])}
    />,
  );
  const forks = root.querySelectorAll('[aria-label="從此處分叉"]');
  expect(forks).toHaveLength(1);
  expect(forks[0]?.getAttribute("data-fork-entry")).toBe("3");
  await click(forks[0]);
  expect(forked).toEqual([[3, "從此處分叉"]]);
  // Without a fork to open, no button.
  document.body.innerHTML = "";
  const off = await render(<Thread state={base({ items })} />);
  expect(off.root.querySelector('[aria-label="從此處分叉"]')).toBeNull();
});

test("mobile-01: a message past three lines is cut, with 顯示更多 that opens it", async () => {
  const proto = HTMLElement.prototype;
  const sh = Object.getOwnPropertyDescriptor(proto, "scrollHeight");
  const ch = Object.getOwnPropertyDescriptor(proto, "clientHeight");
  Object.defineProperty(proto, "scrollHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains("msg-user") && this.textContent.length > 20 ? 120 : 20;
    },
  });
  Object.defineProperty(proto, "clientHeight", { configurable: true, get: () => 20 });
  try {
    const { root } = await render(
      <Thread
        state={base({
          items: [
            user(1, "幫我把這週收藏的三篇快取架構文章整理成對照表，順便比對官網最新版文件"),
            reply(2),
            user(3, "短", "turn-2"),
          ],
        })}
      />,
    );
    const [long, short] = [...root.querySelectorAll(".me")];
    expect([long?.className, long?.querySelector("button.more")?.textContent]).toEqual([
      "me clamp",
      "顯示更多 ",
    ]);
    expect(short?.querySelector("button.more")).toBeNull();
    await click(long?.querySelector("button.more"));
    expect([long?.className, long?.querySelector("button.more")]).toEqual(["me", null]);
  } finally {
    if (sh !== undefined) Object.defineProperty(proto, "scrollHeight", sh);
    if (ch !== undefined) Object.defineProperty(proto, "clientHeight", ch);
  }
});

test("a table's order picked while the reply streams stays once the reply is an item", async () => {
  const table = "| 代號 | 價 |\n|---|---|\n| 2330 | 2 |\n| 0050 | 1 |";
  const before = reply(2, { text: "先查一下。" });
  const view = (state: State) => <Thread state={state} />;
  const streaming: State = {
    ...turnState({ state: "started", turn: T }, [user(1), before]),
    running: { turn: T, text: table },
  };
  const { root, rerender } = await render(view(streaming));
  const price = () => root.querySelectorAll(".md-table th")[1] as HTMLElement;
  await act(async () => (price().querySelector("button") as HTMLButtonElement).click());
  expect(price().getAttribute("aria-sort")).toBe("ascending");
  // A column of figures is set to the right.
  expect(price().className).toBe("n");
  const done: WireItem = { ...before, seq: 3, text: table } as WireItem;
  await rerender(view(turnState({ state: "completed", turn: T }, [user(1), before, done])));
  expect(root.querySelector(".streaming")).toBeNull();
  expect(price().getAttribute("aria-sort")).toBe("ascending");
  expect(
    [...root.querySelectorAll(".md-table tbody tr")].map((r) => r.firstChild?.textContent),
  ).toEqual(["0050", "2330"]);
});

test("C3: an interrupted turn is a warn card, from its error item or, without one, from the turn", async () => {
  const errorItem = {
    seq: 1,
    turn: T,
    kind: "error",
    code: "interrupted",
    message: "程式在回合進行中結束",
    data: { script: "bark-notify" },
  } as WireItem;
  const withItem = await render(
    <Thread state={turnState({ state: "interrupted", turn: T }, [errorItem])} />,
  );
  const cards = withItem.root.querySelectorAll(".task-notice");
  expect(cards).toHaveLength(1);
  expect(noticeTone(cards[0])).toBe("task-notice warn");
  expect(cards[0]?.querySelector(".task-notice-title")?.textContent).toBe("回合中斷（本機端重啟）");
  expect(cards[0]?.querySelector(".task-notice-desc")?.textContent).toBe(
    "腳本 bark-notify 的結果不明，系統沒有自動重跑。請先確認狀態再繼續。",
  );
  document.body.innerHTML = "";
  const bare = await render(<Thread state={turnState({ state: "interrupted", turn: T })} />);
  expect(bare.root.querySelector(".task-notice-title")?.textContent).toBe("回合中斷（本機端重啟）");
  expect(bare.root.querySelector(".turn-status")).toBeNull();
});

test("C1: a failed turn's figures come from turn.data when no error item carries them", async () => {
  const { root } = await render(
    <Thread
      state={turnState({
        state: "failed",
        turn: T,
        reason: "turn_cap",
        data: { turnUsd: 1.02, turnCapUsd: 1 },
      })}
    />,
  );
  expect(root.querySelector(".task-notice-title")?.textContent).toBe(
    "這個回合的花費已到上限（1.00 USD）",
  );
  expect(root.querySelector(".task-notice-desc")?.textContent).toContain("這個回合累計 1.02 USD");
});

/* ---- Records (mobile-05) ---- */

const scriptCard = (over: Partial<WireApproval> = {}): WireApproval =>
  ({
    approvalId: "01a1fd71-be41-71e7-809a-4bb1e56800aa",
    conv: "conv-1",
    hash: "0".repeat(64),
    action: "run_script",
    script: "calendar",
    version: "1.0.0",
    summary: "行事曆",
    actionText: "刪除",
    effects: "external-write",
    domains: [],
    secret: null,
    argv: [],
    expiresAt: AT + 600_000,
    callId: "c1",
    ...over,
  }) as WireApproval;

const mcpCard = (over: Partial<WireApproval> = {}): WireApproval =>
  ({
    approvalId: "02a1fd71-be41-71e7-809a-4bb1e56800bb",
    conv: "conv-1",
    hash: "0".repeat(64),
    action: "mcp_call",
    server: "workspace-notes",
    serverUrl: "https://mcp.example.com",
    tool: "append_page",
    description: "",
    arguments: "{}",
    reasons: ["not_read_only"],
    toolsSha256: "0".repeat(64),
    pinnedSha256: "0".repeat(64),
    expiresAt: AT + 600_000,
    callId: "c1",
    ...over,
  }) as WireApproval;

const decided = (approval: WireApproval, resolved: Card["resolved"]): Card => ({
  approval,
  ...(resolved === undefined ? {} : { resolved }),
});

const records = (root: HTMLElement) =>
  [...root.querySelectorAll(".record")].map(
    (r) =>
      `${r.className}|${
        r
          .querySelector("svg")
          ?.getAttribute("class")
          ?.match(/lucide-[a-z-]+/)?.[0]
      }|${r.querySelector(".what")?.textContent}|${r.querySelector(".num")?.textContent ?? ""}`,
  );

test("mobile-05: a decided card leaves one line where its call was, with its time; denied, ran out and cancelled are faint", async () => {
  const at = AT + 60_000;
  const cases: [Card, string][] = [
    [
      decided(scriptCard(), { state: "denied", here: true, at }),
      "record off|lucide-shield-x|已拒絕，未執行刪除|06:06",
    ],
    [
      decided(scriptCard(), { state: "expired", here: false, at }),
      "record off|lucide-timer-off|10 分鐘內沒有回應，未執行|06:06",
    ],
    [
      decided(scriptCard({ expiresAt: AT + 300_000 }), { state: "expired", here: false, at }),
      "record off|lucide-timer-off|5 分鐘內沒有回應，未執行|06:06",
    ],
    [
      decided(scriptCard({ actionText: "新增週五提醒" }), {
        state: "approved",
        here: false,
        source: "other_device",
        at,
      }),
      "record|lucide-shield-check|已由其他裝置核准執行 · 新增週五提醒|06:06",
    ],
    [
      decided(scriptCard(), { state: "denied", here: false, source: "other_device", at }),
      "record off|lucide-shield-x|已由其他裝置拒絕，未執行刪除|06:06",
    ],
    [
      decided(scriptCard(), { state: "cancelled", here: false, at }),
      "record off|lucide-ban|回合已中止，未執行|06:06",
    ],
    [
      decided(mcpCard(), { state: "approved", here: true, source: "this", at }),
      "record|lucide-shield-check|已核准並放行執行 · append_page|06:06",
    ],
    [
      decided(scriptCard({ actionText: undefined }), { state: "denied", here: true }),
      "record off|lucide-shield-x|已拒絕，未執行 calendar|",
    ],
  ];
  for (const [card, line] of cases) {
    document.body.innerHTML = "";
    const { root } = await render(
      <Thread
        state={base({
          items: [user(1), call(2, "c1"), result(3, "c1", "done"), reply(4)],
          cards: [card],
        })}
      />,
    );
    expect(records(root)).toEqual([line]);
    // Drawn after the process line and before the reply; the card itself is not in the thread.
    const order = [...root.querySelectorAll(".proc.summary, .record, .reply")].map(
      (e) => e.classList[0],
    );
    expect(order).toEqual(["proc", "record", "reply"]);
    expect(root.querySelector(".approval-card")).toBeNull();
  }
});

test("mobile-05: after a reload, with no card, the record comes from the call's result", async () => {
  const items = [
    user(1),
    call(2, "c1", "tars", '{"argv":["script","run","bark-push"]}'),
    result(3, "c1", "denied", { at: AT }),
    call(4, "c2"),
    result(5, "c2", "expired", { at: AT }),
    call(6, "c3"),
    result(7, "c3", "cancelled", { at: AT }),
    call(8, "c4", "mcp_call", '{"server":"notes","tool":"append"}'),
    result(9, "c4", "done", { at: AT, autoBasis: "full_access", autoAction: "notes/append" }),
    call(10, "c5"),
    result(11, "c5", "done", { at: AT }),
    call(12, "c6", "mcp_call", '{"server":"browser","tool":"get_url_links"}'),
    result(13, "c6", "done", { at: AT, approved: true }),
    call(14, "c7", "tars", '{"argv":["script","run","bark-push"]}'),
    result(15, "c7", "failed", { at: AT, approved: true }),
  ];
  const { root } = await render(<Thread state={base({ items })} />);
  expect(records(root)).toEqual([
    "record off|lucide-shield-x|已拒絕，未執行 bark-push|06:05",
    "record off|lucide-timer-off|10 分鐘內沒有回應，未執行|06:05",
    "record off|lucide-ban|回合已中止，未執行|06:05",
    "record|lucide-shield-check|已由全面放行執行 · notes/append|06:05",
    "record|lucide-shield-check|已核准並放行執行 · get_url_links|06:05",
    "record|lucide-shield-check|已核准並放行執行 · bark-push|06:05",
  ]);
  // A line opens to what its call sent and what came back.
  const first = root.querySelector("button.record") as HTMLButtonElement;
  await click(first);
  expect(first.getAttribute("aria-expanded")).toBe("true");
  expect(root.querySelector(".record-wrap .tool-step-body")?.textContent).toContain("bark-push");
});

const question = (over: Partial<WireQuestion> = {}): WireQuestion => ({
  questionId: "q-0001",
  conv: "conv-1",
  callId: "c1",
  title: "選哪一個方案",
  questions: [{ question: "哪個？", options: [{ label: "A" }, { label: "B" }] }],
  expiresAt: AT + 600_000,
  ...over,
});

test("T119 (f): an answered question leaves its line; one answered elsewhere, one run out and one cancelled say so", async () => {
  const items = [
    user(1),
    call(2, "c1", "ask_owner", '{"title":"選哪一個方案"}'),
    result(3, "c1", "done"),
    reply(4),
  ];
  const line = async (resolved: QuestionCard["resolved"]) => {
    document.body.innerHTML = "";
    const { root } = await render(
      <Thread
        state={base({
          items,
          questions: [
            { question: question(), arrived: 0, ...(resolved === undefined ? {} : { resolved }) },
          ],
        })}
      />,
    );
    return records(root);
  };
  expect(await line({ state: "answered", source: "this", at: AT })).toEqual([
    "record|lucide-message-square|已回覆：選哪一個方案|06:05",
  ]);
  expect(await line({ state: "answered", source: "other_device", at: AT })).toEqual([
    "record|lucide-message-square|已由其他裝置回答：選哪一個方案|06:05",
  ]);
  expect(await line({ state: "expired" })).toEqual([
    "record off|lucide-timer-off|沒有在時限內回答：選哪一個方案|",
  ]);
  expect(await line({ state: "cancelled" })).toEqual([
    "record off|lucide-ban|回合已中止，未回答：選哪一個方案|",
  ]);
});

test("T119 (g): a question or a card waiting is in the process line, not in the thread", async () => {
  const items = [user(1), call(2, "c1", "ask_owner", '{"title":"選哪一個方案"}')];
  const live = { state: "started" as const, turn: T, phase: "waiting_approval" as const };
  const asked = await render(
    <Thread
      state={turnState(live, items, { questions: [{ question: question(), arrived: 0 }] })}
    />,
  );
  expect(asked.root.querySelector(".proc.summary .what")?.textContent).toBe(
    "等待回覆：選哪一個方案",
  );
  expect(asked.root.querySelector(".record, .question-card")).toBeNull();
  document.body.innerHTML = "";
  const carded = await render(
    <Thread
      state={turnState(live, [user(1), call(2, "c1")], {
        cards: [decided(scriptCard({ script: "通知發送" }), undefined)],
      })}
    />,
  );
  expect(carded.root.querySelector(".proc.summary .what")?.textContent).toBe("通知發送：等待核准");
  expect(carded.root.querySelector(".record, .approval-card")).toBeNull();
});

/* ---- Auto (D9) ---- */

test("T120 (b): a call Auto let run says the action and its basis in the four ways; its record says it too", async () => {
  const basisLine = async (autoBasis: string, autoAction?: string) => {
    document.body.innerHTML = "";
    const { root } = await render(
      <Thread
        state={withResult({
          durationMs: 840,
          autoBasis,
          ...(autoAction === undefined ? {} : { autoAction }),
        })}
      />,
    );
    const record = root.querySelector(".record .what")?.textContent;
    await openSteps(root);
    const mark = root.querySelector(".tool-step-auto");
    expect(mark?.querySelector("svg")).not.toBeNull();
    // Right under the step's line, outside what opens.
    expect(mark?.previousElementSibling?.classList.contains("tool-step-summary")).toBe(true);
    return [mark?.textContent, record];
  };
  expect(await basisLine("allowlist:fava-ledger query")).toEqual([
    "自動核准（唯讀子指令 fava-ledger query）",
    "已由自動核准（唯讀子指令 fava-ledger query）執行",
  ]);
  expect(await basisLine("full_access", "推送週末待辦")).toEqual([
    "本次動作：推送週末待辦 · 全面放行",
    "已由全面放行執行 · 推送週末待辦",
  ]);
  expect(
    await basisLine("conversation:01a1fd71-be41-71e7-809a-4bb1e56800cc", "bark-push 通知"),
  ).toEqual([
    "本次動作：bark-push 通知 · 此對話皆允許（依 #e56800cc）",
    "已由此對話皆允許（依 #e56800cc）執行 · bark-push 通知",
  ]);
  expect(
    await basisLine(
      "tool:01a249a4-26de-750e-b2b5-c4dde7c090a8/get_url_markdown",
      "browser/get_url_markdown",
    ),
  ).toEqual([
    "本次動作：browser/get_url_markdown · 自動核准（你設定這個工具一律允許）",
    "已由自動核准（你設定這個工具一律允許）執行 · browser/get_url_markdown",
  ]);
  expect(await basisLine("01a1fd71-be41-71e7-809a-4bb1e56800aa", "notes/append")).toEqual([
    "本次動作：notes/append · 自動核准（依 #e56800aa）",
    "已由自動核准（依 #e56800aa）執行 · notes/append",
  ]);
  document.body.innerHTML = "";
  const plain = await render(<Thread state={withResult({ durationMs: 840 })} />);
  await openSteps(plain.root);
  expect(plain.root.querySelector(".tool-step-auto")).toBeNull();
  expect(plain.root.textContent).not.toContain("自動核准");
});

/* ---- 結果不明 and Continue (D7.5) ---- */

const interrupted = (calls: [string, string, true | undefined][]): State => {
  const items: WireItem[] = [user(1)];
  calls.forEach(([name, input, unknownWrite], k) => {
    const id = `c${k}`;
    items.push(call(2 + k * 2, id, name, input));
    items.push(
      result(3 + k * 2, id, "interrupted", { at: AT, ...(unknownWrite ? { unknownWrite } : {}) }),
    );
  });
  return base({
    items,
    turnTimes: { [T]: { startedAt: AT, endedAt: AT + 14_000, state: "interrupted" } },
  });
};
const SCRIPT: [string, string, true] = [
  "tars",
  '{"argv":["script","run","notes-push","--","x"]}',
  true,
];
const MCP: [string, string, true] = [
  "mcp_call",
  '{"server":"workspace-notes","tool":"append_page"}',
  true,
];

const box = async (state: State) => {
  const sent: string[] = [];
  const { root } = await render(<Thread state={state} onSend={(t) => sent.push(t)} />);
  const el = root.querySelector(".uncertain-box");
  return {
    root,
    sent,
    lines: [...root.querySelectorAll(".record.uncertain")].map(
      (r) => `${r.querySelector(".what")?.textContent} ${r.querySelector(".num")?.textContent}`,
    ),
    title: el?.querySelector(".uhead")?.textContent,
    body: el?.querySelector("p")?.textContent,
    buttons: [...(el?.querySelectorAll("button") ?? [])],
  };
};

test("T126 (a): only external-write scripts unknown: the box's words, and what each button sends, word for word", async () => {
  const b = await box(interrupted([SCRIPT]));
  expect(b.lines).toEqual(["結果不明 · notes-push 06:05"]);
  expect(b.title).toBe("本機中斷前已送出寫入請求");
  expect(b.body).toBe(
    "無法確定對方是否已寫入。按「請模型重試」後，只有模型用完全相同的腳本與參數重送，才會沿用同一個識別鍵，而且一定先出核准卡；參數不同就是新的動作，用新的識別鍵。",
  );
  expect(b.buttons.map((x) => [x.textContent, x.className])).toEqual([
    ["請模型重試（同參數沿用識別鍵）", "btn slim"],
    ["略過並 Continue", "btn slim ghost"],
  ]);
  await click(b.buttons[0]);
  await click(b.buttons[1]);
  expect(b.sent).toEqual([
    "用完全相同的腳本與參數重試剛才結果不明的動作，不要改任何參數。",
    "不要重試結果不明的動作，從目前的狀態繼續。",
  ]);
  expect(turnText(b.root)).toBe("中斷 · 14s");
  expect(b.root.querySelector(".turn-continue")).toBeNull();
});

test("T126 (b): only non-read-only MCP unknown: its own words and buttons; nothing of a retry or a key", async () => {
  const b = await box(interrupted([MCP]));
  expect(b.lines).toEqual(["結果不明 · workspace-notes/append_page 06:05"]);
  expect(b.title).toBe("本機中斷前已送出呼叫");
  expect(b.body).toBe(
    "無法確定對方是否已執行。MCP 呼叫沒有識別鍵，再送一次可能重複寫入；請模型先查證目標的實際狀態。",
  );
  expect(b.buttons.map((x) => x.textContent)).toEqual([
    "查詢狀態並從目前進度繼續",
    "略過並 Continue",
  ]);
  await click(b.buttons[0]);
  await click(b.buttons[1]);
  expect(b.sent).toEqual([
    "先查證剛才結果不明的呼叫在對方實際有沒有生效，不要直接重送；查清楚後從目前的進度繼續。",
    "不要重試結果不明的動作，從目前的狀態繼續。",
  ]);
  const text = b.root.querySelector(".uncertain-box")?.textContent ?? "";
  for (const word of ["請模型重試", "去重鍵"]) expect(text).not.toContain(word);
  // 識別鍵 only as the body's "MCP 呼叫沒有識別鍵": no key is offered for MCP.
  expect(text.replace("MCP 呼叫沒有識別鍵", "")).not.toContain("識別鍵");
});

test("T126 (c): a script and an MCP call unknown in one turn: two lines, the MCP box", async () => {
  const b = await box(interrupted([SCRIPT, MCP]));
  expect(b.lines).toEqual([
    "結果不明 · notes-push 06:05",
    "結果不明 · workspace-notes/append_page 06:05",
  ]);
  expect(b.title).toBe("本機中斷前已送出呼叫");
});

test("T126 (d): an aborted turn with nothing unknown: Continue sends 繼續", async () => {
  const state = base({
    items: [user(1), reply(2, { state: "aborted" })],
    turnTimes: { [T]: { startedAt: AT, endedAt: AT + 3_000, state: "aborted" } },
  });
  const b = await box(state);
  expect(b.root.querySelector(".uncertain-box")).toBeNull();
  const go = b.root.querySelector(".turn-continue button") as HTMLButtonElement;
  expect(go.textContent).toBe("Continue");
  await click(go);
  expect(b.sent).toEqual(["繼續"]);
});

test("T126 (d): an interrupted turn whose card comes from the turn: Continue right under the card", async () => {
  const sent: string[] = [];
  const { root } = await render(
    <Thread
      state={turnState({ state: "interrupted", turn: T }, [user(1)])}
      onSend={(t) => sent.push(t)}
    />,
  );
  const end = root.querySelector(".turn-end") as HTMLElement;
  expect([...end.children].map((e) => e.className)).toEqual([
    expect.stringContaining("task-notice"),
    "turn-continue",
  ]);
  await click(end.querySelector(".turn-continue button"));
  expect(sent).toEqual(["繼續"]);
});

test("Continue is only at the last turn's end, only once nothing runs, and off with the reason while a message cannot go", async () => {
  const ended = interrupted([["tars", '{"argv":["cost"]}', undefined]]);
  const next = {
    ...ended,
    items: [...ended.items, user(20, "再一次", "turn-2")],
    turn: { state: "started" as const, turn: "turn-2" },
  };
  const later = await render(<Thread state={next} onSend={() => undefined} />);
  expect(later.root.querySelector(".turn-continue")).toBeNull();
  later.unmount();
  const blocked = await render(
    <Thread state={ended} onSend={() => undefined} sendBlocked="連線中斷，正在重新連線" />,
  );
  const go = blocked.root.querySelector(".turn-continue button") as HTMLButtonElement;
  expect([go.disabled, go.title]).toEqual([true, "連線中斷，正在重新連線"]);
});

test("T126 (f): only a read-only MCP call stopped (no unknownWrite): no box, 結果不明 on the step, Continue sends 繼續", async () => {
  const b = await box(interrupted([["mcp_call", '{"server":"search","tool":"web"}', undefined]]));
  expect(b.root.querySelector(".uncertain-box, .record.uncertain")).toBeNull();
  for (const word of ["本機中斷前已送出呼叫", "可能重複寫入"])
    expect(b.root.textContent).not.toContain(word);
  await openSteps(b.root);
  expect(b.root.querySelector(".tool-step-result")?.textContent).toBe("結果不明");
  await click(b.root.querySelector(".turn-continue button"));
  expect(b.sent).toEqual(["繼續"]);
});

test("T121 (c): a turn the restart ended reads 中斷; an aborted one never does", async () => {
  const restart = await render(<Thread state={interrupted([SCRIPT])} />);
  expect(turnText(restart.root)).toBe("中斷 · 14s");
  restart.unmount();
  const aborted = await render(
    <Thread
      state={base({
        items: [user(1), call(2, "c1"), result(3, "c1", "cancelled")],
        turnTimes: { [T]: { startedAt: AT, endedAt: AT + 2_000, state: "aborted" } },
      })}
    />,
  );
  expect(turnText(aborted.root)).toBe("已中止 · 2s");
  expect(aborted.root.textContent).not.toContain("中斷");
});

/* ---- Compaction ---- */

const SUMMARY = [
  "## Goal",
  "- 整理巡檢",
  "## Progress",
  "### Done",
  "- [x] SMART 檢查",
  "### Blocked",
  "- (none)",
  "## Scripts, Outputs & Facts",
  "- 已執行 `disk-health-report`",
].join("\n");

const compacted = (): State => {
  const u = (seq: number, turn: string) =>
    ({ seq, turn, kind: "user", text: `u${seq}`, truncated: false }) as WireItem;
  const a = (seq: number, turn: string) =>
    ({
      seq,
      turn,
      kind: "assistant",
      text: `a${seq}`,
      truncated: false,
      state: "complete",
    }) as WireItem;
  const c = (seq: number, extra: Record<string, unknown>) =>
    ({
      seq,
      turn: "tc",
      kind: "compaction",
      text: SUMMARY,
      truncated: false,
      ...extra,
    }) as WireItem;
  return base({
    items: [
      u(1, "t1"),
      a(2, "t1"),
      u(3, "t2"),
      a(4, "t2"),
      c(5, { at: 0, trigger: "auto", count: 8, firstKeptSeq: 3 }),
      u(6, "t3"),
      a(7, "t3"),
      c(8, {
        trigger: "manual",
        count: 14,
        beforeTokens: 152_400,
        keptTokens: 20_000,
        costUsd: 0.014,
        firstKeptSeq: 6,
      }),
    ],
  });
};

test("E4: the dividers sit where the latest summary ends; what it summarized is faded", async () => {
  const { root } = await render(<Thread state={compacted()} />);
  const order = [
    ...root.querySelectorAll(".compacted-notice-line, .msg-group, .compaction-divider"),
  ].map((e) =>
    e.classList.contains("compaction-divider")
      ? `divider:${e.querySelector(".compaction-trigger-left")?.textContent}`
      : e.classList.contains("msg-group")
        ? // The row's own classes, without the scroller item's.
          `${e.classList.contains("compacted-old") ? "msg-group compacted-old" : "msg-group"}:${e.querySelector(".msg-user")?.textContent}`
        : "line",
  );
  // The line above them is the page's, over the rows (App.scroll.test.tsx).
  expect(order).toEqual([
    "msg-group compacted-old:u1",
    "msg-group compacted-old:u3",
    `divider:${new Date(0).getHours().toString().padStart(2, "0")}:00 自動壓縮（早期 8 則）`,
    "divider:已壓縮早期 14 則訊息（原 152,400 tokens · 保留近期 20,000 tokens）手動",
    "msg-group:u6",
  ]);
  expect(root.querySelectorAll(".compaction-divider .tag")[0]?.textContent).toBe(
    "已併入後面的摘要",
  );
});

test("E4: the summary opens to its sections, headings in Chinese, figures and cost above", async () => {
  const { root } = await render(<Thread state={compacted()} />);
  const open = root.querySelector("button.compaction-trigger") as HTMLButtonElement;
  expect(open.textContent).toContain("展開摘要");
  await click(open);
  const body = root.querySelector(".compaction-body") as HTMLElement;
  expect(body.querySelector(".compaction-meta")?.textContent).toBe(
    "本次摘要花費 0.014 USD（估）· 原始 14 則紀錄仍完整保存於本機資料庫。",
  );
  expect([...body.querySelectorAll("h2")].map((h) => h.textContent)).toEqual([
    "目標",
    "進度",
    "腳本、輸出與事實",
  ]);
  expect(body.textContent).toContain("已完成");
  expect(body.textContent).not.toContain("[x]");
  expect(body.textContent).toContain("（無）");
  expect(body.querySelector("code")?.textContent).toBe("disk-health-report");
});

test("E4: an older local end's compaction, without its place, is drawn where it came", async () => {
  const s = compacted();
  const items = s.items.map((i) =>
    i.kind === "compaction"
      ? ({ seq: i.seq, turn: i.turn, kind: i.kind, text: "摘要", truncated: false } as WireItem)
      : i,
  );
  const { root } = await render(<Thread state={{ ...s, items }} />);
  expect(root.querySelector(".compacted-old")).toBeNull();
  expect(root.querySelectorAll(".compaction-divider")).toHaveLength(2);
  expect(root.querySelector(".compaction-trigger-left")?.textContent).toBe(
    "這之前的內容已壓縮成摘要",
  );
});

test("E3: 壓縮中 while it runs; its end, when not a summary, is a card saying nothing changed", async () => {
  const line = await render(<Thread state={{ ...compacted(), compacting: true }} />);
  const status = line.root.querySelector(".turn-status");
  expect([status?.textContent, status?.getAttribute("role")]).toEqual(["壓縮中…", "status"]);
  expect(status?.querySelector(tarsMarkSelector("rolling"))).not.toBeNull();
  const ends: [NonNullable<State["compactEnd"]>, string, string][] = [
    [
      { state: "skipped" },
      "沒有可以壓縮的部分",
      "較早的內容不夠多，只有近期原文。對話內容沒有改變。",
    ],
    [{ state: "aborted" }, "壓縮已取消", "對話內容沒有改變。可以再壓縮一次。"],
    [
      { state: "failed", reason: "compact_bad_summary" },
      "壓縮失敗：摘要的格式不對",
      "對話內容沒有改變。可以再壓縮一次。",
    ],
    [
      { state: "failed", nack: "busy" },
      "壓縮失敗：本機端正在跑另一個回合",
      "對話內容沒有改變。可以再壓縮一次。",
    ],
  ];
  for (const [end, title, desc] of ends) {
    document.body.innerHTML = "";
    const { root } = await render(<Thread state={{ ...compacted(), compactEnd: end }} />);
    expect(root.querySelector(".task-notice-title")?.textContent).toBe(title);
    expect(root.querySelector(".task-notice-desc")?.textContent).toBe(desc);
  }
});

/* ---- A step opened ---- */

const withOutput = (text: string): State => {
  const s = steps(["done"]);
  return {
    ...s,
    items: s.items.map((i) =>
      i.kind === "tool_call"
        ? ({ ...i, input: "<b>argv</b> **粗**" } as WireItem)
        : i.kind === "tool_result"
          ? ({ ...i, text } as WireItem)
          : i,
    ),
  };
};

test("P3b: a step opens and closes on its own button, aria-expanded says which; no view has a style", async () => {
  const { root } = await render(<Thread state={withOutput("一\n二")} />);
  await openSteps(root);
  const trigger = root.querySelector(".tool-step-summary") as HTMLButtonElement;
  // A native button: Enter and Space press it, and it takes the focus ring.
  expect([trigger.tagName, trigger.getAttribute("type")]).toEqual(["BUTTON", "button"]);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(root.querySelector(".tool-step-body")).toBeNull();
  await click(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(
    root.querySelector(
      `#${CSS.escape(trigger.getAttribute("aria-controls") ?? "")} .tool-step-body`,
    ),
  ).not.toBeNull();
  expect(root.querySelector(".tool-step-body")?.textContent).toContain(
    "執行輸出（純文字，共 2 行）",
  );
  // The output wraps: no tab stop of its own, nothing to scroll sideways.
  expect(
    [...root.querySelectorAll(".tool-step-body pre")].map((p) => p.hasAttribute("tabindex")),
  ).toEqual([false, false]);
  expect(root.querySelector("[style], style")).toBeNull();
  await click(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});

// T11: what a tool sent is text: no tag of it becomes an element, no Markdown becomes bold.
test("P3b: the argv and the output are plain text as sent (T11)", async () => {
  const sent = '<script>alert(1)</script>\n**粗體**\n<img src=x onerror="alert(2)">';
  const { root } = await render(<Thread state={withOutput(sent)} />);
  await openSteps(root);
  await click(root.querySelector(".tool-step-summary"));
  const pres = [...root.querySelectorAll(".tool-step-body pre")];
  expect(pres.map((c) => c.textContent)).toEqual(["<b>argv</b> **粗**", sent]);
  expect(
    root.querySelector(".tool-step script, .tool-step img, .tool-step strong, .tool-step b"),
  ).toBeNull();
});

test("P3b: more than 20 lines open the rest on a button and fold back", async () => {
  const many = Array.from({ length: 25 }, (_, i) => `line ${i + 1}`).join("\n");
  const { root } = await render(<Thread state={withOutput(many)} />);
  await openSteps(root);
  await click(root.querySelector(".tool-step-summary"));
  const out = () => root.querySelectorAll(".tool-step-body pre")[1]?.textContent;
  const more = () => root.querySelector(".tool-step-body .btn") as HTMLButtonElement;
  expect([out()?.split("\n").length, more().textContent]).toEqual([20, "展開其餘 5 行"]);
  await click(more());
  expect([out()?.split("\n").length, more().textContent]).toEqual([25, "收合至前 20 行"]);
});

const spent = (seq: number, costUsd: number, extra: Record<string, unknown> = {}) =>
  ({
    seq,
    turn: T,
    kind: "usage",
    inputTokens: 10,
    outputTokens: 2,
    costUsd,
    costSource: "provider",
    ...extra,
  }) as WireItem;

const usageOrder = (root: HTMLElement) =>
  [...root.querySelectorAll(".reply, .usage, .acts")].map((e) =>
    e.classList.contains("usage") ? (e.querySelector(".num")?.textContent ?? "") : e.className,
  );

test("a turn's usage is one line, its steps added up, above its last reply's buttons", async () => {
  const { root } = await render(
    <Thread
      state={base({
        items: [
          user(1),
          reply(2, { text: "" }),
          call(3, "call-00000001"),
          spent(4, 0.001, { costSource: "table", cacheReadTokens: 4 }),
          result(5, "call-00000001", "done"),
          reply(6, { text: "完成了。" }),
          spent(7, 0.002, { cacheReadTokens: 6 }),
        ],
      })}
    />,
  );
  expect(usageOrder(root)).toEqual([
    "reply msg-assistant-text",
    "in 20 · out 4 · $0.003 估",
    "acts",
  ]);
  await click(root.querySelector("button.usage"));
  expect([...root.querySelectorAll(".msg-usage-line span")].map((e) => e.textContent)).toEqual([
    "輸入 10",
    "快取讀 10",
    "輸出 4",
    "模型呼叫 2 次",
    "0.003 USD 估",
  ]);
});

test("a turn that went on calling tools after its last reply has its usage at its end", async () => {
  const { root } = await render(
    <Thread
      state={base({
        items: [
          user(1),
          reply(2, { text: "我先查一下。" }),
          call(3, "call-00000001"),
          spent(4, 0.001),
          result(5, "call-00000001", "done"),
          call(6, "call-00000002"),
          spent(7, 0.002),
        ],
      })}
    />,
  );
  expect(usageOrder(root)).toEqual(["reply msg-assistant-text", "acts", "in 20 · out 4 · $0.003"]);
});

test("the empty page keeps its sprite and has no style", async () => {
  const { root } = await render(<Thread state={{ ...initial, connection: "open" }} />);
  expect(root.querySelector(`.empty-state ${tarsMarkSelector("standing")}`)).not.toBeNull();
  expect(root.querySelector("[style], style")).toBeNull();
});

// a566be3, b568841, 82467ac: redesigns dropped TARS from these places one by one. Each draws it
// through TarsMark, in the pose the state calls for; the sidebar's is App.test.tsx's.
test("TARS is drawn in each state that shows it, in its pose", async () => {
  type Phase = NonNullable<State["turn"]>["phase"];
  const started = (phase: Phase, items = [user(1)], over: Partial<State> = {}) =>
    turnState({ state: "started", turn: T, phase }, items, over);
  const cases: [string, State, string, TarsPose][] = [
    ["空對話", { ...initial, connection: "open" }, ".empty-state", "standing"],
    ["思考中", started("thinking"), ".turn", "rolling"],
    ["回覆中", started("replying"), ".turn", "rolling"],
    ["執行腳本", started("running_script"), ".turn", "rolling"],
    [
      "等待核准",
      started("waiting_approval", [user(1), call(2, "c1")], {
        cards: [decided(scriptCard(), undefined)],
      }),
      ".turn",
      "standing",
    ],
    [
      "等待提問回答",
      started(
        "waiting_approval",
        [user(1), call(2, "c1", "ask_owner", '{"title":"選哪一個方案"}')],
        {
          questions: [{ question: question(), arrived: 0 }],
        },
      ),
      ".turn",
      "rolling",
    ],
    ["工具執行中", steps([undefined]), ".tool-step-summary", "rolling"],
    ["回合結束", turnState({ state: "completed", turn: T }, [user(1), reply(2)]), ".turn", "still"],
    ["壓縮中", { ...compacted(), compacting: true }, ".turn-status", "rolling"],
  ];
  const drawn: [string, boolean][] = [];
  for (const [name, state, where, pose] of cases) {
    const { root, unmount } = await render(<Thread state={state} />);
    if (root.querySelector("button.proc.summary") !== null) await openSteps(root);
    drawn.push([name, root.querySelector(`${where} ${tarsMarkSelector(pose)}`) !== null]);
    unmount();
  }
  expect(drawn).toEqual(cases.map(([name]) => [name, true]));
});

test("a skill's message shows as typed; a sentence typed to look like one, as it is", async () => {
  const sent = (seq: number, text: string): WireItem => ({
    seq,
    turn: `turn-0000000${seq}`,
    kind: "user",
    text,
    truncated: false,
  });
  const typed = "請用 skill「beancount-ledger」處理下面的內容。先用 skill_load 讀它。\n成本";
  const items = [
    sent(1, skillInvocationText("beancount-ledger", "前一次認購永豐金控的成本是多少啊")),
    sent(2, skillInvocationText("beancount-ledger", "")),
    sent(3, typed),
  ];
  const { root, unmount } = await render(
    <Thread state={{ ...initial, connection: "open", items }} />,
  );
  expect([...root.querySelectorAll(".msg-user")].map((e) => e.textContent)).toEqual([
    "/beancount-ledger 前一次認購永豐金控的成本是多少啊",
    "/beancount-ledger",
    typed,
  ]);
  unmount();
});
