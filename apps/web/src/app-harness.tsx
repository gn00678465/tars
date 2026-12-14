// The App test harness shared by App.reload.test.tsx and App.arrival.test.tsx: the page loaded on
// a fake socket, with two conversations listed, and its composer.
import type { ServerMessage } from "@tars/protocol";
import { act } from "react";
import { App } from "./App.tsx";
import { render } from "./render.ts";
import { drag, server, socketHarness, touch } from "./testing.ts";

export const A = "0a1b2c3d-0000-4000-8000-00000000000a";
export const B = "0a1b2c3d-0000-4000-8000-00000000000b";
export const conv = (id: string, title: string) => ({
  id,
  title,
  provider: "anthropic",
  model: "m",
  updatedAt: 1,
});

/** The page loaded: hello, the relay online, two conversations listed. */
export async function load() {
  const h = socketHarness();
  const r = await render(<App socket={h.socket} now={h.now} micDelayMs={0} />);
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

export const X = "0a1b2c3d-0000-4000-8000-000000000009";
export const VOICE_STATUS = {
  now: 1,
  providers: [],
  pricesWarn: false,
  pendingApprovals: 0,
  turnRunning: false,
  notify: "ok",
  voice: { ready: true },
};

export async function drafted() {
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

export const press = (p: Awaited<ReturnType<typeof drafted>>) =>
  act(async () =>
    p.root.querySelector<HTMLButtonElement>('button[aria-label="語音輸入"]')?.click(),
  );
export const box = (p: Awaited<ReturnType<typeof drafted>>) =>
  p.root.querySelector("textarea")?.value;
