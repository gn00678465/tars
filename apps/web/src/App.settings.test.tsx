// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { App, MIC_AFTER_HALO_MS } from "./App.tsx";
import { VOICE_STATUS } from "./app-harness.tsx";
import { installFakeAudio, removeFakeAudio } from "./voice/fake-audio.ts";
import { fake2d, fakeFrames } from "./halo/fake.ts";
import { render } from "./render.ts";
import { EFFECTS_KEY } from "./settings/effects.ts";
import { server, socketHarness } from "./testing.ts";
import { LIST, STATUS } from "./wiki/fixtures.ts";

afterEach(() => {
  removeFakeAudio();
  document.body.innerHTML = "";
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const byText = (t: string) =>
  [...document.body.querySelectorAll("button")].find((b) => b.textContent?.trim() === t);
const entry = () => byText("設定") as HTMLButtonElement;
const domains = () =>
  [...document.querySelectorAll("main.set-page section h2")].map((h) => h.textContent);

const drill = async (name: string) => {
  const row = [...document.querySelectorAll<HTMLButtonElement>("main.set-page .set-row")].find(
    (b) => b.querySelector(".set-name")?.textContent === name,
  );
  await act(async () => row?.click());
};

const settle = async () => {
  await act(async () => {
    await import("./components/settings/SettingsPage.tsx");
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

test("the sidebar's 設定 opens the page in the workspace, and 新對話 leaves it", async () => {
  await page();
  expect(entry().closest('nav[aria-label="主要導覽"]')).not.toBeNull();
  expect(entry().getAttribute("aria-current")).toBeNull();
  await act(async () => entry().click());
  await settle();
  const main = document.body.querySelector("main.set-page") as HTMLElement;
  expect(document.getElementById(main.getAttribute("aria-labelledby") ?? "")?.textContent).toBe(
    "設定",
  );
  expect(entry().getAttribute("aria-current")).toBe("page");
  expect(document.body.querySelector(".top-bar")).toBeNull();
  expect(document.body.querySelector('textarea[aria-label="訊息"]')).toBeNull();
  await act(async () => (byText("新對話") as HTMLButtonElement).click());
  expect(document.body.querySelector("main.set-page")).toBeNull();
  expect(document.body.querySelector(".top-bar")).not.toBeNull();
  expect(entry().getAttribute("aria-current")).toBeNull();
});

test("the page is there before the local end answers: the settings live in this browser", async () => {
  await page(false);
  await act(async () => entry().click());
  await settle();
  expect(document.body.querySelector("main.set-page")).not.toBeNull();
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
  await drill("主題設定");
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

const widthIs = (width: number) =>
  vi.stubGlobal("matchMedia", (q: string) => ({
    matches: width <= Number(/max-width: (\d+)px/.exec(q)?.[1]),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));

test.each([375, 767, 768, 1023])(
  "at %ipx 設定 and its pages keep ☰ for the drawer, and ← 設定 leads back to 設定",
  async (width) => {
    widthIs(width);
    await page();
    const menu = () => document.querySelector<HTMLElement>('[aria-label="展開對話列表"]');
    await act(async () => menu()?.click());
    await act(async () => entry().click());
    await settle();
    expect(domains()).toEqual(["偏好設定", "項目"]);
    expect(menu()?.closest("main.set-page")).not.toBeNull();
    await drill("主題設定");
    expect(domains()).toEqual(["光環特效"]);
    expect(document.activeElement?.textContent).toBe("主題設定");
    expect(menu()?.closest("main.set-page")).not.toBeNull();
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="回到設定"]')?.click(),
    );
    expect(domains()).toEqual(["偏好設定", "項目"]);
  },
);

test.each([1024, 1440])("at %ipx the sidebar stays, so 設定 offers no ☰", async (width) => {
  widthIs(width);
  await page();
  await act(async () => entry().click());
  await settle();
  expect(domains()).toEqual(["偏好設定", "項目"]);
  expect(document.body.querySelector('[aria-label="展開對話列表"]')).toBeNull();
});

test("only the two preferences are said to be in this browser; without byok no provider is offered", async () => {
  await page();
  await act(async () => entry().click());
  await settle();
  const names = [...document.querySelectorAll("main.set-page .set-name")].map((n) => n.textContent);
  expect(names).toEqual(["主題設定", "語音輸入", "Skills"]);
  const notes = [...document.querySelectorAll("main.set-page section")].map((x) =>
    x.textContent?.includes("只存在這個瀏覽器"),
  );
  expect(notes).toEqual([true, false]);
});

test("opened from Knowledge, a page picked in the sidebar or 回到對話 leaves it", async () => {
  const { h } = await page();
  const asked = (kind: string) =>
    h
      .last()
      .messages()
      .findLast((m) => m.kind === kind)?.id;
  await act(async () =>
    h.last().receive(server("wiki.status.result", STATUS, { re: asked("wiki.status") })),
  );
  await act(async () => (byText("Knowledge") as HTMLButtonElement).click());
  await act(async () =>
    h.last().receive(server("wiki.list.result", LIST, { re: asked("wiki.list") })),
  );
  const fx = () => document.body.querySelector("main.set-page");
  await act(async () => entry().click());
  await settle();
  expect(fx()).not.toBeNull();
  await act(async () => (document.querySelector('button[title="王小明"]') as HTMLElement).click());
  expect(fx()).toBeNull();
  await act(async () => entry().click());
  await settle();
  expect(fx()).not.toBeNull();
  await act(async () => (byText("回到對話") as HTMLButtonElement).click());
  expect(fx()).toBeNull();
  expect(document.body.querySelector(".top-bar")).not.toBeNull();
});

test("a colour picked in another tab is the one checked here and the one 預覽 plays", async () => {
  fake2d();
  fakeFrames();
  await page();
  await act(async () => entry().click());
  await settle();
  await drill("主題設定");
  await act(async () => {
    const newValue = JSON.stringify({ palette: "spark" });
    localStorage.setItem(EFFECTS_KEY, newValue);
    window.dispatchEvent(
      new StorageEvent("storage", { key: EFFECTS_KEY, newValue, storageArea: localStorage }),
    );
  });
  await act(async () => (byText("預覽") as HTMLButtonElement).click());
  await settle();
  const checked = document.querySelector<HTMLInputElement>(".set-page input:checked")?.value;
  expect(checked).toBe("spark");
  expect((document.querySelector(".app-shell") as HTMLElement).dataset.haloPalette).toBe("spark");
});

test("at 1024px with the sidebar folded, the page offers the chat's 展開對話列表, and the sidebar then leads back", async () => {
  widthIs(1024);
  await page();
  await act(async () => entry().click());
  await settle();
  await act(async () =>
    (document.querySelector('[aria-label="收合側邊欄"]') as HTMLButtonElement).click(),
  );
  expect(document.body.querySelector('[aria-label="收合側邊欄"]')).toBeNull();
  await act(async () =>
    (
      document.querySelector('main.set-page [aria-label="展開對話列表"]') as HTMLButtonElement
    ).click(),
  );
  expect(document.body.querySelector('[aria-label="收合側邊欄"]')).not.toBeNull();
  expect(document.body.querySelector('main.set-page [aria-label="展開對話列表"]')).toBeNull();
  await act(async () => (byText("新對話") as HTMLButtonElement).click());
  expect(document.body.querySelector("main.set-page")).toBeNull();
  expect(document.body.querySelector(".top-bar")).not.toBeNull();
});

test("the microphone plays the halo, asks for the microphone once it has swept past, and starts in the transcription mode picked here", async () => {
  fake2d();
  fakeFrames();
  localStorage.setItem(EFFECTS_KEY, JSON.stringify({ transcription: "VERBATIM" }));
  const audio = installFakeAudio();
  const { h } = await page();
  await act(async () => h.last().receive(server("status", VOICE_STATUS)));
  await settle();
  const canvases = [...document.body.querySelectorAll(".app-shell > canvas.halo-canvas")];
  expect(canvases.every((c) => (c as HTMLCanvasElement).hidden)).toBe(true);
  const mic = document.querySelector<HTMLButtonElement>('button[aria-label="語音輸入"]');
  await act(async () => mic?.click());
  await settle();
  expect(
    h
      .last()
      .messages()
      .findLast((m) => m.kind === "voice.start")?.p,
  ).toEqual({
    mode: "VERBATIM",
  });
  expect(canvases.filter((c) => !(c as HTMLCanvasElement).hidden)).toHaveLength(1);
  expect(audio.micRequests).toHaveLength(0);
  await act(async () => new Promise((res) => setTimeout(res, MIC_AFTER_HALO_MS)));
  expect(audio.micRequests).toHaveLength(1);
});
