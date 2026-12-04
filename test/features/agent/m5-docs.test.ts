// T135: M5's words in GLOSSARY.md, the font's notice and licence, and the script template's line.
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO } from "./pi-fixture.ts";

const read = (path: string) => readFileSync(join(REPO, path), "utf8");

/** The entries as M5 found them (commit 730c958), which M5 must leave as they were. */
const KEPT: Record<string, string> = {
  "Plugin（內建）":
    "**Plugin（內建）**：\n隨 tars 安裝的 Pi extension，網頁的 Plugin 頁列出它們，不能從網頁安裝。",
  "Remote MCP server":
    "**Remote MCP server**：\n擁有者用 HTTPS 網址與 OAuth 2.1 接上的 MCP server。",
  釘選: "**釘選**：\n第一次授權成功或擁有者按「重新整理定義」時，記下 `tools/list` 的 SHA-256；之後的呼叫拿它比對。重試連線與重新授權都不改它。",
  中斷: "**中斷**：\n本機端行程意外結束，重啟後把進行中的項目標記為「中斷」。\n_Avoid_: 把它和中止混用",
  結果不明:
    "**結果不明**：\n一次工具呼叫可能已經生效，但沒有確定的結果。成因有中斷、逾時、被訊號結束；網路錯誤分不出來，不算。\n_Avoid_: 把它和中斷混為一談；中斷只是成因之一",
};
/** beancount-ledger is an upstream skill (upstream.json): its SKILL.md as of 730c958. */
const SKILL_SHA256 = "9df4516b2bebabd0ac3c9998501d0e512241bddbd600c6c81cf587181fec115b";

/** One `**term**：` entry, up to the blank line after it. */
function entry(glossary: string, term: string): string {
  const at = glossary.indexOf(`**${term}**：`);
  expect([term, at >= 0]).toEqual([term, true]);
  const rest = glossary.slice(at);
  const end = rest.indexOf("\n\n");
  return end < 0 ? rest : rest.slice(0, end);
}

test("T135(a) GLOSSARY.md: M5's terms, six ways to run unasked, M4's entries unchanged", () => {
  const glossary = read("GLOSSARY.md");
  for (const term of ["全面放行", "此對話皆允許", "危險清單", "危險子指令", "提問卡"])
    entry(glossary, term);
  const unasked = glossary.slice(glossary.indexOf("**免核准**："));
  const list = unasked.slice(0, unasked.indexOf("\n## "));
  expect(list).toContain("有六條路徑");
  for (const n of [1, 2, 3, 4, 5, 6]) expect(list).toContain(`\n${n}. `);
  expect(list).not.toContain("\n7. ");
  expect(list).toContain("危險清單上的動作不走任何一條。");
  for (const [term, text] of Object.entries(KEPT)) expect(entry(glossary, term)).toBe(text);
});

test("T135(b) THIRD_PARTY_NOTICES.md: JetBrains Mono under OFL, no Noto Sans TC; OFL.txt ships", () => {
  const notices = read("THIRD_PARTY_NOTICES.md");
  expect(notices).toContain("JetBrains Mono");
  expect(notices).toContain("SIL Open Font License");
  expect(notices).not.toContain("Noto Sans TC");
  const ofl = join(REPO, "apps/web/src/assets/fonts/OFL.txt");
  expect(existsSync(ofl)).toBe(true);
  expect(readFileSync(ofl, "utf8")).toMatch(/^Copyright \d{4} The JetBrains Mono Project Authors/m);
});

test("T135(c) script-writing.md shows dangerous; beancount-ledger's SKILL.md is as upstream left it", () => {
  expect(read("tars-skills/tars-mode/reference/script-writing.md")).toContain(
    '# dangerous = ["delete"]       # 任何核准方式都出卡的子指令；入庫時擁有者會看到。沒有就刪掉這行',
  );
  const skill = readFileSync(join(REPO, "tars-skills/beancount-ledger/SKILL.md"));
  expect(new Bun.CryptoHasher("sha256").update(skill).digest("hex")).toBe(SKILL_SHA256);
});
