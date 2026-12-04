// @vitest-environment jsdom
// Two or more cards waiting go behind the dock's pager (M4-P4b, M5 The Dock Rule): one shown at a
// time, the rest not in the page. Only the arrows change the card shown by choice; when the one
// shown goes (decided here or elsewhere, expired), the next takes its place (T124 (c)). A card
// that comes, a timer or a key change nothing. Each test here is an invariant of the brief
// (11–16) or of the design, through App and the Dock together; the Dock alone is in
// components/Dock.test.tsx.
import { act } from "react";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { App } from "./App.tsx";
import { render } from "./render.ts";
import { server, socketHarness } from "./testing.ts";

afterEach(() => {
  document.body.innerHTML = "";
});

const CONVS = ["conv-1", "conv-2", "conv-3", "conv-4", "conv-9"].map((id, i) => ({
  id,
  title: `對話 ${i + 1}`,
  provider: "anthropic",
  model: "claude-sonnet-5-5",
  updatedAt: 1_000 - i,
}));

const request = (n: number, conv: string, effects = "read") =>
  server("approval.request", {
    approval: {
      approvalId: `approval-${n}`,
      conv,
      hash: String(n).repeat(64).slice(0, 64),
      action: "run_script",
      script: `s${n}`,
      version: "v1",
      summary: "做一件事",
      effects,
      domains: [],
      secret: null,
      argv: [],
      expiresAt: 600_000,
    },
  });

/** The alert's sentence is made a task after the cards come (announce.ts). */
const told = () => act(async () => new Promise((r) => setTimeout(r, 0)));

/** The page open on 對話 5 (conv-9), with cards from other conversations as `n` asks (1 → conv-1 …). */
async function dock(...ns: number[]) {
  const h = socketHarness();
  const r = await render(<App socket={h.socket} now={h.now} />);
  await act(async () => h.last().ready());
  await act(async () => {
    h.last().receive(server("relay.status", { online: true }));
    h.last().receive(server("conv.list.result", { convs: CONVS }));
  });
  await act(async () =>
    (
      [...r.root.querySelectorAll<HTMLButtonElement>(".side-bar .conv")].find((b) =>
        b.textContent?.startsWith("對話 5"),
      ) as HTMLButtonElement
    ).click(),
  );
  // Each in a task of its own: the alert says each as it comes, not together.
  for (const n of ns) {
    await act(async () => h.last().receive(request(n, `conv-${n}`)));
    await told();
  }
  const q = <T extends Element>(sel: string) => r.root.querySelector<T>(sel);
  const cards = () => [...r.root.querySelectorAll<HTMLElement>("section.dock article.approval")];
  /** The scripts of the cards in the dock's page. */
  const inPage = () => cards().map((c) => c.querySelector(".csub")?.textContent?.split(" @")[0]);
  const button = (which: "approve" | "deny") =>
    cards()[0]?.querySelector<HTMLButtonElement>(which === "deny" ? ".btn.deny" : ".split .act") ??
    undefined;
  const press = (which: "approve" | "deny") =>
    act(async () => {
      const b = button(which);
      if (b === undefined) throw new Error(`no ${which} button`);
      b.click();
    });
  const arrow = (dir: "prev" | "next") =>
    q<HTMLButtonElement>(`.dock [aria-label="${dir === "prev" ? "上一張" : "下一張"}"]`);
  const go = (dir: "prev" | "next") => act(async () => arrow(dir)?.click());
  const decisions = () =>
    h
      .last()
      .messages()
      .filter((m) => m.kind === "approval.decide")
      .map((m) => {
        const p = m.p as { approvalId: string; decision: string };
        return `${p.decision}@${p.approvalId}`;
      });
  const resolve = (n: number, state = "approved") =>
    act(async () =>
      h
        .last()
        .receive(
          server("approval.resolved", { approvalId: `approval-${n}`, state, via: "remote" }),
        ),
    );
  /** The pager's place, as 1／3; undefined without a pager. */
  const num = () => q(".dock .pager .num")?.textContent ?? undefined;
  /** The card shown's state tag. */
  const status = () => cards()[0]?.querySelector(".tags .tag:last-child")?.textContent;
  const frame = () => q<HTMLElement>(".dock-page");
  return {
    h,
    ...r,
    q,
    cards,
    inPage,
    button,
    press,
    arrow,
    go,
    decisions,
    resolve,
    num,
    status,
    frame,
  };
}

describe("one card from another conversation", () => {
  test("no pager: the card with where it is from; decided, it goes with its result", async () => {
    const t = await dock(1);
    expect(t.num()).toBeUndefined();
    expect(t.arrow("next")).toBeNull();
    expect(t.q(".dock .label.from")?.textContent).toBe("待核准，來自「對話 1」");
    await t.press("deny");
    // Waiting for its result, the card and where it is from stay.
    expect(t.inPage()).toEqual(["s1"]);
    expect(t.status()).toBe("送出決定中…");
    expect(t.q(".dock .pager")?.textContent).toContain("跳至該對話");
    // Nothing waiting, no dock; the thread keeps the record.
    await t.resolve(1, "denied");
    expect(t.q("section.dock")).toBeNull();
    t.unmount();
  });
});

describe("two or more: behind the pager", () => {
  test("one card in the page; the others' buttons are not there to press, focus or click (11)", async () => {
    const t = await dock(1, 2, 3);
    expect(t.inPage()).toEqual(["s1"]);
    const decide = [...t.root.querySelectorAll("section.dock button")].filter(
      (b) => b.textContent === "允許一次" || b.textContent === "拒絕（預設）",
    );
    expect(decide).toHaveLength(2);
    expect(t.root.textContent).not.toContain("s2 @");
    expect(t.root.textContent).not.toContain("s3 @");
    t.unmount();
  });

  test("the header: a named group, 1／3, the card's state, arrows named for the way they go", async () => {
    const t = await dock(1, 2, 3);
    expect(t.q('.dock [role="group"]')?.getAttribute("aria-label")).toBe("第 1 張，共 3 張");
    expect(t.num()).toBe("1／3");
    expect(t.status()).toBe("待核准");
    expect(t.arrow("prev")).not.toBeNull();
    expect(t.arrow("next")).not.toBeNull();
    // Not a tablist: no roles a screen reader would take for one.
    expect(t.q('[role="tablist"], [role="tab"]')).toBeNull();
    t.unmount();
  });

  test("the count is those still waiting; only the pager's own line is live in the dock", async () => {
    const t = await dock(1, 2, 3);
    await t.resolve(2);
    expect(t.num()).toBe("1／2");
    await t.go("next");
    expect(t.num()).toBe("2／2");
    // Only the pager's own line speaks on a change of card.
    expect(t.root.querySelectorAll("section.dock [aria-live]")).toHaveLength(1);
    for (const n of [1, 3]) await t.resolve(n);
    // Nothing waiting, no dock and no pager (owner, 2026-11-26).
    expect(t.q("section.dock")).toBeNull();
    t.unmount();
  });

  test("at the ends the arrow is off but focusable, and it does not wrap", async () => {
    const t = await dock(1, 2);
    const prev = t.arrow("prev") as HTMLButtonElement;
    expect(prev.getAttribute("aria-disabled")).toBe("true");
    expect(prev.disabled).toBe(false);
    prev.focus();
    expect(document.activeElement).toBe(prev);
    await t.go("prev");
    expect(t.inPage()).toEqual(["s1"]);
    await t.go("next");
    expect(t.inPage()).toEqual(["s2"]);
    expect(t.arrow("next")?.getAttribute("aria-disabled")).toBe("true");
    await t.go("next");
    expect(t.inPage()).toEqual(["s2"]);
    t.unmount();
  });

  test("a decision does not move on: the card stays while sent, with its buttons off; its result takes it away", async () => {
    const t = await dock(1, 2);
    await t.press("approve");
    expect(t.inPage()).toEqual(["s1"]);
    expect([t.num(), t.status()]).toEqual(["1／2", "送出決定中…"]);
    expect(t.button("approve")?.disabled).toBe(true);
    expect(t.button("deny")?.disabled).toBe(true);
    await t.resolve(1);
    expect(t.inPage()).toEqual(["s2"]);
    expect(t.num()).toBeUndefined();
    expect(t.decisions()).toEqual(["approved@approval-1"]);
    t.unmount();
  });

  test("decided, the focus stays on that card's frame, in no other card (12)", async () => {
    const t = await dock(1, 2);
    t.button("deny")?.focus();
    await t.press("deny");
    expect(document.activeElement).toBe(t.frame());
    expect(document.activeElement?.textContent).toContain("s1 @");
    // A second Enter on it presses nothing.
    await act(async () => (document.activeElement as HTMLElement).click());
    expect(t.decisions()).toEqual(["denied@approval-1"]);
    t.unmount();
  });

  test("Enter held on the first's deny: only it is decided, and the focus goes to no button", async () => {
    const t = await dock(1, 2);
    t.button("deny")?.focus();
    for (let i = 0; i < 45; i++) {
      await act(async () => t.h.advance(33));
      await act(async () => (document.activeElement as HTMLElement).click());
    }
    expect(t.decisions()).toEqual(["denied@approval-1"]);
    expect(document.activeElement?.tagName).not.toBe("BUTTON");
    t.unmount();
  });

  test("neither a card shown by an arrow nor one that comes takes the focus (12)", async () => {
    const t = await dock(1, 2);
    const next = t.arrow("next") as HTMLButtonElement;
    next.focus();
    await t.go("next");
    expect(document.activeElement).toBe(next);
    await act(async () => t.h.last().receive(request(3, "conv-3")));
    expect(document.activeElement).toBe(next);
    t.unmount();
  });

  test("one decided, then › : the next card's deny does not take the focus, which stays on › (12)", async () => {
    const t = await dock(1, 2);
    await t.press("deny");
    const next = t.arrow("next") as HTMLButtonElement;
    next.focus();
    await t.go("next");
    expect(t.inPage()).toEqual(["s2"]);
    expect(document.activeElement).toBe(next);
    t.unmount();
  });

  test("one decided elsewhere, then › : the next card's deny does not take the focus (12)", async () => {
    // Held, Enter on › would change the card and then deny the one changed to, unread.
    const t = await dock(1, 2, 3);
    await t.resolve(1, "denied");
    expect(t.inPage()).toEqual(["s2"]);
    const next = t.arrow("next") as HTMLButtonElement;
    next.focus();
    await t.go("next");
    expect(t.inPage()).toEqual(["s3"]);
    expect(document.activeElement).toBe(next);
    t.unmount();
  });

  test("a card of the open conversation behind the pager takes no focus; decided, the focus is on the frame (12)", async () => {
    const t = await dock(1, 2);
    // s1 came alone and took the focus; nothing that comes after moves it.
    const before = document.activeElement;
    expect(before).toBe(t.button("deny"));
    await act(async () => t.h.last().receive(request(9, "conv-9")));
    // In the dock as every card waiting is, not in the thread.
    expect(t.q(".thread-scroll article.approval")).toBeNull();
    expect(t.num()).toBe("1／3");
    expect(document.activeElement).toBe(before);
    t.button("deny")?.focus();
    await t.press("deny");
    expect(document.activeElement).toBe(t.frame());
    t.unmount();
  });

  test("a card that comes does not change the one shown; its count does (15)", async () => {
    const t = await dock(1, 2);
    await t.go("next");
    await act(async () => t.h.last().receive(request(3, "conv-3")));
    expect(t.inPage()).toEqual(["s2"]);
    expect(t.num()).toBe("2／3");
    t.unmount();
  });

  test("T124 (b) three cards from other conversations: one press of 下一張 shows the second", async () => {
    const t = await dock(1, 2, 3);
    expect([t.num(), t.inPage()]).toEqual(["1／3", ["s1"]]);
    await t.go("next");
    expect([t.num(), t.inPage()]).toEqual(["2／3", ["s2"]]);
    expect(t.q(".dock .label.from")?.textContent).toBe("待核准，來自「對話 2」");
    t.unmount();
  });

  test("T124 (c) the card shown decided elsewhere: the next one shows at once; the last, the one before", async () => {
    const t = await dock(1, 2, 3);
    await t.go("next");
    expect(t.inPage()).toEqual(["s2"]);
    await act(async () =>
      t.h.last().receive(
        server("approval.resolved", {
          approvalId: "approval-2",
          state: "approved",
          via: "remote",
          source: "other_device",
        }),
      ),
    );
    expect([t.num(), t.inPage()]).toEqual(["2／2", ["s3"]]);
    await t.resolve(3, "expired");
    expect([t.num(), t.inPage()]).toEqual([undefined, ["s1"]]);
    t.unmount();
  });

  test("a timer does not change the card shown", async () => {
    const t = await dock(1, 2);
    await act(async () => t.h.advance(120_000));
    expect(t.inPage()).toEqual(["s1"]);
    t.unmount();
  });

  test("arrow keys on the page or on the pager do not change the card", async () => {
    const t = await dock(1, 2);
    for (const target of [document.body, t.q(".dock .pager") as HTMLElement, t.arrow("next")!])
      for (const key of ["ArrowRight", "ArrowLeft", "ArrowDown", "PageDown"]) {
        await act(
          async () =>
            void target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })),
        );
        expect(t.inPage(), key).toEqual(["s1"]);
      }
    t.unmount();
  });

  test("changed to, a card starts at its top", async () => {
    const t = await dock(1, 2);
    const body = t.q(".dock .cbody") as HTMLElement;
    body.scrollTop = 400;
    await t.go("next");
    const now = t.q(".dock .cbody") as HTMLElement;
    // A card of its own, not the last one's scrolled body.
    expect(now).not.toBe(body);
    expect(now.scrollTop).toBe(0);
    t.unmount();
  });

  test("the time window stays: another card's decision 1000 ms after one is sent (14)", async () => {
    for (const gap of [0, 300, 999]) {
      const t = await dock(1, 2);
      await t.press("approve");
      await t.go("next");
      await act(async () => t.h.advance(gap));
      await t.press("approve");
      expect(t.decisions(), `${gap} ms`).toEqual(["approved@approval-1"]);
      // Nothing about it changed: still waiting.
      expect([t.num(), t.status()]).toEqual(["2／2", "待核准"]);
      t.unmount();
    }
    const t = await dock(1, 2);
    await t.press("approve");
    await t.go("next");
    await act(async () => t.h.advance(1_000));
    await t.press("approve");
    expect(t.decisions()).toEqual(["approved@approval-1", "approved@approval-2"]);
    t.unmount();
  });
});

describe("the card shown goes: which takes its place (15)", () => {
  test("the next one waiting from its place, held 1000 ms as not chosen, the wait restarting", async () => {
    const t = await dock(1, 2, 3);
    await t.resolve(1);
    expect(t.inPage()).toEqual(["s2"]);
    await t.press("approve");
    expect(t.decisions()).toEqual([]);
    await act(async () => t.h.advance(999));
    await t.press("approve");
    expect(t.decisions()).toEqual([]);
    await act(async () => t.h.advance(1_000));
    await t.press("approve");
    expect(t.decisions()).toEqual(["approved@approval-2"]);
    t.unmount();
  });

  test("none waiting after it: the nearest one waiting before it", async () => {
    const t = await dock(1, 2, 3);
    await t.go("next");
    await t.go("next");
    expect(t.inPage()).toEqual(["s3"]);
    await t.resolve(3);
    expect(t.inPage()).toEqual(["s2"]);
    t.unmount();
  });

  // Before 2026-11-26 the decided ones stayed, the last shown; the owner: nothing waiting, no dock.
  test("none waiting at all: no dock, and one that comes after is shown", async () => {
    const t = await dock(1, 2, 3);
    for (const n of [1, 2, 3]) await t.resolve(n);
    expect(t.q("section.dock")).toBeNull();
    await act(async () => t.h.last().receive(request(4, "conv-4")));
    expect(t.q(".dock .label.from")?.textContent).toBe("待核准，來自「對話 4」");
    expect(t.num()).toBeUndefined();
    expect(t.inPage()).toEqual(["s4"]);
    t.unmount();
  });

  test("the store replaced (a new epoch): the dock empties; cards that come again start at the first", async () => {
    const t = await dock(1, 2);
    await t.go("next");
    await act(async () =>
      t.h
        .last()
        .receive(
          server("conv.snapshot", { epoch: "epoch-2", more: false, items: [] }, { conv: "conv-9" }),
        ),
    );
    expect(t.q("section.dock")).toBeNull();
    for (const n of [4, 1]) await act(async () => t.h.last().receive(request(n, `conv-${n}`)));
    expect(t.inPage()).toEqual(["s4"]);
    // Not held: it was shown as the dock came, not put in another's place.
    await t.press("deny");
    expect(t.decisions()).toEqual(["denied@approval-4"]);
    t.unmount();
  });
});

describe("held: each way a card is put before a hand that was pressing (pager_review.md 6)", () => {
  test("two, the first decided and its result in: the one left, put there, is held 1000 ms (M4)", async () => {
    // Pressed on by keyboard, Enter held on deny would deny the one put there, unread.
    const t = await dock(1, 2);
    await t.press("deny");
    await t.resolve(1, "denied");
    expect(t.num()).toBeUndefined();
    expect(t.inPage()).toEqual(["s2"]);
    await t.press("deny");
    await act(async () => t.h.advance(999));
    await t.press("deny");
    expect(t.decisions()).toEqual(["denied@approval-1"]);
    await act(async () => t.h.advance(1_000));
    await t.press("deny");
    expect(t.decisions()).toEqual(["denied@approval-1", "denied@approval-2"]);
    t.unmount();
  });

  test("a card put there, pressed at 600 ms and again at 1100 ms: the wait starts again, not sent (M5)", async () => {
    const t = await dock(1, 2, 3);
    await t.resolve(1);
    expect(t.inPage()).toEqual(["s2"]);
    await act(async () => t.h.advance(600));
    await t.press("approve");
    await act(async () => t.h.advance(500));
    await t.press("approve");
    expect(t.decisions()).toEqual([]);
    t.unmount();
  });

  test("decided, then › : another card pressed at 600 ms and at 1100 ms is not sent (M11)", async () => {
    const t = await dock(1, 2);
    await t.press("approve");
    await t.go("next");
    await act(async () => t.h.advance(600));
    await t.press("approve");
    await act(async () => t.h.advance(500));
    await t.press("approve");
    expect(t.decisions()).toEqual(["approved@approval-1"]);
    t.unmount();
  });

  test("› with none decided: the card changed to is held 1000 ms, the wait restarting, then sent", async () => {
    const t = await dock(1, 2);
    await t.go("next");
    expect(t.inPage()).toEqual(["s2"]);
    await t.press("approve");
    expect(t.decisions()).toEqual([]);
    await act(async () => t.h.advance(999));
    await t.press("deny");
    expect(t.decisions()).toEqual([]);
    await act(async () => t.h.advance(1_000));
    await t.press("approve");
    expect(t.decisions()).toEqual(["approved@approval-2"]);
    t.unmount();
  });

  test("a decision not sent (the connection gone) moves no focus (M10)", async () => {
    const t = await dock(1, 2);
    const approve = t.button("approve") as HTMLButtonElement;
    // Taken while it is pressable: once the connection goes the buttons are off.
    const key = Object.keys(approve).find((k) => k.startsWith("__reactProps"));
    const onClick = (approve as unknown as Record<string, { onClick?: (e: unknown) => void }>)[
      key ?? ""
    ]?.onClick;
    expect(onClick).toBeTypeOf("function");
    approve.focus();
    await act(async () => t.h.last().end(1006));
    await act(async () =>
      onClick?.({ preventDefault: vi.fn(), stopPropagation: vi.fn(), currentTarget: approve }),
    );
    expect(t.decisions()).toEqual([]);
    expect(document.activeElement).not.toBe(t.frame());
    t.unmount();
  });
});

describe("the focus does not drop to the page (pager_review.md 2)", () => {
  test("decided here, its result in, two left: the focus stays on the frame, now the one put there", async () => {
    const t = await dock(1, 2, 3);
    t.button("deny")?.focus();
    await t.press("deny");
    await t.resolve(1, "denied");
    expect(t.inPage()).toEqual(["s2"]);
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(t.frame());
    expect(document.activeElement?.textContent).toContain("s2 @");
    t.unmount();
  });

  test("the card shown decided elsewhere, its deny focused: the focus goes to the frame", async () => {
    const t = await dock(1, 2, 3);
    t.button("deny")?.focus();
    await t.resolve(1, "approved");
    expect(t.inPage()).toEqual(["s2"]);
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(t.frame());
    t.unmount();
  });

  test("the focus elsewhere (the composer): a card put there or decided does not take it", async () => {
    const t = await dock(1, 2, 3);
    const area = t.q<HTMLTextAreaElement>("textarea");
    area?.focus();
    await t.resolve(1);
    await t.resolve(2);
    expect(t.inPage()).toEqual(["s3"]);
    expect(document.activeElement).toBe(area);
    t.unmount();
  });
});

describe("what a screen reader is told (16)", () => {
  const alert = () => document.querySelector('[role="alert"]')?.textContent;

  test("a card that comes is announced; changing card says which, once", async () => {
    const t = await dock(1);
    await act(async () => t.h.last().receive(request(2, "conv-2")));
    await told();
    expect(alert()).toContain("s2");
    const said = () => t.q('section.dock .sr-only[aria-live="polite"]')?.textContent;
    expect(said()).toBe("");
    await t.go("next");
    expect(said()).toBe("第 2 張，共 2 張：做一件事，s2 @ v1，待核准");
    await act(async () => t.h.last().receive(request(3, "conv-3")));
    expect(said()).toBe("第 2 張，共 2 張：做一件事，s2 @ v1，待核准");
    t.unmount();
  });

  test("one not shown that comes says where it is, and names no focus: Enter would decide the one shown", async () => {
    const t = await dock(1);
    await told();
    // One alone: its focus is on deny.
    expect(alert()).toBe("需要核准：執行腳本 s1，影響read，不連線。預設焦點在拒絕按鈕。");
    await act(async () => t.h.last().receive(request(2, "conv-2", "external-write")));
    await told();
    expect(alert()).toBe(
      "另有一張待核准（第 2 張，共 2 張）：執行腳本 s2，影響寫外部，不連線。按下一張查看。",
    );
    expect(alert()).not.toContain("焦點");
    await t.go("next");
    await act(async () => t.h.last().receive(request(3, "conv-3")));
    await told();
    expect(alert()).toContain("另有一張待核准（第 3 張，共 3 張）");
    t.unmount();
  });

  test("a card of the open conversation behind the pager is said as any other card not shown", async () => {
    const t = await dock(1, 2);
    await act(async () => t.h.last().receive(request(9, "conv-9")));
    await told();
    expect(alert()).toBe(
      "另有一張待核准（第 3 張，共 3 張）：執行腳本 s9，影響read，不連線。按下一張查看。",
    );
    t.unmount();
  });

  test("T124 (a) two approval.request in one tick: the alert says 需要核准 2 張 with both actions", async () => {
    const t = await dock();
    await act(async () => {
      t.h.last().receive(request(1, "conv-1"));
      t.h.last().receive(request(2, "conv-9", "external-write"));
    });
    await told();
    expect(alert()).toBe(
      "需要核准 2 張：執行腳本 s1，影響read，不連線；執行腳本 s2，影響寫外部，不連線。預設焦點在拒絕按鈕。",
    );
    t.unmount();
  });
});

test("the decision of a card not shown is not sent, whoever calls it (11)", async () => {
  // The buttons of a card not shown are not in the page; App's decide also refuses it, should a
  // stale handler be called. Reached here through the shown card's own handler, kept and called
  // after another card is shown.
  const t = await dock(1, 2);
  const stale = t.button("approve") as HTMLButtonElement;
  // Taken while it is in the page: React drops it from the node once the card goes.
  const key = Object.keys(stale).find((k) => k.startsWith("__reactProps"));
  const onClick = (stale as unknown as Record<string, { onClick?: (e: unknown) => void }>)[
    key ?? ""
  ]?.onClick;
  expect(onClick).toBeTypeOf("function");
  await t.go("next");
  expect(stale.isConnected).toBe(false);
  await act(async () =>
    onClick?.({ preventDefault: vi.fn(), stopPropagation: vi.fn(), currentTarget: stale }),
  );
  expect(t.decisions()).toEqual([]);
  t.unmount();
});
