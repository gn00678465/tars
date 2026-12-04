// T84: an MCP card on the wire, in the notification and on the terminal.
import { describe, expect, test } from "bun:test";
import { wireApproval as wireApprovalSchema } from "@tars/protocol";
import { DEFAULT_NOTIFY } from "../../../src/features/agent/config.ts";
import { approvalCard } from "../../../src/features/agent/tty-frontend.ts";
import type { ApprovalRecord, McpApprovalFields } from "../../../src/features/agent/types.ts";
import { Notifier } from "../../../src/features/serve/notify.ts";
import { wireApproval } from "../../../src/features/serve/wire.ts";
import { APPROVAL_ID, manualTimers, recordedLog } from "./fixture.ts";

const ARGS = '{"note":"第一行\\n第二行","q":"' + "x".repeat(300) + '"}';

const fields: McpApprovalFields = {
  action: "mcp_call",
  serverId: "0d3c6d7e-0000-4000-8000-000000000001",
  generation: 2,
  server: "search",
  serverUrl: "https://mcp.example.com/mcp",
  tool: "web_search",
  title: "網路搜尋",
  description: "Search the web.",
  arguments: ARGS,
  reasons: ["not_read_only", "changed"],
  toolsSha256: "1".repeat(64),
  pinnedSha256: "2".repeat(64),
  expiresAt: 1_800_000_300_000,
  approvalId: APPROVAL_ID,
};

const record: ApprovalRecord = {
  id: APPROVAL_ID,
  toolCallId: "call-1",
  convId: "01a1fd71-be41-71e7-809a-4bb1e56800cc",
  hash: "a".repeat(64),
  state: "pending",
  createdAt: 1_800_000_000_000,
  expiresAt: 1_800_000_300_000,
  fields,
};

describe("T84 an MCP card around the approval", () => {
  test("(a) serve's wireApproval makes the MCP card, which the protocol takes", () => {
    const w = wireApproval(record);
    expect(wireApprovalSchema.safeParse(w).success).toBe(true);
    expect(w).toEqual({
      approvalId: APPROVAL_ID,
      conv: record.convId,
      hash: record.hash,
      action: "mcp_call",
      server: "search",
      serverUrl: "https://mcp.example.com/mcp",
      tool: "web_search",
      title: "網路搜尋",
      description: "Search the web.",
      arguments: ARGS,
      reasons: ["not_read_only", "changed"],
      toolsSha256: "1".repeat(64),
      pinnedSha256: "2".repeat(64),
      expiresAt: 1_800_000_300_000,
      callId: "call-1",
    });
  });

  test("(b) the notification names the server and tool, nothing of the arguments", async () => {
    const timers = manualTimers();
    const runs: string[][] = [];
    const n = new Notifier({
      config: { ...DEFAULT_NOTIFY, script: "push" },
      run: async (argv) => {
        runs.push([...argv]);
        return 0;
      },
      now: timers.now,
      timers,
      log: recordedLog(),
      turnRunning: () => false,
      turnMayRunTool: () => false,
    });
    await n.approval(record);
    const argv = runs[0] ?? [];
    expect(argv[argv.indexOf("--body") + 1]).toBe("呼叫 MCP 工具 search/web_search（e56800aa）");
    expect(JSON.stringify(runs)).not.toContain("xxxx");
  });

  test("(c) tars chat's card lists server, tool, URL, reasons and the arguments whole", () => {
    const card = approvalCard(record);
    expect(card).toContain("MCP 工具：search/web_search（網路搜尋）");
    expect(card).toContain("server 網址：https://mcp.example.com/mcp");
    expect(card).toContain("需要核准的原因：工具沒有標示唯讀；工具定義和連線時釘選的不同");
    // Whole, on one line: a newline inside a value shows as \n.
    expect(card).toContain(`參數：${ARGS}`);
  });
});
