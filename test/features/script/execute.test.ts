import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { trialNetwork } from "../../../src/features/script/execute.ts";
import { requireScriptMeta } from "../../../src/features/script/metadata.ts";
import { run } from "../../../src/main.ts";
import { seccompHelper } from "../../../src/features/script/seccomp.ts";
import { fakeSecrets, tempHome, testDeps } from "../../helpers.ts";
import { plainScript, submitted } from "./gates.ts";
import { approveSample, installSample, sampleScript } from "./sample.ts";

function setup(secrets = fakeSecrets()) {
  const home = tempHome();
  const data = join(home, "data");
  const scripts = join(data, "scripts");
  const deps = testDeps({ env: { HOME: home, TARS_DATA_DIR: data }, secrets });
  const dir = installSample(scripts, "bark-push");
  const version = join(dir, "versions", "0123456789abcdef");
  approveSample(version, sampleScript({ name: "bark-push" }), "lock");
  return { deps, version };
}

function typeFile(deps: ReturnType<typeof setup>["deps"], text: string) {
  const types = join(deps.env.TARS_DATA_DIR ?? "", "scripts/secrets");
  mkdirSync(types, { recursive: true });
  writeFileSync(join(types, "bark.json"), text);
}

describe("tars script run refuses before the sandbox", () => {
  test("a script changed after approval", async () => {
    const { deps, version } = setup();
    writeFileSync(join(version, "script.py"), `${sampleScript({ name: "bark-push" })}# x\n`);
    expect(await run(["script", "run", "bark-push"], deps)).toBe(1);
    expect(deps.io.stderr.join("\n")).toContain("changed after approval");
  });

  test("a lock file changed after approval", async () => {
    const { deps, version } = setup();
    writeFileSync(join(version, "script.py.lock"), "other");
    expect(await run(["script", "run", "bark-push"], deps)).toBe(1);
    expect(deps.io.stderr.join("\n")).toContain("script.py.lock changed");
  });

  test("a missing secret, with the command the user should run", async () => {
    const { deps } = setup();
    expect(await run(["script", "run", "bark-push"], deps)).toBe(1);
    expect(deps.io.stderr.join("\n")).toContain("tars secret set bark");
  });

  test('a "secret:url" secret without a url', async () => {
    const { deps } = setup(fakeSecrets({ "script:bark": '{"key":"just-a-token"}' }));
    typeFile(deps, '{"type":"static"}');
    expect(await run(["script", "run", "bark-push"], deps)).toBe(1);
    expect(deps.io.stderr.join("\n")).toContain('string fields "url" and "key"');
    expect(deps.io.stderr.join("\n")).not.toContain("just-a-token");
  });

  test('a "secret:url" script whose key was already stored for its host: version', async () => {
    const { deps } = setup(fakeSecrets({ "script:bark": "just-a-token" }));
    typeFile(deps, '{"type":"static"}');
    expect(await run(["script", "run", "bark-push"], deps)).toBe(1);
    const err = deps.io.stderr.join("\n");
    expect(err).toContain('approve the version of bark-push that uses "host:"');
    expect(err).not.toContain("JSON");
    expect(err).not.toContain("just-a-token");
  });

  test("an approval.json that is not an object", async () => {
    const { deps, version } = setup();
    writeFileSync(join(version, "approval.json"), "null");
    expect(await run(["script", "run", "bark-push"], deps)).toBe(1);
    expect(deps.io.stderr.join("\n")).toContain("approval.json is not an object");
  });

  test("a broken secret type file, with the command that fixes it", async () => {
    const { deps } = setup(fakeSecrets({ "script:bark": "token-value" }));
    const types = join(deps.env.TARS_DATA_DIR ?? "", "scripts/secrets");
    mkdirSync(types, { recursive: true });
    writeFileSync(join(types, "bark.json"), "{");
    expect(await run(["script", "run", "bark-push"], deps)).toBe(1);
    expect(deps.io.stderr.join("\n")).toContain("tars secret set bark");
  });

  test("a secret whose type file is gone: a Google credential is not handed over as static", async () => {
    const credential = '{"client_id":"c","client_secret":"s","refresh_token":"r","scope":"x"}';
    const { deps } = setup(fakeSecrets({ "script:bark": credential }));
    expect(await run(["script", "run", "bark-push"], deps)).toBe(1);
    expect(deps.io.stderr.join("\n")).toContain("the type of script:bark is unknown");
  });

  test("--timeout outside 1 to 3600 is a usage error", async () => {
    const { deps } = setup();
    expect(await run(["script", "run", "bark-push", "--timeout", "0"], deps)).toBe(2);
  });
});

describe("tars script trial builds a missing venv", () => {
  test("without uv on PATH it exits 1 and says to install uv", async () => {
    const home = tempHome();
    const data = join(home, "data");
    await submitted(join(data, "scripts"), plainScript("bark-push"));
    const deps = testDeps({ env: { HOME: home, TARS_DATA_DIR: data, PATH: tempHome() } });
    expect(await run(["script", "trial", "bark-push"], deps)).toBe(1);
    expect(deps.io.stderr.join("\n")).toContain("uv is not on PATH");
    const evidence = join(data, "workspace", ".evidence", "bark-push");
    expect(deps.io.stderr[0]).toBe(`evidence: ${evidence}`);
    expect(existsSync(evidence)).toBe(true);
  });

  test("--out is a usage error: a trial writes only to its evidence directory", async () => {
    const home = tempHome();
    const data = join(home, "data");
    await submitted(join(data, "scripts"), plainScript("bark-push"));
    const deps = testDeps({ env: { HOME: home, TARS_DATA_DIR: data } });
    expect(await run(["script", "trial", "bark-push", "--out", "out/trial"], deps)).toBe(2);
    expect(existsSync(join(data, "workspace", "out", "trial"))).toBe(false);
  });

  test("--read-only-out reads a directory under workspace/out as tars chat reads --out, whatever the launch directory, and makes no evidence directory", async () => {
    const home = tempHome();
    const data = join(home, "data");
    await submitted(join(data, "scripts"), plainScript("bark-push"));
    const deps = testDeps({
      cwd: tempHome(),
      env: { HOME: home, TARS_DATA_DIR: data, PATH: tempHome() },
    });
    const out = join(data, "workspace", "out", "market");
    mkdirSync(out, { recursive: true });
    expect(await run(["script", "trial", "bark-push", "--read-only-out", "out/market"], deps)).toBe(
      1,
    );
    expect(deps.io.stderr[0]).toBe(`read-only out: ${out}`);
    expect(existsSync(join(data, "workspace", ".evidence", "bark-push"))).toBe(false);
  });
});

describe("tars script trial --read-only-out takes only what tars chat mounts read-only", () => {
  function launched() {
    const home = tempHome();
    const data = join(home, "data");
    const launch = join(home, "proj");
    mkdirSync(join(launch, "private"), { recursive: true });
    mkdirSync(join(data, "workspace", ".evidence", "other"), { recursive: true });
    mkdirSync(join(data, "workspace", "out"), { recursive: true });
    const deps = testDeps({
      cwd: launch,
      env: { HOME: home, TARS_DATA_DIR: data, PATH: tempHome() },
    });
    return { data, launch, deps };
  }

  test.each([
    ["a directory under the launch directory, which run --out takes", "launch"],
    ["a link under workspace/out to the launch directory", "link"],
    ["a link under workspace/out to this script's own evidence directory", "own"],
    ["the data directory", "data"],
  ])("refuses %s", async (_, kind) => {
    const { data, launch, deps } = launched();
    await submitted(join(data, "scripts"), plainScript("bark-push"));
    const link = join(data, "workspace", "out", "linked");
    symlinkSync(join(launch, "private"), link);
    const own = join(data, "workspace", ".evidence", "bark-push");
    mkdirSync(own);
    symlinkSync(own, join(data, "workspace", "out", "own"));
    const dir = {
      launch: join(launch, "private"),
      link,
      own: "out/own",
      data,
    }[kind] as string;
    expect(await run(["script", "trial", "bark-push", "--read-only-out", dir], deps)).toBe(1);
    expect(deps.io.stderr.join("\n")).toContain(`must be under ${join(data, "workspace", "out")}`);
    expect(deps.io.stderr.join("\n")).not.toContain("read-only out:");
    expect(existsSync(join(data, "scripts", "pending", "bark-push", "current", "trials"))).toBe(
      false,
    );
  });

  test("refuses a directory that does not exist, and does not make it", async () => {
    const { data, deps } = launched();
    await submitted(join(data, "scripts"), plainScript("bark-push"));
    expect(
      await run(["script", "trial", "bark-push", "--read-only-out", "out/missing"], deps),
    ).toBe(1);
    expect(deps.io.stderr.join("\n")).toContain("does not exist");
    expect(existsSync(join(data, "workspace", "out", "missing"))).toBe(false);
  });
});

describe("tars script trial --read-only-out takes this script's own trial output, and no other .evidence", () => {
  function launched(env: Record<string, string> = {}) {
    const home = tempHome();
    const data = join(home, "data");
    const evidence = join(data, "workspace", ".evidence");
    mkdirSync(join(evidence, "other"), { recursive: true });
    const deps = testDeps({
      cwd: join(home),
      env: { HOME: home, TARS_DATA_DIR: data, PATH: tempHome(), ...env },
    });
    return { data, evidence, own: join(evidence, "bark-push"), deps };
  }
  const trials = (data: string) =>
    join(data, "scripts", "pending", "bark-push", "current", "trials");

  test("mounts .evidence/<name> as a writable trial left it, relative to the workspace or absolute, and makes nothing", async () => {
    for (const given of [".evidence/bark-push", "absolute"]) {
      const { data, own, deps } = launched();
      await submitted(join(data, "scripts"), plainScript("bark-push"));
      mkdirSync(own);
      writeFileSync(join(own, "market.db"), "");
      const dir = given === "absolute" ? own : given;
      expect(await run(["script", "trial", "bark-push", "--read-only-out", dir], deps)).toBe(1);
      expect(deps.io.stderr[0]).toBe(`read-only out: ${own}`);
      expect(readFileSync(join(own, "market.db"), "utf8")).toBe("");
    }
  });

  test.each([
    ["another script's evidence directory", ".evidence/other", "only this script's own"],
    ["a directory below its own", ".evidence/bark-push/sub", "only this script's own"],
    ["the .evidence root", ".evidence", "only this script's own"],
    [
      "its own, reached through another's with ..",
      ".evidence/other/../bark-push/..",
      "only this script's own",
    ],
    ["its own as a link to another's", "link", "must be a directory, not a link"],
    ["its own before any trial wrote it", "missing", "does not exist"],
  ])("refuses %s", async (_, given, message) => {
    const { data, evidence, own, deps } = launched();
    await submitted(join(data, "scripts"), plainScript("bark-push"));
    if (given === "link") symlinkSync(join(evidence, "other"), own);
    else if (given !== "missing") mkdirSync(join(own, "sub"), { recursive: true });
    const dir = given === "link" || given === "missing" ? ".evidence/bark-push" : given;
    expect(await run(["script", "trial", "bark-push", "--read-only-out", dir], deps)).toBe(1);
    expect(deps.io.stderr.join("\n")).toContain(message);
    expect(deps.io.stderr.join("\n")).not.toContain("read-only out:");
    expect(existsSync(trials(data))).toBe(false);
    if (given === "missing") expect(existsSync(own)).toBe(false);
  });

  test("refuses it in a data directory with no workspace yet, and makes none", async () => {
    const home = tempHome();
    const data = join(home, "data");
    await submitted(join(data, "scripts"), plainScript("bark-push"));
    const deps = testDeps({ env: { HOME: home, TARS_DATA_DIR: data, PATH: tempHome() } });
    expect(
      await run(["script", "trial", "bark-push", "--read-only-out", ".evidence/bark-push"], deps),
    ).toBe(1);
    expect(deps.io.stderr.join("\n")).toContain("does not exist");
    expect(existsSync(join(data, "workspace"))).toBe(false);
  });

  test("refuses it where the evidence root is a link", async () => {
    const { data, evidence, deps } = launched();
    await submitted(join(data, "scripts"), plainScript("bark-push"));
    const elsewhere = join(tempHome(), "ev");
    mkdirSync(join(elsewhere, "bark-push"), { recursive: true });
    rmSync(evidence, { recursive: true });
    symlinkSync(elsewhere, evidence);
    expect(
      await run(["script", "trial", "bark-push", "--read-only-out", ".evidence/bark-push"], deps),
    ).toBe(1);
    expect(deps.io.stderr.join("\n")).toContain("must be a directory, not a link");
    expect(existsSync(trials(data))).toBe(false);
  });

  test("refuses it for tars chat's child, which mounts only workspace/out", async () => {
    const { data, own, deps } = launched({ TARS_OUT_ROOT_ONLY: "1" });
    await submitted(join(data, "scripts"), plainScript("bark-push"));
    mkdirSync(own);
    expect(
      await run(["script", "trial", "bark-push", "--read-only-out", ".evidence/bark-push"], deps),
    ).toBe(1);
    expect(deps.io.stderr.join("\n")).toContain(`must be under ${join(data, "workspace", "out")}`);
    expect(existsSync(trials(data))).toBe(false);
  });
});

describe("tars script trial refuses before the sandbox", () => {
  test("a script.py changed after gate 1, and records no trial", async () => {
    const home = tempHome();
    const data = join(home, "data");
    const made = await submitted(join(data, "scripts"), plainScript("bark-push"));
    writeFileSync(join(made.dir, "script.py"), plainScript("bark-push", "print('swapped')"));
    const deps = testDeps({ env: { HOME: home, TARS_DATA_DIR: data, PATH: tempHome() } });
    expect(await run(["script", "trial", "bark-push"], deps)).toBe(1);
    expect(deps.io.stderr.join("\n")).toContain("script.py changed after gate 1");
    expect(existsSync(join(made.dir, "trials"))).toBe(false);
  });

  test("a name with nothing submitted", async () => {
    const home = tempHome();
    const deps = testDeps({ env: { HOME: home, TARS_DATA_DIR: join(home, "data") } });
    expect(await run(["script", "trial", "bark-push"], deps)).toBe(1);
    expect(deps.io.stderr.join("\n")).toContain("nothing is submitted for bark-push");
  });
});

describe("seccompHelper", () => {
  test("writes the helper once, executable, and replaces a tampered copy", async () => {
    const data = tempHome();
    const embedded = [
      Object.assign(new Blob(["helper-bytes"]), {
        name: "node_modules/@anthropic-ai/sandbox-runtime/vendor/seccomp/x64/apply-seccomp",
      }),
    ];
    if (process.arch !== "x64") return;
    const path = await seccompHelper(data, embedded);
    expect(readFileSync(path, "utf8")).toBe("helper-bytes");
    expect(statSync(path).mode & 0o111).not.toBe(0);
    writeFileSync(path, "tampered");
    expect(await seccompHelper(data, embedded)).toBe(path);
    expect(readFileSync(path, "utf8")).toBe("helper-bytes");
  });

  test("a right copy without the execute bit, or a dangling symlink, is replaced", async () => {
    const data = tempHome();
    const path = await seccompHelper(data, []);
    chmodSync(path, 0o644);
    expect(await seccompHelper(data, [])).toBe(path);
    expect(statSync(path).mode & 0o111).not.toBe(0);
    rmSync(path);
    symlinkSync(join(data, "nowhere"), path);
    expect(await seccompHelper(data, [])).toBe(path);
    expect(statSync(path).size).toBeGreaterThan(1000);
  });

  test("without an embedded copy it reads the one in node_modules", async () => {
    const path = await seccompHelper(tempHome(), []);
    expect(statSync(path).size).toBeGreaterThan(1000);
  });
});

describe("trialNetwork", () => {
  const meta = (effects: string, domains: string) =>
    requireScriptMeta(
      sampleScript({
        tarsLines: [
          'name = "probe"',
          'summary = "s"',
          `effects = "${effects}"`,
          `domains = ${domains}`,
          'args = "a"',
          'outputs = "o"',
          'exit = { 0 = "ok" }',
        ],
      }),
    );

  test("an external-write script gets no network in a trial, even for hosts it declares", () => {
    expect(trialNetwork(meta("external-write", '["api.example.com"]'))).toEqual({ kind: "none" });
  });

  test("other scripts keep the hosts they declare", () => {
    expect(trialNetwork(meta("read-only", '["api.example.com"]'))).toEqual({
      kind: "allow",
      hosts: ["api.example.com"],
    });
    expect(trialNetwork(meta("local-write", '["*"]'))).toEqual({ kind: "open" });
    expect(trialNetwork(meta("external-write", '["*"]'))).toEqual({ kind: "none" });
  });
});
