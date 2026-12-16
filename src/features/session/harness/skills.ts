import { lstat, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { ensureSymlink } from "../../../core/fs.ts";
import type { TarsPaths } from "../../../core/paths.ts";

/**
 * Skills a harness reads in place of the installed one of the same name, relative to the skills
 * directory. Upstream beancount-ledger connects with curl and BEANCOUNT_* variables that tars
 * never sets; the variant goes through the fava-ledger script, whose key stays in the keyring.
 */
export const HARNESS_VARIANTS: Readonly<Record<string, string>> = {
  "beancount-ledger": "tars-mode/reference/ledger-harness.md",
};

/** Makes dir hold one link per installed skill, and a SKILL.md link for each variant. */
export async function linkSkills(paths: TarsPaths, dir: string): Promise<void> {
  await replaceLink(dir);
  await mkdir(dir, { recursive: true });
  const names = (await readdir(paths.skills, { withFileTypes: true }))
    .filter((d) => d.isDirectory() || d.isSymbolicLink())
    .map((d) => d.name);
  for (const name of names) {
    const path = join(dir, name);
    const variant = HARNESS_VARIANTS[name];
    if (variant === undefined) {
      await ensureSymlink(join(paths.skills, name), path);
      continue;
    }
    await replaceLink(path);
    await mkdir(path, { recursive: true });
    await ensureSymlink(join(paths.skills, variant), join(path, "SKILL.md"));
  }
  for (const name of await readdir(dir))
    if (!names.includes(name)) await rm(join(dir, name), { recursive: true, force: true });
}

/** A link where a directory belongs is removed, never followed. */
async function replaceLink(path: string): Promise<void> {
  if ((await lstat(path).catch(() => undefined))?.isSymbolicLink()) await rm(path);
}
