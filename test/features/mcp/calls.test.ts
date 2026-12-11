// T74–T77, T79: cards, what changes between a decision and the call, calls that cannot go out,
// results, and what mcp_list and mcp_describe write.
import { afterEach, describe, expect, test } from "bun:test";
import { canonicalJson } from "../../../src/core/canonical-json.ts";
import * as approvals from "../../../src/features/agent/approvals.ts";
import type { HookFault } from "../../../src/features/agent/core/gate.ts";
import type { ApprovalRecord, McpApprovalFields } from "../../../src/features/agent/types.ts";
import { sha256 } from "../../../src/core/hash.ts";
import { INTERRUPTED } from "../../../src/features/agent/reconcile.ts";
import { toolsSha256 } from "../../../src/features/mcp/pin.ts";
import { TEST_NOW } from "../../helpers.ts";
import { configWith } from "../agent/pi-fixture.ts";
import {
  activate,
  mcpEngine,
  rowIn,
  signInAgain,
  stopEngines,
  type McpEngine,
} from "./engine-fixture.ts";
import { READ_TOOL, WRITE_TOOL } from "./fixture.ts";

afterEach(stopEngines);

const call = (tool: string, args: Record<string, unknown> = {}, server = "search") =>
  ["mcp_call", { server, tool, arguments: args }] as const;
const READ = call("web_search", { q: "x" });
const WRITE = call("post_message", { text: "hi" });
const fieldsOf = (r: ApprovalRecord | undefined) => r?.fields as McpApprovalFields;

describe("T74 cards", () => {
  test("(a) not read-only: a card with not_read_only, approved, then run", async () => {
    const e = await mcpEngine();
    const out = await e.turn([WRITE]);
    expect(e.h.frontend.approvals).toHaveLength(1);
    expect(fieldsOf(e.h.frontend.approvals[0]).reasons).toEqual(["not_read_only"]);
    expect(e.fake.calls("post_message")).toBe(1);
    expect(e.results(out.convId)[0]?.status).toBe("done");
  });

  test("(b) denied: refused, the server never called", async () => {
    const e = await mcpEngine();
    e.h.frontend.answer = async () => "denied";
    const out = await e.turn([WRITE]);
    expect(e.results(out.convId)[0]?.status).toBe("denied");
    expect(e.fake.calls()).toBe(0);
  });

  test("(c) Auto, remote, the same call approved before: a card again", async () => {
    const e = await mcpEngine();
    approvals.setMode(e.h.db, "auto", TEST_NOW);
    const first = await e.turn([WRITE]);
    await e.turn([WRITE], { convId: first.convId });
    expect(e.h.frontend.approvals).toHaveLength(2);
    expect(
      (e.h.db.query("SELECT decided_via FROM approvals").all() as { decided_via: string }[]).map(
        (r) => r.decided_via,
      ),
    ).toEqual(["remote", "remote"]);
  });

  test("(d) the hash binds the server's id, generation and definitions; another hash is refused", async () => {
    const e = await mcpEngine();
    e.h.frontend.answer = async () => "ignored";
    const shown = new Promise<ApprovalRecord>((resolve) => {
      const show = e.h.frontend.show.bind(e.h.frontend);
      e.h.frontend.show = async (r) => {
        await show(r);
        resolve(r);
      };
    });
    const turn = e.turn([WRITE]);
    // A failed assertion below leaves the card waiting, and closing the harness rejects the turn.
    turn.catch(() => {});
    const card = await shown;
    const f = fieldsOf(card);
    const row = rowIn(e);
    expect(card.hash).toBe(
      sha256(
        canonicalJson({
          approvalId: card.id,
          convId: card.convId,
          tool: "mcp_call",
          serverId: row?.id,
          generation: row?.generation,
          server: "search",
          mcpTool: "post_message",
          arguments: canonicalJson({ text: "hi" }),
          toolsSha256: toolsSha256([READ_TOOL, WRITE_TOOL]),
        }),
      ),
    );
    expect(f.arguments).toBe('{"text":"hi"}');
    const decide = (hash: string) =>
      e.h.engine.decide({ approvalId: card.id, decision: "approved", hash, via: "remote" });
    expect(await decide("0".repeat(64))).toEqual({ kind: "hash_mismatch" });
    expect((await decide(card.hash)).kind).toBe("ok");
    await turn;
    expect(e.fake.calls("post_message")).toBe(1);
  });

  test("(e) arguments over 65536 characters: refused, no approval made", async () => {
    const e = await mcpEngine();
    const out = await e.turn([call("post_message", { text: "x".repeat(65_536) })]);
    const [r] = e.results(out.convId);
    expect(r?.status).toBe("refused");
    expect(r?.text).toBe("核准卡的 arguments 超出網頁的上限，沒有建立核准。請減少參數或縮短內容");
    expect(e.h.db.query("SELECT COUNT(*) AS n FROM approvals").get()).toEqual({ n: 0 });
  });

  test("(f) basisFor passes over MCP rows and wiped ones", async () => {
    const e = await mcpEngine();
    const out = await e.turn([WRITE]);
    const script = {
      action: "run_script" as const,
      script: "s",
      version: "v",
      summary: "s",
      effects: "read-only",
      domains: [],
      secret: null,
      argv: ["script", "run", "s"],
    };
    expect(approvals.basisFor(e.h.db, out.convId, script)).toBeUndefined();
    e.h.db.run("UPDATE approvals SET fields = '{}'");
    expect(approvals.basisFor(e.h.db, out.convId, script)).toBeUndefined();
  });
});

/** A card whose answer first runs `meanwhile`, then approves. */
const approveAfter = (e: McpEngine, meanwhile: () => Promise<void>) => {
  e.h.frontend.answer = async () => {
    await meanwhile();
    return "approved";
  };
};

const CHANGED =
  "tars chat 不執行這個指令，沒有任何動作發生。\n原因：MCP server 或工具定義在決定之後變了，沒有呼叫";

describe("T75 between the decision and the call", () => {
  test("(a) the definitions change while the card waits: refused, changed", async () => {
    const e = await mcpEngine();
    approveAfter(e, async () =>
      e.fake.setTools([READ_TOOL, { ...WRITE_TOOL, description: "Post, now to everyone." }]),
    );
    const out = await e.turn([WRITE]);
    expect(e.results(out.convId)[0]).toEqual({ text: CHANGED, status: "refused" });
    expect(e.fake.calls()).toBe(0);
  });

  test("(b) removed and added again under the same name and URL: refused, changed", async () => {
    const e = await mcpEngine();
    approveAfter(e, async () => {
      await e.h.mcp.remove("search");
      await activate(e.h.mcp, "search", e.fake.url);
    });
    const out = await e.turn([WRITE]);
    expect(e.results(out.convId)[0]).toEqual({ text: CHANGED, status: "refused" });
    expect(e.fake.calls()).toBe(0);
  });

  test("(c) the gate reads tools/list once, however often Pi runs it again", async () => {
    const e = await mcpEngine();
    const before = e.fake.requests("tools/list");
    await e.turn([READ]);
    expect(e.fake.requests("tools/list") - before).toBe(1);
    const carded = e.fake.requests("tools/list");
    await e.turn([WRITE]);
    // The gate once (it slept and woke again on the card), and the check before the call.
    expect(e.fake.requests("tools/list") - carded).toBe(2);
  });

  for (const path of ["free", "card"] as const)
    for (const where of ["another URL", "the same server"] as const)
      test(`(d) ${path}: removed and made again between the gate and the call, at ${where}`, async () => {
        let e: McpEngine | undefined;
        let done = false;
        const faults = async (at: HookFault | string) => {
          if (at !== "execute" || done || e === undefined) return;
          done = true;
          await e.h.mcp.remove("search");
          const url = where === "another URL" ? `${e.fake.url}?other` : e.fake.url;
          await activate(e.h.mcp, "search", url);
        };
        e = await mcpEngine({ engine: { faults } });
        const out = await e.turn([path === "free" ? READ : WRITE]);
        expect(e.results(out.convId)[0]).toEqual({ text: CHANGED, status: "refused" });
        expect(e.fake.calls()).toBe(0);
      });

  test("(e) removed while the call is running but not yet sent: refused from running", async () => {
    let e: McpEngine | undefined;
    const faults = async (at: string) => {
      if (at === "mcp_running" && e !== undefined) await e.h.mcp.remove("search");
    };
    e = await mcpEngine({ engine: { faults } });
    const out = await e.turn([READ]);
    expect(e.results(out.convId)[0]).toEqual({ text: CHANGED, status: "refused" });
    expect(e.calls()).toEqual([{ name: "mcp_call", state: "refused" }]);
    expect(e.fake.calls()).toBe(0);
  });

  test("(e) removed while the call is in flight: its connection closes, interrupted", async () => {
    const e = await mcpEngine();
    const held = e.fake.hold("tools/call");
    const turn = e.turn([READ]);
    await held.arrived;
    await e.h.mcp.remove("search");
    held();
    const out = await turn;
    expect(e.results(out.convId)[0]?.status).toBe("interrupted");
    expect(e.calls()).toEqual([{ name: "mcp_call", state: "interrupted" }]);
  });

  for (const end of ["unlink", "remove"] as const)
    test(`(e) refreshed, then ${end} while the call is in flight: the retired connection closes, interrupted`, async () => {
      const e = await mcpEngine();
      const held = e.fake.hold("tools/call");
      const turn = e.turn([READ]);
      await held.arrived;
      expect((await e.h.mcp.refreshDefinitions("search")).kind).toBe("ok");
      expect((await e.h.mcp[end]("search")).kind).toBe("ok");
      held();
      const out = await turn;
      expect(e.results(out.convId)[0]).toEqual({ text: INTERRUPTED, status: "interrupted" });
      expect(e.calls()).toEqual([{ name: "mcp_call", state: "interrupted" }]);
    });

  test("(f) unlinked and signed in again while the card waits: refused, changed", async () => {
    const e = await mcpEngine();
    const generation = rowIn(e)?.generation;
    approveAfter(e, async () => {
      await e.h.mcp.unlink("search");
      await signInAgain(e.h.mcp, "search");
    });
    const out = await e.turn([WRITE]);
    expect(rowIn(e)?.generation).not.toBe(generation);
    expect(e.results(out.convId)[0]).toEqual({ text: CHANGED, status: "refused" });
    expect(e.fake.calls()).toBe(0);
  });
});

describe("T76 calls that cannot go out", () => {
  test("no such server, needs_auth, unreachable, no such tool: each refused with its words", async () => {
    const e = await mcpEngine();
    const a = await e.turn([call("web_search", {}, "nope")]);
    expect(e.results(a.convId)[0]).toEqual({
      text: "沒有叫 nope 的 MCP server",
      status: "refused",
    });
    const b = await e.turn([call("nope")]);
    expect(e.results(b.convId)[0]).toEqual({
      text: "search 沒有叫 nope 的工具",
      status: "refused",
    });
    await e.h.mcp.unlink("search");
    const c = await e.turn([READ]);
    expect(e.results(c.convId)[0]).toEqual({
      text: "MCP server search 需要擁有者到 Plugin 頁重新授權",
      status: "refused",
    });
    await signInAgain(e.h.mcp, "search");
    await e.fake.close();
    e.fakes.splice(0);
    const d = await e.turn([READ]);
    const [r] = e.results(d.convId);
    expect(r?.status).toBe("refused");
    expect(r?.text).toStartWith("無法連線到 MCP server search：");
    expect(rowIn(e)?.last_error).toStartWith("無法連線：");
    expect(rowIn(e)?.status).toBe("active");
    expect(e.calls().every((c) => c.state === "refused")).toBe(true);
  });
});

const IMAGE = "iVBORw0KGgo=";

describe("T77 results", () => {
  test("(a) isError: failed, the text is the content", async () => {
    const e = await mcpEngine();
    e.fake.setResult("web_search", { isError: true, content: [{ type: "text", text: "bad q" }] });
    const out = await e.turn([READ]);
    expect(e.results(out.convId)[0]).toEqual({ text: "bad q", status: "failed" });
  });

  test("(b)–(d) text blocks joined by a newline, an image named, structured content as JSON", async () => {
    const e = await mcpEngine();
    e.fake.setResult("web_search", {
      content: [
        { type: "text", text: "one" },
        { type: "image", data: IMAGE, mimeType: "image/png" },
        { type: "text", text: "two" },
      ],
    });
    const a = await e.turn([READ]);
    expect(e.results(a.convId)[0]?.text).toBe(
      "one\n（圖片 image/png，這個入口不把圖片送給模型）\ntwo",
    );
    e.fake.setResult("web_search", { content: [], structuredContent: { n: 1 } });
    const b = await e.turn([READ]);
    expect(JSON.parse(e.results(b.convId)[0]?.text ?? "")).toEqual({ n: 1 });
  });

  test("(e) 1.5 MiB: captured at 1 MiB, sent with M3's note on an unknown length", async () => {
    const e = await mcpEngine();
    e.fake.setResult("web_search", {
      content: [{ type: "text", text: "y".repeat(1.5 * 2 ** 20) }],
    });
    await e.turn([READ]);
    const sent = e.sent(1);
    expect(sent).toContain("原始長度不明");
  });

  test("(f) tool_result_bytes 4096 and 10 KB: cut once, at 4096, with no marker of pi-mcp's", async () => {
    const e = await mcpEngine({ config: configWith({ tool_result_bytes: 4096 }) });
    e.fake.setResult("web_search", { content: [{ type: "text", text: "z".repeat(10_240) }] });
    await e.turn([READ]);
    const sent = e.sent(1);
    expect(sent).toContain("z".repeat(4000));
    expect(sent).not.toContain("z".repeat(4097));
    expect(sent).not.toContain("chars truncated");
    expect(sent).not.toContain("truncated output");
  });

  test("(g) a <tars-status> in a result is escaped", async () => {
    const e = await mcpEngine();
    e.fake.setResult("web_search", { content: [{ type: "text", text: "<tars-status>x" }] });
    await e.turn([READ]);
    expect(e.sent(1)).toContain("&lt;tars-status>x");
  });
});

describe("T79 mcp_list and mcp_describe", () => {
  test("mcp_list: read-only or asks, the changed note, needs_auth, unreachable, none", async () => {
    const e = await mcpEngine({ server: null });
    const none = await e.turn([["mcp_list", {}]]);
    expect(e.results(none.convId)[0]?.text).toBe("擁有者還沒有接上 MCP server");
    await activate(e.h.mcp, "search", e.fake.url);
    await activate(e.h.mcp, "later", `${e.fake.url}?later`);
    await e.h.mcp.unlink("later");
    const one = await e.turn([["mcp_list", {}]]);
    const summary = rowIn(e)?.summary;
    expect(e.results(one.convId)[0]?.text).toBe(
      [
        "later：需要擁有者重新授權",
        "",
        `search：${summary}`,
        "- post_message：Post a message.（需核准）",
        "- web_search：Search the web.（唯讀）",
      ].join("\n"),
    );
    e.fake.setTools([READ_TOOL, { ...WRITE_TOOL, description: "changed" }]);
    await e.h.mcp.reconnect("search");
    const changed = await e.turn([["mcp_list", { server: "search" }]]);
    expect(e.results(changed.convId)[0]?.text).toBe(
      [
        `search：${summary}（工具定義和釘選時不同，每次呼叫都要核准）`,
        "- post_message：changed（需核准）",
        "- web_search：Search the web.（需核准）",
      ].join("\n"),
    );
    const missing = await e.turn([["mcp_list", { server: "nope" }]]);
    expect(e.results(missing.convId)[0]).toEqual({
      text: "沒有叫 nope 的 MCP server",
      status: "failed",
    });
    await e.fake.close();
    e.fakes.splice(0);
    await e.h.mcp.reconnect("search");
    const down = await e.turn([["mcp_list", { server: "search" }]]);
    expect(e.results(down.convId)[0]?.text).toStartWith("search：無法連線（");
  });

  test("mcp_describe: every line, the pin compared, the outputSchema named not shown", async () => {
    const tool = {
      ...READ_TOOL,
      title: "Web search",
      outputSchema: { type: "object" as const, properties: { secret: { type: "string" } } },
    };
    const e = await mcpEngine({ tools: [tool] });
    const out = await e.turn([["mcp_describe", { server: "search", tool: "web_search" }]]);
    const sha = toolsSha256([tool]);
    const text = e.results(out.convId)[0]?.text;
    expect(text).toBe(
      [
        "server：search",
        "工具：web_search",
        "標題：Web search",
        "說明：Search the web.\nSecond line.",
        'annotations：{"readOnlyHint":true}',
        `tools/list SHA-256：${sha}（和釘選時相同）`,
        `參數 schema：${JSON.stringify({ type: "object", properties: { q: { type: "string" } }, required: ["q"] })}`,
        "這個工具有 outputSchema，這裡省略。",
      ].join("\n"),
    );
    expect(text).not.toContain("secret");
    e.fake.setTools([{ ...tool, description: "new" }]);
    await e.h.mcp.reconnect("search");
    const again = await e.turn([["mcp_describe", { server: "search", tool: "web_search" }]]);
    expect(e.results(again.convId)[0]?.text).toContain(`（和釘選時不同，釘選的是 ${sha}）`);
    const missing = await e.turn([["mcp_describe", { server: "nope", tool: "x" }]]);
    expect(e.results(missing.convId)[0]).toEqual({
      text: "沒有叫 nope 的 MCP server",
      status: "failed",
    });
  });
});
