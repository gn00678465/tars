// @vitest-environment jsdom
// 設定 > 供應商 through the whole page: what goes to the local end, and where a key may not stay.
import type { ByokOutcome, ByokResult, ServerMessage } from "@tars/protocol";
import { act } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { App } from "./App.tsx";
import { CONNECTED, done, EMPTY, fakeSeal, TEST_KEY } from "./byok/fake.ts";
import { tokensOf } from "./components/settings/ModelDialog.tsx";
import { render } from "./render.ts";
import { press, server, socketHarness } from "./testing.ts";

// jsdom's window has a Uint8Array of its own, and jose asks for the one TextEncoder makes.
beforeEach(() => {
  vi.stubGlobal("Uint8Array", new TextEncoder().encode("").constructor);
});

afterEach(() => {
  document.body.innerHTML = "";
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

const STATUS = {
  now: 1,
  providers: [],
  pricesWarn: false,
  pendingApprovals: 0,
  turnRunning: false,
  notify: "ok",
  byok: true,
};

const all = <T extends HTMLElement>(q: string) => [...document.querySelectorAll<T>(q)];
const text = () => document.body.textContent ?? "";
const byText = (t: string) => {
  const b = all<HTMLButtonElement>("button").find((x) => x.textContent?.trim() === t);
  if (b === undefined) throw new Error(`no button ${t}`);
  return b;
};
const rowOf = (name: string) =>
  all<HTMLButtonElement>(".set-row").findLast(
    (r) => r.querySelector(".set-name")?.textContent === name,
  );
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const labelled = (name: string) => {
  const l = all<HTMLLabelElement>("label").find((x) => x.textContent === name);
  return document.getElementById(l?.htmlFor ?? "") as HTMLInputElement;
};
const fill = (el: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
const wait = () => act(async () => new Promise((r) => setTimeout(r, 10)));

async function page(data: ByokResult = EMPTY, status: object = STATUS) {
  const h = socketHarness();
  const r = await render(<App socket={h.socket} now={h.now} />);
  await act(async () => h.last().ready());
  const receive = (m: ServerMessage) => act(async () => h.last().receive(m));
  await receive(server("relay.status", { online: true, localSince: 1 }));
  await receive(server("status", status));
  const sent = (kind: string) =>
    h
      .last()
      .messages()
      .filter((m) => m.kind === kind);
  const answer = async (kind: ServerMessage["kind"], p: unknown, re: string) => {
    await receive(server(kind, p, { re: sent(re).at(-1)?.id ?? "" }));
    await wait();
  };
  const list = (d: ByokResult) => answer("byok.result", d, "byok.get");
  await act(async () => byText("設定").click());
  await act(async () => void (await import("./components/settings/SettingsPage.tsx")));
  await wait();
  if (sent("byok.get").length > 0) await list(data);
  const outcome = async (kind: string, o: ByokOutcome, after: ByokResult = data) => {
    await answer("byok.done", done(o), kind);
    await list(after);
  };
  return { h, ...r, receive, sent, answer, list, outcome };
}

async function adding(name: string) {
  const p = await page();
  await press(byText("在此新增"));
  await press(rowOf("模型供應商") as HTMLElement);
  await press(rowOf(name) as HTMLElement);
  const field = () => labelled(`輸入 ${name} API 金鑰`);
  const submit = async () => {
    await fill(field(), TEST_KEY);
    await press(byText("繼續"));
    const seal = await fakeSeal();
    await p.answer("byok.seal.result", seal.result, "byok.seal");
    const m = p.sent("byok.key.set").at(-1)?.p as { jwe: string };
    return { sealed: await seal.open(m.jwe), message: m };
  };
  return { ...p, field, submit };
}

/** The key anywhere but the field it was typed in. */
const leaked = (p: { h: { last(): { sent: string[] } } }) =>
  [
    document.documentElement.outerHTML,
    JSON.stringify([localStorage, sessionStorage]),
    ...p.h.last().sent,
  ].filter((s) => s.includes(TEST_KEY));

test("a local end without byok: no provider, no 模型供應商, and nothing asked", async () => {
  const { byok: _, ...older } = STATUS;
  const p = await page(EMPTY, older);
  expect(p.sent("byok.get")).toEqual([]);
  expect(text()).not.toContain("Anthropic");
  expect(rowOf("在此新增")).toBeUndefined();
});

test("設定 lists only the providers set up, and one with its key can be opened", async () => {
  await page(CONNECTED);
  expect(rowOf("Anthropic")?.textContent).toContain("可用");
  expect(rowOf("Gemini")).toBeUndefined();
  await press(rowOf("Anthropic") as HTMLElement);
  expect(document.querySelector(".set-provider")?.textContent).toContain(
    "已連線 · API 金鑰（末四碼 lder）",
  );
});

test("a locked keyring says so for the providers turned on, not for all four", async () => {
  await page({
    ...CONNECTED,
    providers: CONNECTED.providers.map((p) => ({ ...p, key: { state: "unavailable" } })),
  });
  expect(rowOf("Anthropic")?.textContent).toContain("金鑰庫鎖住");
  expect(rowOf("OpenAI")).toBeUndefined();
});

test("在此新增 offers four providers, found by name, and no custom one", async () => {
  await page();
  await press(byText("在此新增"));
  expect((rowOf("Skill") as HTMLButtonElement).disabled).toBe(true);
  await press(rowOf("模型供應商") as HTMLElement);
  const names = () => all('[role="dialog"] .set-row .set-name').map((n) => n.textContent);
  expect(names()).toEqual(["Anthropic", "Gemini", "OpenAI", "OpenRouter"]);
  await fill(document.querySelector('[aria-label="搜尋模型供應商"]') as HTMLInputElement, "open");
  expect(names()).toEqual(["OpenAI", "OpenRouter"]);
});

test("a new key goes only inside the JWE, with what it was typed for; then the provider's page", async () => {
  const p = await adding("Anthropic");
  expect(byText("繼續").disabled).toBe(true);
  expect(p.field().type).toBe("password");
  const { sealed, message } = await p.submit();
  expect(sealed).toEqual({
    seal: "seal-000000000001",
    provider: "anthropic",
    baseUrl: null,
    key: TEST_KEY,
  });
  expect(message).toMatchObject({
    seal: "seal-000000000001",
    provider: "anthropic",
    revision: "anthropic-1",
  });
  expect(text()).toContain("正在連線驗證金鑰…");
  expect(leaked(p)).toEqual([]);
  await p.outcome("byok.key.set", { kind: "ok" }, CONNECTED);
  expect(p.field().value).toBe("");
  expect(p.sent("byok.models.refresh").at(-1)?.p).toEqual({ provider: "anthropic" });
  await p.outcome(
    "byok.models.refresh",
    { kind: "ok", refreshed: { added: 3, updated: 0, retired: 0 } },
    CONNECTED,
  );
  expect(text()).toContain("驗證通過，已偵測到可用模型，按「繼續」進入供應商設定頁。");
  await press(byText("繼續"));
  expect(dialog()).toBeNull();
  expect(text()).toContain("已驗證並新增 Anthropic，以下為已偵測的模型清單。");
  expect(leaked(p)).toEqual([]);
});

test.each<[ByokOutcome, string, boolean]>([
  [
    { kind: "failed", code: "key_rejected", status: 401 },
    "金鑰遭拒絕（401），請確認金鑰是否正確或已停用。",
    true,
  ],
  [
    { kind: "failed", code: "unreachable" },
    "連不上供應商，已清空金鑰，請檢查網路後重新貼上。",
    false,
  ],
  [
    { kind: "failed", code: "keyring_unavailable" },
    "本機金鑰庫已鎖住，已保留輸入的金鑰，解鎖後可再試一次。",
    true,
  ],
])("%o: what it means, and whether the key stays for another try", async (o, said, kept) => {
  const p = await adding("OpenAI");
  await p.submit();
  await p.outcome("byok.key.set", o);
  expect(dialog()?.textContent).toContain(said);
  expect(p.field().value).toBe(kept ? TEST_KEY : "");
  expect(byText("繼續").disabled).toBe(!kept);
});

test("the connection drops while a key is checked: no claim either way, and the key is gone", async () => {
  const p = await adding("Gemini");
  await p.submit();
  await p.receive(server("relay.status", { online: false }));
  await wait();
  expect(dialog()?.textContent).toContain("不確定金鑰是否已儲存");
  expect(p.field().value).toBe("");
});

test("back to the providers, or another one: the field is empty and masked again", async () => {
  const p = await adding("Anthropic");
  const first = p.field();
  await fill(first, TEST_KEY);
  await press(document.querySelector('[aria-label="顯示金鑰"]') as HTMLElement);
  expect(first.type).toBe("text");
  await press(document.querySelector('[aria-label="返回上一步"]') as HTMLElement);
  expect(first.value).toBe("");
  await press(rowOf("Gemini") as HTMLElement);
  const second = labelled("輸入 Gemini API 金鑰");
  expect([second.value, second.type]).toEqual(["", "password"]);
  expect(leaked(p)).toEqual([]);
});

test("left before the seal came: the key is never sent", async () => {
  const p = await adding("Anthropic");
  await fill(p.field(), TEST_KEY);
  await press(byText("繼續"));
  await press(byText("關閉"));
  await p.answer("byok.seal.result", (await fakeSeal()).result, "byok.seal");
  expect(p.sent("byok.key.set")).toEqual([]);
});

async function provider(data: ByokResult = CONNECTED) {
  const p = await page(data);
  await press(rowOf("Anthropic") as HTMLElement);
  return p;
}
const toggle = (name: string) =>
  document.querySelector(`[role="switch"][aria-label="啟用 ${name}"]`) as HTMLButtonElement;

test("a model's switch saves it; a retired one cannot be turned on", async () => {
  const p = await provider();
  expect(
    [toggle("Claude A"), toggle("Claude B")].map(
      (b) => b.ariaChecked ?? b.getAttribute("aria-checked"),
    ),
  ).toEqual(["true", "false"]);
  expect(toggle("Claude Old").disabled).toBe(true);
  await press(toggle("Claude B"));
  expect(p.sent("byok.models.save").at(-1)?.p).toEqual({
    revision: "models-1",
    models: [{ provider: "anthropic", id: "model-b", active: true }],
  });
  expect(toggle("Claude A").getAttribute("aria-disabled")).toBe("true");
  await p.outcome("byok.models.save", { kind: "ok" });
  expect(toggle("Claude B").getAttribute("aria-disabled")).toBeNull();
});

test("one an alias points at: not turned off; the alias is moved on its own", async () => {
  const data: ByokResult = {
    ...CONNECTED,
    models: CONNECTED.models.map((m) => (m.id === "model-b" ? { ...m, status: "active" } : m)),
    aliases: [...CONNECTED.aliases, { name: "other", provider: "openai", model: "gone" }],
  };
  const p = await provider(data);
  await press(toggle("Claude A"));
  expect(p.sent("byok.models.save")).toEqual([]);
  expect(document.querySelector('[role="alert"].set-guard')?.textContent).toContain(
    "別名「daily」正指向此模型，停用前請先變更別名。",
  );
  await press(byText("變更別名"));
  const target = dialog()?.querySelector("select") as HTMLSelectElement;
  await act(async () => {
    target.value = "anthropic/model-b";
    target.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await press(byText("儲存別名"));
  expect(p.sent("byok.models.save").at(-1)?.p).toEqual({
    revision: "models-1",
    aliases: [
      { name: "other", provider: "openai", model: "gone" },
      { name: "daily", provider: "anthropic", model: "model-b" },
    ],
  });
  await p.outcome("byok.models.save", { kind: "ok" }, data);
  expect(dialog()).toBeNull();
  expect(text()).toContain("別名「daily」已指向 Claude B。");
});

test("a model's details send only what was changed, and refuse a count that is none", async () => {
  const p = await provider();
  await press(
    all(".set-model-name").find((b) => b.textContent?.startsWith("Claude B")) as HTMLElement,
  );
  await fill(labelled("Context 視窗"), "很多");
  await press(byText("儲存變更"));
  expect(dialog()?.textContent).toContain("Context 視窗要是大於 0 的整數");
  expect(p.sent("byok.models.save")).toEqual([]);
  await fill(labelled("Context 視窗"), "1M");
  await fill(labelled("名稱"), "我的 B");
  await press(document.querySelector('[role="switch"][aria-label="推理"]') as HTMLElement);
  await press(byText("儲存變更"));
  expect(p.sent("byok.models.save").at(-1)?.p).toEqual({
    revision: "models-1",
    models: [
      {
        provider: "anthropic",
        id: "model-b",
        label: "我的 B",
        contextWindow: 1_000_000,
        reasoning: false,
      },
    ],
  });
});

test("the endpoint on the same host is saved without a key; plain http is refused here", async () => {
  const p = await provider();
  const url = labelled("端點位址（僅支援 HTTPS）");
  expect(url.value).toBe("api.anthropic.com");
  await fill(url, "http://192.168.0.2/v1");
  await press(byText("儲存端點"));
  expect(text()).toContain("只接受 https:// 端點，不支援明文連線。");
  expect(p.sent("byok.provider.save")).toEqual([]);
  await fill(url, "https://api.anthropic.com/proxy/");
  await press(byText("儲存端點"));
  expect(p.sent("byok.provider.save").at(-1)?.p).toEqual({
    provider: "anthropic",
    revision: "anthropic-1",
    baseUrl: "https://api.anthropic.com/proxy",
  });
});

test("another host: it says the present key goes, and a key typed there is sealed for that host", async () => {
  const p = await provider();
  await fill(labelled("端點位址（僅支援 HTTPS）"), "llm.example.com/v1");
  expect(text()).toContain("目前的金鑰不會送到新主機，儲存時會被刪除。");
  await fill(labelled("新主機的金鑰（留空則只換端點）"), TEST_KEY);
  await press(byText("儲存端點"));
  const seal = await fakeSeal();
  await p.answer("byok.seal.result", seal.result, "byok.seal");
  const m = p.sent("byok.provider.save").at(-1)?.p as { baseUrl: string; key: { jwe: string } };
  expect(m.baseUrl).toBe("https://llm.example.com/v1");
  expect(await seal.open(m.key.jwe)).toEqual({
    seal: "seal-000000000001",
    provider: "anthropic",
    baseUrl: "https://llm.example.com/v1",
    key: TEST_KEY,
  });
  expect(leaked(p)).toEqual([]);
});

test("the host moved without a key: the owner is told the old one was deleted", async () => {
  const p = await provider();
  await fill(labelled("端點位址（僅支援 HTTPS）"), "llm.example.com/v1");
  await press(byText("儲存端點"));
  await p.outcome("byok.provider.save", { kind: "ok", keyCleared: true });
  expect(text()).toContain("主機已改變，舊金鑰已刪除，請新增金鑰。");
});

test("刪除 is confirmed first, then back at 設定", async () => {
  const p = await provider();
  await press(byText("刪除"));
  expect(p.sent("byok.key.delete")).toEqual([]);
  expect(dialog()?.textContent).toContain("刪除 Anthropic？");
  await press(dialog()?.querySelector(".mcp-btn.warn") as HTMLElement);
  expect(p.sent("byok.key.delete").at(-1)?.p).toEqual({
    provider: "anthropic",
    revision: "anthropic-1",
  });
  await p.outcome("byok.key.delete", { kind: "ok" }, EMPTY);
  expect(dialog()).toBeNull();
  expect(rowOf("Anthropic")).toBeUndefined();
  expect(rowOf("主題設定")).toBeDefined();
});

test("a conflict loads what is there now and says to try again", async () => {
  const p = await provider();
  await press(toggle("Claude B"));
  await p.outcome(
    "byok.models.save",
    { kind: "failed", code: "conflict" },
    { ...CONNECTED, revision: "models-2" },
  );
  expect(text()).toContain("設定剛在別處改過，已載入最新內容，請再試一次。");
  await press(toggle("Claude B"));
  expect(p.sent("byok.models.save").at(-1)?.p).toMatchObject({ revision: "models-2" });
});

test("a turn stopped by a refused key: the card's button opens that provider's page", async () => {
  const p = await page(CONNECTED);
  const conv = { id: "conv-1", title: "甲", provider: "anthropic", model: "m", updatedAt: 1 };
  await p.receive(server("conv.list.result", { convs: [conv] }));
  await act(async () => document.querySelector<HTMLElement>(".side-bar .conv")?.click());
  const error = { seq: 1, turn: "t", kind: "error", code: "auth", data: { provider: "anthropic" } };
  await p.receive(
    server("conv.snapshot", { epoch: "epoch-1", more: false, items: [error] }, { conv: "conv-1" }),
  );
  await press(byText("前往 Anthropic 設定"));
  await wait();
  expect(document.querySelector(".set-provider b")?.textContent).toBe("Anthropic");
  expect(document.querySelector('nav [aria-current="page"]')?.textContent).toBe("設定");
});

test("a second request waits for the first: the local end takes one at a time", async () => {
  const p = await page(CONNECTED);
  await act(async () => byText("新對話").click());
  await act(async () => byText("設定").click());
  await wait();
  expect(p.sent("byok.get")).toHaveLength(2);
  await press(rowOf("Anthropic") as HTMLElement);
  await press(toggle("Claude B"));
  expect(p.sent("byok.models.save")).toEqual([]);
  await p.list(CONNECTED);
  expect(p.sent("byok.models.save")).toHaveLength(1);
});

/** Each of the page's other writes takes no press. */
const lockedWrites = () => [
  rowOf("金鑰")?.disabled,
  rowOf("刪除")?.disabled,
  rowOf("重新整理模型")?.disabled,
  toggle("Claude B").getAttribute("aria-disabled") === "true",
];
const LOCKED = [true, true, true, true];
const FREE = [false, false, false, false];

async function movingHost() {
  const p = await provider();
  await fill(labelled("端點位址（僅支援 HTTPS）"), "llm.example.com/v1");
  await fill(labelled("新主機的金鑰（留空則只換端點）"), TEST_KEY);
  expect(lockedWrites()).toEqual(FREE);
  await press(byText("儲存端點"));
  expect(p.sent("byok.seal")).toHaveLength(1);
  return p;
}

test("an endpoint's new key not sealed yet: no other write starts until it is saved", async () => {
  const p = await movingHost();
  expect(lockedWrites()).toEqual(LOCKED);
  await press(toggle("Claude B"));
  expect(p.sent("byok.models.save")).toEqual([]);
  await p.answer("byok.seal.result", (await fakeSeal()).result, "byok.seal");
  expect(p.sent("byok.provider.save")).toHaveLength(1);
  expect(lockedWrites()).toEqual(LOCKED);
  await p.outcome("byok.provider.save", { kind: "ok" });
  expect(lockedWrites()).toEqual(FREE);
});

test("no seal came: the other writes are free again", async () => {
  const p = await movingHost();
  await p.answer("nack", { reason: "busy" }, "byok.seal");
  expect(p.sent("byok.provider.save")).toEqual([]);
  expect(lockedWrites()).toEqual(FREE);
});

test("更新金鑰 closed before the seal came: the page is locked until the key is dropped", async () => {
  const p = await provider();
  await press(rowOf("金鑰") as HTMLElement);
  await fill(labelled("輸入 Anthropic API 金鑰"), TEST_KEY);
  await press(byText("驗證並儲存"));
  await press(byText("關閉"));
  expect(lockedWrites()).toEqual(LOCKED);
  await p.answer("byok.seal.result", (await fakeSeal()).result, "byok.seal");
  expect(p.sent("byok.key.set")).toEqual([]);
  expect(lockedWrites()).toEqual(FREE);
});

test("← 模型 closes a model's details, saves nothing and gives the keyboard back to its row", async () => {
  const p = await provider();
  const row = all(".set-model-name").find((b) => b.textContent?.startsWith("Claude B"));
  row?.focus();
  await press(row as HTMLElement);
  await fill(labelled("名稱"), "我的 B");
  const back = dialog()?.querySelector('[aria-label="回到模型"]') as HTMLElement;
  expect(back.textContent).toBe("模型");
  await press(back);
  await wait();
  expect(dialog()).toBeNull();
  expect(p.sent("byok.models.save")).toEqual([]);
  expect(document.activeElement).toBe(row);
});

test("busy at the local end: the key stays, and nothing says the sign-in ended", async () => {
  const p = await adding("Anthropic");
  await fill(p.field(), TEST_KEY);
  await press(byText("繼續"));
  await p.answer("nack", { reason: "busy" }, "byok.seal");
  expect(dialog()?.textContent).toContain("本機端還在處理上一個請求");
  expect(p.field().value).toBe(TEST_KEY);
  expect(document.activeElement).toBe(p.field());
});

const OPENROUTER: ByokResult = {
  ...EMPTY,
  providers: EMPTY.providers.map((x) =>
    x.id === "openrouter" ? { ...x, enabled: true, key: { state: "set", last4: "lder" } } : x,
  ),
  models: [
    {
      provider: "openrouter",
      id: "vendor/old",
      label: "Old",
      status: "active",
      isDefault: false,
      reasoning: false,
    },
  ],
  modelsTotal: 1,
};

test("a dialog closed before its answer does not shut the one opened after it", async () => {
  const p = await page(OPENROUTER);
  await press(rowOf("OpenRouter") as HTMLElement);
  await press(rowOf("新增模型") as HTMLElement);
  await fill(labelled("模型 ID"), "vendor/new");
  await press(dialog()?.querySelector('[type="submit"]') as HTMLElement);
  expect(p.sent("byok.models.refresh").at(-1)?.p).toEqual({
    provider: "openrouter",
    add: ["vendor/new"],
  });
  await press(byText("取消"));
  await press(document.querySelector(".set-model-name") as HTMLElement);
  await p.outcome("byok.models.refresh", { kind: "ok" });
  expect(dialog()?.textContent).toContain("vendor/old");
  expect(text()).toContain("已新增 vendor/new");
});

test("deleted after the owner left the page: they stay where they are", async () => {
  const p = await provider();
  await press(byText("刪除"));
  await press(dialog()?.querySelector(".mcp-btn.warn") as HTMLElement);
  await press(byText("取消"));
  await act(async () => byText("新對話").click());
  await p.outcome("byok.key.delete", { kind: "ok" }, EMPTY);
  expect(document.querySelector("main.set-page")).toBeNull();
});

test("a model changed elsewhere while its details are open: only what the owner changed is sent", async () => {
  const p = await provider();
  await press(
    all(".set-model-name").find((b) => b.textContent?.startsWith("Claude B")) as HTMLElement,
  );
  await press(document.querySelector('[role="switch"][aria-label="推理"]') as HTMLElement);
  await press(byText("儲存變更"));
  await p.outcome(
    "byok.models.save",
    { kind: "failed", code: "conflict" },
    {
      ...CONNECTED,
      revision: "models-2",
      models: CONNECTED.models.map((m) => (m.id === "model-b" ? { ...m, label: "別處改的" } : m)),
    },
  );
  await press(byText("儲存變更"));
  expect(p.sent("byok.models.save").at(-1)?.p).toEqual({
    revision: "models-2",
    models: [{ provider: "anthropic", id: "model-b", reasoning: false }],
  });
});

const moved = (data: ByokResult, baseUrl: string): ByokResult => ({
  ...data,
  providers: data.providers.map((x) =>
    x.id === "anthropic" ? { ...x, baseUrl, revision: "anthropic-2" } : x,
  ),
});

test("a custom endpoint is named where the key is typed; one that moves meanwhile empties it", async () => {
  const p = await page(moved(EMPTY, "https://llm.example.com/v1"));
  await press(byText("在此新增"));
  await press(rowOf("模型供應商") as HTMLElement);
  await press(rowOf("Anthropic") as HTMLElement);
  expect(dialog()?.textContent).toContain("金鑰會送到自訂端點 llm.example.com");
  const field = labelled("輸入 Anthropic API 金鑰");
  await fill(field, TEST_KEY);
  await press(byText("繼續"));
  await p.answer("byok.seal.result", (await fakeSeal()).result, "byok.seal");
  await p.outcome(
    "byok.key.set",
    { kind: "failed", code: "conflict" },
    moved(EMPTY, "https://other.example.com/v1"),
  );
  expect(field.value).toBe("");
  expect(dialog()?.textContent).toContain("端點剛在別處改過");
  expect(dialog()?.textContent).toContain("other.example.com");
});

test("an endpoint changed elsewhere: the form shows the new one and says why", async () => {
  const p = await provider();
  const url = () => labelled("端點位址（僅支援 HTTPS）");
  await fill(url(), "api.anthropic.com/proxy");
  await press(byText("儲存端點"));
  await p.outcome(
    "byok.provider.save",
    { kind: "failed", code: "conflict" },
    moved(CONNECTED, "https://api.anthropic.com/other"),
  );
  expect(url().value).toBe("api.anthropic.com/other");
  expect(document.querySelector(".set-advanced")?.textContent).toContain("設定剛在別處改過");
});

test("the endpoint saved but the list not reread: the key typed there is gone all the same", async () => {
  const p = await provider();
  await fill(labelled("端點位址（僅支援 HTTPS）"), "llm.example.com/v1");
  const field = labelled("新主機的金鑰（留空則只換端點）");
  await fill(field, TEST_KEY);
  await press(byText("儲存端點"));
  await p.answer("byok.seal.result", (await fakeSeal()).result, "byok.seal");
  await p.answer("byok.done", done({ kind: "ok" }), "byok.provider.save");
  await p.answer("byok.done", done({ kind: "failed", code: "local_error" }), "byok.get");
  expect(field.value).toBe("");
});

test("settings the local end cannot read are said to be that", async () => {
  const p = await page(EMPTY, { ...STATUS, byok: false });
  await p.receive(server("status", STATUS));
  await wait();
  await p.answer("byok.done", done({ kind: "failed", code: "local_error" }), "byok.get");
  expect(text()).toContain("本機端讀不到供應商設定");
  await press(byText("重新載入"));
  await p.list(CONNECTED);
  expect(rowOf("Anthropic")).toBeDefined();
});

test("← 設定 leaves the keyboard on the page's title, not on nothing", async () => {
  await provider();
  await press(document.querySelector('[aria-label="回到設定"]') as HTMLElement);
  expect(document.activeElement?.tagName).toBe("H1");
});

test.each([
  ["200,000", 200_000],
  ["200k", 200_000],
  ["4.1M", 4_100_000],
  ["2.05M", 2_050_000],
  ["0", undefined],
  ["1.5", undefined],
  ["-1", undefined],
  ["很多", undefined],
])("tokensOf(%s)", (text, n) => {
  expect(tokensOf(text)).toBe(n);
});
