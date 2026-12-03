// T93, the notices half: THIRD_PARTY_NOTICES.md covers pi-mcp and what it brings.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO } from "../agent/pi-fixture.ts";

test("T93 THIRD_PARTY_NOTICES.md names pi-mcp, its dependencies and the MCP TypeScript SDK", () => {
  const notices = readFileSync(join(REPO, "THIRD_PARTY_NOTICES.md"), "utf8");
  const section = notices.slice(notices.indexOf("## Pi MCP 與依賴"));
  expect(section.startsWith("## Pi MCP 與依賴")).toBe(true);
  for (const part of [
    "`@earendil-works/pi-mcp` 1.7.0",
    "### cross-spawn 7.0.6",
    "### which 2.0.2",
    "### isexe 2.0.0",
    "### path-key 3.1.1",
    "### shebang-command 2.0.0",
    "### shebang-regex 3.0.0",
    "### MCP TypeScript SDK",
    "Copyright (c) 2024 Anthropic, PBC",
    "The ISC License",
  ])
    expect(section).toContain(part);
});
