// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { App } from "./App.tsx";
import { render } from "./render.ts";
import { frame, press, server, socketHarness } from "./testing.ts";

/** Whether the window is a phone's width now; every max-width query answers by it. */
let narrow = false;
const listeners = new Set<() => void>();
beforeEach(() => {
  narrow = false;
  listeners.clear();
  vi.stubGlobal("matchMedia", (q: string) => ({
    get matches() {
      return narrow && /max-width/.test(q);
    },
    addEventListener: (_: string, l: () => void) => void listeners.add(l),
    removeEventListener: (_: string, l: () => void) => void listeners.delete(l),
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

/**
 * What a modal left behind on the page once nothing is open: inert or aria-hidden on a part of the
 * page holding controls. Icons and the scroller's spacer are hidden, and 捲到最新訊息 is inert
 * while the thread is at its end, by design.
 */
const leftHidden = () =>
  [...document.querySelectorAll('[aria-hidden="true"], [inert], [data-base-ui-inert]')]
    .filter(
      (e) =>
        !e.matches('[data-slot="message-scroller-button"]') &&
        (e.getAttribute("aria-hidden") !== "true" ||
          e.parentElement === document.body ||
          e.querySelector("button, textarea") !== null),
    )
    .map((e) => e.outerHTML.slice(0, 80));

test("T122 the status sheet open as the window crosses the phone width: it closes, nothing left aria-hidden or inert; it opens again", async () => {
  const h = socketHarness();
  const { root, unmount } = await render(<App socket={h.socket} now={h.now} />);
  await act(async () => h.last().ready());
  await act(async () => h.last().receive(server("relay.status", { online: true })));
  const more = () =>
    root.querySelector('[aria-label="開啟系統狀態與花費面板"]') as HTMLButtonElement;
  await press(more());
  await frame();
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  // The check below sees what a modal does: open, it hides the page.
  expect(leftHidden()).not.toEqual([]);
  await act(async () => {
    narrow = true;
    for (const l of listeners) l();
  });
  await frame();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(more().getAttribute("aria-expanded")).toBe("false");
  expect(leftHidden()).toEqual([]);
  await press(more());
  await frame();
  const sheet = document.querySelector('[role="dialog"]');
  expect(sheet?.textContent).toContain("花費、模型清單與價目表（唯讀）");
  expect(sheet?.contains(document.activeElement)).toBe(true);
  unmount();
});
