import type { KeyringBackend } from "./secrets.ts";

/**
 * macOS keychain through /usr/bin/security. The keychain grants an item to the program that reads
 * it: tars's ad-hoc signature changes with every build, so each build had to be allowed again for
 * every secret, and tars serve or a session over SSH, which cannot show that prompt, failed with
 * -25308. Items go through security instead, which the keychain trusts as one Apple tool
 * ("apple-tool:" partition) across tars builds. Any program of the user can read them the same
 * way, as any program can through Secret Service on Linux.
 */
const SECURITY = "/usr/bin/security";
const NOT_FOUND = 44;
/** Finite, so a prompt no one answers (tars serve, a session over SSH) ends in an error. */
const TIMEOUT_MS = 120_000;
/** Service and item names tars uses; they go unquoted into a `security -i` command line. */
const PLAIN = /^[A-Za-z0-9:._-]+$/;

export interface SecurityResult {
  readonly exitCode: number | null;
  readonly stderr: string;
}

export type RunSecurity = (args: readonly string[], stdin?: string) => Promise<SecurityResult>;

const runSecurity: RunSecurity = async (args, stdin) => {
  const proc = Bun.spawn([SECURITY, ...args], {
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "ignore",
    stderr: "pipe",
    timeout: TIMEOUT_MS,
  });
  const stderr = await new Response(proc.stderr).text();
  await proc.exited;
  if (proc.signalCode !== null)
    throw new Error(`the keychain did not answer within ${TIMEOUT_MS / 1000}s`);
  return { exitCode: proc.exitCode, stderr };
};

/**
 * The value in `security find-generic-password -g`'s password line: quoted as it is when it is
 * plain printable text, else in hex after 0x.
 */
export function passwordFromLine(stderr: string): string | undefined {
  const line = stderr.split("\n").find((l) => l.startsWith("password: "));
  if (line === undefined) return undefined;
  const rest = line.slice("password: ".length);
  const hex = /^0x([0-9A-Fa-f]*)(\s|$)/.exec(rest);
  if (hex) return Buffer.from(hex[1] as string, "hex").toString("utf8");
  if (rest === "") return "";
  return rest.startsWith('"') && rest.endsWith('"') ? rest.slice(1, -1) : undefined;
}

const plain = (s: string) => {
  if (!PLAIN.test(s)) throw new Error(`not a keychain name tars uses: ${s}`);
  return s;
};

const failure = (r: SecurityResult) =>
  new Error(r.stderr.trim().split("\n").at(-1) || `security exited ${r.exitCode}`);

export function securityBackend(run: RunSecurity = runSecurity): KeyringBackend {
  const get: KeyringBackend["get"] = async ({ service, name }) => {
    const r = await run(["find-generic-password", "-s", plain(service), "-a", plain(name), "-g"]);
    if (r.exitCode === NOT_FOUND) return null;
    const value = r.exitCode === 0 ? passwordFromLine(r.stderr) : undefined;
    if (value === undefined) throw failure(r);
    return value;
  };
  return {
    get,
    // The value goes in hex on stdin, never in argv where ps shows it. `security -i` ends 0 even
    // when the command in it fails, so the write is read back.
    set: async ({ service, name, value }) => {
      const hex = Buffer.from(value, "utf8").toString("hex");
      const r = await run(
        ["-i"],
        `add-generic-password -U -s ${plain(service)} -a ${plain(name)} -X ${hex}\n`,
      );
      if ((await get({ service, name })) !== value) throw failure(r);
    },
    delete: async ({ service, name }) => {
      const r = await run(["delete-generic-password", "-s", plain(service), "-a", plain(name)]);
      if (r.exitCode === NOT_FOUND) return false;
      if (r.exitCode !== 0) throw failure(r);
      return true;
    },
  } as KeyringBackend;
}
