// @vitest-environment jsdom
import type { WireConv, WireStatus } from "@tars/protocol";
import type { ComponentProps } from "react";
import { expect, test } from "vite-plus/test";
import { button, render } from "../render.ts";
import { press } from "../testing.ts";
import { Sidebar } from "./ConversationList.tsx";

const conv = (id: string, title: string): WireConv => ({
  id,
  title,
  provider: "anthropic",
  model: "claude-sonnet-5-5",
  updatedAt: 1_800_000_000_000,
});

const CONVS = [conv("c1", "專案週報整理"), conv("c2", "2026 旅遊行程規劃"), conv("c3", "週末閱讀")];

const provider = (extra: Partial<WireStatus["providers"][number]>) => ({
  name: "anthropic",
  spentUsd: 3,
  quotaUsd: 15,
  warnUsd: 12,
  stopUsd: 14,
  stopped: false,
  period: "month" as const,
  ...extra,
});

/** The sidebar as App draws it on desktop, with what each press asked for. */
async function sidebar(extra: Partial<ComponentProps<typeof Sidebar>> = {}) {
  const asked: string[] = [];
  const r = await render(
    <Sidebar
      convs={CONVS}
      listed
      offline={false}
      current="c3"
      waiting={{}}
      view="chat"
      collapsed={false}
      compact={false}
      drawerOpen={false}
      onOpen={(c) => asked.push(`open ${c}`)}
      onNew={() => asked.push("new")}
      onWiki={() => asked.push("wiki")}
      onMcp={() => asked.push("mcp")}
      onEffects={() => asked.push("effects")}
      onCollapse={() => asked.push("collapse")}
      reach="online"
      status={undefined}
      {...extra}
    />,
  );
  return { ...r, asked };
}

const nav = (root: HTMLElement) => root.querySelector('nav[aria-label="主要導覽"]') as HTMLElement;
const foot = (root: HTMLElement) => root.querySelector(".foot2")?.textContent;

test("T129: the navigation's items word for word, each asking for its screen", async () => {
  const { root, asked } = await sidebar();
  const items = [...nav(root).querySelectorAll("button")];
  expect(items.map((b) => b.textContent)).toEqual(["新對話", "Knowledge", "MCP 設定", "特效設定"]);
  expect(items[0]?.querySelector("svg")).not.toBeNull();
  expect(items[3]?.className).toBe(items[2]?.className);
  for (const b of items) await press(b);
  expect(asked).toEqual(["new", "wiki", "mcp", "effects"]);
});

test("T129: the item for the screen shown is on", async () => {
  const on = async (extra: Partial<ComponentProps<typeof Sidebar>>) => {
    const { root, unmount } = await sidebar(extra);
    const seen = [...nav(root).querySelectorAll(".nav-item.on")].map((b) => [
      b.textContent,
      b.getAttribute("aria-current"),
    ]);
    unmount();
    return seen;
  };
  expect(await on({})).toEqual([]);
  expect(await on({ current: undefined })).toEqual([["新對話", "page"]]);
  expect(await on({ view: "wiki" })).toEqual([["Knowledge", "page"]]);
  expect(await on({ view: "mcp" })).toEqual([["MCP 設定", "page"]]);
  expect(await on({ view: "effects" })).toEqual([["特效設定", "page"]]);
});

test("T129: without a knowledge base or MCP settings, 新對話 and this browser's 特效設定", async () => {
  const { root } = await sidebar({ onWiki: undefined, onMcp: undefined });
  expect([...nav(root).querySelectorAll("button")].map((b) => b.textContent)).toEqual([
    "新對話",
    "特效設定",
  ]);
});

test("T129: 最近項目 lists the conversations, marks the open one, and folds", async () => {
  const { root, asked } = await sidebar();
  const rows = () => [...root.querySelectorAll<HTMLButtonElement>('[role="list"] .conv')];
  expect(rows().map((r) => r.textContent)).toEqual([
    "專案週報整理",
    "2026 旅遊行程規劃",
    "週末閱讀",
  ]);
  expect(rows().map((r) => r.getAttribute("aria-current"))).toEqual([null, null, "true"]);
  expect(rows()[2]?.className).toBe("conv on");
  await press(rows()[1] as HTMLButtonElement);
  expect(asked).toEqual(["open c2"]);
  const head = button(root, "最近項目");
  expect(head.getAttribute("aria-expanded")).toBe("true");
  await press(head);
  expect(head.getAttribute("aria-expanded")).toBe("false");
  const list = document.getElementById(head.getAttribute("aria-controls") ?? "");
  expect(list?.hidden).toBe(true);
  await press(head);
  expect(list?.hidden).toBe(false);
});

test("T129: a conversation waiting on an approval says 待核准, on a question 待回答", async () => {
  const { root } = await sidebar({ waiting: { c1: "approval", c2: "question" } });
  const pend = [...root.querySelectorAll(".conv")].map(
    (r) => r.querySelector(".pend")?.textContent ?? null,
  );
  expect(pend).toEqual(["待核准", "待回答", null]);
});

test("T129: the foot says 本機在線 and this month's spending; no latency until it is measured", async () => {
  const status = {
    providers: [provider({}), provider({ name: "openrouter", spentUsd: 1.23, quotaUsd: 5 })],
  } as WireStatus;
  const { root, unmount } = await sidebar({ status });
  expect(foot(root)).toBe("本機在線本月花費 $4.23 ／ 預算 $20");
  expect(foot(root)).not.toContain("延遲");
  expect(root.querySelector(".foot2 .dot")?.className).toBe("dot");
  unmount();
  const measured = await sidebar({ status, rtt: 84.4 });
  expect(measured.root.querySelector(".foot2 > span")?.textContent).toBe("本機在線 · 延遲 84 ms");
});

test("T129: offline, the foot says so on a warn dot and drops the latency", async () => {
  const { root } = await sidebar({ reach: "offline", rtt: 84 });
  expect(root.querySelector(".foot2 > span")?.textContent).toBe("本機離線");
  expect(root.querySelector(".foot2 .dot")?.className).toBe("dot off");
});

test("T129: spending counted since the start, or by a local end that does not say, is not this month's", async () => {
  const { root } = await sidebar({
    status: {
      providers: [provider({ period: "cumulative" }), provider({ period: undefined })],
    } as WireStatus,
  });
  expect(foot(root)).toBe("本機在線");
});

test("T125 (b): the sidebar's landmark is 知識庫 on the knowledge base, else 對話列表", async () => {
  const chat = await sidebar();
  expect(chat.root.querySelector("aside")?.getAttribute("aria-label")).toBe("對話列表");
  chat.unmount();
  const { root } = await sidebar({ view: "wiki", wiki: <p>頁面清單</p> });
  expect(root.querySelector("aside")?.getAttribute("aria-label")).toBe("知識庫");
  expect(root.querySelector("aside")?.textContent).toContain("頁面清單");
  expect(root.querySelector('[role="list"][aria-label="最近項目"]')).toBeNull();
  // The old 對話／知識庫 tabs are gone: the navigation leads there.
  expect(root.querySelector('[role="tablist"]')).toBeNull();
});

test("the header says TARS; desktop folds the column, the drawer closes with ×", async () => {
  const desk = await sidebar();
  expect(desk.root.querySelector(".head")?.textContent).toBe("TARS");
  await press(desk.root.querySelector('[aria-label="收合側邊欄"]') as HTMLElement);
  expect(desk.asked).toEqual(["collapse"]);
  desk.unmount();
  const phone = await sidebar({ compact: true, drawerOpen: true });
  const drawer = document.querySelector('aside[aria-label="對話列表"]') as HTMLElement;
  expect(drawer.getAttribute("data-slot")).toBe("sheet-content");
  await press(drawer.querySelector('[aria-label="關閉選單"]') as HTMLElement);
  expect(phone.asked).toEqual(["collapse"]);
});

test("archiving: each row has its action, off with the reason where it cannot be archived", async () => {
  const archived: string[] = [];
  const { root } = await sidebar({
    archive: {
      blocked: (c) => (c === "c1" ? "等待核准中，無法封存" : undefined),
      onArchive: (c) => archived.push(c),
    },
  });
  const one = root.querySelector('[aria-label="封存「專案週報整理」"]') as HTMLButtonElement;
  expect([one.disabled, one.title]).toEqual([true, "等待核准中，無法封存"]);
  await press(root.querySelector('[aria-label="封存「週末閱讀」"]') as HTMLElement);
  expect(archived).toEqual(["c3"]);
});

test("the local end offline: the list says why instead of listing; before it arrives, loading", async () => {
  const off = await sidebar({ offline: true });
  expect(off.root.querySelector(".offline-box")?.textContent).toContain("本機端離線");
  expect(off.root.querySelector(".conv")).toBeNull();
  off.unmount();
  const { root } = await sidebar({ listed: false });
  expect(root.querySelector('[aria-label="載入對話列表中"]')).not.toBeNull();
});
