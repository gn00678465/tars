// T63: the pi-mcp package and the built-in plugin list.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { BUILTIN_PLUGINS, PI_MCP_VERSION } from "../../../src/features/plugin/registry.ts";
import { run } from "../../../src/main.ts";
import { testDeps } from "../../helpers.ts";
import { REPO } from "../agent/pi-fixture.ts";

describe("T63 package and plugin", () => {
  test("T63(a) package.json pins pi-mcp to exactly 1.7.0", async () => {
    const pkg = (await Bun.file(join(REPO, "package.json")).json()) as {
      dependencies: Record<string, string>;
    };
    expect(pkg.dependencies["@earendil-works/pi-mcp"]).toBe("1.7.0");
  });

  test("T63(b) PI_MCP_VERSION is the installed package's version", async () => {
    const installed = (await Bun.file(
      join(REPO, "node_modules/@earendil-works/pi-mcp/package.json"),
    ).json()) as { version: string };
    expect(PI_MCP_VERSION).toBe(installed.version);
  });

  test("T63(c) BUILTIN_PLUGINS", () => {
    expect(BUILTIN_PLUGINS).toEqual([
      {
        id: "mcp",
        name: "MCP",
        package: "@earendil-works/pi-mcp",
        version: "1.7.0",
        description:
          "連接 Remote MCP server（Streamable HTTP，OAuth 2.1 授權），提供 mcp_list、mcp_describe、mcp_call 三個工具。",
        tools: ["mcp_list", "mcp_describe", "mcp_call"],
      },
    ]);
  });

  test("T63(d) tars plugin list --json", async () => {
    const deps = testDeps();
    expect(await run(["plugin", "list", "--json"], deps)).toBe(0);
    expect(JSON.parse(deps.io.stdout.join("\n"))).toEqual({ plugins: BUILTIN_PLUGINS });
  });
});
