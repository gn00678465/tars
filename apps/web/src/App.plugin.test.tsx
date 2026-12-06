// @vitest-environment jsdom
// T87–T89: the Plugin page, the OAuth callback and the MCP card through the whole page.
import type { ServerMessage, WireMcpServer } from "@tars/protocol";
import { act } from "react";
import { afterEach, expect, test } from "vite-plus/test";
import { App } from "./App.tsx";
import { TRUST_TEXT } from "./components/plugin/PluginPage.tsx";
import type { McpCallback } from "./plugin/state.ts";
import { render } from "./render.ts";
import { press, server, socketHarness } from "./testing.ts";

afterEach(() => {
  document.body.innerHTML = "";
  localStorage.clear();
  sessionStorage.clear();
});

const PLUGINS = [
  {
    id: "mcp",
    name: "MCP",
    package: "@earendil-works/pi-mcp",
    version: "1.7.0",
    description: "連接 Remote MCP server。",
    tools: ["mcp_list", "mcp_describe", "mcp_call"],
  },
];

const row = (over: Partial<WireMcpServer>): WireMcpServer => ({
  id: `id-${over.name ?? "x"}`,
  name: "search",
  url: "https://mcp.example.com/mcp",
  description: "",
  status: "active",
  signInPending: false,
  tools: 2,
  readOnlyTools: 1,
  toolsSha256: "1".repeat(64),
  pinnedAt: 1_800_000_000_000,
  updatedAt: 1_800_000_000_000,
  ...over,
});

const SERVERS = [
  row({ name: "fresh", status: "needs_auth", pinnedAt: undefined, toolsSha256: undefined }),
  row({ name: "old", status: "needs_auth" }),
  row({ name: "broken", lastError: "無法連線：timeout" }),
  row({ name: "search" }),
];

/** Everything under document.body: the page's overlays are portalled there. */
const all = () => document.body;
const text = () => all().textContent ?? "";
const byText = (t: string) =>
  [...all().querySelectorAll("button")].find((b) => b.textContent?.trim() === t);

async function page(o: { plugins?: boolean; callback?: McpCallback } = {}) {
  const h = socketHarness();
  const assigned: string[] = [];
  const r = await render(
    <App
      socket={h.socket}
      now={h.now}
      assign={(u) => void assigned.push(u)}
      {...(o.callback === undefined ? {} : { mcpCallback: o.callback })}
    />,
  );
  await act(async () => h.last().ready());
  await act(async () => h.last().receive(server("relay.status", { online: true, localSince: 1 })));
  const sent = () => h.last().messages();
  const asked = (kind: string) => sent().findLast((m) => m.kind === kind);
  const answer = (kind: ServerMessage["kind"], p: unknown, re: string) =>
    act(async () => h.last().receive(server(kind, p, { re: asked(re)?.id ?? "" })));
  const push = (servers: WireMcpServer[]) =>
    act(async () => h.last().receive(server("mcp.list.result", { servers })));
  /** Lets the lazy chunk arrive and React draw it. */
  const settle = async () => {
    await act(async () => {
      await import("./components/plugin/PluginPage.tsx");
      await import("./components/plugin/PluginsPage.tsx");
    });
    await act(async () => new Promise((res) => setTimeout(res, 0)));
  };
  if (o.plugins !== false) await answer("plugin.list.result", { plugins: PLUGINS }, "plugin.list");
  return { h, ...r, sent, asked, answer, push, settle, assigned };
}

async function opened() {
  const p = await page();
  await act(async () => (byText("MCP 設定") as HTMLButtonElement).click());
  await p.settle();
  await p.answer("mcp.list.result", { servers: SERVERS }, "mcp.list");
  return p;
}

/** A section of the page by its heading's words. */
const section = (heading: string) =>
  [...all().querySelectorAll("section")].find((s) =>
    s.querySelector("h2")?.textContent?.startsWith(heading),
  );
const names = (s: Element | undefined) =>
  [...(s?.querySelectorAll(".mcp-name") ?? [])].map((n) => n.textContent);

/** The ⋯ menu of a server, opened; its items by their words. */
async function menuOf(name: string) {
  const trigger = all().querySelector(`[aria-label="${name} 的更多動作"]`) as HTMLElement;
  await press(trigger);
  return [...all().querySelectorAll(".mcp-menu-item")].map((b) => b.textContent);
}

test("T87(a) no entry until plugin.list.result; an older local end's bad_message shows none", async () => {
  const old = await page({ plugins: false });
  expect(old.sent().filter((m) => m.kind === "plugin.list")).toHaveLength(1);
  expect(byText("MCP 設定")).toBeUndefined();
  await old.answer("nack", { reason: "bad_message" }, "plugin.list");
  expect(byText("MCP 設定")).toBeUndefined();
  expect(text()).not.toContain("錯誤");
  document.body.innerHTML = "";
  await page();
  expect(byText("MCP 設定")).toBeDefined();
});

test("T134 (a) the sidebar's MCP 設定 opens the page", async () => {
  const p = await page();
  const entry = () => byText("MCP 設定") as HTMLButtonElement;
  expect(entry().closest('nav[aria-label="主要導覽"]')).not.toBeNull();
  expect(entry().getAttribute("aria-current")).toBeNull();
  await act(async () => entry().click());
  await p.settle();
  expect(p.asked("mcp.list")).toBeDefined();
  // The page takes the workspace: no top bar, thread or composer beside it.
  const main = all().querySelector("main.mcp-page") as HTMLElement;
  expect(document.getElementById(main.getAttribute("aria-labelledby") ?? "")?.textContent).toBe(
    "Remote MCP 設定",
  );
  expect(entry().getAttribute("aria-current")).toBe("page");
  expect(all().querySelector(".top-bar")).toBeNull();
  expect(all().querySelector('textarea[aria-label="訊息"]')).toBeNull();
  // 新對話 goes back to the conversations.
  await act(async () => (byText("新對話") as HTMLButtonElement).click());
  expect(all().querySelector("main.mcp-page")).toBeNull();
  expect(all().querySelector('textarea[aria-label="訊息"]')).not.toBeNull();
  expect(entry().getAttribute("aria-current")).toBeNull();
});

test("the sidebar's Plugin opens the built-in plugins, apart from the MCP page", async () => {
  const p = await page();
  const entry = () =>
    [...all().querySelectorAll("nav button")].find(
      (b) => b.querySelector("span")?.textContent === "Plugin",
    ) as HTMLButtonElement;
  expect(entry().closest('nav[aria-label="主要導覽"]')).not.toBeNull();
  expect(entry().textContent).toBe("Plugin1");
  await act(async () => entry().click());
  await p.settle();
  expect(p.asked("mcp.list")).toBeUndefined();
  const main = all().querySelector("main.mcp-page") as HTMLElement;
  expect(document.getElementById(main.getAttribute("aria-labelledby") ?? "")?.textContent).toBe(
    "Plugin",
  );
  expect(entry().getAttribute("aria-current")).toBe("page");
  expect(names(section("內建 Plugin"))).toEqual(["MCP"]);
  expect(section("內建 Plugin")?.textContent).toContain("@earendil-works/pi-mcp@1.7.0");
  expect(all().querySelector('textarea[aria-label="訊息"]')).toBeNull();
  // MCP 設定 takes its place; 新對話 goes back to the conversations.
  await act(async () => (byText("MCP 設定") as HTMLButtonElement).click());
  await p.settle();
  expect(p.asked("mcp.list")).toBeDefined();
  expect(section("內建 Plugin")).toBeUndefined();
  expect(entry().getAttribute("aria-current")).toBeNull();
  await act(async () => (byText("新對話") as HTMLButtonElement).click());
  expect(all().querySelector("main.mcp-page")).toBeNull();
});

test("T87(b), (c) the two groups, each with its own actions", async () => {
  const p = await opened();
  expect([...all().querySelectorAll("section h2")].map((h) => h.textContent)).toEqual([
    "需處理",
    "已啟用",
  ]);
  expect(names(section("需處理"))).toEqual(["fresh", "old"]);
  expect(names(section("已啟用"))).toEqual(["broken", "search"]);
  expect(section("需處理")?.textContent).toContain("尚未授權");
  expect(section("需處理")?.textContent).toContain("授權已過期");
  expect(section("已啟用")?.textContent).toContain("連線錯誤");
  expect(section("已啟用")?.textContent).toContain(`2 項工具（唯讀 1）· sha256: ${"1".repeat(8)}`);

  // needs_auth: 重新連線 signs in again; the menu has 刪除 only.
  const reconnect = section("需處理")?.querySelector(".mcp-btn.reconnect") as HTMLButtonElement;
  expect(reconnect.textContent).toBe("重新連線");
  await act(async () => reconnect.click());
  expect(p.asked("mcp.signin.start")?.p).toEqual({ server: "fresh" });
  await p.answer(
    "mcp.result",
    { servers: SERVERS, outcome: { kind: "failed", code: "unreachable", message: "x" } },
    "mcp.signin.start",
  );
  expect(await menuOf("old")).toEqual(["刪除"]);
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));

  // An error: 重試連線 first, then 重新整理定義; none without an error.
  expect(await menuOf("broken")).toEqual(["重試連線", "重新整理定義", "取消連結", "刪除"]);
  await press(byText("重試連線") as HTMLElement);
  expect(p.asked("mcp.reconnect")?.p).toEqual({ server: "broken" });
  await p.answer(
    "mcp.result",
    { servers: SERVERS, outcome: { kind: "ok", server: "broken", changed: true } },
    "mcp.reconnect",
  );
  expect(text()).toContain(
    "broken 的工具定義和釘選時不同，呼叫時都會出核准卡。確認新定義後，用「⋯」的「重新整理定義」",
  );
  expect(await menuOf("search")).toEqual(["重新整理定義", "取消連結", "刪除"]);
});

test("T87(d), (e) the add dialog: trust first, mcp.add without a redirect URI; only an https URL is followed", async () => {
  const p = await opened();
  await act(async () => (byText("新增伺服器") as HTMLButtonElement).click());
  await p.settle();
  const dialog = all().querySelector('[role="dialog"]') as HTMLElement;
  const fill = (label: string, value: string) =>
    act(async () => {
      const l = [...dialog.querySelectorAll("label")].find((x) => x.textContent === label);
      const input = document.getElementById(l?.htmlFor ?? "") as HTMLInputElement;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const go = byText("建立並前往授權") as HTMLButtonElement;
  expect(go.disabled).toBe(true);
  expect(dialog.textContent).toContain("OAuth 2.1（PKCE 自動偵測）");
  await fill("名稱", "notes-vault");
  await fill("MCP 伺服器 URL", "https://mcp.example.com/notes/mcp");
  const trust = [...dialog.querySelectorAll('input[type="checkbox"]')].find((c) =>
    c.closest("label")?.textContent?.includes(TRUST_TEXT),
  ) as HTMLInputElement;
  await act(async () => trust.click());
  expect(go.disabled).toBe(false);
  await act(async () => go.click());
  expect(p.asked("mcp.add")?.p).toEqual({
    name: "notes-vault",
    url: "https://mcp.example.com/notes/mcp",
    trusted: true,
  });
  // The local end's own checks: the reason shows in the dialog.
  await p.answer(
    "mcp.result",
    { servers: SERVERS, outcome: { kind: "failed", code: "duplicate", message: "已經有了" } },
    "mcp.add",
  );
  expect(dialog.querySelector("[role=alert]")?.textContent).toBe("已經有了");

  await act(async () => go.click());
  await p.answer(
    "mcp.result",
    {
      servers: SERVERS,
      outcome: { kind: "redirect", server: "x", authorizationUrl: "https://auth.example/a?s=1" },
    },
    "mcp.add",
  );
  expect(p.assigned).toEqual(["https://auth.example/a?s=1"]);
  for (const bad of ["http://auth.example/a", "javascript:alert(1)"]) {
    await act(async () => go.click());
    await p.answer(
      "mcp.result",
      { servers: SERVERS, outcome: { kind: "redirect", server: "x", authorizationUrl: bad } },
      "mcp.add",
    );
  }
  expect(p.assigned).toHaveLength(1);
  expect(text()).toContain("授權網址不是 HTTPS，已取消");
});

test("T87(f) refresh, unlink and remove are confirmed first; each sends its message", async () => {
  const p = await opened();
  for (const [item, kind] of [
    ["重新整理定義", "mcp.refresh"],
    ["取消連結", "mcp.unlink"],
    ["刪除", "mcp.remove"],
  ] as const) {
    await menuOf("search");
    await press(byText(item) as HTMLElement);
    await p.settle();
    expect(p.asked(kind)).toBeUndefined();
    const dialog = all().querySelector('[role="dialog"]') as HTMLElement;
    if (kind === "mcp.refresh")
      expect(dialog.textContent).toContain(
        "改用 search 目前的工具定義。之後標示唯讀的工具不再出核准卡。",
      );
    const confirm = [...dialog.querySelectorAll("button")].find(
      (b) => b.textContent === item,
    ) as HTMLButtonElement;
    await act(async () => confirm.click());
    expect(p.asked(kind)?.p).toEqual({ server: "search" });
    await p.answer("mcp.result", { servers: SERVERS, outcome: { kind: "ok" } }, kind);
  }
});

test("T87(g) a pushed mcp.list.result replaces the list", async () => {
  const p = await opened();
  await p.push([row({ name: "only" })]);
  expect(section("需處理")).toBeUndefined();
  expect(names(section("已啟用"))).toEqual(["only"]);
});

test("T88 the callback's response goes after hello, once; nothing of it is stored", async () => {
  const p = await page({ callback: { state: "state-s", code: "code-c", iss: "https://i" } });
  const complete = p.sent().filter((m) => m.kind === "mcp.signin.complete");
  expect(complete.map((m) => m.p)).toEqual([
    { state: "state-s", code: "code-c", iss: "https://i" },
  ]);
  // The page opens on the Plugin page and says how it went.
  await p.settle();
  await p.answer(
    "mcp.result",
    { servers: SERVERS, outcome: { kind: "ok", server: "search" } },
    "mcp.signin.complete",
  );
  expect(text()).toContain("已連線 search");
  const dump = (st: Storage) =>
    Array.from({ length: st.length }, (_, i) => `${st.key(i)}=${st.getItem(st.key(i) ?? "")}`);
  const stored = [...dump(localStorage), ...dump(sessionStorage)].join("\n");
  expect(stored).not.toContain("code-c");
  expect(stored).not.toContain("state-s");
});

test("T88 an error response sends error", async () => {
  const p = await page({ callback: { state: "s", error: "access_denied" } });
  expect(p.asked("mcp.signin.complete")?.p).toEqual({ state: "s", error: "access_denied" });
});

test("T88 a page with no callback sends no mcp.signin.complete", async () => {
  const p = await page();
  expect(p.asked("mcp.signin.complete")).toBeUndefined();
});

test("T89 approving an MCP card sends the card's hash", async () => {
  const p = await page();
  await act(async () =>
    p.h.last().receive(
      server("approval.request", {
        approval: {
          approvalId: "ap-mcp-1",
          conv: "conv-x",
          hash: "f".repeat(64),
          action: "mcp_call",
          server: "search",
          serverUrl: "https://mcp.example.com/mcp",
          tool: "post_message",
          description: "Post.",
          arguments: '{"text":"hi"}',
          reasons: ["not_read_only"],
          toolsSha256: "1".repeat(64),
          pinnedSha256: "1".repeat(64),
          expiresAt: 600_000,
        },
      }),
    ),
  );
  expect(text()).toContain("search · post_message");
  await act(async () => (byText("允許一次") as HTMLButtonElement).click());
  expect(p.asked("approval.decide")?.p).toEqual({
    approvalId: "ap-mcp-1",
    decision: "approved",
    hash: "f".repeat(64),
  });
});
