// @vitest-environment jsdom
import type { WireStatus } from "@tars/protocol";
import type { ComponentProps } from "react";
import { expect, test } from "vite-plus/test";
import { button, render } from "../render.ts";
import { type State, initial } from "../state.ts";
import { press } from "../testing.ts";
import { OfflineBanner } from "./OfflineBanner.tsx";
import { TopBar } from "./StatusBar.tsx";

const ONLINE: State = { ...initial, connection: "open", relay: { online: true } };

async function topBar(extra: Partial<ComponentProps<typeof TopBar>> = {}) {
  const asked: string[] = [];
  const r = await render(
    <TopBar
      state={ONLINE}
      title="週末閱讀筆記歸檔"
      onMenu={() => asked.push("menu")}
      onMore={() => asked.push("more")}
      moreOpen={false}
      {...extra}
    />,
  );
  return { ...r, asked };
}

const dot = (root: HTMLElement) => root.querySelector('.top-bar [role="img"]') as HTMLElement;

test("T127: the status dot is ok online and warn offline, named 本機離線", async () => {
  const on = await topBar();
  expect([dot(on.root).className, dot(on.root).getAttribute("aria-label")]).toEqual([
    "dot",
    "本機在線",
  ]);
  on.unmount();
  // The local end gone, as the relay says; and the page's own connection dropped.
  for (const state of [
    { ...ONLINE, relay: { online: false, lastSeenAt: 1 } },
    { ...ONLINE, connection: "offline" as const, reconnect: 2 },
  ]) {
    const off = await topBar({ state });
    expect([dot(off.root).className, dot(off.root).getAttribute("aria-label")]).toEqual([
      "dot off",
      "本機離線",
    ]);
    off.unmount();
  }
  // The first connect is not yet a warning.
  const first = await topBar({ state: initial });
  expect([dot(first.root).className, dot(first.root).getAttribute("aria-label")]).toEqual([
    "dot idle",
    "連線中",
  ]);
});

test("T127: the banner says when the connection dropped, in HH:MM, and 重新連線 reconnects now", async () => {
  const at = Date.UTC(2026, 11, 4, 6, 18);
  let reconnects = 0;
  const { root } = await render(
    <OfflineBanner since={at} timeZone="Asia/Taipei" onReconnect={() => reconnects++} />,
  );
  expect(root.querySelector(".offline-banner span")?.textContent).toBe(
    "無法連線至本機端的 tars 服務（14:18 中斷）",
  );
  await press(button(root, "重新連線"));
  expect(reconnects).toBe(1);
  const utc = await render(<OfflineBanner since={at} timeZone="UTC" onReconnect={() => {}} />);
  expect(utc.root.textContent).toContain("（06:18 中斷）");
});

test("☰ opens the sidebar and carries the dot; without it (the sidebar shown) neither is drawn", async () => {
  const { root, asked, unmount } = await topBar();
  await press(root.querySelector('[aria-label="展開對話列表"]') as HTMLElement);
  expect(asked).toEqual(["menu"]);
  unmount();
  const desk = await topBar({ onMenu: undefined, sub: "Sonnet 5.5 · med" });
  expect(desk.root.querySelector('[aria-label="展開對話列表"]')).toBeNull();
  expect(dot(desk.root)).toBeNull();
  expect(desk.root.querySelector(".title")?.textContent).toBe("週末閱讀筆記歸檔Sonnet 5.5 · med");
});

test("⋯ opens the status sheet, with a warn dot and the reason when spending needs a look", async () => {
  const { root, asked, unmount } = await topBar();
  const more = root.querySelector('[aria-label="開啟系統狀態與花費面板"]') as HTMLElement;
  expect(more.getAttribute("aria-haspopup")).toBe("dialog");
  expect(more.querySelector(".dot")).toBeNull();
  await press(more);
  expect(asked).toEqual(["more"]);
  unmount();
  const status = {
    providers: [
      { name: "anthropic", spentUsd: 85, quotaUsd: 100, warnUsd: 80, stopUsd: 95, stopped: false },
    ],
    pricesWarn: false,
  } as unknown as WireStatus;
  const warned = await topBar({ state: { ...ONLINE, status } });
  const m = warned.root.querySelector('[aria-label="開啟系統狀態與花費面板"]') as HTMLElement;
  expect(m.querySelector(".dot")?.className).toBe("dot off");
  const reason = document.getElementById(m.getAttribute("aria-describedby") ?? "");
  expect(reason?.textContent).toBe("Anthropic 已用 85%");
});

test("the top bar no longer carries 以另一個模型接續 or the context ring", async () => {
  const { root } = await topBar({ state: { ...ONLINE, conv: "c1" } as State });
  expect(root.textContent).not.toContain("以另一個模型接續");
  expect(root.querySelector(".context-ring, [aria-label^='context']")).toBeNull();
});

test("an expired login or the page behind the protocol: the bar offers the reload", async () => {
  const expired = await topBar({ state: { ...ONLINE, connection: "auth_expired" } });
  expect(button(expired.root, "重新登入")).not.toBeNull();
  expired.unmount();
  const behind = await topBar({ state: { ...ONLINE, connection: "version", need: "client" } });
  expect(button(behind.root, "重新載入")).not.toBeNull();
});
