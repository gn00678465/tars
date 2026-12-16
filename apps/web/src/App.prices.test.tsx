// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, test } from "vite-plus/test";
import { App } from "./App.tsx";
import { render } from "./render.ts";
import { server, socketHarness } from "./testing.ts";

afterEach(() => {
  document.body.innerHTML = "";
});

test("F2, F3: the status sheet says the list's date; ⋯ then says the model whose price needs confirming", async () => {
  const h = socketHarness();
  const { root, unmount } = await render(<App socket={h.socket} now={h.now} />);
  await act(async () => h.last().ready());
  const status = (extra: object) =>
    server("status", {
      now: 1,
      providers: [],
      pricesWarn: false,
      pendingApprovals: 0,
      turnRunning: false,
      notify: "ok",
      ...extra,
    });
  await act(async () => {
    h.last().receive(server("relay.status", { online: true }));
    h.last().receive(status({}));
    h.last().receive(
      server("models.result", {
        models: [],
        updatedAt: "2026-11-19",
        catalog: [
          {
            provider: "anthropic",
            id: "claude-opus-4-1",
            label: "Claude Opus 4.1",
            status: "active",
          },
        ],
      }),
    );
  });
  const more = () =>
    root.querySelector('[aria-label="開啟系統狀態與花費面板"]') as HTMLButtonElement;
  const reason = () => document.getElementById(more().getAttribute("aria-describedby") ?? "");
  // Nothing to confirm: no warn dot on ⋯.
  expect(more().querySelector(".dot")).toBeNull();
  expect(reason()).toBeNull();
  await act(async () => more().click());
  const sheet = () => document.querySelector(".sheet-panel") as HTMLElement;
  expect(sheet().textContent).toContain("2026-11-19 更新");
  await act(async () =>
    h.last().receive(
      status({
        pricesWarn: true,
        prices: [{ provider: "anthropic", model: "claude-opus-4-1", ageDays: 34, state: "stale" }],
      }),
    ),
  );
  expect(more().querySelector(".dot")?.className).toBe("dot off");
  expect(reason()?.textContent).toBe("Claude Opus 4.1 價目 34 天未確認");
  // The sheet left open says it too, read only.
  expect(sheet().querySelector("h2")?.textContent).toBe("花費、模型清單與價目表（唯讀）");
  expect(sheet().querySelectorAll(".catalog-table tbody tr")).toHaveLength(1);
  expect(sheet().textContent).toContain("Claude Opus 4.1");
  expect(sheet().textContent).toContain("模型啟用、單價與額度只能在本機終端修改");
  unmount();
});
