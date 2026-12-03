// @vitest-environment jsdom
// T87–T89: the Plugin page, the OAuth callback and the MCP card through the whole page.
import type { ServerMessage, WireMcpServer } from "@tars/protocol";
import { act } from "react";
import { afterEach, expect, test } from "vite-plus/test";
import { App } from "./App.tsx";
import { TRUST_TEXT } from "./components/plugin/PluginPage.tsx";
import type { McpCallback } from "./plugin/state.ts";
import { button, render } from "./render.ts";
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
    await act(async () => void (await import("./components/plugin/PluginPage.tsx")));
    await act(async () => new Promise((res) => setTimeout(res, 0)));
  };
  if (o.plugins !== false) await answer("plugin.list.result", { plugins: PLUGINS }, "plugin.list");
  return { h, ...r, sent, asked, answer, push, settle, assigned };
}

async function opened() {
  const p = await page();
  await act(async () => button(p.root, "Plugin").click());
  await p.settle();
  await p.answer("mcp.list.result", { servers: SERVERS }, "mcp.list");
  return p;
}

/** The ⋯ menu of a server, opened; its items by their words. */
async function menuOf(name: string) {
  const trigger = all().querySelector(`[aria-label="${name} 的更多動作"]`) as HTMLElement;
  await press(trigger);
  return [...all().querySelectorAll(".plugin-menu-item")].map((b) => b.textContent);
}

test("T87(a) no entry until plugin.list.result; an older local end's bad_message shows none", async () => {
  const old = await page({ plugins: false });
  expect(old.sent().filter((m) => m.kind === "plugin.list")).toHaveLength(1);
  expect(byText("Plugin")).toBeUndefined();
  await old.answer("nack", { reason: "bad_message" }, "plugin.list");
  expect(byText("Plugin")).toBeUndefined();
  expect(text()).not.toContain("錯誤");
  document.body.innerHTML = "";
  await page();
  expect(byText("Plugin")).toBeDefined();
});

test("T87(b), (c) the built-in plugin and the two groups, each with its own actions", async () => {
  const p = await opened();
  expect(text()).toContain("@earendil-works/pi-mcp@1.7.0");
  expect(text()).toContain("已啟用");
  const groups = [...all().querySelectorAll(".plugin-group")];
  const names = (g: Element | undefined) =>
    [...(g?.querySelectorAll(".plugin-name") ?? [])].map((n) => n.textContent);
  expect(groups.map((g) => g.querySelector("h4")?.textContent)).toEqual(["需處理", "已啟用"]);
  expect(names(groups[0])).toEqual(["fresh", "old"]);
  expect(names(groups[1])).toEqual(["broken", "search"]);
  expect(groups[0]?.textContent).toContain("尚未授權");
  expect(groups[0]?.textContent).toContain("授權已過期");
  expect(groups[1]?.textContent).toContain("連線錯誤");
  expect(groups[1]?.textContent).toContain("2 個工具，1 個唯讀");

  // needs_auth: 重新連線 signs in again; the menu has 刪除 only.
  const reconnect = groups[0]?.querySelector("button") as HTMLButtonElement;
  await act(async () => reconnect.click());
  expect(p.asked("mcp.signin.start")?.p).toEqual({ server: "fresh" });
  await p.answer(
    "mcp.result",
    { servers: SERVERS, outcome: { kind: "failed", code: "unreachable", message: "x" } },
    "mcp.signin.start",
  );
  expect(await menuOf("old")).toEqual(["刪除"]);
  await press(document.activeElement as HTMLElement);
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
  await act(async () => (byText("新增 MCP server") as HTMLButtonElement).click());
  await p.settle();
  const go = byText("建立並前往授權") as HTMLButtonElement;
  expect(go.disabled).toBe(true);
  expect(text()).toContain("用 OAuth 2.1（PKCE）授權，tars 不保存你的密碼。");
  const trust = [...all().querySelectorAll('input[type="checkbox"]')].find((c) =>
    c.parentElement?.textContent?.includes(TRUST_TEXT),
  ) as HTMLInputElement;
  await act(async () => trust.click());
  expect(go.disabled).toBe(false);
  await act(async () => go.click());
  expect(p.asked("mcp.add")?.p).toEqual({
    name: "cloudflare-browser",
    preset: "cloudflare-browser-run",
    trusted: true,
  });
  // The local end's own checks: the reason shows in the dialog.
  await p.answer(
    "mcp.result",
    { servers: SERVERS, outcome: { kind: "failed", code: "duplicate", message: "已經有了" } },
    "mcp.add",
  );
  expect(all().querySelector(".plugin-dialog [role=alert]")?.textContent).toBe("已經有了");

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
  for (const [item, kind, ok] of [
    ["重新整理定義", "mcp.refresh", "重新整理定義"],
    ["取消連結", "mcp.unlink", "取消連結"],
    ["刪除", "mcp.remove", "刪除"],
  ] as const) {
    await menuOf("search");
    await press(byText(item) as HTMLElement);
    await p.settle();
    expect(p.asked(kind)).toBeUndefined();
    if (kind === "mcp.refresh")
      expect(text()).toContain("改用 search 目前的工具定義。之後標示唯讀的工具不再出核准卡。");
    const confirm = [...all().querySelectorAll(".plugin-dialog button")].find(
      (b) => b.textContent === ok,
    ) as HTMLButtonElement;
    await act(async () => confirm.click());
    expect(p.asked(kind)?.p).toEqual({ server: "search" });
    await p.answer("mcp.result", { servers: SERVERS, outcome: { kind: "ok" } }, kind);
  }
});

test("T87(g) a pushed mcp.list.result replaces the list", async () => {
  const p = await opened();
  await p.push([row({ name: "only" })]);
  expect([...all().querySelectorAll(".plugin-name")].map((n) => n.textContent)).toEqual([
    "MCP",
    "only",
  ]);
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
  expect(text()).toContain("search/post_message");
  await act(async () => (byText("核准呼叫") as HTMLButtonElement).click());
  expect(p.asked("approval.decide")?.p).toEqual({
    approvalId: "ap-mcp-1",
    decision: "approved",
    hash: "f".repeat(64),
  });
});
