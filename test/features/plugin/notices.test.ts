// T93: THIRD_PARTY_NOTICES.md covers pi-mcp and what it brings; GLOSSARY.md has M4's words.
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

test("T93 GLOSSARY.md: the MCP way to run unasked, and the three M4 terms", () => {
  const glossary = readFileSync(join(REPO, "GLOSSARY.md"), "utf8");
  const unasked = glossary.slice(glossary.indexOf("**免核准**"));
  // M5 made the entry a list of six (T135); it ends where the next section starts.
  const entry = unasked.slice(0, unasked.indexOf("\n## "));
  expect(entry).toContain("有六條路徑");
  expect(entry).toContain("readOnlyHint: true");
  expect(entry).toContain("destructiveHint: true");
  for (const term of ["**Plugin（內建）**", "**Remote MCP server**", "**釘選**"])
    expect(glossary).toContain(term);
});
