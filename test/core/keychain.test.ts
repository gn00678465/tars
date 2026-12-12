import { describe, expect, test } from "bun:test";
import {
  passwordFromLine,
  securityBackend,
  type RunSecurity,
  type SecurityResult,
} from "../../src/core/keychain.ts";

// Lines as /usr/bin/security printed them on macOS 27 for these values.
describe("passwordFromLine", () => {
  test("plain printable text is quoted as it is", () => {
    expect(passwordFromLine('password: "plain-token_123"\n')).toBe("plain-token_123");
    expect(passwordFromLine('password: "616263"\n')).toBe("616263");
  });

  test("anything else is hex after 0x, whatever the quoted part shows", () => {
    // security prints upper-case hex, as built here.
    const line = (value: string, shown: string) =>
      `password: 0x${Buffer.from(value).toString("hex").toUpperCase()}  "${shown}"`;
    expect(passwordFromLine(line("中文 token", "\\344\\270\\255\\346\\226\\207 token"))).toBe(
      "中文 token",
    );
    expect(passwordFromLine(line('a "q" b\\c $X', 'a "q" b\\134c $X'))).toBe('a "q" b\\c $X');
  });

  test("no password line is no value", () => {
    expect(passwordFromLine("security: SecKeychainSearchCopyNext: not found\n")).toBeUndefined();
  });
});

/** A fake security: one item store, and every call it got. */
function fakeSecurity() {
  const items = new Map<string, string>();
  const calls: { args: readonly string[]; stdin?: string }[] = [];
  const key = (args: readonly string[]) =>
    `${args[args.indexOf("-s") + 1]}/${args[args.indexOf("-a") + 1]}`;
  const run: RunSecurity = async (args, stdin): Promise<SecurityResult> => {
    calls.push({ args, stdin });
    if (args[0] === "-i") {
      const words = (stdin ?? "").trim().split(" ");
      items.set(key(words), Buffer.from(words[words.indexOf("-X") + 1] ?? "", "hex").toString());
      return { exitCode: 0, stderr: "" };
    }
    const value = items.get(key(args));
    if (value === undefined)
      return { exitCode: 44, stderr: "security: item could not be found.\n" };
    if (args[0] === "delete-generic-password") {
      items.delete(key(args));
      return { exitCode: 0, stderr: "" };
    }
    return { exitCode: 0, stderr: `password: 0x${Buffer.from(value).toString("hex")}  "x"\n` };
  };
  return { items, calls, run };
}

describe("securityBackend", () => {
  const item = { service: "tars", name: "script:fava" } as const;

  test("a value is written in hex on stdin, never in argv, and read back", async () => {
    const sec = fakeSecurity();
    const backend = securityBackend(sec.run);
    await backend.set({ ...item, value: 'tok 中文 "x"' });
    expect(await backend.get(item)).toBe('tok 中文 "x"');
    const write = sec.calls.find((c) => c.args[0] === "-i");
    expect(write?.args).toEqual(["-i"]);
    expect(write?.stdin).toContain("add-generic-password -U -s tars -a script:fava -X ");
    expect(sec.calls.flatMap((c) => c.args).join(" ")).not.toContain("tok");
  });

  test("a write that does not read back is an error", async () => {
    const backend = securityBackend(async (args) =>
      args[0] === "-i" ? { exitCode: 0, stderr: "" } : { exitCode: 44, stderr: "" },
    );
    await expect(backend.set({ ...item, value: "v" })).rejects.toThrow();
  });

  test("a missing item reads as null and deletes as false", async () => {
    const backend = securityBackend(fakeSecurity().run);
    expect(await backend.get(item)).toBeNull();
    expect(await backend.delete(item)).toBe(false);
  });

  test("delete removes the item", async () => {
    const backend = securityBackend(fakeSecurity().run);
    await backend.set({ ...item, value: "v" });
    expect(await backend.delete(item)).toBe(true);
    expect(await backend.get(item)).toBeNull();
  });

  test("a keychain refusal is an error with security's own message", async () => {
    const backend = securityBackend(async () => ({
      exitCode: 36,
      stderr: "security: SecKeychainSearchCopyNext: User interaction is not allowed.\n",
    }));
    await expect(backend.get(item)).rejects.toThrow("User interaction is not allowed.");
  });

  test("a name that would need quoting on the command line is refused", async () => {
    const sec = fakeSecurity();
    const backend = securityBackend(sec.run);
    await expect(
      backend.set({ service: "tars", name: "script:a b", value: "v" }),
    ).rejects.toThrow();
    expect(sec.calls).toHaveLength(0);
  });
});
