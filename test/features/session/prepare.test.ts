import { describe, expect, test } from "bun:test";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { sha256 } from "../../../src/core/hash.ts";
import { frontMatter } from "../../../src/features/agent/prompt.ts";
import { harnessEntries } from "../../../src/features/session/harness/registry.ts";
import { HARNESS_VARIANTS } from "../../../src/features/session/harness/skills.ts";
import { installedHome } from "./fixture.ts";

/** Every entry under dir: type plus file content or link target. */
function tree(dir: string, prefix = ""): string[] {
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const path = join(dir, name);
      const rel = `${prefix}${name}`;
      const st = lstatSync(path);
      if (st.isSymbolicLink()) return [`${rel} -> ${readlinkSync(path)}`];
      if (st.isDirectory()) return [`${rel}/`, ...tree(path, `${rel}/`)];
      return [`${rel} = ${readFileSync(path, "utf8")}`];
    });
}

test("prepare converges: rerunning, even after tampering, yields the same tree", async () => {
  const { paths, home } = await installedHome();
  const before = tree(paths.harness);

  for (const [, adapter] of harnessEntries) await adapter.prepare(paths);
  expect(tree(paths.harness)).toEqual(before);

  const claudeSkills = join(paths.harness, "claude/plugin/skills");
  rmSync(claudeSkills, { recursive: true });
  symlinkSync(home, claudeSkills);
  writeFileSync(join(paths.harness, "claude/plugin/.claude-plugin/plugin.json"), "{}");
  rmSync(join(paths.harness, "agy-home/.gemini/GEMINI.md"));
  for (const [, adapter] of harnessEntries) await adapter.prepare(paths);
  expect(tree(paths.harness)).toEqual(before);
});

test("each harness links every installed skill into a directory of its own", async () => {
  const { paths } = await installedHome();
  for (const dir of ["claude/plugin/skills", "agy-home/.gemini/config/skills"]) {
    const skills = join(paths.harness, dir);
    expect(lstatSync(skills).isDirectory()).toBe(true);
    expect(readlinkSync(join(skills, "alpha"))).toBe(join(paths.skills, "alpha"));
    expect(readFileSync(join(skills, "alpha/SKILL.md"), "utf8")).toBe("alpha");
  }
});

test("beancount-ledger reads its harness variant; a removed skill leaves no link", async () => {
  const { paths } = await installedHome();
  mkdirSync(join(paths.skills, "beancount-ledger"));
  writeFileSync(join(paths.skills, "beancount-ledger/SKILL.md"), "upstream");
  mkdirSync(join(paths.skills, "tars-mode/reference"), { recursive: true });
  writeFileSync(join(paths.skills, HARNESS_VARIANTS["beancount-ledger"] as string), "variant");
  for (const [, adapter] of harnessEntries) await adapter.prepare(paths);
  rmSync(join(paths.skills, "alpha"), { recursive: true });
  for (const [, adapter] of harnessEntries) await adapter.prepare(paths);
  for (const dir of ["claude/plugin/skills", "agy-home/.gemini/config/skills"]) {
    const skills = join(paths.harness, dir);
    expect(readFileSync(join(skills, "beancount-ledger/SKILL.md"), "utf8")).toBe("variant");
    expect(readdirSync(skills).sort()).toEqual(["beancount-ledger", "tars-mode"]);
  }
});

const REPO_SKILLS = join(import.meta.dir, "../../../tars-skills");
const ledgerHarness = () =>
  readFileSync(join(REPO_SKILLS, HARNESS_VARIANTS["beancount-ledger"] as string), "utf8");

describe("ledger-harness.md (beancount-ledger for tars claude and agy)", () => {
  test("goes through the fava-ledger script, never curl or BEANCOUNT_ variables", () => {
    const text = ledgerHarness();
    expect(text).toContain("tars script run fava-ledger");
    expect(text).toContain("../tars-mode/reference/ledger-chat.md");
    expect(text).not.toMatch(/BEANCOUNT_|--variable|Bearer/);
  });

  test("upstream beancount-ledger/SKILL.md changed: re-read it, sync ledger-harness.md, then set its upstream_sha256 to the new sha256", () => {
    const meta = frontMatter(ledgerHarness());
    expect(meta?.upstream_path).toBe("beancount-ledger/SKILL.md");
    const upstream = readFileSync(join(REPO_SKILLS, "beancount-ledger/SKILL.md"));
    expect(meta?.upstream_sha256).toBe(sha256(upstream));
  });
});
