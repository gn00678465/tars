// @vitest-environment jsdom
// M5 story 3: the page's Auto/Manual approval mode. The local end holds it and says it in status;
// the page switches it from one menu, right of the model in the composer's toolbar.
import { act } from "react";
import { afterEach, beforeAll, expect, test } from "vite-plus/test";
import { App } from "./App.tsx";
import { MODES } from "./components/RunSetupMenus.tsx";
import { render } from "./render.ts";
import { frame, server, socketHarness } from "./testing.ts";

const media = window.matchMedia;
// The composer's menus come by import() (RunSetup.tsx), fetched once the page is up; here before
// any test, so a menu opened at once has them, as it does in a page that has been up a moment.
beforeAll(async () => {
  await import("./components/RunSetupMenus.tsx");
});

afterEach(() => {
  document.body.innerHTML = "";
  window.matchMedia = media;
});

const STATUS = {
  now: 1,
  providers: [],
  pricesWarn: false,
  pendingApprovals: 0,
  turnRunning: false,
  notify: "ok",
};
const MODELS = [
  {
    provider: "anthropic",
    id: "model-a",
    label: "Model A",
    isDefault: true,
    effortLevels: ["low", "medium", "high"],
    defaultEffort: "medium",
  },
];
const RULE =
  "同一對話內已核准過的相同動作、以及你在設定檔列出的唯讀子指令不再詢問；其他寫到外部或使用金鑰的動作仍會詢問";

async function page(mode?: "manual" | "auto", phone = false) {
  if (phone)
    window.matchMedia = ((q: string) => ({
      matches: true,
      media: q,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
  const h = socketHarness();
  const r = await render(<App socket={h.socket} now={h.now} />);
  await act(async () => h.last().ready());
  const asked = h
    .last()
    .messages()
    .find((m) => m.kind === "models.get");
  const receive = (m: unknown) => act(async () => h.last().receive(m));
  await receive(server("relay.status", { online: true }));
  await receive(server("models.result", { models: MODELS }, { re: asked?.id ?? "" }));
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
  const modeButton = () => r.root.querySelector<HTMLButtonElement>(".mode-anchor .run-seg");
  const open = async () => {
    await act(async () => modeButton()?.click());
    await frame();
  };
  const items = () =>
    [
      ...document.querySelectorAll<HTMLElement>(
        '[aria-label="核准模式（所有裝置共用）"] [role=menuitemradio]',
      ),
    ].map((b) => [b.textContent, b.getAttribute("aria-checked")]);
  return { ...r, receive, sent, openSheet, modeButton, open, items };
}

test("a local end that does not say the mode: no mode menu, no switch, no mark", async () => {
  const p = await page();
  expect(p.modeButton()).toBeNull();
  await p.openSheet();
  expect(document.querySelector(".approval-mode")).toBeNull();
  expect(p.root.querySelector(".composer-mode")).toBeNull();
  p.unmount();
});

test("the mode is one menu, right after the model's button; the status sheet has no switch and the composer no mark", async () => {
  const p = await page("manual");
  const toolbar = [
    ...(p.root.querySelector(".composer-toolbar")?.querySelectorAll("button") ?? []),
  ];
  // Left to right: the model with its effort, the mode, then (far right) send.
  expect(toolbar.map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual([
    "模型 Model A，推理強度 中",
    "核准模式：Manual",
    "送出",
  ]);
  expect(p.root.querySelector(".run-setup")?.getAttribute("aria-label")).toBe(
    "模型與推理強度、核准模式",
  );
  expect(p.root.querySelector(".composer-mode")).toBeNull();
  await p.openSheet();
  expect(document.querySelector(".approval-mode")).toBeNull();
  p.unmount();
});

test("Auto is said in words on the button; its menu says each mode's rule, the one on checked", async () => {
  const p = await page("auto");
  expect([p.modeButton()?.textContent, p.modeButton()?.getAttribute("aria-label")]).toEqual([
    "核准Auto",
    "核准模式：Auto",
  ]);
  await p.open();
  expect(p.items()).toEqual([
    ["Manual每個需要核准的動作都會詢問", "false"],
    [`Auto${RULE}`, "true"],
  ]);
  expect(MODES.find((m) => m.mode === "auto")?.rule).toBe(RULE);
  // The focus starts on the mode in use, as the model menu's does.
  expect(document.activeElement?.getAttribute("aria-checked")).toBe("true");
  p.unmount();
});

test("a pick sends approval.mode; the page shows what the local end's status says, not its own guess", async () => {
  const p = await page("manual");
  await p.open();
  const auto = [...document.querySelectorAll<HTMLElement>("[role=menuitemradio]")][1];
  await act(async () => auto?.click());
  expect(p.sent("approval.mode").map((m) => m.p)).toEqual([{ mode: "auto" }]);
  // Not yet: only status moves it.
  expect(p.modeButton()?.getAttribute("aria-label")).toBe("核准模式：Manual");
  await p.receive(server("status", { ...STATUS, approvalMode: "auto" }));
  expect(p.modeButton()?.getAttribute("aria-label")).toBe("核准模式：Auto");
  // Picking the mode already on sends nothing.
  await p.open();
  await act(async () =>
    [...document.querySelectorAll<HTMLElement>("[role=menuitemradio]")][1]?.click(),
  );
  expect(p.sent("approval.mode")).toHaveLength(1);
  p.unmount();
});

test("away from the local end the mode cannot be switched, and says why", async () => {
  const p = await page("manual");
  await p.receive(server("relay.status", { online: false }));
  expect([p.modeButton()?.disabled, p.modeButton()?.title]).toEqual([
    true,
    "本機端離線，暫時無法切換",
  ]);
  await p.receive(server("relay.status", { online: true }));
  expect(p.modeButton()?.disabled).toBe(false);
  p.unmount();
});

test("a phone: the mode's sheet, each mode a button with aria-pressed and its rule", async () => {
  const p = await page("manual", true);
  await act(async () => p.modeButton()?.click());
  const sheet = document.querySelector("[aria-labelledby=mode-sheet-title]") as HTMLElement;
  expect(sheet.querySelector("h2")?.textContent).toBe("核准模式（所有裝置共用）");
  const rows = () =>
    [...sheet.querySelectorAll<HTMLButtonElement>(".model-option")].map((b) => [
      b.textContent,
      b.getAttribute("aria-pressed"),
    ]);
  expect(rows()).toEqual([
    ["Manual每個需要核准的動作都會詢問", "true"],
    [`Auto${RULE}`, "false"],
  ]);
  await act(async () =>
    [...sheet.querySelectorAll<HTMLButtonElement>(".model-option")][1]?.click(),
  );
  expect(p.sent("approval.mode").map((m) => m.p)).toEqual([{ mode: "auto" }]);
  expect(document.querySelector("[aria-labelledby=mode-sheet-title]")).toBeNull();
  p.unmount();
});
