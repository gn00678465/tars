import { TarsError } from "./exit.ts";

// macOS has no getent; id -P prints the same passwd line from Open Directory.
const LOOKUP: Partial<Record<NodeJS.Platform, (uid: string) => string[]>> = {
  linux: (uid) => ["getent", "passwd", uid],
  darwin: (uid) => ["/usr/bin/id", "-P", uid],
};

/**
 * The home directory in the account database. Bun's os.userInfo().homedir returns $HOME, which
 * `tars agy` points at a directory of its own, so it cannot say where the user's files are.
 */
export function accountHome(): string {
  const uid = process.getuid?.();
  const lookup = LOOKUP[process.platform];
  if (uid === undefined || lookup === undefined)
    throw new TarsError(`cannot look up the current user's home on ${process.platform}`);
  const argv = lookup(String(uid));
  const proc = Bun.spawnSync(argv);
  const home = proc.exitCode === 0 ? homeFromPasswdLine(proc.stdout.toString()) : undefined;
  if (home === undefined) throw new TarsError(`${argv.join(" ")} gave no home directory`);
  return home;
}

/** getent's 7 fields and id -P's 10 both end with home and shell. */
export function homeFromPasswdLine(line: string): string | undefined {
  const home = line.trim().split(":").at(-2);
  return home?.startsWith("/") ? home : undefined;
}
