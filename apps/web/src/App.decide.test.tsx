// @vitest-environment jsdom
// Two cards of the open conversation waiting, both in the dock behind its pager: a second press
// soon after the first must not decide the other card, which the user has not read. A fast local
// end answers before the second click of a double click, or a second Enter, and the other card
// takes the first's place under the hand (p4_review.md 5, 6). jsdom lays nothing out, so the
// second press is sent to the button it would land on.
import { act } from "react";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { App } from "./App.tsx";
import { render } from "./render.ts";
import { server, socketHarness } from "./testing.ts";

afterEach(() => {
  document.body.innerHTML = "";
});

const CONVS = ["conv-1", "conv-2", "conv-3"].map((id, i) => ({
  id,
  title: `對話 ${i + 1}`,
  provider: "anthropic",
  model: "claude-sonnet-5-5",
  updatedAt: 1_000 - i,
}));

const request = (id: string, conv: string) =>
  server("approval.request", {
    approval: {
      approvalId: id,
      conv,
      hash: id.slice(-1).repeat(64),
      action: "run_script",
      script: `s-${id}`,
      version: "v1",
      summary: "做一件事",
      effects: "read",
      domains: [],
      secret: null,
      argv: [],
      expiresAt: 600_000,
    },
  });

/** The page open on 對話 3, with the cards of `ids` from it, all come in one task. */
async function waiting(...ids: string[]) {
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
        b.textContent?.startsWith("對話 3"),
      ) as HTMLButtonElement
    ).click(),
  );
  await act(async () => {
    for (const id of ids) h.last().receive(request(id, "conv-3"));
  });
  /** The card in the dock's page: only the one shown is there. */
  const card = () => r.root.querySelector<HTMLElement>("section.dock article.approval");
  const shown = () => card()?.querySelector(".csub")?.textContent?.split(" @")[0];
  // A click on a disabled one does nothing.
  const press = (which: "approve" | "deny") =>
    act(async () => {
      const b = card()?.querySelector<HTMLButtonElement>(
        which === "deny" ? ".btn.deny" : ".split .act",
      );
      if (b === null || b === undefined) throw new Error(`no ${which} button`);
      b.click();
    });
  const decisions = () =>
    h
      .last()
      .messages()
      .filter((m) => m.kind === "approval.decide")
      .map((m) => {
        const p = m.p as { approvalId: string; decision: string };
        return `${p.decision}@${p.approvalId}`;
      });
  /** A fast local end: the decision acked and settled at once. */
  const settle = (id: string, state: "approved" | "denied") =>
    act(async () => {
      const sent = h
        .last()
        .messages()
        .findLast((m) => m.kind === "approval.decide");
      h.last().receive({ ...server("ack", {}), re: sent?.id });
      h.last().receive(server("approval.resolved", { approvalId: id, state, via: "remote" }));
    });
  /** The card as drawn: a press held back must leave it as it was, to the byte. */
  const html = () => card()?.innerHTML;
  return { h, ...r, card, shown, press, decisions, settle, html };
}

const two = () => waiting("approval-1", "approval-2");

describe("two cards of the open conversation waiting, in the dock", () => {
  test("both are in the dock behind the pager, none in the thread; the first decided keeps the focus on its frame", async () => {
    const t = await two();
    expect(t.root.querySelector(".dock .pager .num")?.textContent).toBe("1／2");
    expect(t.root.querySelector(".thread-scroll article.approval")).toBeNull();
    // Behind the pager no card takes the focus by itself; a click puts it on the button.
    t.card()?.querySelector<HTMLButtonElement>(".btn.deny")?.focus();
    await t.press("deny");
    expect(document.activeElement).toBe(t.root.querySelector(".dock-page"));
    // Its result in, the second card is put in its place: the frame keeps the focus.
    await t.settle("approval-1", "denied");
    expect(t.shown()).toBe("s-approval-2");
    expect(t.root.querySelector(".dock-page")?.contains(document.activeElement)).toBe(true);
    t.unmount();
  });

  test.each([0, 60, 150, 300, 700, 900, 999])(
    "a double click: the second, %i ms on, lands on the other card put in the first's place and is not sent",
    async (gap) => {
      const t = await two();
      await t.press("approve");
      await t.settle("approval-1", "approved");
      await act(async () => t.h.advance(gap));
      expect(t.shown()).toBe("s-approval-2");
      const before = t.html();
      await t.press("approve");
      expect(t.decisions()).toEqual(["approved@approval-1"]);
      // Nothing about the second card changed: it waits, and can be decided.
      expect(t.html()).toBe(before);
      t.unmount();
    },
  );

  test("a second Enter goes to the focused element, on the other card now: not sent", async () => {
    const t = await two();
    await t.press("deny");
    await t.settle("approval-1", "denied");
    await act(async () => t.h.advance(30));
    const before = t.html();
    await act(async () => (document.activeElement as HTMLElement).click());
    expect(t.decisions()).toEqual(["denied@approval-1"]);
    expect(t.html()).toBe(before);
    t.unmount();
  });

  test("a press held back starts the wait again: 999 ms after it, still held; 1000 ms, sent", async () => {
    const t = await two();
    await t.press("approve");
    await t.settle("approval-1", "approved");
    await act(async () => t.h.advance(100));
    await t.press("approve");
    await act(async () => t.h.advance(999));
    await t.press("approve");
    expect(t.decisions()).toEqual(["approved@approval-1"]);
    await act(async () => t.h.advance(1000));
    await t.press("approve");
    expect(t.decisions()).toEqual(["approved@approval-1", "approved@approval-2"]);
    t.unmount();
  });

  test("five presses 330 ms apart, or Enter held (a press each 33 ms for 1.5 s): only the first card", async () => {
    const t = await two();
    await t.press("approve");
    await t.settle("approval-1", "approved");
    for (let i = 0; i < 4; i++) {
      await act(async () => t.h.advance(330));
      await t.press("approve");
    }
    expect(t.decisions()).toEqual(["approved@approval-1"]);
    t.unmount();
    const u = await two();
    u.card()?.querySelector<HTMLButtonElement>(".btn.deny")?.focus();
    for (let i = 0; i < 45; i++) {
      await act(async () => u.h.advance(33));
      await act(async () => (document.activeElement as HTMLElement).click());
      // The local end answers within the hold.
      if (i === 3) await u.settle("approval-1", "denied");
    }
    expect(u.decisions()).toEqual(["denied@approval-1"]);
    u.unmount();
  });

  test("the focus moves without scrolling: the dock is always in sight above the composer", async () => {
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    const t = await waiting("approval-1");
    // One card alone takes the focus, on its deny.
    expect(document.activeElement?.textContent).toBe("拒絕（預設）");
    expect(focus.mock.calls.at(-1)).toEqual([{ preventScroll: true }]);
    await t.press("approve");
    expect(document.activeElement).toBe(t.root.querySelector(".dock-page"));
    expect(focus.mock.calls.at(-1)).toEqual([{ preventScroll: true }]);
    focus.mockRestore();
    t.unmount();
  });

  test("the same card again, soon after, is not held back (a decision refused may go again)", async () => {
    const t = await two();
    await t.press("approve");
    const sent = t.h
      .last()
      .messages()
      .findLast((m) => m.kind === "approval.decide");
    await act(async () =>
      t.h.last().receive({ ...server("nack", { reason: "busy" }), re: sent?.id }),
    );
    await act(async () => t.h.advance(100));
    expect(t.shown()).toBe("s-approval-1");
    await t.press("approve");
    expect(t.decisions()).toEqual(["approved@approval-1", "approved@approval-1"]);
    t.unmount();
  });
});
