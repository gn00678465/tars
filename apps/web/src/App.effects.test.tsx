// @vitest-environment jsdom
// 特效設定 through the whole page: the sidebar's entry, the page in the workspace, its preview.
import { act } from "react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { App } from "./App.tsx";
import { fake2d, fakeFrames } from "./halo/fake.ts";
import { render } from "./render.ts";
import { server, socketHarness } from "./testing.ts";

afterEach(() => {
  document.body.innerHTML = "";
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const byText = (t: string) =>
  [...document.body.querySelectorAll("button")].find((b) => b.textContent?.trim() === t);
const entry = () => byText("特效設定") as HTMLButtonElement;

/** Lets the lazy chunks arrive and React draw them. */
const settle = async () => {
  await act(async () => {
    await import("./components/settings/EffectsPage.tsx");
    await import("./halo/engine.ts");
  });
  await act(async () => new Promise((res) => setTimeout(res, 0)));
};

async function page(online = true) {
  const h = socketHarness();
  const r = await render(<App socket={h.socket} now={h.now} />);
  if (online) {
    await act(async () => h.last().ready());
    await act(async () =>
      h.last().receive(server("relay.status", { online: true, localSince: 1 })),
    );
  }
  return { h, ...r };
}

test("the sidebar's 特效設定 opens the page in the workspace, and 新對話 leaves it", async () => {
  await page();
  expect(entry().closest('nav[aria-label="主要導覽"]')).not.toBeNull();
  expect(entry().getAttribute("aria-current")).toBeNull();
  await act(async () => entry().click());
  await settle();
  const main = document.body.querySelector("main.fx-page") as HTMLElement;
  expect(document.getElementById(main.getAttribute("aria-labelledby") ?? "")?.textContent).toBe(
    "特效設定",
  );
  expect(entry().getAttribute("aria-current")).toBe("page");
  expect(document.body.querySelector(".top-bar")).toBeNull();
  expect(document.body.querySelector('textarea[aria-label="訊息"]')).toBeNull();
  await act(async () => (byText("新對話") as HTMLButtonElement).click());
  expect(document.body.querySelector("main.fx-page")).toBeNull();
  expect(document.body.querySelector(".top-bar")).not.toBeNull();
  expect(entry().getAttribute("aria-current")).toBeNull();
});

test("the page is there before the local end answers: the settings live in this browser", async () => {
  await page(false);
  await act(async () => entry().click());
  await settle();
  expect(document.body.querySelector("main.fx-page")).not.toBeNull();
});

test("預覽 plays the halo over the app, with the colour picked", async () => {
  fake2d();
  const frames = fakeFrames();
  await page();
  const shell = document.body.querySelector(".app-shell") as HTMLElement;
  const canvases = [...shell.querySelectorAll(":scope > canvas.halo-canvas")];
  expect(canvases).toHaveLength(2);
  await act(async () => entry().click());
  await settle();
  const star = [...document.body.querySelectorAll("label.fx-choice")]
    .find((l) => l.querySelector(".fx-name")?.textContent === "星芒")
    ?.querySelector("input") as HTMLInputElement;
  await act(async () => star.click());
  await act(async () => (byText("預覽") as HTMLButtonElement).click());
  await settle();
  expect(shell.dataset.haloPalette).toBe("spark");
  expect(canvases.filter((c) => !(c as HTMLCanvasElement).hidden)).toHaveLength(1);
  frames.run(0, 1008);
  expect(canvases.every((c) => (c as HTMLCanvasElement).hidden)).toBe(true);
  expect(shell.classList.contains("halo-active")).toBe(false);
});
