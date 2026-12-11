import type { ToolSpec } from "../agent/types.ts";

/**
 * Layer 0's MCP tools. Fixed text with no server in it: the tools sent are the same bytes whatever
 * servers are connected, online, or added mid-conversation; servers reach the model only through
 * layer 2 and tool results.
 */
export const MCP_TOOL_SPECS: readonly ToolSpec[] = [
  {
    name: "mcp_list",
    description:
      "列出擁有者接上的 MCP server 與它們的工具，每個工具標出唯讀或需核准。給 server 時只列那一個。",
    inputSchema: {
      type: "object",
      properties: { server: { type: "string", description: "MCP server 的名稱" } },
      additionalProperties: false,
    },
  },
  {
    name: "mcp_describe",
    description:
      "讀一個 MCP 工具的說明、annotations 與參數 schema。不確定參數怎麼填時，先讀再呼叫。",
    inputSchema: {
      type: "object",
      properties: { server: { type: "string" }, tool: { type: "string" } },
      required: ["server", "tool"],
      additionalProperties: false,
    },
  },
  {
    name: "mcp_call",
    description:
      "呼叫一個 MCP 工具，arguments 照 mcp_describe 的參數 schema 填。標示唯讀、而且定義和擁有者連線時釘選的相同的工具直接執行；其他的會先問擁有者核准。",
    inputSchema: {
      type: "object",
      properties: {
        server: { type: "string" },
        tool: { type: "string" },
        arguments: { type: "object" },
      },
      required: ["server", "tool"],
      additionalProperties: false,
    },
  },
];
