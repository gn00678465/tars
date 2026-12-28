// @vitest-environment jsdom
// T134: the Remote MCP settings page (M5-D16), drawn on its own with the page's own state and
// requests; the sidebar's entry is App's (App.plugin.test.tsx).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ClientKind, ServerMessage, WireMcpServer } from "@tars/protocol";
import { act, useState } from "react";
import { afterEach, expect, test } from "vite-plus/test";
import { PLUGIN_KIT } from "../../plugin/kit.ts";
import { usePluginRequests } from "../../plugin/requests.ts";
import {
  pluginInitial,
  pluginMessage,
  pluginReduce,
  type PluginState,
} from "../../plugin/state.ts";
import { render } from "../../render.ts";
import { press, server } from "../../testing.ts";
import PluginPage from "./PluginPage.tsx";
import PluginsPage from "./PluginsPage.tsx";

afterEach(() => {
  document.body.innerHTML = "";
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
  tools: 6,
  readOnlyTools: 5,
  toolsSha256: "4c91e80b".padEnd(64, "0"),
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

const all = () => document.body;
const text = () => all().textContent ?? "";
const byText = (t: string) =>
  [...all().querySelectorAll("button")].find((b) => b.textContent?.trim() === t);
const byLabel = (l: string) => all().querySelector(`[aria-label="${l}"]`) as HTMLElement;

/**
 * The page as App draws it: the state through pluginReduce and pluginMessage, the requests
 * through usePluginRequests, on a socket that keeps what was sent.
 */
async function page(o: { phone?: boolean; servers?: WireMcpServer[] } = {}) {
  const sent: { id: string; kind: ClientKind; p: unknown }[] = [];
  const socket = {
    send(kind: ClientKind, p?: unknown) {
      const id = `c-${sent.length + 1}`;
      sent.push({ id, kind, p });
      return id;
    },
  };
  const assigned: string[] = [];
  let back = 0;
  let receive: (m: ServerMessage) => void = () => undefined;
  function Harness() {
    const [s, set] = useState<PluginState>({
      ...pluginInitial,
      available: true,
      page: "mcp",
      plugins: PLUGINS,
    });
    receive = (m) => set((cur) => pluginMessage(cur, m) ?? cur);
    const ask = usePluginRequests(
      socket,
      s,
      (e) => set((cur) => pluginReduce(cur, e)),
      true,
      false,
      (u) => void assigned.push(u),
    );
    return (
      <PluginPage
        plugin={s}
        phone={o.phone ?? false}
        ask={ask}
        kit={PLUGIN_KIT}
        onBack={() => void back++}
        onServer={(server) => set((cur) => pluginReduce(cur, { type: "server", server }))}
      />
    );
  }
  await render(<Harness />);
  const asked = (kind: string) => sent.findLast((m) => m.kind === kind);
  const answer = (kind: ServerMessage["kind"], p: unknown, re: string) =>
    act(async () => receive(server(kind, p, { re: asked(re)?.id ?? "" })));
  const push = (servers: WireMcpServer[]) =>
    act(async () => receive(server("mcp.list.result", { servers })));
  await answer("mcp.list.result", { servers: o.servers ?? SERVERS }, "mcp.list");
  return { sent, asked, answer, push, assigned, backs: () => back };
}

/** A section by its heading's words; its rows' names. */
const section = (heading: string) =>
  [...all().querySelectorAll("section")].find((s) =>
    s.querySelector("h2")?.textContent?.startsWith(heading),
  );
const names = (s: Element | undefined) =>
  [...(s?.querySelectorAll(".mcp-name") ?? [])].map((n) => n.textContent);

/** The ⋯ menu of a server, opened; its items by their words. */
async function menuOf(name: string) {
  await press(byLabel(`${name} 的更多動作`));
  return [...all().querySelectorAll(".mcp-menu-item")].map((b) => b.textContent);
}
const closeMenu = () =>
  act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));

const PHONE_NOTE = "僅支援遠端 HTTPS MCP 搭配 OAuth 2.1（PKCE），連線時釘選 tools/list SHA-256。";
const DESK_NOTE =
  "全系統僅支援遠端 HTTPS MCP（Streamable HTTP）搭配 OAuth 2.1（PKCE），連線時釘選 tools/list SHA-256，模型透過 mcp_list / mcp_describe / mcp_call 呼叫。";

test("T134(a) the phone page: its top bar, note and sections word for word; ← 設定 goes back", async () => {
  const p = await page({ phone: true });
  const main = all().querySelector("main") as HTMLElement;
  const title = document.getElementById(main.getAttribute("aria-labelledby") ?? "");
  expect(title?.textContent).toBe("Remote MCP");
  expect(all().querySelector(".mcp-footnote")?.textContent).toBe(PHONE_NOTE);
  expect([...all().querySelectorAll(".mcp-footnote code")].map((c) => c.textContent)).toEqual([
    "tools/list",
  ]);
  expect([...all().querySelectorAll("section h2")].map((h) => h.textContent)).toEqual([
    "需處理",
    "已啟用",
  ]);
  expect(section("已啟用")?.querySelector(".mcp-sec")?.textContent).toBe("已啟用2");
  expect(section("需處理")?.textContent).toContain("Remote MCP · OAuth 2.1");
  expect(section("已啟用")?.textContent).toContain("6 項工具（唯讀 5）· sha256: 4c91e80b");
  expect(section("已啟用")?.textContent).not.toContain("https://");
  expect(byLabel("新增伺服器").tagName).toBe("BUTTON");
  const back = byLabel("回到設定");
  expect(back.tagName).toBe("BUTTON");
  await act(async () => back.click());
  expect(p.backs()).toBe(1);
});

test("T134(a) the desktop page: subtitle, pill button, the long note with its code, the urls", async () => {
  await page();
  expect(all().querySelector("main h1")?.textContent).toBe("Remote MCP");
  expect(all().querySelector(".mcp-title p")?.textContent).toBe(
    "僅支援遠端 HTTPS 搭配 OAuth 2.1（PKCE）",
  );
  expect(byText("新增伺服器")?.className).toContain("pill");
  expect(byLabel("回到設定").textContent).toBe("設定");
  expect(all().querySelector(".mcp-footnote")?.textContent).toBe(DESK_NOTE);
  expect([...all().querySelectorAll(".mcp-footnote code")].map((c) => c.textContent)).toEqual([
    "tools/list",
    "mcp_list",
    "mcp_describe",
    "mcp_call",
  ]);
  expect(section("已啟用")?.querySelector(".mcp-sec")?.textContent).toBe("已啟用2 個遠端伺服器");
  expect(section("需處理")?.textContent).toContain("https://mcp.example.com/mcp · OAuth 2.1");
  expect(section("已啟用")?.textContent).toContain(
    "https://mcp.example.com/mcp · OAuth 2.1 · 6 項工具（唯讀 5）· sha256: 4c91e80b",
  );
});

test("T134(b) T87(c) the two groups, each with its own actions; K49 holds", async () => {
  const p = await page();
  expect(names(section("需處理"))).toEqual(["fresh", "old"]);
  expect(names(section("已啟用"))).toEqual(["broken", "search"]);
  expect(section("需處理")?.textContent).toContain("尚未授權");
  expect(section("需處理")?.textContent).toContain("授權已過期");
  expect(section("已啟用")?.textContent).toContain("連線錯誤");

  // needs_auth: 重新連線 signs in again; the menu has 刪除 only.
  const reconnect = section("需處理")?.querySelector(".mcp-btn.reconnect") as HTMLButtonElement;
  expect(reconnect.textContent).toBe("重新連線");
  await act(async () => reconnect.click());
  expect(p.asked("mcp.signin.start")?.p).toEqual({ server: "fresh" });
  expect(p.asked("mcp.refresh")).toBeUndefined();
  await p.answer(
    "mcp.result",
    { servers: SERVERS, outcome: { kind: "failed", code: "unreachable", message: "x" } },
    "mcp.signin.start",
  );
  expect(await menuOf("old")).toEqual(["刪除"]);
  await closeMenu();

  // An error: 重試連線 first, then 重新整理定義; none without an error. 刪除 is warn.
  expect(await menuOf("broken")).toEqual(["重試連線", "重新整理定義", "取消連結", "刪除"]);
  expect(byText("刪除")?.className).toContain("warn");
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

/** Opens the add dialog from the top bar's button. */
async function adding(phone = false) {
  await act(async () =>
    (phone ? byLabel("新增伺服器") : (byText("新增伺服器") as HTMLElement)).click(),
  );
  const dialog = all().querySelector('[role="dialog"]') as HTMLElement;
  const field = (label: string) => {
    const l = [...dialog.querySelectorAll("label")].find((x) => x.textContent === label);
    return document.getElementById(l?.htmlFor ?? "") as HTMLInputElement;
  };
  const fill = (label: string, value: string) =>
    act(async () => {
      const input = field(label);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const trust = dialog.querySelector('input[type="checkbox"]') as HTMLInputElement;
  const go = byText("建立並前往授權") as HTMLButtonElement;
  return { dialog, field, fill, trust, go };
}

test("T134(b) T87(d), (e) trust first; mcp.add without a redirect URI; only an https URL is followed", async () => {
  const p = await page();
  const d = await adding();
  expect(d.go.disabled).toBe(true);
  await d.fill("名稱", "notes-vault");
  await d.fill("說明（選填）", "筆記");
  await d.fill("MCP 伺服器 URL", "https://mcp.example.com/notes/mcp");
  expect(d.go.disabled).toBe(true);
  await act(async () => d.trust.click());
  expect(d.go.disabled).toBe(false);
  await act(async () => d.go.click());
  expect(p.asked("mcp.add")?.p).toEqual({
    name: "notes-vault",
    url: "https://mcp.example.com/notes/mcp",
    description: "筆記",
    trusted: true,
  });
  // The local end's own checks: the reason shows in the dialog.
  await p.answer(
    "mcp.result",
    { servers: SERVERS, outcome: { kind: "failed", code: "duplicate", message: "已經有了" } },
    "mcp.add",
  );
  expect(d.dialog.querySelector("[role=alert]")?.textContent).toBe("已經有了");

  await act(async () => d.go.click());
  await p.answer(
    "mcp.result",
    {
      servers: SERVERS,
      outcome: {
        kind: "redirect",
        server: "x",
        authorizationUrl: "https://auth.example.com/a?s=1",
      },
    },
    "mcp.add",
  );
  expect(p.assigned).toEqual(["https://auth.example.com/a?s=1"]);
  for (const bad of ["http://auth.example.com/a", "javascript:alert(1)"]) {
    await act(async () => d.go.click());
    await p.answer(
      "mcp.result",
      { servers: SERVERS, outcome: { kind: "redirect", server: "x", authorizationUrl: bad } },
      "mcp.add",
    );
  }
  expect(p.assigned).toHaveLength(1);
  expect(text()).toContain("授權網址不是 HTTPS，已取消");
  // An empty description is not sent.
  await d.fill("說明（選填）", "  ");
  await act(async () => d.go.click());
  expect(p.asked("mcp.add")?.p).not.toHaveProperty("description");
});

test("T134(b) T87(f) refresh, unlink and remove are confirmed first; each sends its message", async () => {
  const p = await page();
  for (const [item, kind] of [
    ["重新整理定義", "mcp.refresh"],
    ["取消連結", "mcp.unlink"],
    ["刪除", "mcp.remove"],
  ] as const) {
    await menuOf("search");
    await press(byText(item) as HTMLElement);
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

test("T134(b) T87(g) a pushed mcp.list.result replaces the list", async () => {
  const p = await page();
  await p.push([row({ name: "only" })]);
  expect(section("需處理")).toBeUndefined();
  expect(names(section("已啟用"))).toEqual(["only"]);
});

test("T134(c) the add dialog's fields and words; no checkbox, no button", async () => {
  await page();
  const d = await adding();
  const title = document.getElementById(d.dialog.getAttribute("aria-labelledby") ?? "");
  expect(title?.textContent).toBe("新增 Remote MCP 伺服器");
  expect(d.dialog.querySelector('[aria-label="關閉"]')?.tagName).toBe("BUTTON");
  expect(d.field("名稱").tagName).toBe("INPUT");
  expect(d.field("說明（選填）").placeholder).toBe("簡短說明此伺服器的用途");
  expect(d.dialog.querySelector(".set-url > span")?.textContent).toBe("https://");
  expect(d.field("MCP 伺服器 URL").value).toBe("");
  expect(d.dialog.textContent).toContain("MCP 伺服器 URL僅限 HTTPS（Streamable HTTP）");
  // 身分驗證 is said, not asked: no control to type into.
  const auth = d.dialog.querySelector('[role="group"]') as HTMLElement;
  expect(document.getElementById(auth.getAttribute("aria-labelledby") ?? "")?.textContent).toBe(
    "身分驗證",
  );
  expect(auth.textContent).toBe("OAuth 2.1（PKCE 自動偵測）DCR");
  expect(auth.querySelector("input")).toBeNull();
  expect(d.dialog.textContent).not.toContain("CIMD");
  expect(d.dialog.querySelector(".mcp-risk")?.textContent).toBe(
    "自訂 Remote MCP 伺服器會帶來風險，請確認端點可信。",
  );
  const ack = d.trust.closest("label") as HTMLLabelElement;
  expect(ack.querySelector("b")?.textContent).toBe("我已瞭解並希望繼續");
  expect(ack.textContent).toBe(
    "我已瞭解並希望繼續請僅連線至你信任的伺服器；模型可能於查詢時傳出對話內容，且具寫入權限的工具仍受核准模式管制。",
  );
  expect(byText("取消")).toBeDefined();
  expect(d.go.disabled).toBe(true);
  // The title checks it too: the whole box is the label.
  await act(async () => (ack.querySelector("b") as HTMLElement).click());
  expect(d.trust.checked).toBe(true);
  // Not before there is a server to add.
  expect(d.go.disabled).toBe(true);
  await d.fill("名稱", "notes");
  await d.fill("MCP 伺服器 URL", "mcp.example.com/mcp");
  expect(d.go.disabled).toBe(false);
  await act(async () => d.trust.click());
  expect(d.go.disabled).toBe(true);
});

test("the owner's client: its id and secret go with mcp.add; a secret needs the id", async () => {
  const p = await page();
  const d = await adding();
  const more = d.dialog.querySelector("details") as HTMLDetailsElement;
  expect(more.open).toBe(false);
  expect(more.querySelector("summary")?.textContent).toBe("伺服器不支援 DCR？手動設定 client");
  expect(more.querySelector("code")?.textContent).toBe(`${location.origin}/mcp/oauth/callback`);
  await d.fill("名稱", "docs");
  await d.fill("MCP 伺服器 URL", "https://mcp.example.com/mcp");
  await d.fill("Client secret（選填）", "s3cret");
  expect(d.field("Client ID").required).toBe(true);
  await d.fill("Client ID", "  owner-client ");
  await press(d.trust);
  await act(async () => d.go.click());
  expect(p.asked("mcp.add")?.p).toEqual({
    name: "docs",
    url: "https://mcp.example.com/mcp",
    clientId: "owner-client",
    clientSecret: "s3cret",
    trusted: true,
  });
});

test("the owner's client left empty: mcp.add carries neither field", async () => {
  const p = await page();
  const d = await adding();
  await d.fill("名稱", "docs");
  await d.fill("MCP 伺服器 URL", "https://mcp.example.com/mcp");
  expect(d.field("Client ID").required).toBe(false);
  await press(d.trust);
  await act(async () => d.go.click());
  expect(p.asked("mcp.add")?.p).not.toHaveProperty("clientId");
  expect(p.asked("mcp.add")?.p).not.toHaveProperty("clientSecret");
});

test("T134(c) on a phone the add dialog is the full-screen sheet, from the ＋ button", async () => {
  await page({ phone: true });
  const d = await adding(true);
  expect(d.dialog.className).toContain("phone");
  expect(d.go.disabled).toBe(true);
  await act(async () => byLabel("關閉").click());
  expect(all().querySelector('[role="dialog"]')).toBeNull();
});

test("T134(d) the built-in plugins have a page of their own, not the MCP page's", async () => {
  await page({ servers: [] });
  expect(section("內建 Plugin")).toBeUndefined();
  document.body.innerHTML = "";

  let back = 0;
  await render(<PluginsPage plugins={PLUGINS} phone onBack={() => void back++} />);
  const main = all().querySelector("main") as HTMLElement;
  const title = document.getElementById(main.getAttribute("aria-labelledby") ?? "");
  expect(title?.textContent).toBe("Plugin");
  const builtin = section("內建 Plugin");
  expect(names(builtin)).toEqual(["MCP"]);
  expect(builtin?.textContent).toContain("@earendil-works/pi-mcp@1.7.0");
  expect(builtin?.textContent).toContain("已啟用");
  expect(builtin?.textContent).not.toContain("工具：");
  await press(byLabel("返回"));
  expect(back).toBe(1);
});

test("T134(e) nothing under src offers to install, upload or add a plugin", () => {
  const src = join(import.meta.dirname, "../..");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) files.push(path);
    }
  };
  walk(src);
  expect(files.some((f) => f.endsWith("PluginPage.tsx"))).toBe(true);
  const found = files.filter((f) =>
    /安裝 plugin|新增 plugin|上傳 plugin|plugin\.install/i.test(readFileSync(f, "utf8")),
  );
  expect(found).toEqual([]);
});

const TOOLS = [
  {
    name: "web_search",
    description: "Search the web.",
    readOnly: true,
    destructive: false,
    policy: "default",
  },
  {
    name: "fetch_page",
    title: "Fetch page",
    description: "",
    readOnly: true,
    destructive: false,
    policy: "default",
  },
  {
    name: "post_message",
    description: "Post.",
    readOnly: false,
    destructive: false,
    policy: "allow",
  },
  {
    name: "delete_page",
    description: "Delete.",
    readOnly: false,
    destructive: true,
    policy: "default",
  },
] as const;

const select = (label: string) =>
  all().querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement;
const choose = (label: string, value: string) =>
  act(async () => {
    const el = select(label);
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(el, value);
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });

async function serverPage(name = "search") {
  const p = await page();
  await press(byText(name) as HTMLElement);
  return p;
}

test("a server's name opens its page: mcp.tools, the tools in two groups, its information", async () => {
  const p = await serverPage();
  expect(p.asked("mcp.tools")?.p).toEqual({ server: "search" });
  expect(all().querySelector("h1")?.textContent).toBe("search");
  expect(text()).toContain("載入工具中…");
  await p.answer(
    "mcp.tools.result",
    { server: "search", tools: TOOLS, ownClient: true },
    "mcp.tools",
  );
  const groups = [...all().querySelectorAll(".mcp-group-toggle")].map((b) => b.textContent);
  expect(groups).toEqual(["唯讀2", "寫入／刪除2"]);
  expect(select("唯讀全部").value).toBe("default");
  expect(select("寫入／刪除全部").value).toBe("mixed");
  expect(select("Fetch page 的權限").value).toBe("default");
  expect(select("post_message 的權限").value).toBe("allow");
  // A destructive tool offers no allow.
  expect([...select("delete_page 的權限").options].map((o) => o.value)).toEqual(["default", "ask"]);
  expect(text()).toContain("會刪改資料");
  expect(text()).toContain("OAuth 2.1 · 手動設定的 client");
  expect(text()).toContain("https://mcp.example.com/mcp");
  // The top has the state's action and the same ⋯ as the list.
  expect(byText("取消連結")).toBeTruthy();
  expect(await menuOf("search")).toEqual(["重新整理定義", "取消連結", "刪除"]);
  await closeMenu();
});

test("a tool's setting and a group's go as mcp.tool.policy; a group's allow skips destructive tools", async () => {
  const p = await serverPage();
  await p.answer(
    "mcp.tools.result",
    { server: "search", tools: TOOLS, ownClient: false },
    "mcp.tools",
  );
  await choose("web_search 的權限", "ask");
  expect(p.asked("mcp.tool.policy")?.p).toEqual({
    server: "search",
    tools: ["web_search"],
    policy: "ask",
  });
  await p.answer(
    "mcp.tools.result",
    {
      server: "search",
      tools: TOOLS,
      ownClient: false,
      outcome: { kind: "failed", code: "invalid", message: "不行" },
    },
    "mcp.tool.policy",
  );
  expect(all().querySelector("[role=alert]")?.textContent).toBe("不行");
  await choose("寫入／刪除全部", "allow");
  expect(p.asked("mcp.tool.policy")?.p).toEqual({
    server: "search",
    tools: ["post_message"],
    policy: "allow",
  });
});

test("back goes to the list; a server removed elsewhere closes its page", async () => {
  const p = await serverPage();
  await press(byText("回到伺服器清單") as HTMLElement);
  expect(section("已啟用")).toBeTruthy();
  await press(byText("search") as HTMLElement);
  await p.push(SERVERS.filter((s) => s.name !== "search"));
  expect(all().querySelector("h1")?.textContent).toBe("Remote MCP");
});

test("a server never signed in has no tools to list, and offers 重新連線", async () => {
  await serverPage("fresh");
  expect(text()).toContain("授權並連線後才會列出工具");
  expect(byText("重新連線")).toBeTruthy();
});
