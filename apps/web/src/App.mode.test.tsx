// @vitest-environment jsdom
// M5 story 3: the page's Auto/Manual approval mode. The local end holds it and says it in status;
// the page switches it from one menu, left of the model in the composer's toolbar. M5-D2: full
// access for one conversation, from the same menu.
import { act } from "react";
import { afterEach, beforeAll, expect, test } from "vite-plus/test";
import { App } from "./App.tsx";
import { MODES } from "./components/RunSetupMenus.tsx";
import { button, render } from "./render.ts";
import { frame, press, server, socketHarness } from "./testing.ts";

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
const MANUAL = MODES.find((m) => m.mode === "manual")?.rule;
const RULE = "這個對話裡你核准過的相同動作，不再出卡";

async function page(
  mode?: "manual" | "auto",
  o: { phone?: boolean; access?: boolean; conv?: boolean } = {},
) {
  if (o.phone === true)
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
  await receive(
    server("status", {
      ...STATUS,
      ...(mode === undefined ? {} : { approvalMode: mode }),
      ...(o.access === true ? { access: true } : {}),
    }),
  );
  if (o.conv === true) {
    await receive(
      server("conv.list.result", {
        convs: [
          { id: "conv-1", title: "甲", provider: "anthropic", model: "model-a", updatedAt: 1 },
        ],
      }),
    );
    await act(async () => (r.root.querySelector(".side-bar .conv") as HTMLButtonElement).click());
    await receive(
      server("conv.snapshot", { epoch: "epoch-1", more: false, items: [] }, { conv: "conv-1" }),
    );
  }
  const sent = (kind: string) =>
    h
      .last()
      .messages()
      .filter((m) => m.kind === kind);
  const openSheet = () =>
    act(async () =>
      (r.root.querySelector('[aria-label="開啟系統狀態與花費面板"]') as HTMLButtonElement).click(),
    );
  const modeButton = () => r.root.querySelector<HTMLButtonElement>(".tools .pill.mode");
  const open = async () => {
    await press(modeButton() as HTMLButtonElement);
    await frame();
  };
  const radios = () => [
    ...document.querySelectorAll<HTMLElement>("[role=radiogroup] [role=radio]"),
  ];
  const items = () => radios().map((b) => [b.textContent, b.getAttribute("aria-checked")]);
  const radio = (name: string) =>
    radios().find((b) => b.querySelector("b")?.textContent === name) as HTMLElement;
  return { ...r, receive, sent, openSheet, modeButton, open, items, radio };
}

test("a local end that does not say the mode: no mode menu, no switch, no mark", async () => {
  const p = await page();
  expect(p.modeButton()).toBeNull();
  await p.openSheet();
  expect(document.querySelector(".approval-mode")).toBeNull();
  expect(p.root.querySelector(".composer-mode")).toBeNull();
  p.unmount();
});

test("the mode is one menu, right before the model's button; the status sheet has no switch and the composer no mark", async () => {
  const p = await page("manual");
  const toolbar = [...(p.root.querySelector(".composer .tools")?.querySelectorAll("button") ?? [])];
  // Left to right: the mode, the model with its effort, then (far right) send.
  expect(toolbar.map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual([
    "核准模式：Manual",
    "模型 Model A，推理強度 med",
    "送出",
  ]);
  expect(p.root.querySelector(".composer-mode")).toBeNull();
  await p.openSheet();
  expect(document.querySelector(".approval-mode")).toBeNull();
  p.unmount();
});

test("Auto is said in words on the button; its menu says each mode's rule, the one on checked", async () => {
  const p = await page("auto");
  expect([p.modeButton()?.textContent, p.modeButton()?.getAttribute("aria-label")]).toEqual([
    "Auto",
    "核准模式：Auto",
  ]);
  await p.open();
  expect(p.items()).toEqual([
    [`Manual${MANUAL}`, "false"],
    [`Auto${RULE}`, "true"],
  ]);
  expect(MODES.find((m) => m.mode === "auto")?.rule).toBe(RULE);
  // Only the mode in use is in the tab order: the focus comes to it, as the model menu's does.
  expect(p.radio("Auto").tabIndex).toBe(0);
  expect(p.radio("Manual").tabIndex).toBe(-1);
  p.unmount();
});

test("a pick sends approval.mode; the page shows what the local end's status says, not its own guess", async () => {
  const p = await page("manual");
  await p.open();
  await press(p.radio("Auto"));
  expect(p.sent("approval.mode").map((m) => m.p)).toEqual([{ mode: "auto" }]);
  // Not yet: only status moves it.
  expect(p.modeButton()?.getAttribute("aria-label")).toBe("核准模式：Manual");
  await p.receive(server("status", { ...STATUS, approvalMode: "auto" }));
  expect(p.modeButton()?.getAttribute("aria-label")).toBe("核准模式：Auto");
  // Picking the mode already on sends nothing.
  await p.open();
  await press(p.radio("Auto"));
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

test("a phone: the mode's sheet, each mode a radio with its rule", async () => {
  const p = await page("manual", { phone: true });
  await p.open();
  const sheet = document.querySelector("[role=radiogroup]")?.closest(".sheet-panel") as HTMLElement;
  expect(document.getElementById("mode-menu-title")?.textContent).toBe("核准模式");
  expect(sheet.contains(document.getElementById("mode-menu-title"))).toBe(true);
  expect(p.items()).toEqual([
    [`Manual${MANUAL}`, "true"],
    [`Auto${RULE}`, "false"],
  ]);
  await press(p.radio("Auto"));
  expect(p.sent("approval.mode").map((m) => m.p)).toEqual([{ mode: "auto" }]);
  expect(document.querySelector("[role=radiogroup]")).toBeNull();
  p.unmount();
});

/** 全面放行 in the menu, then 開啟全面放行 in its confirmation. */
async function confirmFull(p: Awaited<ReturnType<typeof page>>) {
  await p.open();
  await press(p.radio("全面放行"));
  await frame();
  await press(button(document.body, "開啟全面放行"));
}

test("T117 (c) confirming full access sends conv.access.set {full:true}; conv.access makes the pill 全面放行中", async () => {
  const p = await page("manual", { access: true, conv: true });
  await confirmFull(p);
  const [set] = p.sent("conv.access.set");
  expect([set?.conv, set?.p]).toEqual(["conv-1", { full: true }]);
  expect(p.sent("conv.access.set")).toHaveLength(1);
  expect(p.sent("approval.mode")).toHaveLength(0);
  // Not yet: the local end's conv.access says it.
  expect(p.modeButton()?.textContent).toBe("Manual");
  await p.receive(server("conv.access", { conv: "conv-1", full: true, allows: [] }));
  expect(p.modeButton()?.textContent).toBe("全面放行中");
  expect(p.modeButton()?.className).toContain("warn-active");
  expect(p.modeButton()?.getAttribute("aria-label")).toBe("核准模式：全面放行");
  p.unmount();
});

test("T117 (d) a new conversation's confirmed full access goes with the next turn.submit as fullAccess: true", async () => {
  const p = await page("manual", { access: true });
  await confirmFull(p);
  // A new conversation has nowhere to send it yet: it waits for the first message.
  expect(p.sent("conv.access.set")).toHaveLength(0);
  expect(p.modeButton()?.textContent).toBe("全面放行中");
  const area = p.root.querySelector('textarea[aria-label="訊息"]') as HTMLTextAreaElement;
  await act(async () => {
    // oxlint-disable-next-line typescript/unbound-method
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(area, "嗨");
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(
    async () =>
      void area.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
  );
  const [submit] = p.sent("turn.submit");
  expect(submit?.conv).toBeUndefined();
  expect(submit?.p).toMatchObject({ text: "嗨", fullAccess: true });
  p.unmount();
});

test("T117 (f) back to Manual sends {full:false}", async () => {
  const p = await page("manual", { access: true, conv: true });
  await p.receive(server("conv.access", { conv: "conv-1", full: true, allows: [] }));
  expect(p.modeButton()?.textContent).toBe("全面放行中");
  await p.open();
  expect(p.items().map(([, on]) => on)).toEqual(["false", "false", "true"]);
  await press(p.radio("Manual"));
  const [set] = p.sent("conv.access.set");
  expect([set?.conv, set?.p]).toEqual(["conv-1", { full: false }]);
  // Manual is the shared mode already: no confirmation, and approval.mode is not sent.
  expect(p.sent("approval.mode")).toHaveLength(0);
  expect(document.body.textContent).not.toContain("開啟全面放行");
  p.unmount();
});
