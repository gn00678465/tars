import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "../../../src/core/hash.ts";
import { gatherDossier, renderDossier } from "../../../src/features/script/dossier.ts";
import { checkApproval, versionId } from "../../../src/features/script/library.ts";
import { parseScriptMeta, ScriptMetaError } from "../../../src/features/script/metadata.ts";
import { tempHome } from "../../helpers.ts";
import { isolatedPaths } from "../agent/db-fixture.ts";
import { NO_INDEX, submitted } from "./gates.ts";
import { approveSample, installSample, sampleScript } from "./sample.ts";

const NOW = new Date("2026-11-16T12:00:00Z");

const lines = (dangerous?: string) => [
  'name = "ledger"',
  'summary = "帳本"',
  'domains = ["api.example.com"]',
  'effects = "external-write"',
  ...(dangerous === undefined ? [] : [`dangerous = ${dangerous}`]),
  'args = "add | delete --id <id>"',
  'outputs = "o"',
  'exit = { 0 = "ok" }',
];
const meta = (dangerous?: string) =>
  parseScriptMeta(sampleScript({ dependencies: [], tarsLines: lines(dangerous) }));

function problems(dangerous: string): readonly string[] {
  try {
    meta(dangerous);
  } catch (err) {
    if (err instanceof ScriptMetaError) return err.problems;
    throw err;
  }
  return [];
}

describe("T98 metadata 的 dangerous", () => {
  test("T98(a) 沒寫是 []", () => {
    expect(meta().dangerous).toEqual([]);
    expect(meta('["update", "delete"]').dangerous).toEqual(["update", "delete"]);
  });

  test("T98(b) 不合格的各自得到 ScriptMetaError", () => {
    expect(problems('"delete"')).toEqual(["dangerous must be an array of strings"]);
    expect(problems('["delete", 1]')).toEqual(["dangerous must be an array of strings"]);
    expect(problems("[1]")).toEqual(["dangerous must be an array of strings"]);
    expect(problems('["delete", "delete"]')).toEqual(['dangerous lists "delete" twice']);
    const many = JSON.stringify(Array.from({ length: 17 }, (_, i) => `s${i}`));
    expect(problems(many)).toEqual(["dangerous lists at most 16 subcommands"]);
    expect(problems(JSON.stringify(Array.from({ length: 16 }, (_, i) => `s${i}`)))).toEqual([]);
    for (const bad of ["Delete", "1x", "-x", "a_b", `a${"b".repeat(32)}`])
      expect(problems(JSON.stringify([bad]))).toEqual([
        `dangerous subcommand "${bad}" must match ^[a-z][a-z0-9-]{0,31}$`,
      ]);
    expect(problems('[""]')).toEqual(["dangerous has an empty subcommand"]);
  });

  test("T98(c) dossier 印 dangerous 那一行", async () => {
    const render = async (dangerous?: string) => {
      const source = sampleScript({ dependencies: [], tarsLines: lines(dangerous) });
      const scripts = tempHome();
      const dossier = await gatherDossier(scripts, await submitted(scripts, source, NOW), NO_INDEX);
      return renderDossier(dossier, NOW).split("\n");
    };
    const withList = await render('["update", "delete"]');
    expect(withList).toContain("dangerous: update, delete (always asks, even in full access)");
    expect(withList.indexOf("dangerous: update, delete (always asks, even in full access)")).toBe(
      withList.findIndex((l) => l.startsWith("effects:")) + 1,
    );
    expect(await render()).toContain("dangerous: (none)");
  });

  test("T98(d) examples/scripts/fava-ledger 宣告 update 與 delete", () => {
    const source = readFileSync(
      join(import.meta.dir, "../../../examples/scripts/fava-ledger/script.py"),
      "utf8",
    );
    expect(parseScriptMeta(source).dangerous).toEqual(["update", "delete"]);
  });

  test("T98(e) 改了 dangerous 那一行，版本 id 不同，重新核可前不能執行", async () => {
    const before = sampleScript({ dependencies: [], tarsLines: lines('["delete"]') });
    const after = sampleScript({ dependencies: [], tarsLines: lines("[]") });
    expect(versionId(sha256(before), sha256(""))).not.toBe(versionId(sha256(after), sha256("")));
    const paths = isolatedPaths();
    const dir = installSample(paths.scripts, "ledger", before);
    const version = join(dir, "versions", "0123456789abcdef");
    approveSample(version, before);
    expect(await checkApproval(version, before)).toEqual({
      script: sha256(before),
      lock: sha256(""),
    });
    writeFileSync(join(version, "script.py"), after);
    expect(await checkApproval(version, after)).toBe("script.py changed after approval");
  });
});
