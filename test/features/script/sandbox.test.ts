import { describe, expect, test } from "bun:test";
import { openAsk, sandboxFilesystem } from "../../../src/features/script/sandbox.ts";

describe('domains "*"', () => {
  test.each(["example.com", "api.push.example.net", "xn--fiq228c.example"])(
    "the name %s is left to the proxy's address checks",
    async (host) => {
      expect(await openAsk({ host })).toBe(true);
    },
  );

  test.each([
    "8.8.8.8",
    "127.0.0.2",
    "0.0.0.0",
    "127.1",
    "2130706433",
    "0x7f.1",
    "::1",
    "[::1]",
    "::ffff:10.0.0.1",
  ])("the IP literal %s is refused", async (host) => {
    expect(await openAsk({ host })).toMatchObject({ allow: false });
  });
});

describe("the script's filesystem", () => {
  const job = {
    python: "/usr/bin/python3",
    script: "/d/s/script.py",
    venv: "/d/s/venv",
    cwd: "/d/s",
    args: [],
    network: { kind: "none" } as const,
    timeoutMs: 1000,
    key: "a".repeat(32),
  };
  const host = {
    realHome: "/home/u",
    data: "/home/u/.local/share/tars",
    config: "/srv/xdg/tars",
    bins: ["/home/u/.local/bin"],
    seccomp: "/home/u/.local/share/tars/lib/apply-seccomp",
  };

  // Measured with sandbox-runtime: a config directory outside the home and /tmp was readable
  // until it was listed here.
  test("denies reading tars's config directory, wherever XDG_CONFIG_HOME puts it", () => {
    expect(sandboxFilesystem(job, host, []).denyRead).toContain("/srv/xdg/tars");
  });

  test("lets nothing be written but --out", () => {
    expect(sandboxFilesystem(job, host, []).allowWrite).toEqual([]);
    expect(sandboxFilesystem({ ...job, outDir: "/home/u/o" }, host, []).allowWrite).toEqual([
      "/home/u/o",
    ]);
  });

  test("a read-only --out is read, not written, and adds no other place to read", () => {
    const ro = sandboxFilesystem({ ...job, outDir: "/home/u/o", outReadOnly: true }, host, []);
    const rw = sandboxFilesystem({ ...job, outDir: "/home/u/o" }, host, []);
    expect(ro.allowWrite).toEqual([]);
    expect(ro.allowRead).toEqual([...rw.allowRead, "/home/u/o"]);
    expect(ro.denyRead).toEqual(rw.denyRead);
  });
});
