// @vitest-environment jsdom
import type { ServerMessage } from "@tars/protocol";
import { act } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { App } from "./App.tsx";
import { button, render } from "./render.ts";
import { drag, server, socketHarness, touch } from "./testing.ts";
import { LIST, PAGE, REF, SEARCH, STATUS } from "./wiki/fixtures.ts";
import { SEARCH_PAUSE_MS } from "./wiki/requests.ts";

// Scene 15 through the whole page: what the local end is asked, and what shows for its answers.

const CONV = {
  id: "0a1b2c3d-0000-4000-8000-000000000001",
  title: "NAS 備份怎麼排",
  provider: "anthropic",
  model: "model-a",
  updatedAt: 2,
};

const MODELS = [
  { provider: "anthropic", id: "model-a", label: "Model A", window: 200_000, isDefault: true },
];

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

async function page() {
  const h = socketHarness();
  const r = await render(<App socket={h.socket} now={h.now} />);
  await act(async () => h.last().ready());
  await act(async () => {
    h.last().receive(server("relay.status", { online: true, localSince: 1 }));
    h.last().receive(server("conv.list.result", { convs: [CONV] }));
    const models = h
      .last()
      .messages()
      .findLast((m) => m.kind === "models.get");
    h.last().receive(server("models.result", { models: MODELS }, { re: models?.id ?? "" }));
  });
  const sent = () => h.last().messages();
  const asked = (kind: string) => sent().findLast((m) => m.kind === kind);
  const answer = (kind: ServerMessage["kind"], p: unknown, re = kind.replace(/\.result$/, "")) =>
    act(async () => h.last().receive(server(kind, p, { re: asked(re)?.id ?? "" })));
  const type = (value: string) =>
    act(async () => {
      const area = r.root.querySelector("textarea") as HTMLTextAreaElement;
      // oxlint-disable-next-line typescript/unbound-method
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        area,
        value,
      );
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const enter = () =>
    act(async () => {
      const area = r.root.querySelector("textarea") as HTMLTextAreaElement;
      area.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
  const wait = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));
  /** The sidebar's navigation: 新對話, Knowledge, MCP 設定. */
  const nav = (name: string) =>
    [...r.root.querySelectorAll<HTMLButtonElement>('nav[aria-label="主要導覽"] button')].find(
      (b) => b.textContent === name,
    );
  return { h, ...r, sent, asked, answer, type, enter, wait, nav };
}

/** The page with the knowledge base open on its first page. */
async function opened() {
  const p = await page();
  await p.answer("wiki.status.result", STATUS);
  await act(async () => p.nav("Knowledge")?.click());
  await p.answer("wiki.list.result", LIST);
  await p.answer("wiki.page.result", PAGE);
  return p;
}

test("an older local end answers bad_message: no Knowledge, no /wiki, and no error", async () => {
  const p = await page();
  expect(p.sent().filter((m) => m.kind.startsWith("wiki."))).toMatchObject([
    { kind: "wiki.status" },
  ]);
  await p.answer("nack", { reason: "bad_message" }, "wiki.status");
  expect(p.nav("Knowledge")).toBeUndefined();
  await p.type("/");
  expect(p.root.textContent).not.toContain("/wiki");
  expect(p.root.querySelector("[role=alert]")?.textContent ?? "").toBe("");
  expect(p.root.textContent).not.toContain("訊息格式不對");
  p.unmount();
});

test("before the answer nothing of the knowledge base shows; after it, Knowledge in the sidebar", async () => {
  const p = await page();
  expect(p.nav("Knowledge")).toBeUndefined();
  await p.answer("wiki.status.result", STATUS);
  expect(p.nav("Knowledge")).toBeDefined();
  // The page opens on the conversations.
  expect(p.nav("Knowledge")?.getAttribute("aria-current")).toBeNull();
  expect(p.nav("新對話")?.getAttribute("aria-current")).toBe("page");
  expect(p.root.querySelector(".wiki-workspace")).toBeNull();
  p.unmount();
});

test("Knowledge opens the list and the first page in place of the thread; 新對話 goes back", async () => {
  const p = await opened();
  expect(p.sent().map((m) => m.kind)).toEqual(expect.arrayContaining(["wiki.list", "wiki.page"]));
  expect(p.asked("wiki.page")?.p).toEqual({ path: "projects/nas-backup" });
  expect(p.root.querySelector(".wiki-page-title")?.textContent).toBe("NAS 備份腳本");
  expect(p.root.querySelectorAll(".side-bar .wiki-cat-pill")).toHaveLength(7);
  expect(p.nav("Knowledge")?.getAttribute("aria-current")).toBe("page");
  // The categories are no list's child, and the one list there is the pages' (ui_spec 5.7).
  const lists = () =>
    [...p.root.querySelectorAll("[role=list]")].map((l) => l.getAttribute("aria-label"));
  expect(p.root.querySelector("[role=radiogroup]")?.closest("[role=list]")).toBeNull();
  expect(lists()).toEqual(["知識庫頁面"]);
  expect(p.root.querySelector(".side-bar .conv-item.active")?.textContent).toContain(
    "NAS 備份腳本",
  );
  await act(async () => p.nav("新對話")?.click());
  expect(p.root.querySelector(".wiki-workspace")).toBeNull();
  expect(p.root.querySelector(".side-bar .list")?.textContent).toContain("NAS 備份怎麼排");
  expect(lists()).toEqual(["最近項目"]);
  expect(p.nav("Knowledge")).toBeDefined();
  p.unmount();
});

test("T125 (e) on a desktop, 回到對話 atop the knowledge base's sidebar goes back to the conversation open before it", async () => {
  const p = await page();
  await p.answer("wiki.status.result", STATUS);
  const row = [...p.root.querySelectorAll<HTMLButtonElement>(".side-bar .conv")].find(
    (b) => b.querySelector("b")?.textContent === CONV.title,
  );
  await act(async () => row?.click());
  await act(async () =>
    p.h.last().receive(
      server(
        "conv.snapshot",
        {
          epoch: "epoch-1",
          more: false,
          items: [
            { seq: 1, turn: "turn-1", kind: "user", text: "每晚幾點備份？", truncated: false },
          ],
        },
        { conv: CONV.id },
      ),
    ),
  );
  expect(p.root.textContent).toContain("每晚幾點備份？");
  await act(async () => p.nav("Knowledge")?.click());
  await p.answer("wiki.list.result", LIST);
  await p.answer("wiki.page.result", PAGE);
  // The conversations' list gives way to the pages'.
  expect(p.root.querySelector(".side-bar .list")).toBeNull();
  expect(p.root.textContent).not.toContain("每晚幾點備份？");
  const back = [...p.root.querySelectorAll<HTMLButtonElement>(".side-bar .wiki-side button")][0];
  expect(back?.textContent).toBe("回到對話");
  await act(async () => back?.click());
  expect(p.root.querySelector(".wiki-workspace")).toBeNull();
  expect(p.root.querySelector(".top-bar .title b")?.textContent).toBe(CONV.title);
  expect(p.root.querySelector(".side-bar .conv.on b")?.textContent).toBe(CONV.title);
  expect(p.root.textContent).toContain("每晚幾點備份？");
  p.unmount();
});

test("on the knowledge base scrolled down, a pull from the top edge is taken as in a conversation", async () => {
  const p = await opened();
  const scroller = p.root.querySelector(".thread-scroll") as HTMLElement;
  Object.defineProperty(scroller, "scrollTop", { value: 900, configurable: true });
  const edge = p.root.querySelector(".top-bar") as HTMLElement;
  const moves = drag(edge, 160, true);
  expect(moves.some((e) => e.defaultPrevented)).toBe(true);
  expect(p.root.querySelector(".pull-indicator")?.getAttribute("data-pull")).toBe("ready");
  touch(edge, "touchcancel", [], [{ y: 190 }]);
  expect(drag(scroller, 160).some((e) => e.defaultPrevented)).toBe(false);
  p.unmount();
});

test("/wiki with words opens the knowledge base searching them; a record leads to its conversation", async () => {
  const p = await page();
  await p.answer("wiki.status.result", STATUS);
  await p.type("/wiki 備份");
  await p.enter();
  expect(p.root.querySelector(".wiki-workspace")).not.toBeNull();
  expect((p.root.querySelector("#wiki-search-input") as HTMLInputElement).value).toBe("備份");
  await p.answer("wiki.list.result", LIST);
  await p.answer("wiki.page.result", PAGE);
  await p.wait(SEARCH_PAUSE_MS);
  expect(p.asked("wiki.search")?.p).toEqual({ query: "備份", limit: 20 });
  await p.answer("wiki.search.result", SEARCH);
  const record = p.root.querySelector(".track-panel:nth-child(2) button.track-result-btn");
  await act(async () => (record as HTMLElement).click());
  expect(p.root.querySelector(".wiki-workspace")).toBeNull();
  expect(p.asked("conv.open")?.conv).toBe(CONV.id);
  p.unmount();
});

test("a source mark opens its turn from agent.db; 前往原對話 goes there", async () => {
  const p = await opened();
  await act(async () => button(p.root, `[[source:${REF}]]`).click());
  expect(p.asked("wiki.source")?.p).toEqual({ ref: REF, page: "projects/nas-backup" });
  await p.answer("wiki.source.result", {
    ref: REF,
    found: true,
    conv: CONV.id,
    convTitle: CONV.title,
    turnNo: 2,
    at: 1,
    owner: "備份要每晚跑",
    assistant: "",
    quotes: [],
  });
  expect(document.querySelector("[role=dialog] #sheet-title")?.textContent).toBe(
    "原始對話出處對證",
  );
  await act(async () => button(document.body, "前往原對話").click());
  expect(document.querySelector("[role=dialog]")).toBeNull();
  expect(p.root.querySelector(".wiki-workspace")).toBeNull();
  expect(p.asked("conv.open")?.conv).toBe(CONV.id);
  p.unmount();
});

test("by keyboard: a source pill opens the check, Esc closes it and the focus goes back to the pill", async () => {
  const p = await opened();
  const pill = button(p.root, `[[source:${REF}]]`);
  pill.focus();
  await act(async () => pill.click());
  const dialog = document.querySelector("[role=dialog]") as HTMLElement;
  // Base UI moves the focus in on the next frame, and this file's timers are fake.
  await act(async () => void vi.advanceTimersByTime(20));
  expect(dialog.contains(document.activeElement)).toBe(true);
  await act(async () =>
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
  );
  expect(document.querySelector("[role=dialog]")).toBeNull();
  expect(document.activeElement).toBe(pill);
  p.unmount();
});

test("the local end goes offline: the knowledge base says so instead of showing what it had", async () => {
  const p = await opened();
  await act(async () => p.h.last().receive(server("relay.status", { online: false })));
  expect(p.root.querySelector(".empty-state h2")?.textContent).toBe("本機端離線，無法載入知識庫");
  expect(p.root.querySelector(".wiki-page-title")).toBeNull();
  p.unmount();
});

test("T125 (b) on the knowledge base the sidebar's landmark is 知識庫; on the conversations, 對話列表", async () => {
  const p = await page();
  await p.answer("wiki.status.result", STATUS);
  const landmark = () => p.root.querySelector("aside.side-bar")?.getAttribute("aria-label");
  expect(landmark()).toBe("對話列表");
  await act(async () => p.nav("Knowledge")?.click());
  await p.answer("wiki.list.result", LIST);
  expect(landmark()).toBe("知識庫");
  await act(async () => p.nav("新對話")?.click());
  expect(landmark()).toBe("對話列表");
  p.unmount();
});
