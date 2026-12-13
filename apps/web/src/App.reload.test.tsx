// @vitest-environment jsdom
import type { ServerMessage } from "@tars/protocol";
import { act } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { App } from "./App.tsx";
import { button, render } from "./render.ts";
import { drag, server, socketHarness, touch } from "./testing.ts";
import { installFakeAudio } from "./voice/fake-audio.ts";
import { DISCARDED, LISTENING } from "./voice/text.ts";
import { LIST, PAGE, STATUS } from "./wiki/fixtures.ts";

// A reload (the pull to refresh) comes back where the tab was (kept.ts): unmounted and mounted
// again, with the same sessionStorage, is the reload here.

const A = "0a1b2c3d-0000-4000-8000-00000000000a";
const B = "0a1b2c3d-0000-4000-8000-00000000000b";
const conv = (id: string, title: string) => ({
  id,
  title,
  provider: "anthropic",
  model: "m",
  updatedAt: 1,
});
const KEY = "tars.page";
const kept = () => JSON.parse(sessionStorage.getItem(KEY) ?? "null") as unknown;

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

/** The page loaded: hello, the relay online, two conversations listed. */
async function load() {
  const h = socketHarness();
  const r = await render(<App socket={h.socket} now={h.now} />);
  await act(async () => h.last().ready());
  const receive = (m: ServerMessage) => act(async () => h.last().receive(m));
  await receive(server("relay.status", { online: true, localSince: 1 }));
  await receive(server("conv.list.result", { convs: [conv(A, "甲"), conv(B, "乙")] }));
  const sent = () => h.last().messages();
  const asked = (kind: string) => sent().findLast((m) => m.kind === kind);
  const answer = (kind: ServerMessage["kind"], p: unknown, re = kind.replace(/\.result$/, "")) =>
    receive(server(kind, p, { re: asked(re)?.id ?? "" }));
  const click = (title: string) =>
    act(async () =>
      [...r.root.querySelectorAll<HTMLButtonElement>(".side-bar .conv")]
        .find((b) => b.querySelector("b")?.textContent === title)
        ?.click(),
    );
  /** The sidebar's navigation: 新對話, Knowledge. */
  const nav = (name: string) =>
    [...r.root.querySelectorAll<HTMLButtonElement>('nav[aria-label="主要導覽"] button')].find(
      (b) => b.textContent === name,
    );
  const snapshot = (c: string, text: string) =>
    receive(
      server(
        "conv.snapshot",
        {
          epoch: "epoch-1",
          more: false,
          items: [{ seq: 1, turn: "turn-1", kind: "user", text, truncated: false }],
        },
        { conv: c },
      ),
    );
  const here = () => r.root.querySelector(".side-bar .conv.on b")?.textContent;
  return { h, ...r, receive, sent, asked, answer, click, nav, snapshot, here };
}

test("in a conversation, a reload comes back to it: conv.open goes after the hello", async () => {
  const first = await load();
  await first.click("甲");
  await first.snapshot(A, "甲的問題");
  expect(kept()).toEqual({ v: 1, conv: A });
  first.unmount();

  const p = await load();
  const open = p.sent().filter((m) => m.kind === "conv.open");
  expect(open.map((m) => [m.conv, m.p])).toEqual([[A, {}]]);
  await p.snapshot(A, "甲的問題");
  expect(p.here()).toBe("甲");
  expect(p.root.textContent).toContain("甲的問題");
  p.unmount();
});

test("A, then B, then a reload: B", async () => {
  const first = await load();
  await first.click("甲");
  await first.snapshot(A, "甲");
  await first.click("乙");
  await first.snapshot(B, "乙");
  first.unmount();
  const p = await load();
  expect(p.asked("conv.open")?.conv).toBe(B);
  p.unmount();
});

test("back home, then a reload: home, and no conv.open", async () => {
  const first = await load();
  await first.click("甲");
  await first.snapshot(A, "甲");
  await act(async () => button(first.root, "新對話").click());
  expect(sessionStorage.getItem(KEY)).toBeNull();
  first.unmount();
  const p = await load();
  expect(p.asked("conv.open")).toBeUndefined();
  expect(p.root.querySelector(".empty-state")).not.toBeNull();
  p.unmount();
});

test("storage that throws (a private window, blocked): the page works, starting at home", async () => {
  for (const f of ["getItem", "setItem", "removeItem"] as const)
    vi.spyOn(Storage.prototype, f).mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
  const p = await load();
  expect(p.asked("conv.open")).toBeUndefined();
  await p.click("甲");
  await p.snapshot(A, "甲的問題");
  expect(p.here()).toBe("甲");
  await act(async () => button(p.root, "新對話").click());
  expect(p.root.querySelector(".empty-state")).not.toBeNull();
  p.unmount();
});

test("what is kept but does not read (another version, not JSON, a bad id) is nothing", async () => {
  for (const raw of ['{"v":2,"conv":"x"}', "{", '{"v":1,"conv":""}', "null"]) {
    sessionStorage.setItem(KEY, raw);
    const p = await load();
    expect(p.asked("conv.open"), raw).toBeUndefined();
    expect(p.root.querySelector(".empty-state"), raw).not.toBeNull();
    p.unmount();
  }
});

test("the phone's track comes back too, shown once something is searched", async () => {
  sessionStorage.setItem(
    KEY,
    JSON.stringify({ v: 1, wiki: { view: "wiki", category: "all", track: "raw" } }),
  );
  const p = await load();
  await p.answer("wiki.status.result", STATUS);
  await act(async () => {
    const box = p.root.querySelector("#wiki-search-input") as HTMLInputElement;
    // oxlint-disable-next-line typescript/unbound-method
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(box, "備份");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(p.root.querySelector(".mobile-track-tab.active")?.textContent).toContain("對話紀錄");
  p.unmount();
});

for (const [why, reason] of [
  ["gone", "not_found"],
  ["archived", "conv_archived"],
] as const)
  test(`the kept conversation is ${why} (${reason}): home, nothing kept, not asked again`, async () => {
    sessionStorage.setItem(KEY, JSON.stringify({ v: 1, conv: A }));
    const p = await load();
    const open = p.asked("conv.open");
    expect(open?.conv).toBe(A);
    await p.receive(server("nack", { reason }, { re: open?.id ?? "" }));
    expect(p.root.querySelector(".empty-state")).not.toBeNull();
    expect(p.here()).toBeUndefined();
    expect(sessionStorage.getItem(KEY)).toBeNull();
    await act(async () => void vi.advanceTimersByTime(30_000));
    expect(p.sent().filter((m) => m.kind === "conv.open")).toHaveLength(1);
    p.unmount();
  });

/** The knowledge base open on the list's first page. */
async function wikiOpen(p: Awaited<ReturnType<typeof load>>) {
  await p.answer("wiki.status.result", STATUS);
  await act(async () => p.nav("Knowledge")?.click());
  await p.answer("wiki.list.result", LIST);
  await p.answer("wiki.page.result", PAGE);
}

test("on a knowledge base page, a reload comes back to it once wiki.status answers, and asks for the page again", async () => {
  const first = await load();
  await wikiOpen(first);
  await act(async () =>
    [...first.root.querySelectorAll<HTMLButtonElement>(".side-bar .wiki-page-list button")]
      .find((b) => b.textContent?.includes("王小明"))
      ?.click(),
  );
  const place = kept() as { wiki: { selected: string; category: string; track: string } };
  expect(place.wiki.selected).toBe("people/wang-xiaoming");
  first.unmount();

  const p = await load();
  // Until the local end says it has one, the conversations.
  expect(p.root.querySelector(".wiki-workspace")).toBeNull();
  await p.answer("wiki.status.result", STATUS);
  expect(p.root.querySelector(".wiki-workspace")).not.toBeNull();
  expect(p.asked("wiki.page")?.p).toEqual({ path: "people/wang-xiaoming" });
  await p.answer("wiki.list.result", LIST);
  await p.answer("wiki.page.result", {
    ...PAGE,
    path: "people/wang-xiaoming",
    title: "王小明",
  });
  expect(p.root.querySelector(".wiki-page-title")?.textContent).toBe("王小明");
  expect(kept()).toEqual({ v: 1, wiki: place.wiki });
  // The search is not kept.
  expect((p.root.querySelector("#wiki-search-input") as HTMLInputElement).value).toBe("");
  p.unmount();
});

test("an older local end (wiki.status bad_message) after a reload on the knowledge base: the conversations, and the place let go", async () => {
  sessionStorage.setItem(
    KEY,
    JSON.stringify({
      v: 1,
      wiki: { view: "wiki", category: "all", selected: "projects/nas-backup", track: "wiki" },
    }),
  );
  const p = await load();
  await p.answer("nack", { reason: "bad_message" }, "wiki.status");
  expect(p.root.querySelector(".wiki-workspace")).toBeNull();
  expect(p.nav("Knowledge")).toBeUndefined();
  expect(p.asked("wiki.page")).toBeUndefined();
  expect(sessionStorage.getItem(KEY)).toBeNull();
  p.unmount();
});

test("the kept page is missing now: 這一頁讀不到, asked once, and not kept for the next reload", async () => {
  sessionStorage.setItem(
    KEY,
    JSON.stringify({
      v: 1,
      wiki: { view: "wiki", category: "people", selected: "learning/gone", track: "wiki" },
    }),
  );
  const p = await load();
  await p.answer("wiki.status.result", STATUS);
  // The page says its category: learning, not the people kept with it.
  expect(p.root.querySelector(".wiki-cat-pill.active")?.textContent).toContain("學習");
  await p.answer("wiki.list.result", LIST);
  await p.answer("wiki.page.result", { state: "missing", path: "learning/gone" });
  expect(p.root.textContent).toContain("這一頁讀不到");
  await act(async () => void vi.advanceTimersByTime(30_000));
  expect(p.sent().filter((m) => m.kind === "wiki.page")).toHaveLength(1);
  expect(kept()).toEqual({ v: 1, wiki: { view: "wiki", category: "learning", track: "wiki" } });
  p.unmount();
});

test("back to the conversations by 新對話, a reload opens the conversations", async () => {
  const first = await load();
  await wikiOpen(first);
  await act(async () => first.nav("新對話")?.click());
  expect(first.root.querySelector(".wiki-workspace")).toBeNull();
  expect(sessionStorage.getItem(KEY)).toBeNull();
  first.unmount();
  const p = await load();
  await p.answer("wiki.status.result", STATUS);
  expect(p.root.querySelector(".wiki-workspace")).toBeNull();
  p.unmount();
});

test("a conversation open under the knowledge base: both come back", async () => {
  const first = await load();
  await first.click("甲");
  await first.snapshot(A, "甲的問題");
  await wikiOpen(first);
  expect(kept()).toMatchObject({ v: 1, conv: A, wiki: { view: "wiki" } });
  first.unmount();
  const p = await load();
  expect(p.asked("conv.open")?.conv).toBe(A);
  await p.snapshot(A, "甲的問題");
  await p.answer("wiki.status.result", STATUS);
  expect(p.root.querySelector(".wiki-workspace")).not.toBeNull();
  // A message sent from under the knowledge base goes to the conversation that came back, and
  // the page goes back to its thread.
  await act(async () => {
    const area = p.root.querySelector("textarea") as HTMLTextAreaElement;
    // oxlint-disable-next-line typescript/unbound-method
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      area,
      "再問",
    );
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () =>
    p.root
      .querySelector("textarea")
      ?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
  );
  expect(p.asked("turn.submit")?.conv).toBe(A);
  expect(p.root.querySelector(".wiki-workspace")).toBeNull();
  expect(p.here()).toBe("甲");
  expect(p.root.textContent).toContain("甲的問題");
  p.unmount();
});

const X = "0a1b2c3d-0000-4000-8000-000000000009";
const VOICE_STATUS = {
  now: 1,
  providers: [],
  pricesWarn: false,
  pendingApprovals: 0,
  turnRunning: false,
  notify: "ok",
  voice: { ready: true },
};

async function drafted() {
  const p = await load();
  const area = p.root.querySelector("textarea") as HTMLTextAreaElement;
  const type = (text: string) =>
    act(async () => {
      // oxlint-disable-next-line typescript/unbound-method
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      set?.call(area, text);
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const pull = () => {
    area.blur();
    const title = p.root.querySelector(".top-bar .title") as HTMLElement;
    const shown = () => p.root.querySelector(".pull-indicator")?.getAttribute("data-pull");
    drag(title, 150, true);
    const held = shown();
    touch(title, "touchend", [], [{ y: 250 }]);
    return [held, shown()];
  };
  /** The pull's state while held, let go without a reload. */
  const holding = () => {
    area.blur();
    const title = p.root.querySelector(".top-bar .title") as HTMLElement;
    drag(title, 150, true);
    const held = p.root.querySelector(".pull-indicator")?.getAttribute("data-pull");
    touch(title, "touchcancel", [], [{ y: 250 }]);
    return held;
  };
  const line = () => p.root.querySelector(".voice-line")?.textContent ?? "";
  const stops = () => p.sent().filter((m) => m.kind === "voice.stop").length;
  return { ...p, area, type, pull, holding, line, stops };
}

const HELD = ["blocked", "back"];
const RELOADS = ["ready", "busy"];

test.each([
  ["甲 has a draft, 乙 open and empty: no reload", "草稿", HELD],
  ["no conversation has a draft: the reload", "", RELOADS],
] as const)("a pull from the top edge, %s", async (_, typed, after) => {
  const p = await drafted();
  await p.click("甲");
  await p.snapshot(A, "甲");
  await p.type(typed);
  await p.click("乙");
  await p.snapshot(B, "乙");
  expect(p.area.value).toBe("");
  expect(p.pull()).toEqual(after);
  p.unmount();
});

test("a draft in the new conversation, then 甲: 新對話 shows it again, and the pull waits for it", async () => {
  const p = await drafted();
  await p.type("試打");
  await p.click("甲");
  await p.snapshot(A, "甲");
  expect(p.area.value).toBe("");
  expect(p.pull()).toEqual(HELD);
  await act(async () => p.nav("新對話")?.click());
  expect(p.area.value).toBe("試打");
  await p.type("");
  expect(p.pull()).toEqual(RELOADS);
  p.unmount();
});

test("the microphone pressed in a new conversation before its first message's ack: the ack gives the id, the voice goes on there", async () => {
  installFakeAudio();
  await import("./voice/capture.ts");
  const p = await drafted();
  await p.receive(server("status", VOICE_STATUS));
  await p.type("第一則");
  await act(async () => button(p.root, "送出").click());
  const submit = p.asked("turn.submit");
  await act(async () =>
    p.root.querySelector<HTMLButtonElement>('button[aria-label="語音輸入"]')?.click(),
  );
  const start = p.asked("voice.start");
  await p.receive(server("voice.ready", {}, { re: start?.id ?? "" }));
  await p.receive(server("voice.text", { text: "第二則語音" }, { re: start?.id ?? "" }));
  expect(p.area.value).toBe("第二則語音");
  await p.receive(server("ack", { turn: "turn-9" }, { re: submit?.id ?? "", conv: X }));
  expect(p.area.value).toBe("第二則語音");
  expect(p.line()).not.toContain(DISCARDED);
  expect(p.stops()).toBe(0);
  expect(p.pull()).toEqual(HELD);
  await p.receive(server("voice.text", { text: "第二則語音說完" }, { re: start?.id ?? "" }));
  expect(p.area.value).toBe("第二則語音說完");
  await p.receive(
    server(
      "voice.end",
      { state: "done", text: "第二則語音說完了", costUsd: 0 },
      { re: start?.id ?? "" },
    ),
  );
  expect(p.area.value).toBe("第二則語音說完了");
  expect(p.line()).toBe("");
  expect(p.stops()).toBe(0);
  p.unmount();
});

test("a reload back to a conversation off the list: its draft stays and shows when it is listed, and holds the pull only then", async () => {
  sessionStorage.setItem(KEY, JSON.stringify({ v: 1, conv: X }));
  const p = await drafted();
  expect(p.asked("conv.open")?.conv).toBe(X);
  await p.snapshot(X, "另一個對話的問題");
  await p.type("試打");
  await p.click("甲");
  await p.snapshot(A, "甲");
  expect(p.holding()).toBe("ready");
  await act(async () => p.nav("新對話")?.click());
  expect(p.area.value).toBe("");
  expect(p.holding()).toBe("ready");
  await p.click("甲");
  expect(p.holding()).toBe("ready");
  await p.receive(
    server("conv.list.result", { convs: [conv(X, "另一個對話"), conv(A, "甲"), conv(B, "乙")] }),
  );
  expect(p.holding()).toBe("blocked");
  await p.click("另一個對話");
  expect(p.area.value).toBe("試打");
  p.unmount();
});

test("a conversation pushed off the list and back: its draft is still there", async () => {
  const p = await drafted();
  await p.click("甲");
  await p.snapshot(A, "甲");
  await p.type("草稿");
  await p.click("乙");
  await p.snapshot(B, "乙");
  expect(p.holding()).toBe("blocked");
  await p.receive(server("conv.list.result", { convs: [conv(X, "新的"), conv(B, "乙")] }));
  expect(p.holding()).toBe("ready");
  await p.receive(
    server("conv.list.result", { convs: [conv(A, "甲"), conv(X, "新的"), conv(B, "乙")] }),
  );
  expect(p.holding()).toBe("blocked");
  await p.click("甲");
  expect(p.area.value).toBe("草稿");
  p.unmount();
});

test("a new conversation's draft before the list shows it: kept after leaving, there once it is listed", async () => {
  const p = await drafted();
  await p.type("第一則");
  await act(async () => button(p.root, "送出").click());
  await p.receive(
    server("ack", { turn: "turn-9" }, { re: p.asked("turn.submit")?.id ?? "", conv: X }),
  );
  await p.type("草稿");
  await p.click("甲");
  await p.snapshot(A, "甲");
  expect(p.holding()).toBe("ready");
  await p.receive(
    server("conv.list.result", { convs: [conv(X, "新的"), conv(A, "甲"), conv(B, "乙")] }),
  );
  expect(p.holding()).toBe("blocked");
  await p.click("新的");
  expect(p.area.value).toBe("草稿");
  p.unmount();
});

test("voice under way, another conversation opened: the text stays where it was said, said once", async () => {
  installFakeAudio();
  await import("./voice/capture.ts");
  const p = await drafted();
  await p.receive(server("status", VOICE_STATUS));
  await p.click("甲");
  await p.snapshot(A, "甲");
  await act(async () =>
    p.root.querySelector<HTMLButtonElement>('button[aria-label="語音輸入"]')?.click(),
  );
  const start = p.asked("voice.start");
  await p.receive(server("voice.ready", {}, { re: start?.id ?? "" }));
  await vi.waitFor(() => expect(p.line()).toBe(LISTENING));
  await p.receive(server("voice.text", { text: "甲語音" }, { re: start?.id ?? "" }));
  await p.click("乙");
  expect(p.area.value).toBe("");
  expect(p.line()).toContain(DISCARDED);
  expect(p.stops()).toBe(1);
  await p.receive(
    server("voice.end", { state: "done", text: "甲語音定稿", costUsd: 0 }, { re: start?.id ?? "" }),
  );
  await p.click("甲");
  expect(p.area.value).toBe("甲語音");
  p.unmount();
});

const press = (p: Awaited<ReturnType<typeof drafted>>) =>
  act(async () =>
    p.root.querySelector<HTMLButtonElement>('button[aria-label="語音輸入"]')?.click(),
  );
const box = (p: Awaited<ReturnType<typeof drafted>>) => p.root.querySelector("textarea")?.value;

test.each(["ack", "turn", "nack"] as const)(
  "the %s of 甲's message after 新對話 was opened: the page stays, each draft where it was typed",
  async (kind) => {
    const p = await drafted();
    await p.click("甲");
    await p.snapshot(A, "甲");
    await p.type("初");
    await act(async () => button(p.root, "送出").click());
    const s = p.asked("turn.submit");
    await p.type("甲草稿");
    await act(async () => p.nav("新對話")?.click());
    await p.type("新草稿");
    await p.receive(
      kind === "turn"
        ? server(
            "turn",
            { requestId: s?.p.requestId, state: "started", turn: "turn-9" },
            { conv: A },
          )
        : server(kind, kind === "ack" ? { turn: "turn-9" } : { reason: "busy" }, {
            re: s?.id ?? "",
            conv: A,
          }),
    );
    expect([p.here(), box(p)]).toEqual([undefined, "新草稿"]);
    await p.click("甲");
    expect(box(p)).toBe("甲草稿");
    await act(async () => p.nav("新對話")?.click());
    expect(box(p)).toBe("新草稿");
    p.unmount();
  },
);

test("the scripts page and back: every draft is still there, and still holds the pull", async () => {
  await import("./components/scripts/ScriptsPage.tsx");
  const p = await drafted();
  await p.receive(server("status", { ...VOICE_STATUS, scriptsAwaiting: 1 }));
  await p.type("新草稿");
  await p.click("甲");
  await p.snapshot(A, "甲");
  await p.type("甲草稿");
  await act(async () =>
    [...p.root.querySelectorAll("button")]
      .find((b) => b.textContent?.trim().startsWith("待核可腳本"))
      ?.click(),
  );
  expect(p.root.querySelector("textarea")).toBeNull();
  await act(async () => p.nav("新對話")?.click());
  expect(box(p)).toBe("新草稿");
  await p.click("甲");
  expect(box(p)).toBe("甲草稿");
  const area = p.root.querySelector("textarea") as HTMLTextAreaElement;
  area.blur();
  const title = p.root.querySelector(".top-bar .title") as HTMLElement;
  drag(title, 150, true);
  expect(p.root.querySelector(".pull-indicator")?.getAttribute("data-pull")).toBe("blocked");
  touch(title, "touchcancel", [], [{ y: 250 }]);
  p.unmount();
});

test.each(["ack", "turn"] as const)(
  "the %s of a new conversation's message from an earlier visit: voice in this visit stays here",
  async (kind) => {
    installFakeAudio();
    await import("./voice/capture.ts");
    const p = await drafted();
    await p.receive(server("status", VOICE_STATUS));
    await p.type("初");
    await act(async () => button(p.root, "送出").click());
    const s = p.asked("turn.submit");
    await p.click("甲");
    await p.snapshot(A, "甲");
    await act(async () => p.nav("新對話")?.click());
    await press(p);
    const re = p.asked("voice.start")?.id ?? "";
    await p.receive(server("voice.ready", {}, { re }));
    await p.receive(server("voice.text", { text: "另一段" }, { re }));
    await p.receive(
      kind === "turn"
        ? server(
            "turn",
            { requestId: s?.p.requestId, state: "started", turn: "turn-9" },
            { conv: X },
          )
        : server("ack", { turn: "turn-9" }, { re: s?.id ?? "", conv: X }),
    );
    await p.receive(server("voice.text", { text: "另一段話" }, { re }));
    expect([p.here(), box(p), p.stops()]).toEqual([undefined, "另一段話", 0]);
    await act(async () => p.nav("新對話")?.click());
    expect(box(p)).toBe("另一段話");
    await p.receive(server("conv.list.result", { convs: [conv(X, "丙"), conv(A, "甲")] }));
    await p.click("丙");
    expect(box(p)).toBe("");
    p.unmount();
  },
);

test.each([
  ["voice.text", "text", 1],
  ["voice.end", "end", 0],
] as const)(
  "乙 opened and a %s in one update: 甲 keeps the text on screen when it was left",
  async (_, kind, stops) => {
    installFakeAudio();
    await import("./voice/capture.ts");
    const p = await drafted();
    await p.receive(server("status", VOICE_STATUS));
    await p.click("甲");
    await p.snapshot(A, "甲");
    await press(p);
    const re = p.asked("voice.start")?.id ?? "";
    await p.receive(server("voice.ready", {}, { re }));
    await p.receive(server("voice.text", { text: "可見" }, { re }));
    const b = [...p.root.querySelectorAll<HTMLButtonElement>(".side-bar .conv")].find(
      (x) => x.querySelector("b")?.textContent === "乙",
    );
    await act(async () => {
      b?.click();
      p.h
        .last()
        .receive(
          kind === "text"
            ? server("voice.text", { text: "晚到" }, { re })
            : server("voice.end", { text: "晚到", state: "done", costUsd: 0 }, { re }),
        );
    });
    expect([box(p), p.stops()]).toEqual(["", stops]);
    await p.click("甲");
    expect(box(p)).toBe("可見");
    p.unmount();
  },
);

test("an IME composing when another conversation opens, and a second page: each draft its own", async () => {
  const p = await drafted();
  const q = await drafted();
  await p.click("甲");
  await p.snapshot(A, "甲");
  await q.click("甲");
  await q.snapshot(A, "甲");
  await q.type("另一頁");
  await act(async () =>
    p.area.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })),
  );
  await p.type("組字");
  await p.click("乙");
  await p.snapshot(B, "乙");
  await act(async () =>
    p.area.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "組字" })),
  );
  expect(p.area.value).toBe("");
  await p.click("甲");
  expect([p.area.value, q.area.value]).toEqual(["組字", "另一頁"]);
  p.unmount();
  q.unmount();
});

test("stopped, then the new conversation's id, then the final text: it lands there, the caret after it", async () => {
  installFakeAudio();
  await import("./voice/capture.ts");
  const p = await drafted();
  await p.receive(server("status", VOICE_STATUS));
  await p.type("初");
  await act(async () => button(p.root, "送出").click());
  const s = p.asked("turn.submit");
  await press(p);
  const re = p.asked("voice.start")?.id ?? "";
  await p.receive(server("voice.ready", {}, { re }));
  await vi.waitFor(() => expect(p.line()).toBe(LISTENING));
  await p.receive(server("voice.text", { text: "暫定" }, { re }));
  await act(async () =>
    p.root.querySelector<HTMLButtonElement>('button[aria-label="停止錄音"]')?.click(),
  );
  await act(async () => vi.advanceTimersByTimeAsync(250));
  expect(p.stops()).toBe(1);
  await p.receive(server("ack", { turn: "turn-9" }, { re: s?.id ?? "", conv: X }));
  await p.receive(server("voice.end", { text: "定稿", state: "done", costUsd: 0 }, { re }));
  await act(async () => vi.advanceTimersByTimeAsync(40));
  expect([p.area.value, p.area.selectionStart, document.activeElement === p.area]).toEqual([
    "定稿",
    2,
    true,
  ]);
  p.unmount();
});
