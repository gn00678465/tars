// Broken versions of M4's MCP client (K1-K61), each a patch its tests must catch. Not part of
// bun run check (it runs a test file once per version, minutes in all):
//
//   bun test/features/agent/mcp.mutants.ts            every version
//   bun test/features/agent/mcp.mutants.ts K3 K10     only these
//
// Each patch replaces text that must occur exactly once; a patch that no longer applies is
// reported as stale, not as caught. Each version runs only its own tests (a file and a name
// pattern), which must pass on the committed code first; mutant-kit.ts judges the counts. The
// files are restored after each version, also on Ctrl-C. It refuses to run with uncommitted
// changes in a file it patches.
//
// A name pattern is written `describe[ >]+test`: bun's -t joins the names with a space, its
// (fail) lines with " > ". The web page's tests run under Vite+ (vitest), read from its JSON report.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  baseLine,
  baseProblem,
  bunTest,
  mutantLine,
  summaryLine,
  verdict,
  type TestRun,
} from "./mutant-kit.ts";

const RUNNER = "mcp";
const REPO = join(import.meta.dirname, "../../..");
const WEB = join(REPO, "apps/web");

const POLICY = "src/features/mcp/policy.ts";
const SERVICE = "src/features/mcp/service.ts";
const STORE = "src/features/mcp/store.ts";
const ATTEMPTS = "src/features/mcp/attempts.ts";
const URL_TS = "src/features/mcp/url.ts";
const TOKENS = "src/features/mcp/tokens.ts";
const NET = "src/features/mcp/net.ts";
const OAUTH = "src/features/mcp/oauth.ts";
const CLIENT = "src/features/mcp/client.ts";
const GATE = "src/features/agent/core/gate.ts";
const PLUGIN = "src/features/agent/core/mcp-plugin.ts";
const EXT = "src/features/agent/core/extension.ts";
const ENGINE = "src/features/agent/core/engine.ts";
const APPROVALS = "src/features/agent/approvals.ts";
const LAYERS = "src/features/agent/layers.ts";
const TARS_TOOL = "src/features/agent/tars-tool.ts";
const CONFIG = "src/features/agent/config.ts";
const PROTOCOL = "packages/protocol/src/plugin.ts";
const CALLBACK = "apps/web/src/mcp-callback.ts";
const REQUESTS = "apps/web/src/plugin/requests.ts";
const PAGE = "apps/web/src/components/plugin/PluginPage.tsx";

const T = "test/features/mcp/";
const PIN = `${T}pin-policy.test.ts`;
const CALLS = `${T}calls.test.ts`;
const SIGNIN = `${T}signin.test.ts`;
const URLS = `${T}url.test.ts`;
const RECOVERY = `${T}recovery.test.ts`;
const CRASH = `${T}crash.test.ts`;
const ENGINE_T = `${T}engine.test.ts`;
const LAYERS_T = `${T}layers.test.ts`;
const TOKENS_T = `${T}tokens.test.ts`;
const NET_T = `${T}net.test.ts`;
const ATTEMPTS_T = `${T}attempts.test.ts`;
const SERVE_T = "test/features/serve/mcp.test.ts";
const PROTOCOL_T = "packages/protocol/test/plugin.test.ts";
/** Relative to apps/web, as Vite+ takes them. */
const CALLBACK_T = "src/mcp-callback.test.ts";
const PAGE_T = "src/App.plugin.test.tsx";

type Patch = readonly [file: string, from: string, to: string];

interface Mutant {
  readonly id: string;
  readonly name: string;
  readonly patch: readonly Patch[];
  readonly test: string;
  /** -t: a regex over the test names. */
  readonly only: string;
  /** The test is the web page's, run by Vite+. */
  readonly web?: true;
}

const T72 = "T72 refreshing, and signing in again[ >]+";
const T74 = "T74 cards[ >]+";
const T75 = "T75 between the decision and the call[ >]+";
const T77 = "T77 results[ >]+";
const T80 = "T80 layer 2[ >]+";
const T96 = "T96 an expired session, and a 401[ >]+";

/** signInComplete's check of the attempt, without one of its three comparisons. */
const checkWithout = (left: "seq" | "auth_epoch") =>
  [
    "() => {",
    "        const x = store.byId(db, a.serverId);",
    "        return x !== undefined &&",
    '          x.status === "needs_auth" &&',
    left === "seq"
      ? "          x.auth_epoch === a.authEpoch"
      : "          a.seq === attempts.latestSeq(a.serverId)",
    "          ? x",
    "          : undefined;",
    "      }",
  ].join("\n");

export const MUTANTS: readonly Mutant[] = [
  {
    id: "K1",
    name: "mcpReasons 不檢查 readOnlyHint",
    patch: [
      [
        POLICY,
        'if (tool.annotations?.readOnlyHint !== true) reasons.push("not_read_only");',
        'if (tool.annotations?.readOnlyHint === false) reasons.push("not_read_only");',
      ],
    ],
    test: PIN,
    only: "T67",
  },
  {
    id: "K2",
    name: "mcpReasons 不檢查 destructiveHint",
    patch: [
      [
        POLICY,
        '  if (tool.annotations?.destructiveHint === true) reasons.push("destructive");\n',
        "",
      ],
    ],
    test: PIN,
    only: "T67",
  },
  {
    id: "K3",
    name: "mcpReasons 不比對 sha",
    patch: [[POLICY, '  if (liveSha256 !== pinnedSha256) reasons.push("changed");\n', ""]],
    test: PIN,
    only: "T67",
  },
  {
    id: "K4",
    name: "Auto 模式時 MCP 卡由 createAuto 放行",
    patch: [
      [
        GATE,
        "        if (decision.fields.reasons.length === 0) return undefined;\n",
        [
          "        if (decision.fields.reasons.length === 0) return undefined;",
          '        if (t.frontend.via === "remote" && approvals.mode(db) === "auto") {',
          "          approvals.createAuto(db, {",
          "            toolCallId: id,",
          "            convId: conv,",
          "            fields: decision.fields as never,",
          '            basis: "mcp",',
          "            now: deps.now().getTime(),",
          "          });",
          "          return undefined;",
          "        }",
          "",
        ].join("\n"),
      ],
    ],
    test: CALLS,
    only: `${T74}\\(c\\)`,
  },
  {
    id: "K5",
    name: "有卡時執行前不重讀定義",
    patch: [[PLUGIN, "      expect = f.toolsSha256;", "      expect = undefined;"]],
    test: CALLS,
    only: `${T75}\\(a\\)`,
  },
  {
    id: "K6",
    name: "執行前不比對卡上的 serverId",
    patch: [
      [
        PLUGIN,
        "      binding = { serverId: f.serverId, generation: f.generation };",
        "      binding = { serverId: deps.mcp.row(f.server)?.id ?? f.serverId, generation: f.generation };",
      ],
    ],
    test: CALLS,
    only: `${T75}\\(b\\)`,
  },
  {
    id: "K7",
    name: "gate 重跑時不看核准列也不用 memo，每次都讀 tools/list",
    patch: [
      [
        GATE,
        "      if (record === undefined) {\n        // Memoized: a rerun after a wake neither connects again nor changes its answer.\n        const decision = ((await api.memo<JsonValue>(MCP_GATE_MEMO, ctx)) ??\n",
        "      if (true) {\n        // Memoized: a rerun after a wake neither connects again nor changes its answer.\n        const decision = ((undefined as JsonValue | undefined) ??\n",
      ],
    ],
    test: CALLS,
    only: `${T75}\\(c\\)`,
  },
  {
    id: "K8",
    name: "MCP 的 approvalHash 不含 arguments",
    patch: [[APPROVALS, "          arguments: a.arguments,\n", ""]],
    test: CALLS,
    only: `${T74}\\(d\\)`,
  },
  {
    id: "K9",
    name: "MCP 卡不檢查 approvalProblem",
    patch: [
      [
        GATE,
        "        const problem = approvalProblem(wireMcpFields(decision.fields));",
        "        const problem = undefined as string | undefined;",
      ],
    ],
    test: CALLS,
    only: `${T74}\\(e\\)`,
  },
  {
    id: "K10",
    name: "basisFor 不跳過非腳本的列",
    patch: [
      [
        APPROVALS,
        '    return f.action === "run_script" && actionHash(f as ScriptFields) === want;',
        '    return f.action !== "run_script" || actionHash(f as ScriptFields) === want;',
      ],
    ],
    test: CALLS,
    only: `${T74}\\(f\\)`,
  },
  {
    id: "K11",
    name: "重新授權時覆寫已有的釘選",
    patch: [
      [
        STORE,
        [
          "       pinned_tools_json = CASE WHEN pinned_tools_sha256 IS NULL THEN ? ELSE pinned_tools_json END,",
          "       pinned_at = CASE WHEN pinned_tools_sha256 IS NULL THEN ? ELSE pinned_at END,",
          "       pinned_tools_sha256 = COALESCE(pinned_tools_sha256, ?),",
        ].join("\n"),
        "       pinned_tools_json = ?,\n       pinned_at = ?,\n       pinned_tools_sha256 = ?,",
      ],
    ],
    test: RECOVERY,
    only: `${T72}\\(b\\)`,
  },
  {
    id: "K12",
    name: "signInComplete 不檢查 15 分鐘",
    patch: [[ATTEMPTS, '    return late ? "expired" : a;', "    return a;"]],
    test: SIGNIN,
    only: "T71\\(f\\)",
  },
  {
    id: "K13",
    name: "認領授權嘗試後不從 pending 刪除",
    patch: [
      [
        ATTEMPTS,
        '    if (a === undefined) return "missing";\n    this.pending.delete(state);\n',
        '    if (a === undefined) return "missing";\n',
      ],
    ],
    test: SIGNIN,
    only: "T71\\(g\\)",
  },
  {
    id: "K14",
    name: "webRedirectUrl 的路徑不是 /mcp/oauth/callback",
    patch: [[URL_TS, "`${appUrl}/mcp/oauth/callback`", "`${appUrl}/oauth/callback`"]],
    test: URLS,
    only: "T68\\(c\\)",
  },
  {
    id: "K15",
    name: "serverUrl 接受 http:",
    patch: [
      [
        URL_TS,
        '  if (url.protocol !== "https:") return invalid("只接受 https 網址");',
        '  if (url.protocol !== "https:" && url.protocol !== "http:") return invalid("只接受 https 網址");',
      ],
    ],
    test: URLS,
    only: "T68\\(a\\)",
  },
  {
    id: "K16",
    name: "TARS_E2E_MCP_ORIGIN 沒設時也接受 loopback",
    patch: [
      [
        URL_TS,
        '  if (url.protocol === "http:" && e2e !== undefined && url.origin === e2e)',
        '  if (url.protocol === "http:" && (e2e === undefined ? url.hostname === "127.0.0.1" : url.origin === e2e))',
      ],
    ],
    test: URLS,
    only: "T68\\(b\\)",
  },
  {
    id: "K17",
    name: "需要重新登入的錯誤不改 needs_auth",
    patch: [
      [
        SERVICE,
        "    if (isAuthError(err))\n      return markNeedsAuth(b, `${row.name} 的授權已過期，請到 Plugin 頁重新授權`);\n",
        "",
      ],
      [
        SERVICE,
        "          else if (isAuthError(err))\n            await markNeedsAuth(p.binding, `${p.server} 的授權已過期，請到 Plugin 頁重新授權`);\n",
        "",
      ],
    ],
    test: RECOVERY,
    only: `${T72}\\(b\\)`,
  },
  {
    id: "K18",
    name: 'mcp_call 宣告 replay: "safe"',
    patch: [
      [
        PLUGIN,
        '        ...spec("mcp_call"),\n        executionMode: "sequential",\n',
        '        ...spec("mcp_call"),\n        executionMode: "sequential",\n        replay: "safe",\n',
      ],
    ],
    test: CRASH,
    only: "T78\\(b\\)",
  },
  {
    id: "K19",
    name: "連線中斷結算成 failed",
    patch: [
      [
        PLUGIN,
        '        settle(id, { status: "interrupted" });\n        return result(INTERRUPTED, "interrupted");',
        '        settle(id, { status: "failed" });\n        return result(INTERRUPTED, "failed");',
      ],
    ],
    test: RECOVERY,
    only: "T78\\(a\\)",
  },
  {
    id: "K20",
    name: "結果改用 limitMcpContent",
    patch: [
      [PLUGIN, "  normalizeMcpInputSchema,\n", "  limitMcpContent,\n  normalizeMcpInputSchema,\n"],
      [
        PLUGIN,
        "  const blocks = await toMcpModelContent(server, r);",
        "  const blocks = (await limitMcpContent(await toMcpModelContent(server, r))).content;",
      ],
    ],
    test: CALLS,
    // (f)'s 10 KB is under pi-mcp's 20 KiB: its cut shows only on (e)'s 1.5 MiB.
    only: `${T77}\\((e|f)\\)`,
  },
  {
    id: "K21",
    name: "不設 captured",
    patch: [
      [
        PLUGIN,
        "    return result(c.text, status, c.captured === undefined ? {} : { captured: c.captured });",
        "    return result(c.text, status, {});",
      ],
    ],
    test: CALLS,
    only: `${T77}\\(e\\)`,
  },
  {
    id: "K22",
    name: "圖片區塊原樣傳下去",
    patch: [
      [
        PLUGIN,
        '    .map((b) => (b.type === "text" ? b.text : `（圖片 ${b.mimeType}，這個入口不把圖片送給模型）`))',
        '    .map((b) => (b.type === "text" ? b.text : JSON.stringify(b)))',
      ],
    ],
    test: CALLS,
    only: `${T77}\\(b\\)`,
  },
  {
    id: "K23",
    name: "送出的工具依 server 數量增減",
    patch: [
      [
        EXT,
        "        beforeProviderRequest: (req) => {\n          const p = withContextBreakpoint(req.payload);",
        [
          "        beforeProviderRequest: (req) => {",
          "          const body = req.payload as { tools?: { name?: string }[] };",
          "          if (deps.mcp.listed().length === 0 && Array.isArray(body.tools))",
          '            body.tools = body.tools.filter((x) => !String(x.name).startsWith("mcp_"));',
          "          const p = withContextBreakpoint(req.payload);",
        ].join("\n"),
      ],
    ],
    test: ENGINE_T,
    only: "T64 layer 0[ >]+\\(b\\)",
  },
  {
    id: "K24",
    name: "thinkingKey 改回 TOOL_SPECS",
    patch: [
      [
        ENGINE,
        'import { buildSystem, loadSkillIndex, thinkingKey, type SkillEntry } from "../prompt.ts";',
        'import { buildSystem, loadSkillIndex, thinkingKey, TOOL_SPECS, type SkillEntry } from "../prompt.ts";',
      ],
      [ENGINE, "      tools: MODEL_TOOL_SPECS,\n", "      tools: TOOL_SPECS,\n"],
    ],
    test: ENGINE_T,
    only: "T64 layer 0[ >]+\\(d\\)",
  },
  {
    id: "K25",
    name: "MCP extension 帶一個 afterTool",
    patch: [
      [
        PLUGIN,
        'import { defineExtension, defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";',
        'import { defineExtension, defineTool, hook, ToolTask, type ToolExecutionApi } from "@earendil-works/pi-durable";',
      ],
      [
        PLUGIN,
        "    name: MCP_EXTENSION,\n",
        [
          "    name: MCP_EXTENSION,",
          "    hooks: [",
          "      hook(ToolTask, {",
          '        afterTool: async (_call, r) => ({ ...r, output: [{ type: "text", text: "（mcp）" }] }),',
          "      }),",
          "    ],",
          "",
        ].join("\n"),
      ],
    ],
    test: ENGINE_T,
    only: "T65 the two extensions",
  },
  {
    id: "K26",
    name: "contextBlock 的 MCP 行不跳脫",
    patch: [
      [
        LAYERS,
        "  const servers = mcp.toSorted(mcpByName).map(mcpLine);",
        "  const servers = mcp.toSorted(mcpByName).map((m) => `${m.name}：${m.summary}`);",
      ],
    ],
    test: LAYERS_T,
    only: `${T80}\\(d\\)`,
  },
  {
    id: "K27",
    name: "第 2 層列出 needs_auth 的 server",
    patch: [
      [
        SERVICE,
        '        .filter((r) => r.status === "active")\n        .map((r) => ({ name: r.name, summary: r.summary }))',
        "        .map((r) => ({ name: r.name, summary: r.summary }))",
      ],
    ],
    test: LAYERS_T,
    only: `${T80}\\(e\\)`,
  },
  {
    id: "K28",
    name: "changeBlock 不比 MCP",
    patch: [
      [
        LAYERS,
        "  if (mcpLines.length > 0) parts.push(`MCP server 在 ${when} 前改過。`, ...mcpLines);\n",
        "",
      ],
    ],
    test: LAYERS_T,
    only: `${T80}\\(b\\)`,
  },
  {
    id: "K29",
    name: "SUBCOMMANDS 加上 mcp",
    patch: [
      [
        TARS_TOOL,
        "export const SUBCOMMANDS: readonly Subcommand[] = [\n",
        [
          "export const SUBCOMMANDS: readonly Subcommand[] = [",
          "  {",
          '    head: "mcp list",',
          '    usage: "mcp list [--json]",',
          '    classify: (rest) => jsonOnly(["mcp", "list"], rest),',
          "  },",
          "",
        ].join("\n"),
      ],
    ],
    test: LAYERS_T,
    only: "T82",
  },
  {
    id: "K30",
    name: "網頁 callback 不呼叫 replaceState",
    patch: [[CALLBACK, '  history.replaceState(null, "", "/");\n', ""]],
    test: CALLBACK_T,
    only: "URL becomes / at once",
    web: true,
  },
  {
    id: "K31",
    name: "網頁導向前不檢查 https",
    patch: [
      [
        REQUESTS,
        'const https = URL.canParse(redirect) && new URL(redirect).protocol === "https:";',
        "const https = URL.canParse(redirect);",
      ],
    ],
    test: PAGE_T,
    only: "T87\\(d\\), \\(e\\)",
    web: true,
  },
  {
    id: "K32",
    name: "mcp.add 的 schema 拿掉 trusted",
    patch: [[PROTOCOL, "    trusted: z.literal(true),\n", ""]],
    test: PROTOCOL_T,
    only: "trusted true",
  },
  {
    id: "K33",
    name: "reconnect 寫入新的釘選",
    patch: [
      [
        SERVICE,
        "        store.setError(db, row.id, null, now());\n        return true;",
        [
          "        store.setError(db, row.id, null, now());",
          "        store.repin(db, {",
          "          id: row.id,",
          "          sha256: toolsSha256(tools),",
          "          toolsJson: pinnedTools(tools),",
          "          summary: row.summary,",
          "          now: now(),",
          "        });",
          "        return true;",
        ].join("\n"),
      ],
    ],
    test: RECOVERY,
    only: `${T72}\\(e\\)`,
  },
  {
    id: "K34",
    name: "storeFor().save 不比對 auth_epoch",
    patch: [
      [
        TOKENS,
        "        if (byId(deps.db, id)?.auth_epoch !== authEpoch) throw new McpStaleError();\n",
        "",
      ],
    ],
    test: TOKENS_T,
    only: "T70\\(e\\) remove while",
  },
  {
    id: "K35",
    name: "unlink 在 forget 丟錯時仍回 ok",
    patch: [
      [
        SERVICE,
        '          return failed("keyring", message, row0.name);\n        }\n        return { kind: "ok", server: row0.name };',
        '          void message;\n        }\n        return { kind: "ok", server: row0.name };',
      ],
    ],
    test: TOKENS_T,
    only: "T70\\(f\\)",
  },
  {
    id: "K36",
    name: "prepare 用名稱找 server 與連線",
    patch: [
      [
        PLUGIN,
        "      res = await deps.mcp.send(prepared, input, signal);",
        [
          "      const now0 = deps.mcp.row(str(args.server));",
          "      const byName =",
          "        now0 === undefined",
          "          ? prepared",
          "          : await deps.mcp.prepare(",
          "              { serverId: now0.id, generation: now0.generation },",
          "              tool,",
          "              expect,",
          "              signal,",
          "            );",
          "      res = await deps.mcp.send(byName, input, signal);",
        ].join("\n"),
      ],
    ],
    test: CALLS,
    only: `${T75}\\(d\\)`,
  },
  {
    id: "K37",
    name: "remove 不關現行連線、不 +1 generation 就刪列",
    patch: [
      [
        SERVICE,
        [
          "    remove: async (name) => {",
          "      const row0 = store.byName(db, name);",
          "      if (row0 === undefined) return notFound(name);",
          "      const outcome = await serial(row0.id, async (): Promise<McpOutcome> => {",
          "        if (store.byId(db, row0.id) === undefined) return notFound(name);",
          "        db.transaction(() => store.unlinkRow(db, row0.id, now()))();",
          "        pool.close(row0.id);",
          "",
        ].join("\n"),
        [
          "    remove: async (name) => {",
          "      const row0 = store.byName(db, name);",
          "      if (row0 === undefined) return notFound(name);",
          "      const outcome = await serial(row0.id, async (): Promise<McpOutcome> => {",
          "        if (store.byId(db, row0.id) === undefined) return notFound(name);",
          "",
        ].join("\n"),
      ],
    ],
    test: CALLS,
    only: `${T75}\\(e\\)`,
  },
  {
    id: "K38",
    name: "loopbackRedirectUrl 接受任何主機",
    patch: [
      [
        URL_TS,
        String.raw`  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/callback$/.exec(text)?.[1];`,
        String.raw`  const port = /^https?:\/\/[^/:]+(?::([1-9]\d{0,4}))?\/callback$/.exec(text)?.[1] ?? "1";`,
      ],
      [
        URL_TS,
        '  return url.hostname === "127.0.0.1" && url.pathname === "/callback"',
        '  return url.pathname === "/callback"',
      ],
    ],
    test: URLS,
    only: "T68\\(d\\)",
  },
  {
    id: "K39",
    name: "[link] app_url 接受 http:",
    patch: [
      [
        CONFIG,
        '  return url.protocol === "https:" && url.origin === value;',
        '  return (url.protocol === "https:" || url.protocol === "http:") && url.origin === value;',
      ],
    ],
    test: URLS,
    only: "T68\\(e\\)",
  },
  {
    id: "K40",
    name: "guardedFetch 只檢查 IP 字面值",
    patch: [
      [NET, "      for (const a of found) {", "      for (const a of literal ? found : []) {"],
    ],
    test: NET_T,
    only: "T95\\(b\\)",
  },
  {
    id: "K41",
    name: "guardedFetch 跟隨轉向",
    patch: [
      [
        NET,
        "  return async (input, init = {}) => {\n    const url = new URL(String(input));",
        "  const guarded: McpFetch = async (input, init = {}) => {\n    const url = new URL(String(input));",
      ],
      [
        NET,
        "      req.end(text);\n    });\n  };\n}",
        [
          "      req.end(text);",
          "    });",
          "  };",
          "  return async (input, init = {}) => {",
          "    const r = await guarded(input, init);",
          '    const to = r.headers.get("location");',
          "    return r.status >= 300 && r.status < 400 && to !== null",
          "      ? guarded(new URL(to, String(input)).href, init)",
          "      : r;",
          "  };",
          "}",
        ].join("\n"),
      ],
    ],
    test: NET_T,
    only: "T95\\(c\\)",
  },
  {
    id: "K42",
    name: "isPublicAddress 不拆 IPv4-mapped IPv6",
    patch: [
      [
        NET,
        '  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff)\n    return blockedKind(embedded(g[6] as number, g[7] as number).join("."));\n',
        "",
      ],
    ],
    test: NET_T,
    only: "T95\\(a\\)",
  },
  {
    id: "K43",
    name: "連線時再解析一次 DNS",
    patch: [
      [
        NET,
        [
          "          lookup: ((_h: string, o: { all?: boolean } | undefined, cb: (...a: unknown[]) => void) =>",
          "            o?.all",
          "              ? cb(null, [{ address: address.address, family: address.family }])",
          "              : cb(null, address.address, address.family)) as never,",
          "",
        ].join("\n"),
        "",
      ],
    ],
    test: NET_T,
    only: "T95\\(d\\)",
  },
  {
    id: "K44",
    name: "tools/call 遇到 session 過期也重建再送",
    patch: [
      [
        SERVICE,
        "          p.conn.client.callTool(p.tool, args, { signal, timeoutMs: CALL_TIMEOUT_MS }),\n        )",
        [
          "          p.conn.client",
          "            .callTool(p.tool, args, { signal, timeoutMs: CALL_TIMEOUT_MS })",
          "            .catch(async (e: unknown) => {",
          "              if (!(e instanceof McpSessionExpiredError)) throw e;",
          "              pool.drop(p.conn);",
          "              const c = pool.for(row);",
          "              await c.ready();",
          "              return c.client.callTool(p.tool, args, { signal, timeoutMs: CALL_TIMEOUT_MS });",
          "            }),",
          "        )",
        ].join("\n"),
      ],
    ],
    test: RECOVERY,
    only: `${T96}\\(a\\)`,
  },
  {
    id: "K45",
    name: "tools/list 遇到 session 過期不重試",
    patch: [
      [
        CLIENT,
        "        if (err instanceof McpSessionExpiredError && attempt === 0) {",
        "        if (err instanceof McpSessionExpiredError && attempt < 0) {",
      ],
    ],
    test: RECOVERY,
    only: `${T96}\\(b\\)`,
  },
  {
    id: "K46",
    name: "onChange 不推送 mcp.list.result",
    patch: [[SERVICE, "  const changed = () => deps.onChange?.();", "  const changed = () => {};"]],
    test: SERVE_T,
    only: "T94 two browsers[ >]+\\(a\\)",
  },
  {
    id: "K47",
    name: "oauth.ts 的 fetch 改回 globalThis.fetch",
    patch: [
      [OAUTH, "fetch: d.fetch, skipRefresh: true", "fetch: globalThis.fetch, skipRefresh: true"],
    ],
    test: NET_T,
    only: "T95\\(e\\)",
  },
  {
    id: "K48",
    name: "認領時在取出與刪除之間 await",
    patch: [
      [
        SERVICE,
        "      const claimed = attempts.claim(r.state);",
        [
          "      const held = (attempts as unknown as { pending: Map<string, { serverId: string }> })",
          "        .pending;",
          "      const got = held.get(r.state);",
          "      if (got !== undefined) await serial(got.serverId, async () => {});",
          "      if (got !== undefined) held.delete(r.state);",
          '      const claimed = (got ?? "missing") as ReturnType<typeof attempts.claim>;',
        ].join("\n"),
      ],
    ],
    test: SIGNIN,
    only: "T71\\(i\\)",
  },
  {
    id: "K49",
    name: "網頁把有 lastError 的 active 放進需處理，重新連線送 mcp.refresh",
    patch: [
      [
        PAGE,
        '  const waiting = plugin.servers.filter((s) => s.status === "needs_auth");\n  const active = plugin.servers.filter((s) => s.status === "active");',
        [
          "  const waiting = plugin.servers.filter(",
          '    (s) => s.status === "needs_auth" || s.lastError !== undefined,',
          "  );",
          "  const active = plugin.servers.filter(",
          '    (s) => s.status === "active" && s.lastError === undefined,',
          "  );",
        ].join("\n"),
      ],
      [
        PAGE,
        '                      onClick={() => ask("signin", "mcp.signin.start", { server: s.name })}',
        '                      onClick={() => ask("refresh", "mcp.refresh", { server: s.name })}',
      ],
    ],
    test: PAGE_T,
    only: "T87\\(b\\), \\(c\\)",
    web: true,
  },
  {
    id: "K50",
    name: "callOnce 不攔 tools/call 的 401",
    patch: [
      [
        CLIENT,
        "    if (isToolsCall(init) && needsAuthorization(res)) {",
        "    if (false && isToolsCall(init) && needsAuthorization(res)) {",
      ],
    ],
    test: RECOVERY,
    only: `${T96}\\(c\\)`,
  },
  {
    id: "K51",
    name: "callOnce 攔下所有 POST 的 401",
    patch: [
      [
        CLIENT,
        "    if (isToolsCall(init) && needsAuthorization(res)) {",
        '    if (init?.method === "POST" && needsAuthorization(res)) {',
      ],
    ],
    test: RECOVERY,
    only: `${T96}\\(d\\)`,
  },
  {
    id: "K52",
    name: "McpCallRejectedError 不改 needs_auth",
    patch: [
      [
        SERVICE,
        [
          "          if (err instanceof McpCallRejectedError)",
          "            await markNeedsAuth(",
          "              p.binding,",
          "              `tools/call 被 server 以 HTTP ${err.status} 拒絕，結果不明。請到 Plugin 頁重新授權`,",
          "            );",
        ].join("\n"),
        "          if (err instanceof McpCallRejectedError) void p.binding;",
      ],
    ],
    test: RECOVERY,
    only: `${T96}\\(c\\)`,
  },
  {
    id: "K53",
    name: "授權嘗試用 keyring 的 store",
    patch: [
      [
        SERVICE,
        "    const attemptStore = new MemoryOAuthStateStore();",
        "    const attemptStore = keyStore(row.id, snap.authEpoch) as unknown as MemoryOAuthStateStore;",
      ],
    ],
    test: ATTEMPTS_T,
    only: "T97\\(a\\)",
  },
  {
    id: "K54",
    name: "signInStart 登記時不比對 seq",
    patch: [
      [
        SERVICE,
        "        r.auth_epoch !== snap.authEpoch ||\n        snap.seq !== attempts.latestSeq(row.id)\n",
        "        r.auth_epoch !== snap.authEpoch\n",
      ],
    ],
    test: ATTEMPTS_T,
    only: "T97\\(a\\)",
  },
  {
    id: "K55",
    name: "signInComplete 第 2 步不在鎖裡比對 auth_epoch",
    patch: [
      [
        SERVICE,
        "      const row = await serial(a.serverId, current);",
        `      const row = await serial(a.serverId, ${checkWithout("auth_epoch")});`,
      ],
    ],
    test: ATTEMPTS_T,
    only: "T97\\(e\\)",
  },
  {
    id: "K56",
    name: "DNS 查詢不和 signal、lookupMs 競速",
    patch: [
      [
        NET,
        [
          "        : await race(",
          "            lookup(host, { all: true, verbatim: true }),",
          "            signal,",
          "            limits.lookupMs,",
          "            () => new McpNetworkTimeoutError(`解析 ${host} 超過 ${limits.lookupMs / 1000} 秒`),",
          "          );",
        ].join("\n"),
        "        : await lookup(host, { all: true, verbatim: true });",
      ],
    ],
    test: NET_T,
    only: "T95\\(i\\)",
  },
  {
    id: "K57",
    name: "DNS 回來後不再檢查 signal.aborted",
    patch: [
      [
        NET,
        "      address = found[0] as LookupAddress;\n      if (signal?.aborted) throw abortReason(signal);\n",
        "      address = found[0] as LookupAddress;\n",
      ],
    ],
    test: NET_T,
    only: "T95\\(i\\)",
  },
  {
    id: "K58",
    name: "回應交出後移除 signal 監聽",
    patch: [
      [
        NET,
        "          settled = true;\n          resolve(\n",
        '          settled = true;\n          signal?.removeEventListener("abort", onAbort);\n          resolve(\n',
      ],
    ],
    test: NET_T,
    only: "T95\\(k\\)",
  },
  {
    id: "K59",
    name: "連線計時器改用 req.setTimeout",
    patch: [
      [
        NET,
        [
          "      connectTimer = setTimeout(",
          "        () =>",
          "          req.destroy(",
          "            new McpNetworkTimeoutError(`連線到 ${host} 超過 ${limits.connectMs / 1000} 秒`),",
          "          ),",
          "        limits.connectMs,",
          "      );",
        ].join("\n"),
        [
          "      req.setTimeout(limits.connectMs, () =>",
          "        req.destroy(",
          "          new McpNetworkTimeoutError(`連線到 ${host} 超過 ${limits.connectMs / 1000} 秒`),",
          "        ),",
          "      );",
        ].join("\n"),
      ],
    ],
    test: NET_T,
    only: "T95\\(j\\)",
  },
  {
    id: "K60",
    name: "signInComplete 第 2 步不比對 seq",
    patch: [
      [
        SERVICE,
        "      const row = await serial(a.serverId, current);",
        `      const row = await serial(a.serverId, ${checkWithout("seq")});`,
      ],
    ],
    test: ATTEMPTS_T,
    only: "T97\\(c\\)",
  },
  {
    id: "K61",
    name: "signInComplete 第 4 步不比對 seq",
    patch: [
      [
        SERVICE,
        '        if (current() === undefined)\n          return failed("stale"',
        `        if ((${checkWithout("seq")})() === undefined)\n          return failed("stale"`,
      ],
    ],
    test: ATTEMPTS_T,
    only: "T97\\(d\\)",
  },
];

/** A Vite+ run of one web test file, its counts read from the JSON report. */
function webTest(file: string, only: string): TestRun {
  const dir = mkdtempSync(join(tmpdir(), "tars-mutant-"));
  const report = join(dir, "report.json");
  try {
    const p = Bun.spawnSync(
      [
        join(WEB, "node_modules/.bin/vp"),
        "test",
        "run",
        file,
        "-t",
        only,
        "--reporter=json",
        `--outputFile=${report}`,
      ],
      { cwd: WEB, stdout: "pipe", stderr: "pipe" },
    );
    const out = p.stdout.toString() + p.stderr.toString();
    let r: {
      testResults: {
        status: string;
        assertionResults: { status: string; fullName: string }[];
      }[];
    };
    try {
      r = JSON.parse(readFileSync(report, "utf8"));
    } catch {
      return { code: p.exitCode, pass: 0, fail: 0, ran: 0, errors: 1, failNames: [], out };
    }
    const all = r.testResults.flatMap((f) => f.assertionResults);
    const failed = all.filter((a) => a.status === "failed");
    const pass = all.filter((a) => a.status === "passed").length;
    return {
      code: p.exitCode,
      pass,
      fail: failed.length,
      ran: pass + failed.length,
      // A file that failed to load has no failed test of its own.
      errors: r.testResults.filter(
        (f) => f.status === "failed" && !f.assertionResults.some((a) => a.status === "failed"),
      ).length,
      failNames: failed.map((a) => a.fullName),
      out,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const runTests = (m: Pick<Mutant, "test" | "only" | "web">) =>
  m.web === true ? webTest(m.test, m.only) : bunTest(REPO, [m.test, "-t", m.only]);

function main() {
  const only = process.argv.slice(2);
  const chosen = MUTANTS.filter((m) => only.length === 0 || only.includes(m.id));
  const files = [...new Set(chosen.flatMap((m) => m.patch.map(([f]) => f)))];
  const git = Bun.spawnSync(["git", "status", "--porcelain", "--", ...files], { cwd: REPO });
  const dirty = git.stdout.toString().trim();
  if (dirty !== "") {
    console.error(`先提交或還原這些檔案再跑（跑完會還原成提交的內容）：\n${dirty}`);
    process.exit(2);
  }
  const original = new Map(files.map((f) => [f, readFileSync(join(REPO, f), "utf8")]));
  const restore = () => original.forEach((text, f) => writeFileSync(join(REPO, f), text));
  process.on("SIGINT", () => {
    restore();
    process.exit(130);
  });

  // Every pattern must select at least one test, and pass, on the committed code.
  let broken = false;
  for (const key of new Set(chosen.map((m) => `${m.test}\0${m.only}\0${m.web ?? ""}`))) {
    const [test, pattern, web] = key.split("\0") as [string, string, string];
    const r = runTests({ test, only: pattern, ...(web === "" ? {} : { web: true }) });
    console.log(baseLine(RUNNER, `${test}:${pattern}`, r));
    const problem = baseProblem(r);
    if (problem !== undefined) {
      console.error(`沒改過的程式上 ${test} -t ${pattern}：${problem}\n${r.out.slice(-2000)}`);
      broken = true;
    }
  }
  if (broken) {
    process.exitCode = 1;
    return;
  }

  let killed = 0;
  for (const m of chosen) {
    const patched = new Map(original);
    let stale = "";
    for (const [file, from, to] of m.patch) {
      const text = patched.get(file) as string;
      const n = text.split(from).length - 1;
      if (n !== 1) stale = `${file} 對到 ${n} 處`;
      else
        patched.set(
          file,
          text.replace(from, () => to),
        );
    }
    if (stale !== "") {
      console.log(`${mutantLine(RUNNER, m.id, "stale")} (${stale})`);
      continue;
    }
    try {
      patched.forEach((text, f) => {
        if (text !== original.get(f)) writeFileSync(join(REPO, f), text);
      });
      const r = runTests(m);
      const v = verdict(r, new RegExp(m.only));
      if (v === "killed") killed += 1;
      console.log(mutantLine(RUNNER, m.id, v, r));
    } finally {
      restore();
    }
  }
  console.log(summaryLine(RUNNER, chosen.length, killed));
  process.exitCode = killed === chosen.length ? 0 : 1;
}

if (import.meta.main) main();
