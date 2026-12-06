// The owner's setting per MCP tool: default keeps M4-D7, ask always asks, allow runs a write
// without a card; a destructive tool or a definition that left the pin asks whatever it says.
import { afterEach, describe, expect, test } from "bun:test";
import type { Tool } from "@earendil-works/pi-mcp";
import type { ApprovalRecord, McpApprovalFields } from "../../../src/features/agent/types.ts";
import * as store from "../../../src/features/mcp/store.ts";
import { mcpEngine, rowIn, stopEngines, type McpEngine } from "./engine-fixture.ts";
import { mcpWorld, READ_TOOL, WRITE_TOOL, addActive, type McpWorld } from "./fixture.ts";

afterEach(stopEngines);

const DELETE_TOOL: Tool = {
  name: "delete_page",
  description: "Delete a page.",
  inputSchema: { type: "object", properties: {} },
  annotations: { destructiveHint: true },
};

const call = (tool: string, args: Record<string, unknown> = {}) =>
  ["mcp_call", { server: "search", tool, arguments: args }] as const;
const reasonsOf = (r: ApprovalRecord | undefined) =>
  (r?.fields as McpApprovalFields | undefined)?.reasons;
const set = (e: McpEngine, tools: string[], policy: store.ToolPolicy | "default") =>
  store.setToolPolicies(e.h.db, { id: rowIn(e)?.id as string, tools, policy, now: 1 });
const basisOf = (e: McpEngine) =>
  (
    e.h.db.query("SELECT decided_via, auto_basis FROM approvals").all() as {
      decided_via: string;
      auto_basis: string | null;
    }[]
  ).map((r) => `${r.decided_via}:${r.auto_basis}`);

describe("the gate", () => {
  test("allow: a write runs with no card, recorded as an approval with its basis", async () => {
    const e = await mcpEngine();
    set(e, ["post_message"], "allow");
    const out = await e.turn([call("post_message", { text: "hi" })]);
    expect(e.h.frontend.approvals).toHaveLength(0);
    expect(e.fake.calls("post_message")).toBe(1);
    expect(e.results(out.convId)[0]?.status).toBe("done");
    expect(basisOf(e)).toEqual([`auto:tool:${rowIn(e)?.id}/post_message`]);
  });

  test("ask: a read-only tool gets a card with owner_asks; a write's card has it too", async () => {
    const e = await mcpEngine();
    set(e, ["web_search", "post_message"], "ask");
    await e.turn([call("web_search", { q: "x" }), call("post_message", { text: "hi" })]);
    expect(e.h.frontend.approvals.map(reasonsOf)).toEqual([
      ["owner_asks"],
      ["not_read_only", "owner_asks"],
    ]);
    expect(e.fake.calls()).toBe(2);
  });

  test("default again: back to M4-D7", async () => {
    const e = await mcpEngine();
    set(e, ["web_search"], "ask");
    set(e, ["web_search"], "default");
    await e.turn([call("web_search", { q: "x" })]);
    expect(e.h.frontend.approvals).toHaveLength(0);
  });

  test("allow on a tool the pin calls destructive is ignored: a card", async () => {
    const e = await mcpEngine({ tools: [READ_TOOL, WRITE_TOOL, DELETE_TOOL] });
    set(e, ["delete_page"], "allow");
    await e.turn([call("delete_page")]);
    expect(e.h.frontend.approvals.map(reasonsOf)).toEqual([["destructive", "not_read_only"]]);
  });

  test("allow, then the server changes its definitions: a card, and the setting stays", async () => {
    const e = await mcpEngine();
    set(e, ["post_message"], "allow");
    e.fake.setTools([READ_TOOL, { ...WRITE_TOOL, description: "Post anywhere." }]);
    await e.turn([call("post_message", { text: "hi" })]);
    expect(e.h.frontend.approvals.map(reasonsOf)).toEqual([["not_read_only", "changed"]]);
    expect(store.toolPolicy(e.h.db, rowIn(e)?.id as string, "post_message")).toBe("allow");
  });
});

describe("the service", () => {
  let w: McpWorld;
  afterEach(async () => {
    await w.service.close();
    await w.fake.close();
  });

  test("toolsOf lists the pin with each setting; a destructive tool's allow reads as default", async () => {
    w = await mcpWorld({ tools: [READ_TOOL, WRITE_TOOL, DELETE_TOOL] });
    await addActive(w);
    const id = store.byName(w.db, "search")?.id as string;
    store.setToolPolicies(w.db, { id, tools: ["delete_page"], policy: "allow", now: 1 });
    expect(w.service.setToolPolicy("search", ["post_message"], "allow")).toEqual({
      kind: "ok",
      server: "search",
    });
    const r = await w.service.toolsOf("search");
    if (r.kind !== "ok") throw new Error(JSON.stringify(r));
    expect(r.ownClient).toBe(false);
    expect(r.tools.map((t) => [t.name, t.readOnly, t.destructive, t.policy])).toEqual([
      ["delete_page", false, true, "default"],
      ["post_message", false, false, "allow"],
      ["web_search", true, false, "default"],
    ]);
  });

  test("setToolPolicy refuses allow on a destructive tool and a name the pin lacks, writing nothing", async () => {
    w = await mcpWorld({ tools: [READ_TOOL, WRITE_TOOL, DELETE_TOOL] });
    await addActive(w);
    expect(
      w.service.setToolPolicy("search", ["post_message", "delete_page"], "allow"),
    ).toMatchObject({
      kind: "failed",
      code: "invalid",
      message: "delete_page 標示會刪改資料，只能一律詢問",
    });
    expect(w.service.setToolPolicy("search", ["nope"], "ask")).toMatchObject({
      kind: "failed",
      code: "invalid",
    });
    expect(w.service.setToolPolicy("other", ["web_search"], "ask")).toMatchObject({
      kind: "failed",
      code: "not_found",
    });
    expect(store.toolPolicies(w.db, store.byName(w.db, "search")?.id as string).size).toBe(0);
    expect(w.service.setToolPolicy("search", ["delete_page"], "ask").kind).toBe("ok");
  });

  test("removing the server deletes its settings", async () => {
    w = await mcpWorld();
    await addActive(w);
    const id = store.byName(w.db, "search")?.id as string;
    w.service.setToolPolicy("search", ["post_message"], "allow");
    await w.service.remove("search");
    expect(store.toolPolicies(w.db, id).size).toBe(0);
  });
});
