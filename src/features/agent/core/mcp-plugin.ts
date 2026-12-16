// The built-in MCP plugin inside Pi: mcp_list, mcp_describe and mcp_call. No sections and no hooks,
// so tars's afterTool stays the one and last hook over every result (M4 D2).
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  McpAuthRequiredError,
  McpConnectionClosedError,
  McpSessionExpiredError,
  McpTimeoutError,
  normalizeMcpInputSchema,
  toMcpModelContent,
  type CallToolResult,
  type Tool,
} from "@earendil-works/pi-mcp";
import { McpOAuthAuthorizationRequiredError } from "@earendil-works/pi-mcp/oauth";
import { defineExtension, defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { canonicalJson } from "../../../core/canonical-json.ts";
import { OUTPUT_LIMIT } from "../../../core/spawn.ts";
import { McpCallRejectedError } from "../../mcp/client.ts";
import { mcpReasons } from "../../mcp/policy.ts";
import {
  McpChangedError,
  McpUnavailableError,
  type McpBinding,
  type McpPrepared,
} from "../../mcp/service.ts";
import { MCP_TOOL_SPECS } from "../../mcp/specs.ts";
import { McpStaleError } from "../../mcp/tokens.ts";
import * as approvals from "../approvals.ts";
import { cutUtf8, utf8Bytes } from "../bytes.ts";
import { TOOL_SPECS } from "../prompt.ts";
import { INTERRUPTED } from "../reconcile.ts";
import { errorText } from "../request.ts";
import * as store from "../store.ts";
import { REFUSAL_TEXT } from "../tars-tool.ts";
import type { ToolSpec } from "../types.ts";
import { OUTPUT_LIMITS, type ToolKit } from "./extension.ts";
import { MCP_GATE_MEMO, TEXT, type GateHost, type McpDecision } from "./gate.ts";

export const MCP_EXTENSION = "mcp";

/** Layer 0 as every request sends it: the same seven, whatever servers are connected. */
export const MODEL_TOOL_SPECS: readonly ToolSpec[] = [...TOOL_SPECS, ...MCP_TOOL_SPECS];

const CHANGED = "MCP server 或工具定義在決定之後變了，沒有呼叫";
const FIRST_LINE_CHARS = 120;

interface ServerArg {
  readonly server?: unknown;
}
interface ToolArg extends ServerArg {
  readonly tool?: unknown;
}
interface CallArgs extends ToolArg {
  readonly arguments?: unknown;
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
const byName = <T extends { name: string }>(a: T, b: T) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

/** A server's tools as mcp_list writes them; mcp_describe and mcp_call read the same list. */
async function readTools(host: GateHost, name: string) {
  const row = host.deps.mcp.row(name);
  if (row === undefined) return { kind: "missing" as const, text: `沒有叫 ${name} 的 MCP server` };
  if (row.status !== "active")
    return { kind: "needs_auth" as const, text: `${row.name}：需要擁有者重新授權` };
  try {
    const read = await host.deps.mcp.tools(row.name, new AbortController().signal);
    return { kind: "ok" as const, row, ...read, pinned: row.pinned_tools_sha256 ?? "" };
  } catch (err) {
    if (err instanceof McpUnavailableError)
      return err.reason === "not_found"
        ? { kind: "missing" as const, text: `沒有叫 ${name} 的 MCP server` }
        : { kind: "needs_auth" as const, text: `${row.name}：需要擁有者重新授權` };
    return { kind: "unreachable" as const, text: `${row.name}：無法連線（${errorText(err)}）` };
  }
}

const firstLine = (text: string | undefined) => {
  const line = (text ?? "").split("\n", 1)[0] ?? "";
  return line.length > FIRST_LINE_CHARS ? `${line.slice(0, FIRST_LINE_CHARS)}…` : line;
};

/** One server's block of mcp_list (M4 D7 point 6). */
async function serverBlock(host: GateHost, name: string, summary: string): Promise<string> {
  const r = await readTools(host, name);
  if (r.kind !== "ok") return r.text;
  const changed = r.liveSha256 !== r.pinned ? "（工具定義和釘選時不同，每次呼叫都要核准）" : "";
  return [
    `${r.row.name}：${summary}${changed}`,
    ...r.tools
      .toSorted(byName)
      .map(
        (t) =>
          `- ${t.name}：${firstLine(t.description)}（${
            mcpReasons(t, r.liveSha256, r.pinned).length === 0 ? "唯讀" : "需核准"
          }）`,
      ),
  ].join("\n");
}

function describe(t: Tool, server: string, live: string, pinned: string): string {
  const title = t.title ?? t.annotations?.title;
  return [
    `server：${server}`,
    `工具：${t.name}`,
    ...(title === undefined ? [] : [`標題：${title}`]),
    `說明：${t.description ?? ""}`,
    `annotations：${canonicalJson(t.annotations ?? {})}`,
    `tools/list SHA-256：${live}（${live === pinned ? "和釘選時相同" : `和釘選時不同，釘選的是 ${pinned}`}）`,
    `參數 schema：${JSON.stringify(normalizeMcpInputSchema(t.inputSchema as Record<string, unknown>))}`,
    ...(t.outputSchema === undefined ? [] : ["這個工具有 outputSchema，這裡省略。"]),
  ].join("\n");
}

/** Text blocks joined; an image is named, not sent; past OUTPUT_LIMIT the rest is cut off. */
async function contentText(server: string, r: CallToolResult) {
  const blocks = await toMcpModelContent(server, r);
  const text = blocks
    .map((b) => (b.type === "text" ? b.text : `（圖片 ${b.mimeType}，這個入口不把圖片送給模型）`))
    .join("\n");
  return utf8Bytes(text) > OUTPUT_LIMIT
    ? { text: cutUtf8(text, OUTPUT_LIMIT), captured: true as const }
    : { text };
}

const isAuthExpired = (err: unknown) =>
  err instanceof McpOAuthAuthorizationRequiredError || err instanceof McpAuthRequiredError;

/** Sent but its end unknown: never sent again (invariant 4). */
const isCutOff = (err: unknown) =>
  err instanceof McpCallRejectedError ||
  err instanceof McpConnectionClosedError ||
  err instanceof McpTimeoutError ||
  err instanceof McpSessionExpiredError ||
  err instanceof TypeError;

export function createMcpExtension(host: GateHost, kit: ToolKit) {
  const { deps } = host;
  const { db } = deps;
  const { liveOf, placeOf, settle, result, now } = kit;

  /** Runs `f` for a call of this turn, its row settled to what it returns. */
  async function own(
    api: ToolExecutionApi,
    ctx: Context,
    f: (id: string) => Promise<{ text: string; status: "done" | "failed" }>,
  ) {
    const t = liveOf(api);
    const place = await placeOf(api, ctx);
    if (t === undefined || place === undefined) return result(TEXT.noTurn, "failed");
    const o = await f(place.key);
    settle(place.key, o);
    return result(o.text, o.status);
  }

  const list = (args: ServerArg, api: ToolExecutionApi, ctx: Context) =>
    own(api, ctx, async () => {
      if (args.server !== undefined) {
        const name = str(args.server);
        const row = deps.mcp.row(name);
        if (row === undefined)
          return { text: `沒有叫 ${name} 的 MCP server`, status: "failed" as const };
        return { text: await serverBlock(host, row.name, row.summary), status: "done" as const };
      }
      // needs_auth servers are listed too: the model then knows to ask the owner, not to retry.
      const rows = deps.mcp.rows();
      if (rows.length === 0)
        return { text: "擁有者還沒有接上 MCP server", status: "done" as const };
      const blocks = [];
      for (const r of rows) blocks.push(await serverBlock(host, r.name, r.summary));
      return { text: blocks.join("\n\n"), status: "done" as const };
    });

  const describeTool = (args: ToolArg, api: ToolExecutionApi, ctx: Context) =>
    own(api, ctx, async () => {
      const r = await readTools(host, str(args.server));
      if (r.kind !== "ok") return { text: r.text, status: "failed" as const };
      const name = str(args.tool);
      const t = r.tools.find((x) => x.name === name);
      if (t === undefined)
        return { text: `${r.row.name} 沒有叫 ${name} 的工具`, status: "failed" as const };
      return { text: describe(t, r.row.name, r.liveSha256, r.pinned), status: "done" as const };
    });

  async function call(args: CallArgs, api: ToolExecutionApi, ctx: Context) {
    const t = liveOf(api);
    const place = await placeOf(api, ctx);
    if (t === undefined || place === undefined) return result(TEXT.noTurn, "failed");
    const id = place.key;
    const changed = () => {
      settle(id, { status: "refused" });
      return result(`${REFUSAL_TEXT}\n原因：${CHANGED}`, "refused", { refusal: "changed" });
    };
    const tool = str(args.tool);
    const input = (args.arguments ?? {}) as Record<string, unknown>;
    // The binding the decision was made on; the server's name is never looked up again.
    let binding: McpBinding;
    let expect: string | undefined;
    const record = approvals.byToolCall(db, id);
    if (record !== undefined) {
      const f = record.fields;
      if (
        record.state !== "approved" ||
        f.action !== "mcp_call" ||
        f.tool !== tool ||
        f.arguments !== canonicalJson(input)
      )
        return changed();
      binding = { serverId: f.serverId, generation: f.generation };
      expect = f.toolsSha256;
    } else {
      // No card means no wait since the gate read the list: it is not read again.
      const d = (await api.memo<JsonValue>(MCP_GATE_MEMO, ctx)) as unknown as
        | McpDecision
        | undefined;
      if (d?.kind !== "ok" || d.fields.reasons.length > 0) return changed();
      binding = { serverId: d.fields.serverId, generation: d.fields.generation };
      expect = undefined;
    }
    const signal = ctx.abortSignal ?? new AbortController().signal;
    let prepared: McpPrepared;
    try {
      prepared = await deps.mcp.prepare(binding, tool, expect, signal);
    } catch (err) {
      if (err instanceof McpStaleError || err instanceof McpChangedError) return changed();
      settle(id, { status: "refused" });
      return result(`無法連線到 MCP server ${str(args.server)}：${errorText(err)}`, "refused", {
        refusal: "not_offered",
      });
    }
    await host.faults?.("execute");
    store.setToolCallState(db, id, "running", { now: now() });
    await host.faults?.("mcp_running");
    let res: CallToolResult;
    try {
      res = await deps.mcp.send(prepared, input, signal);
    } catch (err) {
      if (err instanceof McpStaleError) return changed();
      if (signal.aborted || isCutOff(err)) {
        settle(id, { status: "interrupted" });
        return result(INTERRUPTED, "interrupted");
      }
      settle(id, { status: "failed" });
      return result(
        isAuthExpired(err)
          ? `MCP server ${prepared.server} 的授權已過期，請擁有者到 Plugin 頁重新授權`
          : `MCP 呼叫失敗：${errorText(err)}`,
        "failed",
      );
    }
    const c = await contentText(prepared.server, res);
    const status = res.isError === true ? "failed" : "done";
    settle(id, { status });
    await host.faults?.("ran");
    return result(c.text, status, c.captured === undefined ? {} : { captured: c.captured });
  }

  const spec = (name: string) => {
    const s = MCP_TOOL_SPECS.find((x) => x.name === name);
    if (s === undefined) throw new Error(`no tool spec ${name}`);
    return {
      name: s.name,
      description: s.description,
      parameters: s.inputSchema as object,
      outputLimits: OUTPUT_LIMITS,
    };
  };

  return defineExtension({
    name: MCP_EXTENSION,
    tools: [
      defineTool({
        ...spec("mcp_list"),
        executionMode: "sequential",
        replay: "safe",
        execute: (args, api, ctx) => list(args as ServerArg, api, ctx),
      }),
      defineTool({
        ...spec("mcp_describe"),
        executionMode: "sequential",
        replay: "safe",
        execute: (args, api, ctx) => describeTool(args as ToolArg, api, ctx),
      }),
      // Not replay-safe: a call cut off mid-way is never sent again (invariant 4).
      defineTool({
        ...spec("mcp_call"),
        executionMode: "sequential",
        execute: (args, api, ctx) => call(args as CallArgs, api, ctx),
      }),
    ],
  });
}
