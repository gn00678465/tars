/** pi-mcp exports no `./package.json`, so its version is written here and a test compares it. */
export const PI_MCP_VERSION = "1.7.0";

export interface BuiltinPlugin {
  readonly id: "mcp";
  readonly name: string;
  readonly package: string;
  readonly version: string;
  readonly description: string;
  readonly tools: readonly string[];
}

/** Installed with tars and always on: M4 has no switch, and the web page cannot install plugins. */
export const BUILTIN_PLUGINS: readonly BuiltinPlugin[] = [
  {
    id: "mcp",
    name: "MCP",
    package: "@earendil-works/pi-mcp",
    version: PI_MCP_VERSION,
    description:
      "連接 Remote MCP server（Streamable HTTP，OAuth 2.1 授權），提供 mcp_list、mcp_describe、mcp_call 三個工具。",
    tools: ["mcp_list", "mcp_describe", "mcp_call"],
  },
];
