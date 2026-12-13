// @vitest-environment jsdom
import { PROTOCOL_VERSION, parseClient, skillInvocationText } from "@tars/protocol";
import { act } from "react";
import { afterEach, beforeAll, describe, expect, test, vi } from "vite-plus/test";
import { App } from "./App.tsx";
import { button, buttons, render } from "./render.ts";
import { hhmm } from "./components/time.ts";
import { BOUND_NOTE } from "./components/RunSetupMenus.tsx";
import { tarsMarkSelector } from "./components/TarsMark.tsx";
import {
  drag,
  frame,
  layout,
  observers,
  server,
  socketHarness,
  touch,
  noticeTone,
} from "./testing.ts";
import { DAMPING, REST_PX } from "./usePullToRefresh.ts";
import { STATUS } from "./wiki/fixtures.ts";

/** A finger's way that moves the page past the rest. */
const PULL_PX = REST_PX / DAMPING;

// The composer's menus come by import() (RunSetup.tsx), fetched once the page is up; here before
// any test, so a menu opened at once has them, as it does in a page that has been up a moment.
beforeAll(async () => {
  await import("./components/RunSetupMenus.tsx");
});

afterEach(() => {
  document.body.innerHTML = "";
});

/** The alert collects what came in one task (announce.ts): it speaks on the next one. */
const tick = () => act(async () => new Promise((r) => setTimeout(r, 0)));

/** A conversation's row in the sidebar, by its title; on a phone the drawer is under the body. */
const convRow = (title: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(".side-bar .conv")].find(
    (b) => b.querySelector("b")?.textContent === title,
  ) as HTMLButtonElement;
/** An item of the sidebar's navigation: 新對話, Knowledge, MCP 設定, 特效設定. */
const navItem = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('nav[aria-label="主要導覽"] button')].find(
    (b) => b.textContent === name,
  ) as HTMLButtonElement;
const foot = (root: HTMLElement) => root.querySelector(".side-bar .foot2") as HTMLElement | null;
/** ⋯ in the top bar: the status and spending sheet. */
const more = (root: HTMLElement) =>
  root.querySelector<HTMLButtonElement>(
    '.top-bar [aria-label="開啟系統狀態與花費面板"]',
  ) as HTMLButtonElement;
const MORE = '[aria-label="開啟系統狀態與花費面板"]';

test("connects, asks for the list after hello, and shows what the relay says", async () => {
  const h = socketHarness();
  const { root, unmount } = await render(<App socket={h.socket} now={h.now} />);
  expect(foot(root)?.textContent).toBe("連線中");
  await act(async () => h.last().ready());
  expect(
    h
      .last()
      .messages()
      .map((m) => m.kind),
  ).toEqual(["hello", "conv.list", "status.get", "models.get"]);
  await act(async () =>
    h.last().receive(server("relay.status", { online: true, localSince: 1_800_000_000_000 })),
  );
  expect(foot(root)?.textContent).toBe("本機在線");
  expect(foot(root)?.querySelector(".dot")?.className).toBe("dot");
  unmount();
});

test("the sidebar header says TARS, not the old bars", async () => {
  const h = socketHarness();
  const { root, unmount } = await render(<App socket={h.socket} now={h.now} />);
  await act(async () => h.last().ready());
  expect(root.querySelector(".side-bar .head .brand")?.textContent).toBe("TARS");
  expect(root.querySelector(`.side-bar .head .brand ${tarsMarkSelector("still")}`)).not.toBeNull();
  expect(root.querySelector(".tars-monolith")).toBeNull();
  unmount();
});

test("TARS is in colour only while the local end is online: the page root says which", async () => {
  const h = socketHarness();
  const { root, unmount } = await render(<App socket={h.socket} now={h.now} />);
  const reachOf = () => root.querySelector(".app-viewport")?.getAttribute("data-reach");
  expect(reachOf()).toBe("connecting");
  await act(async () => h.last().ready());
  await act(async () => h.last().receive(server("relay.status", { online: true })));
  expect(reachOf()).toBe("online");
  await act(async () => h.last().receive(server("relay.status", { online: false })));
  expect(reachOf()).toBe("offline");
  unmount();
});

test("reconnecting is offline on the foot and named in the sheet; a version mismatch says which side to update", async () => {
  const h = socketHarness();
  const { root, unmount } = await render(<App socket={h.socket} now={h.now} />);
  await act(async () => h.last().ready());
  await act(async () => {
    h.last().end(4001);
    await h.advance(1000);
  });
  expect(foot(root)?.textContent).toBe("本機離線");
  expect(foot(root)?.querySelector(".dot")?.className).toBe("dot off");
  expect(root.querySelector(".offline-banner")).not.toBeNull();
  // Which reconnect, in the sheet's connection row.
  await act(async () => more(root).click());
  expect(document.querySelector(".sheet-panel")?.textContent).toContain("重連中，第 1 次");
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="關閉"]')?.click());
  await frame();
  const hello = h
    .last()
    .messages()
    .findLast((m) => m.kind === "hello");
  await act(async () => {
    h.last().onopen?.();
    h.last().receive({
      v: PROTOCOL_VERSION,
      id: "s-1",
      kind: "nack",
      re:
        h
          .last()
          .messages()
          .findLast((m) => m.kind === "hello")?.id ?? hello?.id,
      p: { reason: "version", need: "client" },
    });
  });
  expect(root.querySelector(".composer .reason")?.textContent).toBe("協定不合，請重新載入頁面");
  // The page is behind: the bar offers the reload, and no offline banner says it a second time.
  expect(
    buttons(root.querySelector(".top-bar") as HTMLElement).map((b) => b.textContent),
  ).toContain("重新載入");
  expect(root.querySelector(".offline-banner")).toBeNull();
  unmount();
});

test("a turn message missed across a reconnect: the resend's ack with the turn finishes the send", async () => {
  const h = socketHarness();
  const { root, unmount } = await render(<App socket={h.socket} now={h.now} />);
  await act(async () => h.last().ready());
  await act(async () =>
    h.last().receive(server("relay.status", { online: true, localSince: 1_800_000_000_000 })),
  );
  const textarea = () => root.querySelector("textarea") as HTMLTextAreaElement;
  await act(async () => void h.socket.submit("你好"));
  // Being sent: the box stays on for the next message; the send waits.
  expect(textarea().disabled).toBe(false);
  expect(root.querySelector(".composer .reason")?.textContent).toBe("送出中");
  await act(async () => {
    h.last().end(4000);
    await h.advance(0);
  });
  await act(async () => h.last().ready());
  const resend = h
    .last()
    .messages()
    .find((m) => m.kind === "turn.submit");
  await act(async () =>
    h.last().receive(server("ack", { turn: "turn-9" }, { re: resend?.id, conv: "conv-9" })),
  );
  expect(textarea().disabled).toBe(false);
  expect(root.querySelector(".composer .reason")).toBeNull();
  expect(
    h
      .last()
      .messages()
      .filter((m) => m.kind === "conv.open")
      .map((m) => m.conv),
  ).toEqual(["conv-9"]);
  unmount();
});

describe("an ack with the turn after a reconnect, in a conversation already open", () => {
  const convs = [
    { id: "conv-a", title: "對話甲", provider: "anthropic", model: "m", updatedAt: 1 },
    { id: "conv-b", title: "對話乙", provider: "anthropic", model: "m", updatedAt: 2 },
  ];

  const conv = (root: HTMLElement, title: string) =>
    buttons(root).find((b) => b.textContent?.includes(title) === true) as HTMLButtonElement;

  async function sentInA(h: ReturnType<typeof socketHarness>, root: HTMLElement) {
    await act(async () => h.last().ready());
    await act(async () => {
      h.last().receive(server("relay.status", { online: true, localSince: 1_800_000_000_000 }));
      h.last().receive(server("conv.list.result", { convs }));
    });
    await act(async () => conv(root, "對話甲").click());
    await act(async () => void h.socket.submit("你好", "conv-a"));
  }

  async function reconnectAndAck(h: ReturnType<typeof socketHarness>) {
    await act(async () => {
      h.last().end(4000);
      await h.advance(0);
    });
    await act(async () => h.last().ready());
    const before = h
      .last()
      .messages()
      .filter((m) => m.kind === "conv.open")
      .map((m) => m.conv);
    const resend = h
      .last()
      .messages()
      .find((m) => m.kind === "turn.submit");
    await act(async () =>
      h.last().receive(server("ack", { turn: "turn-a" }, { re: resend?.id, conv: "conv-a" })),
    );
    const after = h
      .last()
      .messages()
      .filter((m) => m.kind === "conv.open")
      .map((m) => m.conv);
    return { before, after };
  }

  test("still on it: its snapshot is asked for again, after the ack", async () => {
    const h = socketHarness();
    const { root, unmount } = await render(<App socket={h.socket} now={h.now} />);
    await sentInA(h, root);
    const { before, after } = await reconnectAndAck(h);
    expect(before).toEqual(["conv-a"]);
    expect(after).toEqual(["conv-a", "conv-a"]);
    unmount();
  });

  test("moved to another conversation: no jump and no load of the first", async () => {
    const h = socketHarness();
    const { root, unmount } = await render(<App socket={h.socket} now={h.now} />);
    await sentInA(h, root);
    await act(async () => conv(root, "對話乙").click());
    const { before, after } = await reconnectAndAck(h);
    expect(before).toEqual(["conv-b"]);
    expect(after).toEqual(["conv-b"]);
    expect(conv(root, "對話乙").getAttribute("aria-current")).toBe("true");
    unmount();
  });
});

describe("the sidebar and the open conversation", () => {
  const many = Array.from({ length: 40 }, (_, i) => ({
    id: `conv-${i}`,
    title: `對話 ${i}`,
    provider: "anthropic",
    model: "m",
    updatedAt: 1000 - i,
  }));

  async function listed() {
    const h = socketHarness();
    const r = await render(<App socket={h.socket} now={h.now} />);
    await act(async () => h.last().ready());
    await act(async () => {
      h.last().receive(server("relay.status", { online: true, localSince: 1_800_000_000_000 }));
      h.last().receive(server("conv.list.result", { convs: many }));
    });
    return { h, ...r };
  }
  const scroll = (root: HTMLElement) => root.querySelector(".thread-scroll") as HTMLElement;
  const entry = (_root: HTMLElement, title: string) => convRow(title);

  test("before the list arrives it is loading; then 新對話 comes before it", async () => {
    const h = socketHarness();
    const { root, unmount } = await render(<App socket={h.socket} now={h.now} />);
    await act(async () => h.last().ready());
    await act(async () => h.last().receive(server("relay.status", { online: true })));
    expect(root.querySelector(".side-bar .skeleton")).not.toBeNull();
    unmount();
    const l = await listed();
    expect(l.root.querySelector(".side-bar .skeleton")).toBeNull();
    const fresh = navItem("新對話");
    const first = entry(l.root, "對話 0");
    expect(fresh.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Nothing started yet: the page says it is connected (11-02).
    expect(l.root.querySelector(".empty-state h2")?.textContent).toBe("已連線至本機 TARS");
    l.unmount();
  });

  test("opening one moves the focus to the thread and marks it in words and shape", async () => {
    const { root, unmount } = await listed();
    await act(async () => entry(root, "對話 30").click());
    expect(document.activeElement).toBe(scroll(root));
    const current = entry(root, "對話 30");
    expect(current.getAttribute("aria-current")).toBe("true");
    expect(current.className).toBe("conv on");
    expect(entry(root, "對話 31").className).toBe("conv");
    expect(entry(root, "對話 31").hasAttribute("aria-current")).toBe(false);
    // 新對話 is no longer the screen shown.
    expect(navItem("新對話").hasAttribute("aria-current")).toBe(false);
    unmount();
  });

  test("新對話 clears the mark and shows the empty state", async () => {
    const { root, unmount } = await listed();
    await act(async () => entry(root, "對話 1").click());
    await act(async () => navItem("新對話").click());
    expect(root.querySelector(".side-bar .conv[aria-current]")).toBeNull();
    expect(navItem("新對話").getAttribute("aria-current")).toBe("page");
    expect(root.querySelector(".empty-state h2")?.textContent).toBe("新對話");
    // 7-19: typing can start at once.
    expect(document.activeElement).toBe(root.querySelector("textarea"));
    unmount();
  });

  test("the local end offline: the list says why instead of listing", async () => {
    const { h, root, unmount } = await listed();
    await act(async () =>
      h.last().receive(server("relay.status", { online: false, lastSeenAt: 1 })),
    );
    expect(root.querySelector(".side-bar .offline-box")?.textContent).toContain("本機端離線");
    expect(root.querySelector(".side-bar .conv")).toBeNull();
    expect(foot(root)?.textContent).toBe("本機離線");
    expect(root.querySelector(".offline-banner")).not.toBeNull();
    unmount();
  });

  const request = (conv: string) =>
    server("approval.request", {
      approval: {
        approvalId: "approval-00000001",
        conv,
        hash: "a".repeat(64),
        action: "run_script",
        script: "push",
        version: "v1",
        summary: "推播",
        effects: "external-write",
        domains: [],
        secret: null,
        argv: [],
        expiresAt: 600_000,
      },
    });

  const resolved = (state: string) =>
    server("approval.resolved", {
      approvalId: "approval-00000001",
      state,
      via: "remote",
    });
  /** The approval card the dock shows; the dock holds every waiting one (The Dock Rule). */
  const pinnedCard = (root: HTMLElement) =>
    root.querySelector(".composer-dock .dock .approval") as HTMLElement | null;
  const dockOf = (root: HTMLElement) => root.querySelector(".composer-dock .dock");

  test("a screen reader hears a card come to wait, once; and each reply that comes, not old ones", async () => {
    const { h, root, unmount } = await listed();
    const alert = () => root.querySelector(".sr-only[role=alert]") as HTMLElement;
    const polite = () =>
      root.querySelector(".app-viewport > .sr-only[aria-live=polite]") as HTMLElement;
    expect([alert().getAttribute("aria-live"), alert().textContent]).toEqual(["assertive", ""]);
    await act(async () => entry(root, "對話 1").click());
    await act(async () =>
      h.last().receive(
        server(
          "conv.snapshot",
          {
            epoch: "epoch-1",
            more: false,
            items: [
              { seq: 1, turn: "t1", kind: "user", text: "舊", truncated: false },
              {
                seq: 2,
                turn: "t1",
                kind: "assistant",
                text: "舊回覆",
                truncated: false,
                state: "complete",
              },
            ],
          },
          { conv: "conv-1" },
        ),
      ),
    );
    expect(polite().textContent).toBe("");
    await act(async () =>
      h.last().receive(
        server(
          "item",
          {
            item: {
              seq: 3,
              turn: "t2",
              kind: "assistant",
              text: "新回覆",
              truncated: false,
              state: "complete",
            },
          },
          { conv: "conv-1" },
        ),
      ),
    );
    expect(polite().textContent).toBe("新回覆");

    await act(async () => h.last().receive(request("conv-1")));
    await tick();
    expect(alert().textContent).toBe(
      "需要核准：執行腳本 push，影響寫外部，不連線。預設焦點在拒絕按鈕。",
    );
    await act(async () => h.last().receive(resolved("approved")));
    await tick();
    expect(alert().textContent).toBe("");
    // The local end's resend after a reconnect: not new, not said again.
    await act(async () => h.last().receive(request("conv-1")));
    await tick();
    expect(alert().textContent).toBe("");
    unmount();
  });

  // Owner, 2026-11-26: nothing waiting, no dock; before, the decided cards stayed until closed.
  test("decided in its own conversation, then a new one: no dock, nothing waits", async () => {
    const { h, root, unmount } = await listed();
    await act(async () => entry(root, "對話 1").click());
    await act(async () => h.last().receive(request("conv-1")));
    expect(dockOf(root)).not.toBeNull();
    await act(async () => h.last().receive(resolved("approved")));
    await act(async () => navItem("新對話").click());
    expect(dockOf(root)).toBeNull();
    await act(async () => entry(root, "對話 2").click());
    expect(dockOf(root)).toBeNull();
    unmount();
  });

  test("decided on another device, the only one from another conversation: the dock goes", async () => {
    const { h, root, unmount } = await listed();
    await act(async () => entry(root, "對話 1").click());
    await act(async () => h.last().receive(request("conv-2")));
    expect(pinnedCard(root)).not.toBeNull();
    await act(async () => h.last().receive(resolved("denied")));
    expect(dockOf(root)).toBeNull();
    unmount();
  });

  test("decided on another device while another waits: it leaves the dock, the other is shown alone", async () => {
    const { h, root, unmount } = await listed();
    await act(async () => entry(root, "對話 1").click());
    await act(async () => h.last().receive(request("conv-2")));
    await act(async () => h.last().receive(requestN(3, "conv-3")));
    expect(root.querySelector(".dock .pager .num")?.textContent).toBe("1／2");
    await act(async () => h.last().receive(resolved("denied")));
    const card = pinnedCard(root) as HTMLElement;
    expect(card.textContent).toContain("s3 @ v1");
    expect(card.textContent).not.toContain("push @ v1");
    // One left: no pager, its header names where it is from.
    expect(root.querySelector(".dock .pager .num")).toBeNull();
    expect(root.querySelector(".dock .from")?.textContent).toBe("待核准，來自「對話 3」");
    unmount();
  });

  test("decided here while another waits: it says it is being sent, then leaves for the other", async () => {
    const { h, root, unmount } = await listed();
    await act(async () => entry(root, "對話 1").click());
    await act(async () => h.last().receive(request("conv-2")));
    await act(async () => h.last().receive(requestN(3, "conv-3")));
    await act(async () =>
      buttons(pinnedCard(root) as HTMLElement)
        .find((b) => b.textContent === "允許一次")
        ?.click(),
    );
    const decide = h
      .last()
      .messages()
      .find((m) => m.kind === "approval.decide");
    expect(decide?.p).toMatchObject({ approvalId: "approval-00000001", decision: "approved" });
    expect(pinnedCard(root)?.textContent).toContain("送出決定中");
    await act(async () => h.last().receive(server("ack", {}, { re: decide?.id })));
    expect(pinnedCard(root)?.textContent).toContain("等待結果");
    await act(async () => h.last().receive(resolved("approved")));
    expect(pinnedCard(root)?.textContent).toContain("s3 @ v1");
    expect(root.querySelector(".dock .pager .num")).toBeNull();
    unmount();
  });

  test("P4: no single key on the page decides a waiting card (App, not only the card)", async () => {
    const { h, root, unmount } = await listed();
    await act(async () => entry(root, "對話 1").click());
    await act(async () => h.last().receive(request("conv-2")));
    const card = pinnedCard(root) as HTMLElement;
    expect(buttons(card).map((b) => [b.textContent, b.disabled])).toContainEqual([
      "允許一次",
      false,
    ]);
    const keys = ["y", "Y", "n", "N", "a", "A", "d", "D", "Enter", " "];
    await act(async () => {
      for (const at of [document, document.body, root, card])
        for (const key of keys)
          for (const type of ["keydown", "keypress", "keyup"])
            at.dispatchEvent(new KeyboardEvent(type, { key, bubbles: true, cancelable: true }));
      for (const key of keys) window.dispatchEvent(new KeyboardEvent("keydown", { key }));
    });
    expect(
      h
        .last()
        .messages()
        .filter((m) => m.kind === "approval.decide"),
    ).toEqual([]);
    unmount();
  });

  describe("approved, then the connection dropped before the ack", () => {
    const APPROVE = "允許一次";
    const pick = (root: HTMLElement, text: string) =>
      buttons(pinnedCard(root) as HTMLElement).find((b) => b.textContent?.startsWith(text));
    const sendApprove = async (h: ReturnType<typeof socketHarness>, root: HTMLElement) => {
      await act(async () => pick(root, APPROVE)?.click());
      return h
        .last()
        .messages()
        .filter((m) => m.kind === "approval.decide")
        .at(-1);
    };
    async function lostApprove() {
      const opened = await listed();
      const { h, root } = opened;
      await act(async () => entry(root, "對話 1").click());
      await act(async () => h.last().receive(request("conv-2")));
      await sendApprove(h, root);
      await act(async () => {
        h.last().end(4000);
        await h.advance(0);
      });
      await act(async () => h.last().ready());
      return opened;
    }

    test("resent, then already_decided: deny stays off, approve can go again", async () => {
      const { h, root, unmount } = await lostApprove();
      expect(pick(root, "拒絕")?.disabled).toBe(true);
      const again = await sendApprove(h, root);
      expect(again?.p).toMatchObject({ decision: "approved" });
      await act(async () =>
        h.last().receive(server("nack", { reason: "already_decided" }, { re: again?.id })),
      );
      expect(pick(root, "拒絕")?.disabled).toBe(true);
      expect(pick(root, APPROVE)?.disabled).toBe(false);
      expect(pinnedCard(root)?.textContent).toContain(
        "本機端已收到先前的決定，結果以本機為準；請重新整理確認",
      );
      unmount();
    });

    test("resent, then the same request again before the ack: deny stays off", async () => {
      const { h, root, unmount } = await lostApprove();
      await sendApprove(h, root);
      await act(async () => h.last().receive(request("conv-2")));
      expect(pick(root, "拒絕")?.disabled).toBe(true);
      expect(pick(root, APPROVE)?.disabled).toBe(false);
      expect(pinnedCard(root)?.textContent).toContain("你剛才選的是「允許」");
      unmount();
    });

    test("a nack saying it was not taken (hash_mismatch) frees both choices", async () => {
      const { h, root, unmount } = await lostApprove();
      const again = await sendApprove(h, root);
      await act(async () =>
        h.last().receive(server("nack", { reason: "hash_mismatch" }, { re: again?.id })),
      );
      expect(pick(root, "拒絕")?.disabled).toBe(false);
      expect(pick(root, APPROVE)?.disabled).toBe(false);
      expect(pinnedCard(root)?.textContent).not.toContain("你剛才選的是");
      unmount();
    });
  });

  describe("a decided card of this conversation leaves its record under its tool call", () => {
    const T = "turn-00000001";
    const user = { seq: 1, turn: T, kind: "user", text: "記帳", truncated: false };
    const call = {
      seq: 2,
      turn: T,
      kind: "tool_call",
      callId: "call-00000001",
      name: "run_script",
      input: "{}",
      truncated: false,
    };
    const result = {
      seq: 3,
      turn: T,
      kind: "tool_result",
      callId: "call-00000001",
      status: "done",
      text: "done",
      truncated: false,
    };
    const reply = {
      seq: 4,
      turn: T,
      kind: "assistant",
      text: "試跑成功",
      truncated: false,
      state: "complete",
    };
    const item = (i: object) => server("item", { item: i }, { conv: "conv-1" });
    /** The timeline's steps (opened), the record lines and the replies, in the page's order. */
    const order = (root: HTMLElement) =>
      [
        ...root.querySelectorAll(
          ".thread-scroll .tool-step, .thread-scroll .record, .thread-scroll .msg-assistant-text",
        ),
      ].map((e) =>
        e.classList.contains("tool-step")
          ? `tool:${e.querySelector(".tool-step-result")?.textContent}`
          : e.classList.contains("record")
            ? `record:${e.querySelector(".what")?.textContent}`
            : e.textContent,
      );
    async function decidedThenReply(callId: string | undefined) {
      const opened = await listed();
      const { h, root } = opened;
      await act(async () => entry(root, "對話 1").click());
      await act(async () =>
        h
          .last()
          .receive(
            server(
              "conv.snapshot",
              { epoch: "epoch-1", more: false, items: [user, call] },
              { conv: "conv-1" },
            ),
          ),
      );
      const req = request("conv-1") as { p: { approval: Record<string, unknown> } };
      await act(async () =>
        h.last().receive({
          ...req,
          p: { approval: { ...req.p.approval, ...(callId === undefined ? {} : { callId }) } },
        } as typeof req),
      );
      // Waiting, it is in the dock, not the thread.
      expect(root.querySelector(".thread-scroll .approval")).toBeNull();
      expect(pinnedCard(root)).not.toBeNull();
      await act(async () => h.last().receive(resolved("approved")));
      await act(async () => h.last().receive(item(result)));
      await act(async () => h.last().receive(item(reply)));
      // The timeline is closed until its line is pressed (M5-D7).
      await act(async () =>
        root.querySelector<HTMLButtonElement>(".thread-scroll button.proc.summary")?.click(),
      );
      return opened;
    }

    test("by callId: tool row (with its result), the record, then the reply", async () => {
      const { root, unmount } = await decidedThenReply("call-00000001");
      expect(order(root)).toEqual(["tool:完成", "record:已核准並放行執行 · push", "試跑成功"]);
      expect(pinnedCard(root)).toBeNull();
      unmount();
    });

    test("without callId (an older local end): after the item last when it came", async () => {
      const { root, unmount } = await decidedThenReply(undefined);
      expect(order(root)).toEqual(["tool:完成", "record:已核准並放行執行 · push", "試跑成功"]);
      unmount();
    });

    test("at the bottom, what comes is followed; scrolled up, it is left alone", async () => {
      // The scroller follows a row that grows by its ResizeObserver, and finds the end by its
      // rows' boxes: both are stood in for (testing.ts). A browser keeps scrollTop within
      // scrollHeight - clientHeight, so the end is 300 and 600 here, not 500 and 800.
      const o = observers();
      const { h, root, unmount } = await listed();
      await act(async () => entry(root, "對話 1").click());
      const el = scroll(root);
      let height = 500;
      const restore = layout(el, 200, (r) => (r.dataset.messageId === undefined ? 0 : height));
      await act(async () =>
        h
          .last()
          .receive(
            server(
              "conv.snapshot",
              { epoch: "epoch-1", more: false, items: [user, call] },
              { conv: "conv-1" },
            ),
          ),
      );
      expect(el.scrollTop).toBe(300);
      height = 800;
      await act(async () => h.last().receive(item(result)));
      await o.resize();
      expect(el.scrollTop).toBe(600);
      // Scrolled up to read: nothing pulls it down.
      await act(async () => {
        el.scrollTop = 100;
        el.dispatchEvent(new Event("scroll"));
      });
      height = 900;
      await act(async () => h.last().receive(item(reply)));
      await o.resize();
      expect(el.scrollTop).toBe(100);
      unmount();
      restore();
      o.restore();
    });
  });

  test("offline: the card's buttons are off and say why", async () => {
    const { h, root, unmount } = await listed();
    await act(async () => entry(root, "對話 1").click());
    await act(async () => h.last().receive(request("conv-1")));
    await act(async () => h.last().receive(server("relay.status", { online: false })));
    const card = pinnedCard(root) as HTMLElement;
    const decide = card.querySelector(".btns") as HTMLElement;
    expect(buttons(decide).map((b) => [b.textContent, b.disabled])).toEqual([
      ["拒絕（預設）", true],
      ["允許一次", true],
    ]);
    expect(card.textContent).toContain("離線，無法送出決定");
    unmount();
  });

  test("a decision the socket could not send: an error, not 送出中", async () => {
    const { h, root, unmount } = await listed();
    await act(async () => entry(root, "對話 1").click());
    await act(async () => h.last().receive(request("conv-1")));
    h.socket.send = () => undefined;
    const card = pinnedCard(root) as HTMLElement;
    await act(async () =>
      buttons(card)
        .find((b) => b.textContent === "拒絕（預設）")
        ?.click(),
    );
    expect(card.textContent).toContain("連線中斷，決定沒有送出");
    expect(card.textContent).not.toContain("送出決定中");
    expect(buttons(card).find((b) => b.textContent === "拒絕（預設）")?.disabled).toBe(false);
    unmount();
  });

  test("the reconnection warning sits outside the thread, closes, and a new one shows again", async () => {
    const { h, root, unmount } = await listed();
    await act(async () =>
      h.last().receive(server("relay.status", { online: true, localSince: 1_800_000_500_000 })),
    );
    const alert = () => root.querySelector(".reconnect-alert") as HTMLElement | null;
    expect(alert()?.getAttribute("role")).toBe("alert");
    expect(alert()?.closest(".thread-scroll")).toBeNull();
    await act(async () => buttons(alert() as HTMLElement)[0]?.click());
    expect(alert()).toBeNull();
    await act(async () =>
      h.last().receive(server("relay.status", { online: true, localSince: 1_800_000_500_000 })),
    );
    expect(alert()).toBeNull();
    await act(async () =>
      h.last().receive(server("relay.status", { online: true, localSince: 1_800_000_900_000 })),
    );
    expect(alert()).not.toBeNull();
    unmount();
  });

  const requestN = (n: number, conv: string) =>
    server("approval.request", {
      approval: {
        approvalId: `approval-0000000${n}`,
        conv,
        hash: "a".repeat(64),
        action: "run_script",
        script: `s${n}`,
        version: "v1",
        summary: "推播",
        effects: "external-write",
        domains: [],
        secret: null,
        argv: [],
        expiresAt: 600_000,
      },
    });
  const denyOf = (root: HTMLElement, script: string) =>
    [...root.querySelectorAll<HTMLElement>(".dock .approval")]
      .find((c) => c.textContent?.includes(`${script} @ `))
      ?.querySelector<HTMLButtonElement>(".deny");
  const shownScript = (root: HTMLElement) =>
    root.querySelector(".dock .approval .csub")?.textContent;

  /** Whether a screen reader can reach it: nothing above it is aria-hidden or inert. */
  const exposed = (el: Element | null) => {
    for (let e = el; e !== null; e = e.parentElement)
      if (e.getAttribute("aria-hidden") === "true" || e.hasAttribute("inert")) return false;
    return el !== null;
  };

  test.each([
    ["the desktop's status Dialog", false],
    ["a phone's status Drawer", true],
  ])(
    "a card that comes while %s is open is announced, and its deny is readable",
    async (_, phone) => {
      if (phone)
        vi.stubGlobal("matchMedia", () => ({
          matches: true,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        }));
      const { h, root, unmount } = await listed();
      if (!phone) await act(async () => entry(root, "對話 1").click());
      await act(async () => document.querySelector<HTMLButtonElement>(MORE)?.click());
      await frame();
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      await act(async () => h.last().receive(requestN(5, "conv-5")));
      await tick();
      const alert = document.querySelector('[role="alert"][aria-live="assertive"]');
      expect(alert?.textContent).toContain("需要核准：執行腳本 s5");
      expect(exposed(alert)).toBe(true);
      expect(document.activeElement).toBe(denyOf(root, "s5"));
      expect(exposed(document.activeElement)).toBe(true);
      unmount();
      vi.unstubAllGlobals();
    },
  );

  /** A full pull on the thread's top; whether it took the drag, and what the bar says. */
  const pullOn = (root: HTMLElement) => {
    const moves = drag(scroll(root), PULL_PX + 20, true);
    const pull = root.querySelector(".pull-indicator")?.getAttribute("data-pull");
    touch(scroll(root), "touchcancel", [], [{ y: 190 }]);
    return [moves.some((e) => e.defaultPrevented), pull];
  };
  /** The same pull from the top edge: the top bar's title, no control. */
  const pullOnEdge = (root: HTMLElement) => {
    const title = root.querySelector(".top-bar .title") as HTMLElement;
    const moves = drag(title, PULL_PX + 20, true);
    const pull = root.querySelector(".pull-indicator")?.getAttribute("data-pull");
    touch(title, "touchcancel", [], [{ y: 190 }]);
    return [moves.some((e) => e.defaultPrevented), pull];
  };
  const phoneMedia = () =>
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));

  test.each([
    ["the desktop's status Dialog", false, MORE],
    ["a phone's status Drawer", true, MORE],
    ["a phone's conversation Sheet", true, '[aria-label="展開對話列表"]'],
  ])("no pull behind %s; closed, the pull is back", async (_, phone, opener) => {
    if (phone) phoneMedia();
    const { root, unmount } = await listed();
    // A failed check must not leave an overlay or a phone's width to the tests after it, and the
    // tree goes before afterEach empties the body, or React loses the portal.
    try {
      if (!phone) await act(async () => entry(root, "對話 1").click());
      expect(pullOn(root)).toEqual([true, "ready"]);
      await act(async () => document.querySelector<HTMLButtonElement>(opener)?.click());
      await frame();
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      expect(pullOn(root)).toEqual([false, "idle"]);
      expect(pullOnEdge(root)).toEqual([false, "idle"]);
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      await frame();
      expect(document.querySelector("[data-base-ui-inert]")).toBeNull();
      expect(pullOn(root)).toEqual([true, "ready"]);
    } finally {
      unmount();
      vi.unstubAllGlobals();
    }
  });

  test("scrolled down, a pull from the top bar is taken; from the thread or a button it does not", async () => {
    const { root, unmount } = await listed();
    try {
      await act(async () => entry(root, "對話 1").click());
      Object.defineProperty(scroll(root), "scrollTop", { value: 900, configurable: true });
      expect(pullOnEdge(root)).toEqual([true, "ready"]);
      expect(root.querySelector(".top-bar")?.hasAttribute("data-pull-edge")).toBe(true);
      expect(pullOn(root)).toEqual([false, "idle"]);
      expect(drag(more(root), PULL_PX + 20).some((e) => e.defaultPrevented)).toBe(false);
      expect(root.querySelector(".pull-indicator")?.getAttribute("data-pull")).toBe("idle");
    } finally {
      unmount();
    }
  });

  test("a card announced in the middle of a pull: the alert still says it, apart from the bar", async () => {
    const { h, root, unmount } = await listed();
    try {
      await act(async () => entry(root, "對話 1").click());
      drag(scroll(root), 40, true);
      await act(async () => h.last().receive(requestN(5, "conv-5")));
      await tick();
      const alert = document.querySelector('[role="alert"][aria-live="assertive"]');
      const bar = root.querySelector('.pull-indicator[role="status"]');
      expect(alert?.textContent).toContain("需要核准：執行腳本 s5");
      expect(exposed(alert)).toBe(true);
      expect(bar?.textContent).toBe("下拉重新整理");
      // Two regions, neither inside the other: the bar's polite text does not replace the alert's.
      expect(alert?.contains(bar ?? null) || bar?.contains(alert)).toBe(false);
      expect(exposed(bar)).toBe(true);
      touch(scroll(root), "touchend", [], [{ y: 140 }]);
    } finally {
      unmount();
    }
  });

  test("three waiting cards: only the oldest one's deny has the focus", async () => {
    const { h, root, unmount } = await listed();
    await act(async () => entry(root, "對話 1").click());
    for (const n of [2, 3, 4]) await act(async () => h.last().receive(requestN(n, `conv-${n}`)));
    expect(document.activeElement).toBe(denyOf(root, "s2"));
    unmount();
  });

  test("decided elsewhere behind the pager: the next one shows at once, and a press on it is held at first", async () => {
    const { h, root, unmount } = await listed();
    await act(async () => entry(root, "對話 1").click());
    for (const n of [2, 3]) await act(async () => h.last().receive(requestN(n, `conv-${n}`)));
    expect(document.activeElement).toBe(denyOf(root, "s2"));
    await act(async () =>
      h.last().receive(
        server("approval.resolved", {
          approvalId: "approval-00000002",
          state: "denied",
          via: "remote",
        }),
      ),
    );
    expect(shownScript(root)).toBe("s3 @ v1");
    expect(root.querySelector(".dock .pager .num")).toBeNull();
    // The focus stays in the dock, not dropped on the page.
    expect(document.activeElement?.closest(".dock")).not.toBeNull();
    // A card put in the place of one that went was not read: a press on it is held for
    // OTHER_CARD_MS, the wait starting again on each press; once they stop, it goes.
    const decided = () =>
      h
        .last()
        .messages()
        .filter((m) => m.kind === "approval.decide");
    await act(async () => denyOf(root, "s3")?.click());
    await act(async () => h.advance(999));
    await act(async () => denyOf(root, "s3")?.click());
    expect(decided()).toEqual([]);
    await act(async () => h.advance(1000));
    await act(async () => denyOf(root, "s3")?.click());
    expect(decided().map((m) => m.p)).toMatchObject([
      { approvalId: "approval-00000003", decision: "denied" },
    ]);
    unmount();
  });

  test("typing in the composer: a new card does not take the focus", async () => {
    const { h, root, unmount } = await listed();
    await act(async () => entry(root, "對話 1").click());
    const area = root.querySelector("textarea") as HTMLTextAreaElement;
    area.focus();
    await act(async () => h.last().receive(requestN(2, `conv-2`)));
    expect(document.activeElement).toBe(area);
    unmount();
  });

  test("decided elsewhere: those still waiting stay behind the pager in the order they came", async () => {
    const { h, root, unmount } = await listed();
    await act(async () => entry(root, "對話 1").click());
    for (const n of [2, 3, 4, 5, 6])
      await act(async () => h.last().receive(requestN(n, `conv-${n}`)));
    for (const n of [3, 4])
      await act(async () =>
        h.last().receive(
          server("approval.resolved", {
            approvalId: `approval-0000000${n}`,
            state: "approved",
            via: "remote",
          }),
        ),
      );
    // The first, then each with the next arrow.
    const arrow = (name: string) =>
      root.querySelector<HTMLButtonElement>(`.dock .pager [aria-label="${name}"]`);
    for (;;) {
      const prev = arrow("上一張");
      if (prev === null || prev.getAttribute("aria-disabled") === "true") break;
      await act(async () => prev.click());
    }
    const shown = [];
    for (;;) {
      expect(root.querySelectorAll(".composer-dock .approval")).toHaveLength(1);
      shown.push([shownScript(root), root.querySelector(".dock .pager .num")?.textContent]);
      const next = arrow("下一張");
      if (next === null || next.getAttribute("aria-disabled") === "true") break;
      await act(async () => next.click());
    }
    expect(shown).toEqual([
      ["s2 @ v1", "1／3"],
      ["s5 @ v1", "2／3"],
      ["s6 @ v1", "3／3"],
    ]);
    unmount();
  });

  test("a waiting card of this conversation is in the dock, not the thread, and says no origin", async () => {
    const { h, root, unmount } = await listed();
    await act(async () => entry(root, "對話 1").click());
    await act(async () => h.last().receive(request("conv-1")));
    expect(pinnedCard(root)).not.toBeNull();
    expect(root.querySelector(".thread-scroll .approval")).toBeNull();
    expect(root.querySelector(".dock .from")).toBeNull();
    unmount();
  });

  test("one from another conversation is in the dock, says where, and jumps there", async () => {
    const { h, root, unmount } = await listed();
    await act(async () => entry(root, "對話 1").click());
    await act(async () => h.last().receive(request("conv-2")));
    expect(root.querySelector(".dock .from")?.textContent).toBe("待核准，來自「對話 2」");
    expect(entry(root, "對話 2").querySelector(".pend")?.textContent).toBe("待核准");
    await act(async () =>
      buttons(dockOf(root) as HTMLElement)
        .find((b) => b.textContent === "跳至該對話")
        ?.click(),
    );
    expect(entry(root, "對話 2").getAttribute("aria-current")).toBe("true");
    // Now this conversation's: still in the dock, without the origin.
    expect(pinnedCard(root)).not.toBeNull();
    expect(root.querySelector(".dock .from")).toBeNull();
    unmount();
  });
});

test("spend says 本期 and 估 until status says the period and source; a table-priced turn is 估", async () => {
  const h = socketHarness();
  const { root, unmount } = await render(<App socket={h.socket} now={h.now} />);
  await act(async () => h.last().ready());
  await act(async () => {
    h.last().receive(server("relay.status", { online: true }));
    h.last().receive(
      server("status", {
        now: 1,
        providers: [
          {
            name: "anthropic",
            spentUsd: 1,
            quotaUsd: 100,
            warnUsd: 80,
            stopUsd: 95,
            stopped: false,
          },
          {
            name: "openrouter",
            spentUsd: 1,
            quotaUsd: 10,
            warnUsd: 8,
            stopUsd: 9.5,
            stopped: false,
          },
        ],
        pricesWarn: false,
        pendingApprovals: 0,
        turnRunning: false,
        notify: "ok",
      }),
    );
    h.last().receive(
      server("conv.list.result", {
        convs: [{ id: "conv-1", title: "甲", provider: "anthropic", model: "m", updatedAt: 1 }],
      }),
    );
  });
  await act(async () => more(root).click());
  const sheet = document.querySelector(".sheet-panel") as HTMLElement;
  expect(sheet.textContent).not.toMatch(/本月|累計/);
  expect(sheet.textContent?.match(/本期 1\.00 \/ [0-9,]+ USD 估/g)).toHaveLength(2);
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="關閉"]')?.click());
  await frame();
  await act(async () => convRow("甲").click());
  const usage = (costSource: string) => ({
    seq: 2,
    turn: "t",
    kind: "usage",
    inputTokens: 1,
    outputTokens: 1,
    costUsd: 0.01,
    costSource,
  });
  await act(async () =>
    h
      .last()
      .receive(
        server(
          "conv.snapshot",
          { epoch: "epoch-1", more: false, items: [usage("table")] },
          { conv: "conv-1" },
        ),
      ),
  );
  const line = () => root.querySelector<HTMLButtonElement>(".thread-scroll button.usage");
  expect(line()?.textContent).toContain("估");
  // Its figures open from the line.
  await act(async () => line()?.click());
  expect(root.querySelector(".msg-usage-line")?.textContent).toContain("USD 估");
  await act(async () =>
    h
      .last()
      .receive(
        server(
          "conv.snapshot",
          { epoch: "epoch-1", more: false, items: [usage("provider")] },
          { conv: "conv-1" },
        ),
      ),
  );
  expect(line()?.textContent).not.toContain("估");
  unmount();
});

describe("the / menu and the certificate, from status", () => {
  const DAY = 86_400_000;
  const status = (extra: object) =>
    server("status", {
      now: 1_800_000_000_000,
      providers: [],
      pricesWarn: false,
      pendingApprovals: 0,
      turnRunning: false,
      notify: "ok",
      ...extra,
    });
  async function ready(extra: object) {
    const h = socketHarness();
    const r = await render(<App socket={h.socket} now={h.now} />);
    await act(async () => h.last().ready());
    await act(async () => {
      h.last().receive(server("relay.status", { online: true }));
      h.last().receive(status(extra));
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
        async () =>
          void area.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })),
      );
    return { h, ...r, type, key };
  }

  test("the local end's skills are in the menu; a skill goes as the terminal's wording", async () => {
    const { h, root, type, key, unmount } = await ready({
      skills: [
        { name: "tars-mode", description: "路由表", localOnly: false },
        { name: "memory", description: "記憶", localOnly: true },
      ],
    });
    await type("/");
    const names = [...root.querySelectorAll(".composer .slash .cmd")].map((e) => e.textContent);
    expect(names).toEqual(["/new", "/cost", "/help", "/tars-mode", "/memory"]);
    await type("/tars-mode 記一筆");
    await key("Enter");
    const sent = h
      .last()
      .messages()
      .filter((m) => m.kind === "turn.submit");
    expect((sent.at(-1)?.p as { text?: string } | undefined)?.text).toBe(
      skillInvocationText("tars-mode", "記一筆"),
    );
    unmount();
  });

  test("/cost opens the status sheet", async () => {
    const { type, key, unmount } = await ready({});
    await type("/cost");
    await key("Enter");
    expect(document.querySelector(".sheet-panel")).not.toBeNull();
    unmount();
  });

  test("a certificate within 30 days is warned on ⋯ and dated in the sheet", async () => {
    /** The warn dot on ⋯ and what it says to a screen reader. */
    const warned = (root: HTMLElement) => {
      const id = more(root).getAttribute("aria-describedby");
      return [
        more(root).querySelector(".dot.off") !== null,
        id === null ? undefined : document.getElementById(id)?.textContent,
      ];
    };
    const { root, unmount } = await ready({ certExpiresAt: 1_800_000_000_000 + 10 * DAY });
    expect(warned(root)).toEqual([true, "憑證剩 10 天"]);
    await act(async () => more(root).click());
    const sheet = document.querySelector(".sheet-panel") as HTMLElement;
    expect(sheet.textContent).toContain("本機端憑證30 天內到期");
    expect(sheet.textContent).toContain("（剩 10 天）");
    unmount();
    const far = await ready({ certExpiresAt: 1_800_000_000_000 + 90 * DAY });
    expect(warned(far.root)).toEqual([false, undefined]);
    far.unmount();
    const gone = await ready({ certExpiresAt: 1_800_000_000_000 - DAY });
    expect(warned(gone.root)).toEqual([true, "憑證已過期"]);
    gone.unmount();
    // Not said yet: nothing to warn of.
    const unknown = await ready({});
    expect(warned(unknown.root)).toEqual([false, undefined]);
    unknown.unmount();
  });
});

describe("the drawer and the status sheet hold the focus; Esc closes them", () => {
  const press = (key: string, shiftKey = false) =>
    act(
      async () =>
        void document.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true })),
    );

  // Tab staying inside is Base UI's focus trap, which moves the focus by real Tab presses onto
  // its guard elements; jsdom moves no focus on a dispatched Tab, so tools/visual/csp.ts checks
  // it in Chromium.
  test("the drawer below 1024px: focus goes in, Esc closes and the menu button has it back", async () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    const h = socketHarness();
    const { root, unmount } = await render(<App socket={h.socket} now={h.now} />);
    await act(async () => h.last().ready());
    const menu = root.querySelector('[aria-label="展開對話列表"]') as HTMLButtonElement;
    // Closed, the drawer is not in the page: Tab and a screen reader cannot reach it.
    expect(document.querySelector(".side-bar")).toBeNull();
    menu.focus();
    await act(async () => menu.click());
    await frame();
    const drawer = document.querySelector(".side-bar") as HTMLElement;
    expect(drawer.getAttribute("role")).toBe("dialog");
    expect(drawer.getAttribute("aria-label")).toBe("對話列表");
    expect(drawer.contains(document.activeElement)).toBe(true);
    await press("Escape");
    await frame();
    expect(document.querySelector(".side-bar")).toBeNull();
    expect(document.activeElement).toBe(menu);
    unmount();
    vi.unstubAllGlobals();
  });

  test("on desktop the column is not a dialog and Esc leaves it alone", async () => {
    const h = socketHarness();
    const { root, unmount } = await render(<App socket={h.socket} now={h.now} />);
    await act(async () => h.last().ready());
    const side = root.querySelector(".side-bar") as HTMLElement;
    expect(side.getAttribute("role")).toBeNull();
    expect(side.getAttribute("aria-label")).toBe("對話列表");
    await press("Escape");
    expect(root.querySelector(".side-bar")).toBe(side);
    unmount();
  });

  test("the status sheet: the close button has the focus, Esc closes it and the opener has it back", async () => {
    const h = socketHarness();
    const { root, unmount } = await render(<App socket={h.socket} now={h.now} />);
    await act(async () => h.last().ready());
    const opener = more(root);
    opener.focus();
    await act(async () => opener.click());
    await frame();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("關閉");
    await press("Tab");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("關閉");
    await press("Escape");
    expect(document.querySelector(".sheet-panel")).toBeNull();
    expect(document.activeElement).toBe(opener);
    unmount();
  });
});

test("往返延遲: measured from connecting, every half minute, and when the sheet opens; shown on the sidebar's foot", async () => {
  // The frames too: Base UI asks for one when the sheet opens, and jsdom would build its frame
  // loop on the faked setInterval, which stops every later frame in this file. Nothing focused
  // leaves the page while they are faked, so jsdom's focus fixup does not start that loop here.
  vi.useFakeTimers({
    toFake: ["setInterval", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame"],
  });
  try {
    const h = socketHarness();
    const { root, unmount } = await render(<App socket={h.socket} now={h.now} />);
    await act(async () => h.last().ready());
    await act(async () => h.last().receive(server("relay.status", { online: true })));
    const asked = () =>
      h
        .last()
        .messages()
        .filter((m) => m.kind === "status.get");
    expect(asked()).toHaveLength(1);
    expect(foot(root)?.textContent).toBe("本機在線");
    const status = {
      now: 1,
      providers: [],
      pricesWarn: false,
      pendingApprovals: 0,
      turnRunning: false,
      notify: "ok",
    };
    // A status nobody asked for (a broadcast) does not count.
    await act(async () => h.advance(100));
    await act(async () => h.last().receive(server("status", status)));
    expect(foot(root)?.textContent).toBe("本機在線");
    await act(async () => h.advance(80));
    await act(async () => h.last().receive(server("status", status, { re: asked()[0]?.id ?? "" })));
    expect(foot(root)?.textContent).toBe("本機在線 · 延遲 180 ms");

    await act(async () => void vi.advanceTimersByTime(29_999));
    expect(asked()).toHaveLength(1);
    await act(async () => void vi.advanceTimersByTime(1));
    expect(asked()).toHaveLength(2);

    await act(async () => more(root).click());
    expect(asked()).toHaveLength(3);
    const sheet = document.querySelector(".sheet-panel") as HTMLElement;
    expect(sheet.textContent).toContain("往返延遲180 ms");
    unmount();
  } finally {
    vi.useRealTimers();
  }
});

/** The composer's model button (RunSetup), with its effort when the model takes one. */
const modelPill = (root: HTMLElement) =>
  root.querySelector<HTMLButtonElement>(".composer .pill.model") as HTMLButtonElement | null;
/** The model menu (RunSetupMenus' ModelMenu): a popover on a desktop, a drawer on a phone. */
const modelMenu = () => document.querySelector<HTMLElement>(".run-menu.model-menu");
/** A model in the open menu, by its label. */
const modelItem = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(".model-menu .item")].find(
    (b) => b.querySelector("b")?.textContent === label,
  ) as HTMLButtonElement;
const topTitle = (root: HTMLElement) => root.querySelector(".top-bar .title b")?.textContent;
const topSub = (root: HTMLElement) => root.querySelector(".top-bar .title .sub")?.textContent;

describe("another model: chosen for a new conversation, or forked from a reply", () => {
  const MODELS = [
    { provider: "anthropic", id: "model-a", label: "Model A", window: 200_000, isDefault: true },
    { provider: "anthropic", id: "model-b", label: "Model B", window: 100_000, isDefault: false },
    { provider: "gemini", id: "g", label: "G", isDefault: false, unusable: "no_key" },
  ];
  const CONVS = [
    { id: "conv-1", title: "甲", provider: "anthropic", model: "model-a", updatedAt: 2 },
    {
      id: "conv-2",
      title: "乙",
      provider: "anthropic",
      model: "model-b",
      updatedAt: 1,
      forkOf: "conv-1",
    },
  ];
  /** 甲's content: a message and a complete reply at Pi entry 7, written at `at`. */
  const snapshot = (at?: number) =>
    server(
      "conv.snapshot",
      {
        epoch: "epoch-1",
        more: false,
        items: [
          { seq: 1, turn: "t1", kind: "user", text: "問", truncated: false },
          {
            seq: 2,
            turn: "t1",
            kind: "assistant",
            text: "答",
            truncated: false,
            state: "complete",
            entry: 7,
            ...(at === undefined ? {} : { at }),
          },
        ],
      },
      { conv: "conv-1" },
    );
  async function ready(models: boolean) {
    const h = socketHarness();
    const r = await render(<App socket={h.socket} now={h.now} />);
    await act(async () => h.last().ready());
    const asked = h
      .last()
      .messages()
      .find((m) => m.kind === "models.get");
    await act(async () => {
      h.last().receive(server("relay.status", { online: true }));
      h.last().receive(server("conv.list.result", { convs: CONVS }));
      h.last().receive(
        models
          ? server("models.result", { models: MODELS }, { re: asked?.id ?? "" })
          : server("nack", { reason: "bad_message" }, { re: asked?.id ?? "" }),
      );
    });
    const area = r.root.querySelector("textarea") as HTMLTextAreaElement;
    const send = async (value: string) => {
      await act(async () => {
        // oxlint-disable-next-line typescript/unbound-method
        const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
        set?.call(area, value);
        area.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => button(r.root, "送出").click());
    };
    const submitted = () =>
      h
        .last()
        .messages()
        .filter((m) => m.kind === "turn.submit")
        .at(-1);
    /** 甲, opened with its content. */
    const openFirst = async () => {
      await act(async () => convRow("甲").click());
      await act(async () => h.last().receive(snapshot()));
    };
    const forkButton = () =>
      r.root.querySelector<HTMLButtonElement>('[aria-label="從此處分叉"]') as HTMLButtonElement;
    return { h, ...r, send, submitted, openFirst, forkButton };
  }

  test("a local end that does not list models: no model control, no error", async () => {
    const { root, unmount } = await ready(false);
    expect(modelPill(root)).toBeNull();
    expect(root.querySelector("[role=alert]:not(.sr-only)")).toBeNull();
    unmount();
  });

  test("a new conversation: the default shown, another picked, and the message names it", async () => {
    const { root, send, submitted, unmount } = await ready(true);
    const pill = modelPill(root) as HTMLButtonElement;
    expect(pill.textContent).toBe("Model A");
    await act(async () => pill.click());
    expect(modelMenu()).not.toBeNull();
    const g = modelItem("G");
    expect(g.disabled).toBe(true);
    expect(g.textContent).toContain("這家 provider 沒有 API 金鑰");
    // A new conversation switches in place.
    await act(async () => modelItem("Model B").click());
    expect(modelMenu()).toBeNull();
    expect(modelPill(root)?.textContent).toBe("Model B");
    expect(root.querySelector(".empty-state p")?.textContent).toBe(
      "目前用 Model B。要換模型或推理強度，在輸入框左下角選。送出第一則訊息後，模型就綁在這個對話上。",
    );
    await send("嗨");
    expect(submitted()?.p).toMatchObject({
      text: "嗨",
      model: { provider: "anthropic", id: "model-b" },
    });
    expect(submitted()?.conv).toBeUndefined();
    unmount();
  });

  test("a new conversation starts on the model of the one updated last, while it is usable", async () => {
    const start = async (models: readonly object[]) => {
      const h = socketHarness();
      const r = await render(<App socket={h.socket} now={h.now} />);
      await act(async () => h.last().ready());
      const asked = h
        .last()
        .messages()
        .find((m) => m.kind === "models.get");
      await act(async () => {
        h.last().receive(server("relay.status", { online: true }));
        // conv-2 is listed second but updated last.
        h.last().receive(
          server("conv.list.result", {
            convs: [CONVS[0], { ...CONVS[1], updatedAt: 3 }],
          }),
        );
        h.last().receive(server("models.result", { models }, { re: asked?.id ?? "" }));
      });
      return { h, ...r };
    };
    const used = await start(MODELS);
    expect(modelPill(used.root)?.textContent).toBe("Model B");
    await act(async () => navItem("新對話").click());
    expect(used.root.querySelector(".empty-state p")?.textContent).toContain("目前用 Model B。");
    used.unmount();
    // Model B can no longer be used: the local end's default.
    const gone = await start(
      MODELS.map((m) => (m.id === "model-b" ? { ...m, unusable: "no_key" } : m)),
    );
    expect(modelPill(gone.root)?.textContent).toBe("Model A");
    gone.unmount();
    // The maker's word goes on the button and under the top bar's name alike (desktop-01).
    const named = await start(
      MODELS.map((m) => (m.id === "model-b" ? { ...m, label: "Claude Model B" } : m)),
    );
    expect(modelPill(named.root)?.textContent).toBe("Model B");
    expect(topSub(named.root)).toBe("Model B");
    named.unmount();
    // No models listed: the page says so instead of naming one.
    const none = await start([]);
    await act(async () => navItem("新對話").click());
    expect(none.root.querySelector(".empty-state p")?.textContent).toBe(
      "還沒有可用的模型。請先在本機終端更新模型清單。",
    );
    none.unmount();
  });

  test("T116 (d): /model opens the model menu; in a conversation with content the models are listed but off", async () => {
    const { root, send, submitted, openFirst, unmount } = await ready(true);
    await send("/model");
    expect(modelMenu()).not.toBeNull();
    expect(modelItem("Model B").disabled).toBe(false);
    expect(document.querySelector(".switch-banner")).toBeNull();
    expect(submitted()).toBeUndefined();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await frame();
    await openFirst();
    await send("/model");
    expect(modelMenu()).not.toBeNull();
    expect([modelItem("Model A").disabled, modelItem("Model B").disabled]).toEqual([true, true]);
    expect(document.querySelector(".switch-banner")?.textContent).toBe(
      "推理強度可隨時調整；已有內容的對話若要換模型，請點回覆下方的分叉鈕。",
    );
    expect(submitted()).toBeUndefined();
    expect(modelPill(root)?.textContent).toBe("Model A");
    unmount();
  });

  test("the top bar names the conversation and, under it, its model", async () => {
    const { root, openFirst, unmount } = await ready(true);
    // A new conversation: its model, the one the next message goes to.
    expect([topTitle(root), topSub(root)]).toEqual(["新對話", "Model A"]);
    await openFirst();
    expect([topTitle(root), topSub(root)]).toEqual(["甲", "Model A"]);
    await act(async () => convRow("乙").click());
    expect([topTitle(root), topSub(root)]).toEqual(["乙", "Model B"]);
    unmount();
  });

  test("T116 (b) after a model is picked from 從此處分叉, the next turn.submit carries fork {conv, entry} and model", async () => {
    const { root, send, submitted, openFirst, forkButton, unmount } = await ready(true);
    await openFirst();
    expect(forkButton().getAttribute("data-fork-entry")).toBe("7");
    await act(async () => forkButton().click());
    // The menu is fetched once the page is up (useMenus): it may come a moment after the press.
    await frame();
    expect(document.querySelector("#model-menu-title")?.textContent).toBe("從此處分叉");
    await act(async () => modelItem("Model B").click());
    expect(modelMenu()).toBeNull();
    // The page is on the new conversation the first message makes.
    expect(root.querySelector(".empty-state")).not.toBeNull();
    const banner = root.querySelector(".composer-wrap .fork-bar") as HTMLElement;
    expect(banner.querySelector(".what")?.textContent).toBe("從「甲」的這則回覆分叉");
    expect(modelPill(root)?.textContent).toBe("Model B");
    await send("繼續");
    expect(submitted()?.p.fork).toStrictEqual({ conv: "conv-1", entry: 7 });
    // Exactly the ref, not the menu's whole model: a label or a window, and the local end
    // refuses the message as bad_message.
    expect(submitted()?.p.model).toStrictEqual({ provider: "anthropic", id: "model-b" });
    expect(submitted()?.conv).toBeUndefined();
    expect(parseClient(JSON.stringify(submitted())).ok).toBe(true);
    unmount();
  });

  test("a fork refused: still here, with its banner and what to do; 取消 goes back to the conversation", async () => {
    const { h, root, send, submitted, openFirst, forkButton, unmount } = await ready(true);
    await openFirst();
    await act(async () => forkButton().click());
    await frame();
    await act(async () => modelItem("Model B").click());
    await send("繼續");
    const requestId = String(submitted()?.p.requestId);
    await act(async () =>
      h
        .last()
        .receive(server("turn", { requestId, state: "rejected", reason: "fork_point_invalid" })),
    );
    expect(root.querySelector("[role=alert]:not(.sr-only)")?.textContent).toContain(
      "這個對話還沒有可以分叉的完整回覆",
    );
    expect(root.querySelector(".composer-wrap .fork-bar")).not.toBeNull();
    await act(async () =>
      button(root.querySelector(".composer-wrap .fork-bar") as HTMLElement, "取消").click(),
    );
    expect(h.last().messages().at(-1)).toMatchObject({ kind: "conv.open", conv: "conv-1" });
    expect(root.querySelector(".composer-wrap .fork-bar")).toBeNull();
    unmount();
  });

  test("T116 (c) no 以另一個模型接續 in the top bar or anywhere on the page", async () => {
    const { root, openFirst, forkButton, unmount } = await ready(true);
    /** The page's words: its text and what its controls say to a screen reader or on hover. */
    const words = (el: Element) =>
      [
        el.textContent ?? "",
        ...[...el.querySelectorAll("[aria-label], [title]")].flatMap((e) => [
          e.getAttribute("aria-label") ?? "",
          e.getAttribute("title") ?? "",
        ]),
      ].join("\n");
    const none = () => {
      expect(words(root.querySelector(".top-bar") as HTMLElement)).not.toContain(
        "以另一個模型接續",
      );
      expect(words(document.body)).not.toContain("以另一個模型接續對話");
    };
    none();
    await openFirst();
    none();
    // Nor in the menus a conversation with content opens.
    await act(async () => modelPill(root)?.click());
    expect(modelMenu()).not.toBeNull();
    none();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await frame();
    await act(async () => forkButton().click());
    await frame();
    expect(modelMenu()).not.toBeNull();
    none();
    unmount();
  });

  test("no pull behind the model menu or the fork menu", async () => {
    const { root, openFirst, forkButton, unmount } = await ready(true);
    try {
      await openFirst();
      const main = root.querySelector(".thread-scroll") as HTMLElement;
      const pulled = () => {
        const moves = drag(main, PULL_PX + 20, true);
        touch(main, "touchcancel", [], [{ y: 190 }]);
        return moves.some((e) => e.defaultPrevented);
      };
      expect(pulled()).toBe(true);
      await act(async () => modelPill(root)?.click());
      expect(modelMenu()).not.toBeNull();
      expect(pulled()).toBe(false);
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      await frame();
      expect(modelMenu()).toBeNull();
      expect(pulled()).toBe(true);
      await act(async () => forkButton().click());
      await frame();
      expect(document.querySelector("#model-menu-title")?.textContent).toBe("從此處分叉");
      expect(pulled()).toBe(false);
    } finally {
      unmount();
    }
  });

  test("T115 the reply's time under it is HH:MM in the local end's time zone", async () => {
    const at = Date.UTC(2026, 10, 22, 5, 7);
    const shown = async (timeZone: string) => {
      const { h, root, unmount } = await ready(true);
      await act(async () =>
        h.last().receive(
          server("status", {
            now: at,
            providers: [],
            pricesWarn: false,
            pendingApprovals: 0,
            turnRunning: false,
            notify: "ok",
            timeZone,
          }),
        ),
      );
      await act(async () => convRow("甲").click());
      await act(async () => h.last().receive(snapshot(at)));
      const time = root.querySelector(".thread-scroll .acts .t")?.textContent;
      const page = root.textContent ?? "";
      unmount();
      return [time, page.includes("※")];
    };
    expect(await shown("Asia/Taipei")).toEqual(["13:07", false]);
    expect(await shown("UTC")).toEqual(["05:07", false]);
  });
});

describe("cards from other conversations: set off, and told apart", () => {
  // Titles come from the first message: two conversations can have the same one.
  const SAME = "11/20 19:45 晚餐 錢包";
  const CONVS = [
    {
      id: "conv-1",
      title: SAME,
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      updatedAt: Date.UTC(2026, 10, 20, 7, 11),
    },
    {
      id: "conv-2",
      title: SAME,
      provider: "gemini",
      model: "gemini-2.5-pro",
      updatedAt: Date.UTC(2026, 10, 21, 2, 30),
    },
    {
      id: "conv-3",
      title: "其他",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      updatedAt: 1,
    },
  ];
  const request = (id: string, conv: string, hash: string) =>
    server("approval.request", {
      approval: {
        approvalId: id,
        conv,
        hash,
        action: "run_script",
        script: "fava-ledger",
        version: "v1",
        summary: "記一筆",
        effects: "external-write",
        domains: [],
        secret: null,
        argv: [],
        expiresAt: 600_000,
      },
    });
  async function onConv3() {
    const h = socketHarness();
    const r = await render(<App socket={h.socket} now={h.now} />);
    await act(async () => h.last().ready());
    await act(async () => {
      h.last().receive(server("relay.status", { online: true }));
      h.last().receive(server("conv.list.result", { convs: CONVS }));
    });
    await act(async () => convRow("其他").click());
    /** The card shown: where it is from and the ids its foot carries. */
    const head = () => ({
      from: r.root.querySelector(".dock .from")?.textContent,
      ids: r.root.querySelector(".dock .approval .ids")?.textContent,
      at: r.root.querySelector(".dock .pager .num")?.textContent,
    });
    return { h, ...r, head };
  }

  test("two of the same title: the pager tells them apart by their ids; a decided one leaves", async () => {
    const { h, root, head, unmount } = await onConv3();
    expect(root.querySelector(".dock")).toBeNull();
    await act(async () => {
      h.last().receive(request("approval-00000001", "conv-1", "a".repeat(64)));
      h.last().receive(request("approval-00000002", "conv-2", "b".repeat(64)));
    });
    const first = head();
    await act(async () =>
      root.querySelector<HTMLButtonElement>('.dock [aria-label="下一張"]')?.click(),
    );
    const second = head();
    expect([first.from, second.from]).toEqual([
      `待核准，來自「${SAME}」`,
      `待核准，來自「${SAME}」`,
    ]);
    expect([first.at, second.at]).toEqual(["1／2", "2／2"]);
    expect(first.ids).toContain("sha256: aaaaaaaa");
    expect(second.ids).toContain("sha256: bbbbbbbb");
    expect(first.ids).not.toBe(second.ids);
    await act(async () =>
      h.last().receive(
        server("approval.resolved", {
          approvalId: "approval-00000001",
          state: "approved",
          via: "remote",
        }),
      ),
    );
    expect(head()).toEqual({
      from: `待核准，來自「${SAME}」`,
      ids: second.ids,
      at: undefined,
    });
    unmount();
  });

  test("a conversation the list does not have: another conversation, and the card's hash", async () => {
    const { h, head, unmount } = await onConv3();
    await act(async () =>
      h.last().receive(request("approval-00000003", "conv-old", "c0ffee12" + "0".repeat(56))),
    );
    const shown = head();
    expect(shown.from).toBe("待核准，來自「另一個對話」");
    expect(shown.ids).toContain("sha256: c0ffee12");
    unmount();
  });

  test("cut off by its bound, the card's body fades at the bottom until its end is reached", async () => {
    const { h, root, unmount } = await onConv3();
    await act(async () => h.last().receive(request("approval-00000001", "conv-1", "a".repeat(64))));
    const body = root.querySelector(".dock .approval .cbody") as HTMLElement;
    expect(body.className).toBe("cbody at-end");
    // jsdom lays nothing out: the sizes a phone would have.
    Object.defineProperty(body, "scrollHeight", { value: 900, configurable: true });
    Object.defineProperty(body, "clientHeight", { value: 320, configurable: true });
    await act(async () => void body.dispatchEvent(new Event("scroll")));
    expect(body.className).toBe("cbody");
    body.scrollTop = 580;
    await act(async () => void body.dispatchEvent(new Event("scroll")));
    expect(body.className).toBe("cbody at-end");
    unmount();
  });
});

describe("effort: the level beside the model, its menu, and what the message carries", () => {
  const MODELS = [
    {
      provider: "anthropic",
      id: "model-a",
      label: "Model A",
      window: 200_000,
      isDefault: true,
      effortLevels: ["low", "medium", "high"],
      defaultEffort: "medium",
    },
    {
      provider: "anthropic",
      id: "model-b",
      label: "Model B",
      window: 100_000,
      isDefault: false,
      effortLevels: ["low", "medium"],
      defaultEffort: "medium",
    },
    { provider: "anthropic", id: "model-c", label: "Model C", isDefault: false, effortLevels: [] },
  ];
  const CONVS = [
    {
      id: "conv-1",
      title: "甲",
      provider: "anthropic",
      model: "model-a",
      updatedAt: 2,
      effort: "high",
    },
    {
      id: "conv-3",
      title: "丙",
      provider: "anthropic",
      model: "model-c",
      updatedAt: 1,
      effort: "medium",
    },
  ];
  const media = window.matchMedia;
  afterEach(() => {
    window.matchMedia = media;
  });
  /** A phone: both the drawer's and the menus' widths match. */
  const asPhone = () => {
    window.matchMedia = ((q: string) => ({
      matches: true,
      media: q,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
  };
  async function ready(models: readonly unknown[] = MODELS) {
    const h = socketHarness();
    const r = await render(<App socket={h.socket} now={h.now} />);
    await act(async () => h.last().ready());
    const asked = h
      .last()
      .messages()
      .find((m) => m.kind === "models.get");
    await act(async () => {
      h.last().receive(server("relay.status", { online: true }));
      h.last().receive(server("conv.list.result", { convs: CONVS }));
      h.last().receive(server("models.result", { models }, { re: asked?.id ?? "" }));
    });
    const area = r.root.querySelector("textarea") as HTMLTextAreaElement;
    const send = async (value: string) => {
      await act(async () => {
        // oxlint-disable-next-line typescript/unbound-method
        const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
        set?.call(area, value);
        area.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => button(r.root, "送出").click());
    };
    const submitted = () =>
      h
        .last()
        .messages()
        .filter((m) => m.kind === "turn.submit")
        .at(-1);
    const openConv = async (title: string) => {
      // On a phone the list is in the drawer, which is there only while open.
      const menu = r.root.querySelector<HTMLButtonElement>('[aria-label="展開對話列表"]');
      if (document.querySelector(".side-bar") === null && menu !== null)
        await act(async () => menu.click());
      await act(async () => convRow(title).click());
    };
    // One button says the model and its level: the words to the eye, the label to a screen
    // reader.
    const seg = () => modelPill(r.root);
    const said = () => seg()?.getAttribute("aria-label");
    const level = () => seg()?.textContent?.split(" · ")[1];
    const menu = modelMenu;
    /** The effort slider's thumb, in the open menu or sheet. */
    const thumb = () =>
      document.querySelector<HTMLInputElement>('input[type="range"][aria-label="推理強度"]');
    // Base UI moves a menu's focus by keys on the next frame.
    const key = async (k: string) => {
      await act(async () => {
        document.activeElement?.dispatchEvent(
          new KeyboardEvent("keydown", { key: k, bubbles: true }),
        );
      });
      await frame();
    };
    /** A key on the slider's thumb, as Base UI takes it. */
    const slide = async (k: string) => {
      await act(async () => {
        thumb()?.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
      });
    };
    return { h, ...r, send, submitted, openConv, seg, said, level, menu, thumb, slide, key };
  }

  test("T116 (f) while a turn runs the model menu opens: its models are off, its effort goes with the next message (D8 4); away, both are locked", async () => {
    const { h, seg, menu, thumb, slide, key, level, openConv, send, submitted, unmount } =
      await ready();
    await openConv("甲");
    const both = () => [[seg()?.disabled, seg()?.title]];
    await act(async () =>
      h.last().receive(server("turn", { turn: "t-1", state: "started" }, { conv: "conv-1" })),
    );
    expect(both()).toEqual([[false, "選擇模型與推理強度"]]);
    seg()?.focus();
    await act(async () => seg()?.click());
    await frame();
    expect(menu()).not.toBeNull();
    const items = [...document.querySelectorAll<HTMLButtonElement>(".model-menu .item")];
    expect(items.length).toBeGreaterThan(0);
    expect(items.filter((b) => !b.disabled)).toEqual([]);
    expect(document.querySelector(".switch-banner")?.textContent).toBe(BOUND_NOTE);
    expect(thumb()?.disabled).toBe(false);
    thumb()?.focus();
    await slide("Home");
    expect(level()).toBe("low");
    await key("Escape");
    // The running turn keeps its level: nothing was sent for it.
    expect(submitted()).toBeUndefined();
    await act(async () =>
      h.last().receive(server("turn", { turn: "t-1", state: "completed" }, { conv: "conv-1" })),
    );
    await send("下一個");
    expect(submitted()).toMatchObject({ conv: "conv-1", p: { text: "下一個", effort: "low" } });
    await act(async () => seg()?.click());
    expect(menu()).not.toBeNull();
    await act(async () => h.last().receive(server("relay.status", { online: false })));
    expect(both()).toEqual([[true, "本機端離線，暫時無法送出訊息。"]]);
    // An open menu goes with it.
    expect(menu()).toBeNull();
    unmount();
  });

  test("the round stop button, while our turn runs: named in words, reached by keys, and sends turn.abort", async () => {
    const { h, root, openConv, unmount } = await ready();
    await openConv("甲");
    await act(async () =>
      h.last().receive(server("turn", { turn: "t-1", state: "started" }, { conv: "conv-1" })),
    );
    const stop = button(root, "停止");
    // Last in the toolbar, after the model; a button, not hidden from keys.
    const toolbar = [...(root.querySelector(".composer .tools")?.querySelectorAll("button") ?? [])];
    expect(toolbar.at(-1)).toBe(stop);
    expect([stop.disabled, stop.tabIndex, stop.className]).toEqual([false, 0, "send"]);
    await act(async () => stop.click());
    expect(
      h
        .last()
        .messages()
        .filter((m) => m.kind === "turn.abort")
        .map((m) => m.conv),
    ).toEqual(["conv-1"]);
    unmount();
  });

  test("a local end whose list has no levels: no effort control, nothing about it in the top bar", async () => {
    const { root, seg, said, openConv, unmount } = await ready(
      MODELS.map((m) => ({
        provider: m.provider,
        id: m.id,
        label: m.label,
        isDefault: m.isDefault,
      })),
    );
    await openConv("甲");
    expect(topSub(root)).toBe("Model A");
    expect([seg()?.textContent, said()]).toEqual(["Model A", "模型 Model A"]);
    await act(async () => seg()?.click());
    expect(modelMenu()).not.toBeNull();
    expect(document.querySelector(".model-menu .effort")).toBeNull();
    unmount();
  });

  test("a conversation: its level shown; the slider moves by keys, Esc closes; the message carries it", async () => {
    const { root, seg, said, level, menu, thumb, slide, key, openConv, send, submitted, unmount } =
      await ready();
    await openConv("甲");
    expect(topSub(root)).toBe("Model A · high");
    expect([level(), said()]).toEqual(["high", "模型 Model A，推理強度 high"]);
    // A press focuses the button; jsdom's click does not.
    seg()?.focus();
    await act(async () => seg()?.click());
    await frame();
    expect(seg()?.getAttribute("aria-expanded")).toBe("true");
    const t = thumb() as HTMLInputElement;
    expect([t.value, t.min, t.max, t.getAttribute("aria-valuetext")]).toEqual([
      "2",
      "0",
      "2",
      "high",
    ]);
    expect(menu()?.querySelector(".effort .elabels")?.textContent).toBe("lowmedhigh");
    t.focus();
    await slide("ArrowLeft");
    expect([level(), thumb()?.getAttribute("aria-valuetext")]).toEqual(["med", "med"]);
    await slide("Home");
    expect(level()).toBe("low");
    await slide("End");
    expect(level()).toBe("high");
    await slide("Home");
    // The menu stays open while the level moves.
    expect(menu()).not.toBeNull();
    expect(said()).toBe("模型 Model A，推理強度 low");
    expect(topSub(root)).toBe("Model A · low");
    await key("Escape");
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(seg());
    await send("再想想");
    expect(submitted()).toMatchObject({ conv: "conv-1", p: { text: "再想想", effort: "low" } });
    unmount();
  });

  test("an untouched conversation sends no level; a model that takes none says only the model", async () => {
    const { root, seg, said, openConv, send, submitted, unmount } = await ready();
    await openConv("甲");
    await send("嗨");
    expect(submitted()?.p).not.toHaveProperty("effort");
    await openConv("丙");
    expect(topSub(root)).toBe("Model C");
    // No level: the button is the model's alone.
    expect([seg()?.textContent, said()]).toEqual(["Model C", "模型 Model C"]);
    unmount();
  });

  test("a new conversation: the model's default; a level its next model lacks moves to the nearest, with a warning, and is sent", async () => {
    const { seg, said, level, slide, send, submitted, unmount } = await ready();
    expect(level()).toBe("med");
    await act(async () => seg()?.click());
    await slide("End");
    expect(level()).toBe("high");
    expect(seg()?.querySelector(".dot.off")).toBeNull();
    // The same menu: another model, which takes low and medium only.
    await act(async () => modelItem("Model B").click());
    expect(seg()?.querySelector(".dot.off")).not.toBeNull();
    expect([level(), said()]).toEqual([
      "med",
      "模型 Model B，推理強度 med（這個模型不支援推理 high，改用 med）",
    ]);
    await send("嗨");
    expect(submitted()?.p).toMatchObject({
      model: { provider: "anthropic", id: "model-b" },
      effort: "medium",
    });
    expect(submitted()?.conv).toBeUndefined();
    unmount();
  });

  test("a fork keeps the conversation's level, moved to the nearest the new model takes", async () => {
    const { h, root, said, openConv, send, submitted, unmount } = await ready();
    await openConv("甲");
    await act(async () =>
      h.last().receive(
        server(
          "conv.snapshot",
          {
            epoch: "epoch-1",
            more: false,
            items: [
              { seq: 1, turn: "t1", kind: "user", text: "問", truncated: false },
              {
                seq: 2,
                turn: "t1",
                kind: "assistant",
                text: "答",
                truncated: false,
                state: "complete",
                entry: 3,
              },
            ],
          },
          { conv: "conv-1" },
        ),
      ),
    );
    await act(async () =>
      root.querySelector<HTMLButtonElement>('[aria-label="從此處分叉"]')?.click(),
    );
    await frame();
    await act(async () => modelItem("Model B").click());
    expect(said()).toBe("模型 Model B，推理強度 med（這個模型不支援推理 high，改用 med）");
    await send("繼續");
    expect(submitted()?.p).toMatchObject({ fork: { conv: "conv-1", entry: 3 }, effort: "medium" });
    unmount();
  });

  test("thinking used the output up: a card that opens the menu; a moved level in words", async () => {
    const { h, root, menu, thumb, slide, openConv, unmount } = await ready();
    await openConv("甲");
    await act(async () => {
      h.last().receive(
        server(
          "notice",
          { code: "effort_clamped", data: { effort: "medium" } },
          { conv: "conv-1" },
        ),
      );
      h.last().receive(server("notice", { code: "effort_truncated" }, { conv: "conv-1" }));
    });
    const cards = () =>
      [...root.querySelectorAll(".thread .task-notice")].map((e) => [
        noticeTone(e),
        e.querySelector(".task-notice-title")?.textContent,
        e.querySelector(".task-notice-desc")?.textContent,
      ]);
    // conv-1 asked for 高; the local end said it used 中.
    expect(cards()).toEqual([
      [
        "task-notice warn",
        "模型不支援「高」，已改用「中」",
        "點開左下角的推理強度重選後，這個警告就會消失。",
      ],
      [
        "task-notice warn",
        "輸出上限被思考用完，請降低推理強度",
        "這次請求用完了單次輸出上限，但沒有輸出正文。",
      ],
    ]);
    const card = root.querySelectorAll(".thread .task-notice")[1] as HTMLElement;
    await act(async () => button(card, "調整推理強度").click());
    // The model's menu, with the focus on the slider.
    await frame();
    expect(menu()).not.toBeNull();
    expect(document.activeElement).toBe(thumb());
    await slide("Home");
    // Picked again: the downgrade warning is done with; the truncation card stays.
    expect(cards().map((c) => c[1])).toEqual(["輸出上限被思考用完，請降低推理強度"]);
    unmount();
  });

  test("a phone: the model sheet has the slider for the model in use, also in a conversation with content", async () => {
    asPhone();
    const { seg, level, menu, thumb, slide, openConv, unmount } = await ready();
    await openConv("甲");
    expect(seg()?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => seg()?.click());
    expect(seg()?.getAttribute("aria-expanded")).toBe("true");
    // A sheet from the bottom, not a popover over the button.
    const sheet = menu()?.closest(".sheet-panel") as HTMLElement;
    expect(sheet.getAttribute("data-slot")).toBe("drawer-popup");
    expect(document.querySelector("#model-menu-title")?.textContent).toBe("模型");
    // 甲 has content: its model stays; its own level is still set here.
    expect(modelItem("Model B").disabled).toBe(true);
    expect(sheet.contains(thumb())).toBe(true);
    expect(sheet.querySelector(".effort .ehead")?.textContent).toBe("推理強度high");
    await slide("Home");
    // The sheet stays: a level is not the model.
    expect([level(), menu() === null]).toEqual(["low", false]);
    unmount();
  });

  /** The composer's text box, typed into and keyed as the owner does. */
  const box = (root: HTMLElement) => {
    const area = root.querySelector("textarea") as HTMLTextAreaElement;
    const type = (value: string) =>
      act(async () => {
        // oxlint-disable-next-line typescript/unbound-method
        const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
        set?.call(area, value);
        area.dispatchEvent(new Event("input", { bubbles: true }));
      });
    const press = (key: string) =>
      act(async () => {
        area.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      });
    const rows = () =>
      [...root.querySelectorAll<HTMLElement>(".composer .slash .item")].map((b) => ({
        cmd: b.querySelector(".cmd")?.textContent,
        args: b.querySelector(".args")?.textContent,
        checked: b.querySelector("svg") !== null,
        off: b.getAttribute("aria-disabled") === "true",
      }));
    const label = () => root.querySelector(".composer .slash .grp")?.textContent;
    const foot = () => root.querySelector(".composer .slash .hint span")?.textContent;
    const said = () => root.querySelector(".composer .err")?.textContent;
    return { area, type, press, rows, label, foot, said };
  };

  test("/effort in the menu, with what goes after it; `/effort ` lists the levels, the one in use checked", async () => {
    const { root, level, openConv, send, submitted, unmount } = await ready();
    await openConv("甲");
    const b = box(root);
    await b.type("/");
    expect(b.rows().find((r) => r.cmd === "/effort")).toEqual({
      cmd: "/effort",
      args: "<等級>",
      checked: false,
      off: false,
    });
    // Picked from the menu, it opens the second menu.
    await b.type("/eff");
    await b.press("Enter");
    expect(b.area.value).toBe("/effort ");
    expect(b.label()).toBe("選擇推理強度（Model A）");
    expect(b.rows()).toEqual([
      { cmd: "/effort low", args: "低", checked: false, off: false },
      { cmd: "/effort medium", args: "中", checked: false, off: false },
      { cmd: "/effort high", args: "高", checked: true, off: false },
    ]);
    expect(b.foot()).toBe("選取後自下一則訊息生效");
    // Narrowed by the level's name or its word; Enter picks it as the effort control does.
    await b.type("/effort 低");
    expect(b.rows().map((r) => r.cmd)).toEqual(["/effort low"]);
    await b.press("Enter");
    expect(b.area.value).toBe("");
    expect(level()).toBe("low");
    await send("再想想");
    expect(submitted()).toMatchObject({ conv: "conv-1", p: { text: "再想想", effort: "low" } });
    unmount();
  });

  test("/effort with a level the model lacks says which it takes and keeps the line; with none it opens the control", async () => {
    const { root, seg, level, thumb, openConv, unmount } = await ready();
    await openConv("甲");
    const b = box(root);
    await b.type("/effort max");
    expect(b.rows()).toEqual([]);
    await b.press("Enter");
    expect(b.said()).toBe("不支援的推理強度「max」，此模型可選：low、medium、high");
    expect(b.area.value).toBe("/effort max");
    expect(level()).toBe("high");
    await b.type("/effort ");
    await b.press("Escape");
    await b.press("Enter");
    expect(b.area.value).toBe("");
    expect(seg()?.getAttribute("aria-expanded")).toBe("true");
    expect(thumb()?.max).toBe("2");
    unmount();
  });

  test("a model that takes no level: the second menu says so and has nothing to pick (14-21)", async () => {
    const { root, openConv, unmount } = await ready();
    await openConv("丙");
    const b = box(root);
    await b.type("/effort ");
    expect(b.label()).toBe("選擇推理強度（Model C）");
    expect(b.rows()).toEqual([{ cmd: "/effort", args: undefined, checked: false, off: true }]);
    expect(root.querySelector(".composer .slash .desc")?.textContent).toBe(
      "這個模型不支援推理強度",
    );
    expect(b.foot()).toBe("沒有可選的推理強度");
    await b.press("Enter");
    expect(b.said()).toBe("這個模型不支援推理強度");
    unmount();
  });

  test("T116 (f) while a turn runs, /effort still picks the level the next message goes with", async () => {
    const { h, root, level, openConv, unmount } = await ready();
    await openConv("甲");
    await act(async () =>
      h.last().receive(server("turn", { turn: "t-1", state: "started" }, { conv: "conv-1" })),
    );
    const b = box(root);
    await b.type("/effort ");
    expect(b.rows().map((r) => r.off)).toEqual([false, false, false]);
    await b.type("/effort low");
    await b.press("Escape");
    await b.press("Enter");
    expect(level()).toBe("low");
    unmount();
  });

  test("a phone: /effort alone opens the model sheet on its slider", async () => {
    asPhone();
    const { root, thumb, menu, openConv, unmount } = await ready();
    await openConv("甲");
    const b = box(root);
    await b.type("/effort ");
    await b.press("Escape");
    await b.press("Enter");
    await frame();
    expect(menu()).not.toBeNull();
    expect(document.querySelector("#model-menu-title")?.textContent).toBe("模型");
    expect(document.activeElement).toBe(thumb());
    unmount();
  });
});

describe("the model menu: spending by provider, each model's levels, a menu on a desktop", () => {
  const MODELS = [
    {
      provider: "anthropic",
      id: "model-a",
      label: "Model A",
      window: 200_000,
      isDefault: true,
      effortLevels: ["low", "medium", "high"],
      defaultEffort: "medium",
    },
    {
      provider: "anthropic",
      id: "model-c",
      label: "Model C",
      window: 128_000,
      isDefault: false,
      effortLevels: [],
    },
    {
      provider: "gemini",
      id: "g",
      label: "G",
      window: 1_000_000,
      isDefault: false,
      effortLevels: ["low", "high"],
      defaultEffort: "low",
    },
  ];
  const CONVS = [
    {
      id: "conv-1",
      title: "甲",
      provider: "anthropic",
      model: "model-a",
      updatedAt: 2,
      effort: "medium",
    },
  ];
  const provider = (name: string, spentUsd: number) => ({
    name,
    spentUsd,
    quotaUsd: 100,
    warnUsd: 80,
    stopUsd: 95,
    stopped: false,
  });
  const media = window.matchMedia;
  afterEach(() => {
    window.matchMedia = media;
  });
  async function ready() {
    const h = socketHarness();
    const r = await render(<App socket={h.socket} now={h.now} />);
    await act(async () => h.last().ready());
    const asked = h
      .last()
      .messages()
      .find((m) => m.kind === "models.get");
    await act(async () => {
      h.last().receive(server("relay.status", { online: true }));
      h.last().receive(server("conv.list.result", { convs: CONVS }));
      h.last().receive(server("models.result", { models: MODELS }, { re: asked?.id ?? "" }));
      h.last().receive(
        server("status", {
          now: 1,
          providers: [provider("anthropic", 12.4), provider("gemini", 96)],
          pricesWarn: false,
          pendingApprovals: 0,
          turnRunning: false,
          notify: "ok",
        }),
      );
    });
    const seg = () => modelPill(r.root) as HTMLButtonElement;
    // Base UI moves a menu's focus by keys on the next frame.
    const key = async (k: string) => {
      await act(async () => {
        document.activeElement?.dispatchEvent(
          new KeyboardEvent("keydown", { key: k, bubbles: true }),
        );
      });
      await frame();
    };
    return { h, ...r, seg, key };
  }
  const options = () =>
    [...document.querySelectorAll<HTMLButtonElement>(".model-menu .item")].map((o) => [
      o.textContent,
      o.getAttribute("aria-pressed"),
      o.disabled,
    ]);

  test("a new conversation: groups with their spending, a stopped one's models off and saying why", async () => {
    const { seg, key, unmount } = await ready();
    // A press focuses the button; jsdom's click does not.
    seg().focus();
    await act(async () => seg().click());
    await frame();
    expect(seg().getAttribute("aria-expanded")).toBe("true");
    const heads = [...document.querySelectorAll(".model-menu .grp")].map((e) => e.textContent);
    expect(heads).toEqual(["Anthropic本期 $12.40", "Gemini本期 $96.00 · 達上限"]);
    expect(document.querySelector(".model-menu .grp .t-warn")?.textContent).toBe(
      "本期 $96.00 · 達上限",
    );
    expect(options()).toEqual([
      ["Model A", "true", false],
      ["Model C", "false", false],
      ["G達本期 $95 上限", "false", true],
    ]);
    // A new conversation has no note: its model can still be changed.
    expect(document.querySelector(".switch-banner")).toBeNull();
    // A model that is off does nothing when pressed.
    await act(async () => modelItem("G").click());
    expect([modelMenu() === null, seg().textContent]).toEqual([false, "Model A · med"]);
    await key("Escape");
    expect(modelMenu()).toBeNull();
    expect(document.activeElement).toBe(seg());
    unmount();
  });

  test("T116 (d): a conversation with content: the models are listed and off, the note says the fork is from a reply", async () => {
    const { seg, unmount } = await ready();
    await act(async () => convRow("甲").click());
    await act(async () => seg().click());
    expect(document.querySelector(".switch-banner")?.textContent).toBe(
      "推理強度可隨時調整；已有內容的對話若要換模型，請點回覆下方的分叉鈕。",
    );
    expect(options()).toEqual([
      ["Model A", "true", true],
      ["Model C", "false", true],
      ["G達本期 $95 上限", "false", true],
    ]);
    // The level is still set here.
    expect(
      document.querySelector<HTMLInputElement>(".model-menu input[type=range]")?.disabled,
    ).toBe(false);
    unmount();
  });

  test("a phone: the model button opens a sheet, not a popover", async () => {
    window.matchMedia = ((q: string) => ({
      matches: true,
      media: q,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
    const { seg, unmount } = await ready();
    expect(seg().getAttribute("aria-haspopup")).toBe("dialog");
    expect(seg().getAttribute("aria-expanded")).toBe("false");
    await act(async () => seg().click());
    expect(document.querySelector("#model-menu-title")?.textContent).toBe("模型");
    expect(document.querySelector("[data-slot=drawer-content] .model-menu")).not.toBeNull();
    expect(seg().getAttribute("aria-expanded")).toBe("true");
    await act(async () =>
      document.querySelector<HTMLButtonElement>('.sheet-panel [aria-label="關閉"]')?.click(),
    );
    await frame();
    expect(modelMenu()).toBeNull();
    expect(seg().getAttribute("aria-expanded")).toBe("false");
    unmount();
  });
});

describe("the sidebar, the top bar and the offline banner, through the page", () => {
  const CONVS = [
    { id: "conv-1", title: "甲", provider: "anthropic", model: "m", updatedAt: 3 },
    { id: "conv-2", title: "乙", provider: "anthropic", model: "m", updatedAt: 2 },
    { id: "conv-3", title: "丙", provider: "anthropic", model: "m", updatedAt: 1 },
  ];
  async function ready() {
    const h = socketHarness();
    const r = await render(<App socket={h.socket} now={h.now} />);
    await act(async () => h.last().ready());
    await act(async () => {
      h.last().receive(server("relay.status", { online: true, localSince: 1 }));
      h.last().receive(server("conv.list.result", { convs: CONVS }));
    });
    const asked = (kind: string) =>
      h
        .last()
        .messages()
        .findLast((m) => m.kind === kind);
    return { h, ...r, asked };
  }

  test("T129 the navigation's items word for word; 待核准 and 待回答 on the rows that wait", async () => {
    const { h, root, asked, unmount } = await ready();
    const items = () =>
      [...root.querySelectorAll('nav[aria-label="主要導覽"] button')].map((b) => b.textContent);
    // 新對話 and this browser's 特效設定 always; Knowledge, MCP 設定 and Plugin once answered.
    expect(items()).toEqual(["新對話", "特效設定"]);
    await act(async () => {
      h.last().receive(
        server("wiki.status.result", STATUS, { re: asked("wiki.status")?.id ?? "" }),
      );
      h.last().receive(
        server(
          "plugin.list.result",
          {
            plugins: [
              {
                id: "mcp",
                name: "MCP",
                package: "@earendil-works/pi-mcp",
                version: "1.7.0",
                description: "連接 Remote MCP server。",
                tools: ["mcp_list", "mcp_describe", "mcp_call"],
              },
            ],
          },
          { re: asked("plugin.list")?.id ?? "" },
        ),
      );
    });
    expect(items()).toEqual(["新對話", "Knowledge", "MCP 設定", "Plugin1", "特效設定"]);
    await act(async () => {
      h.last().receive(
        server("approval.request", {
          approval: {
            approvalId: "approval-00000001",
            conv: "conv-2",
            hash: "a".repeat(64),
            action: "run_script",
            script: "push",
            version: "v1",
            summary: "推播",
            effects: "external-write",
            domains: [],
            secret: null,
            argv: [],
            expiresAt: 600_000,
          },
        }),
      );
      h.last().receive(
        server("question.request", {
          question: {
            questionId: "question-00000001",
            conv: "conv-3",
            callId: "call-00000001",
            title: "選哪一個",
            questions: [{ question: "Q1", options: [{ label: "A" }, { label: "B" }] }],
            expiresAt: 600_000,
          },
        }),
      );
    });
    const pend = (title: string) => convRow(title).querySelector(".pend")?.textContent;
    expect([pend("甲"), pend("乙"), pend("丙")]).toEqual([undefined, "待核准", "待回答"]);
    unmount();
  });

  test("T127 offline: the dot says 本機離線, the banner names the time, 重新連線 reconnects now", async () => {
    const { h, root, unmount } = await ready();
    const at = Date.UTC(2026, 10, 22, 5, 7);
    await act(async () =>
      h.last().receive(
        server("status", {
          now: at,
          providers: [],
          pricesWarn: false,
          pendingApprovals: 0,
          turnRunning: false,
          notify: "ok",
          timeZone: "UTC",
        }),
      ),
    );
    // The dot goes with ☰: drawn while the sidebar is not shown.
    expect(root.querySelector(".top-bar .dot")).toBeNull();
    await act(async () =>
      root.querySelector<HTMLButtonElement>('.side-bar [aria-label="收合側邊欄"]')?.click(),
    );
    const dot = () => root.querySelector(".top-bar .title [role=img]");
    expect(dot()?.getAttribute("aria-label")).toBe("本機在線");
    const banner = () => root.querySelector(".offline-banner") as HTMLElement | null;
    expect(banner()).toBeNull();
    // The relay says the local end went away: when it was last seen.
    await act(async () =>
      h.last().receive(server("relay.status", { online: false, lastSeenAt: at })),
    );
    expect([dot()?.getAttribute("aria-label"), dot()?.className]).toEqual(["本機離線", "dot off"]);
    expect(banner()?.querySelector("span")?.textContent).toBe(
      "無法連線至本機端的 tars 服務（05:07 中斷）",
    );
    await act(async () => h.last().receive(server("relay.status", { online: true })));
    expect(banner()).toBeNull();
    // The connection itself drops: the banner, and 重新連線 opens a new one without the backoff.
    await act(async () => h.last().end(4001));
    expect(dot()?.getAttribute("aria-label")).toBe("本機離線");
    expect(banner()?.querySelector("span")?.textContent).toMatch(
      /^無法連線至本機端的 tars 服務（\d\d:\d\d 中斷）$/,
    );
    const sockets = h.sockets.length;
    await act(async () => button(banner() as HTMLElement, "重新連線").click());
    expect(h.sockets.length).toBe(sockets + 1);
    await act(async () => h.last().ready());
    await act(async () => h.last().receive(server("relay.status", { online: true })));
    expect(banner()).toBeNull();
    expect(dot()?.getAttribute("aria-label")).toBe("本機在線");
    unmount();
  });

  test("T127 the banner's time is in the local end's time zone", async () => {
    const { h, root, unmount } = await ready();
    const at = Date.UTC(2026, 10, 22, 5, 7);
    await act(async () => {
      h.last().receive(
        server("status", {
          now: at,
          providers: [],
          pricesWarn: false,
          pendingApprovals: 0,
          turnRunning: false,
          notify: "ok",
          timeZone: "Asia/Taipei",
        }),
      );
      h.last().receive(server("relay.status", { online: false, lastSeenAt: at }));
    });
    expect(root.querySelector(".offline-banner span")?.textContent).toBe(
      `無法連線至本機端的 tars 服務（${hhmm(at, "Asia/Taipei")} 中斷）`,
    );
    expect(hhmm(at, "Asia/Taipei")).toBe("13:07");
    unmount();
  });
});
