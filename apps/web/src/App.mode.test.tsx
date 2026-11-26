// @vitest-environment jsdom
// M5 story 3: the page's Auto/Manual approval mode. The local end holds it and says it in status.
import { act } from "react";
import { afterEach, expect, test } from "vite-plus/test";
import { App } from "./App.tsx";
import { AUTO_RULE } from "./components/StatusBar.tsx";
import { render } from "./render.ts";
import { server, socketHarness } from "./testing.ts";

afterEach(() => {
  document.body.innerHTML = "";
});

const STATUS = {
  now: 1,
  providers: [],
  pricesWarn: false,
  pendingApprovals: 0,
  turnRunning: false,
  notify: "ok",
};

async function page(mode?: "manual" | "auto") {
  const h = socketHarness();
  const r = await render(<App socket={h.socket} now={h.now} />);
  await act(async () => h.last().ready());
  const receive = (m: unknown) => act(async () => h.last().receive(m));
  await receive(server("relay.status", { online: true }));
  await receive(server("status", mode === undefined ? STATUS : { ...STATUS, approvalMode: mode }));
  const sent = (kind: string) =>
    h
      .last()
      .messages()
      .filter((m) => m.kind === kind);
  const openSheet = () =>
    act(async () =>
      (r.root.querySelector('[aria-label="開啟系統狀態與花費面板"]') as HTMLButtonElement).click(),
    );
  const switches = () =>
    [...document.querySelectorAll<HTMLButtonElement>(".approval-mode button")].map((b) => [
      b.textContent,
      b.getAttribute("aria-pressed"),
    ]);
  return { ...r, receive, sent, openSheet, switches };
}

test("a local end that does not say the mode: no switch and no mark", async () => {
  const p = await page();
  await p.openSheet();
  expect(document.querySelector(".approval-mode")).toBeNull();
  expect(p.root.querySelector(".composer-mode")).toBeNull();
  p.unmount();
});

test("Manual: the switch says Manual, the composer has no mark", async () => {
  const p = await page("manual");
  expect(p.root.querySelector(".composer-mode")).toBeNull();
  await p.openSheet();
  expect(p.switches()).toEqual([
    ["Manual", "true"],
    ["Auto", "false"],
  ]);
  p.unmount();
});

test("Auto is said in words beside the composer, and the sheet says the rule: writing outside still asks", async () => {
  const p = await page("auto");
  expect(p.root.querySelector(".composer-mode")?.textContent).toBe("核准模式：Auto");
  await act(async () => (p.root.querySelector(".composer-mode") as HTMLButtonElement).click());
  expect(p.switches()).toEqual([
    ["Manual", "false"],
    ["Auto", "true"],
  ]);
  expect(AUTO_RULE).toBe(
    "Auto：同一對話內已核准過的相同動作不再詢問；寫到外部或使用金鑰的動作仍會詢問",
  );
  expect(document.body.textContent).toContain(AUTO_RULE);
  p.unmount();
});

test("a switch sends approval.mode; the page shows what the local end's status says, not its own guess", async () => {
  const p = await page("manual");
  await p.openSheet();
  const auto = [...document.querySelectorAll<HTMLButtonElement>(".approval-mode button")][1];
  await act(async () => auto?.click());
  expect(p.sent("approval.mode").map((m) => m.p)).toEqual([{ mode: "auto" }]);
  // Not yet: only status moves it.
  expect(p.switches()[1]?.[1]).toBe("false");
  await p.receive(server("status", { ...STATUS, approvalMode: "auto" }));
  expect(p.switches()[1]?.[1]).toBe("true");
  expect(p.root.querySelector(".composer-mode")).not.toBeNull();
  // Pressing the mode already on sends nothing.
  await act(async () =>
    [...document.querySelectorAll<HTMLButtonElement>(".approval-mode button")][1]?.click(),
  );
  expect(p.sent("approval.mode")).toHaveLength(1);
  p.unmount();
});
