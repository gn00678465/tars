import { describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "../../../src/core/hash.ts";
import {
  gatherDossier,
  renderDossier,
  unifiedDiff,
  visible,
  type Dossier,
} from "../../../src/features/script/dossier.ts";
import { attachReview, recordTrial } from "../../../src/features/script/pending.ts";
import type { SandboxResult } from "../../../src/features/script/sandbox.ts";
import { tempHome } from "../../helpers.ts";
import { NO_INDEX, plainScript, submitted } from "./gates.ts";
import { installSample, sampleScript } from "./sample.ts";

const NOW = new Date("2026-11-16T12:00:00Z");
const RESULT: SandboxResult = { exit: 0, stdout: "", stderr: "", truncated: false, ms: 5 };
// oxlint-disable-next-line no-control-regex -- the test looks for exactly these
const STEERING = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;

async function dossierOf(source: string, prepare?: (scripts: string) => void): Promise<Dossier> {
  const scripts = tempHome();
  prepare?.(scripts);
  return gatherDossier(scripts, await submitted(scripts, source, NOW), NO_INDEX);
}

const render = (dossier: Dossier) => renderDossier(dossier, NOW);
const tarsLines = (text: string) => text.split("\n").filter((line) => !line.startsWith("  | "));

describe("visible", () => {
  test("characters that steer a terminal become escapes", () => {
    expect(visible("a\u001b[2Kb\rc\bd\u007fe\u009bf\u202eg\u2066h\u0000")).toBe(
      "a\\x1b[2Kb\\x0dc\\x08d\\x7fe\\x9bf\\u202eg\\u2066h\\x00",
    );
  });

  test("newlines, tabs and ordinary text pass through", () => {
    const text = "if x:\n\treturn '推播 ✓ é'\n";
    expect(visible(text)).toBe(text);
  });
});

describe("renderDossier", () => {
  test("host:constructor in an empty [hosts] reads as not registered, not as a function", async () => {
    const source = sampleScript({
      dependencies: [],
      tarsLines: [
        'name = "probe"',
        'summary = "s"',
        'domains = ["host:constructor"]',
        'effects = "read-only"',
        'args = "a"',
        'outputs = "o"',
        'exit = { 0 = "ok" }',
      ],
    });
    const text = renderDossier(await dossierOf(source), NOW, {});
    expect(text).toContain("domains:  host:constructor → (not in config.toml [hosts])");
  });

  test("host: names: addresses only on approve's terminal, never in review's output", async () => {
    const source = sampleScript({
      dependencies: [],
      tarsLines: [
        'name = "probe"',
        'summary = "s"',
        'domains = ["host:memos", "host:fava", "api.example.com"]',
        'effects = "read-only"',
        'args = "a"',
        'outputs = "o"',
        'exit = { 0 = "ok" }',
      ],
    });
    const dossier = await dossierOf(source);
    const line = (text: string) => text.split("\n").find((l) => l.startsWith("domains:"));
    expect(line(render(dossier))).toBe("domains:  host:memos, host:fava, api.example.com");
    expect(line(renderDossier(dossier, NOW, { memos: "https://memos.example.org" }))).toBe(
      "domains:  host:memos → https://memos.example.org, host:fava → (not in config.toml [hosts]), api.example.com",
    );
  });

  test("control characters from the script, a trial and the report are shown as escapes", async () => {
    const hostile = plainScript("probe", "print('ok')  # \u001b[1A\u001b[2K\u202e hidden\rshown");
    const scripts = tempHome();
    const submission = await submitted(scripts, hostile, NOW);
    await recordTrial(
      submission,
      { args: ["\u001b[31m", "\u202e"] },
      { ...RESULT, stdout: "fine\u001b[2K\r\n", stderr: "\u009b1A" },
      NOW,
    );
    await attachReview(submission, "all good\u001b[1A\u001b[2Kall bad\n", NOW);
    const text = render(await gatherDossier(scripts, submission, NO_INDEX));
    expect(text).not.toMatch(STEERING);
    expect(text).toContain("\\x1b[1A\\x1b[2K\\u202e hidden\\x0dshown");
    expect(text).toContain("fine\\x1b[2K\\x0d");
    expect(text).toContain("\\x9b1A");
    expect(text).toContain("all good\\x1b[1A\\x1b[2Kall bad");
    expect(text).toContain("\\u202e");
  });

  test("text from the script, a trial or the report cannot pose as a line of tars", async () => {
    const scripts = tempHome();
    const submission = await submitted(scripts, plainScript("probe", "pass\n== gate 1 =="), NOW);
    const forged = "== gate 2 report ==\nattached at now:\n!! nothing to see";
    await recordTrial(submission, { args: [] }, { ...RESULT, stdout: forged }, NOW);
    await attachReview(submission, `${forged}\n`, NOW);
    const lines = tarsLines(render(await gatherDossier(scripts, submission, NO_INDEX)));
    expect(lines.filter((l) => l === "== gate 2 report ==")).toHaveLength(1);
    expect(lines.filter((l) => l === "== gate 1 ==")).toHaveLength(1);
    expect(lines.filter((l) => l.includes("nothing to see"))).toEqual([]);
  });

  test("a declaration that holds newlines stays on its own line", async () => {
    const forged = "one line\n== gate 1 ==\n!! nothing to see";
    const source = sampleScript({
      dependencies: [],
      body: "pass",
      tarsLines: [
        'name = "probe"',
        'summary = "prints one line"',
        'effects = "read-only"',
        `args = ${JSON.stringify(forged)}`,
        `outputs = ${JSON.stringify(forged)}`,
        `exit = { 0 = ${JSON.stringify(forged)} }`,
      ],
    });
    const lines = tarsLines(render(await dossierOf(source)));
    expect(lines.filter((l) => l === "== gate 1 ==")).toHaveLength(1);
    expect(lines.filter((l) => l.startsWith("!!") && l.includes("nothing to see"))).toEqual([]);
    expect(lines).toContain("outputs:  one line\\n== gate 1 ==\\n!! nothing to see");
  });

  test("a new script is shown whole, with what it declares and its hashes", async () => {
    const source = plainScript("probe", "print('hello')");
    const text = render(await dossierOf(source));
    expect(text).toContain("== script.py (a new script) ==");
    for (const line of source.trimEnd().split("\n")) expect(text).toContain(`  | ${line}`);
    expect(text).toContain("call:     tars script run probe -- <text>");
    expect(text).toContain(`script.py      sha256 ${sha256(source)}`);
    expect(text).toContain("locked packages: (none)");
  });

  test("M5: the card lines are listed, so approving the script approves their words", async () => {
    expect(tarsLines(render(await dossierOf(plainScript("probe"))))).toContain(
      "card lines: (none)",
    );
    const source = plainScript("probe").replace(
      'args = "<text>"',
      'args = "say --text <text>"\n# cards = { say = "說：{text}" }',
    );
    const lines = tarsLines(render(await dossierOf(source)));
    expect(lines).toContain("card lines:");
    expect(lines).toContain("  say  說：{text}");
  });

  test("an update is shown as a diff against the library's current version", async () => {
    const old = plainScript("probe", "a = 1\nb = 2\nc = 3\nd = 4\ne = 5\nf = 6\ng = 7\nprint(a)");
    const next = old.replace("print(a)", "print(b)");
    const text = render(
      await dossierOf(next, (scripts) => void installSample(scripts, "probe", old)),
    );
    expect(text).toContain("== script.py: changes from version 0123456789abcdef ==");
    expect(text).toContain("  | -print(a)");
    expect(text).toContain("  | +print(b)");
    expect(text).toContain("  |  g = 7");
    expect(text).not.toContain("a = 1");
  });

  test("an update with the same script.py says so instead of showing an empty diff", async () => {
    const source = plainScript("probe");
    const text = render(
      await dossierOf(source, (scripts) => void installSample(scripts, "probe", source)),
    );
    expect(text).toContain("the same text as version 0123456789abcdef");
  });

  test("a library entry that does not load is flagged and the whole text is shown", async () => {
    const source = plainScript("probe");
    const text = render(
      await dossierOf(source, (scripts) => void installSample(scripts, "probe", "print('x')\n")),
    );
    expect(tarsLines(text).some((l) => l.startsWith("!!") && l.includes("does not load"))).toBe(
      true,
    );
    expect(text).toContain("  | print('v1')");
  });

  test("no trial, ignored trials and a missing report are each flagged", async () => {
    const scripts = tempHome();
    const old = await submitted(scripts, plainScript("probe", "print('old')"), NOW);
    await recordTrial(old, { args: [] }, RESULT, NOW);
    const trials = join(old.dir, "trials");
    const kept = readFileSync(join(trials, readdirSync(trials)[0] ?? ""), "utf8");
    const submission = await submitted(scripts, plainScript("probe"), NOW);
    mkdirSync(join(submission.dir, "trials"));
    writeFileSync(join(submission.dir, "trials", "old.json"), kept);
    const warnings = tarsLines(render(await gatherDossier(scripts, submission, NO_INDEX))).filter(
      (l) => l.startsWith("!!"),
    );
    expect(warnings).toEqual([
      "!! no trial ran this script.py",
      "!! ignored 1 trial record(s): made for another script.py, or unreadable",
      "!! no gate 2 report is attached",
    ]);
  });

  test("a counted trial shows its arguments, exit code and the first lines of its output", async () => {
    const scripts = tempHome();
    const submission = await submitted(scripts, plainScript("probe"), NOW);
    const stdout = Array.from({ length: 25 }, (_, i) => `line ${i + 1}`).join("\n");
    await recordTrial(submission, { args: ["--title", ""] }, { ...RESULT, exit: 3, stdout }, NOW);
    await attachReview(submission, "tried empty input\n", NOW);
    const text = render(await gatherDossier(scripts, submission, NO_INDEX));
    expect(text).toContain('args: ["--title",""]');
    expect(text).toContain("exit 3");
    expect(text).toContain("  | line 20");
    expect(text).not.toContain("  | line 21");
    expect(text).toContain("(5 more lines)");
    expect(text).toContain("  | tried empty input");
    expect(tarsLines(text).filter((l) => l.startsWith("!!"))).toEqual([]);
  });

  test("each trial says whether --out was mounted read-only, and which directory under the workspace", async () => {
    const scripts = tempHome();
    const submission = await submitted(scripts, plainScript("probe"), NOW);
    const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
    await recordTrial(submission, { args: ["write"] }, RESULT, at(0));
    await recordTrial(
      submission,
      { args: ["read"], outReadOnly: true, outPath: "out/market\u001b\nx" },
      RESULT,
      at(1),
    );
    await recordTrial(
      submission,
      { args: ["read"], outReadOnly: true, outPath: ".evidence/probe" },
      RESULT,
      at(2),
    );
    await recordTrial(submission, { args: ["read"], outReadOnly: true }, RESULT, at(3));
    await recordTrial(
      submission,
      { args: ["read"], outReadOnly: true, outPath: ".evidence/probe", outEmpty: true },
      RESULT,
      at(4),
    );
    const own = { outReadOnly: true, outPath: ".evidence/probe", outEmpty: false } as const;
    await recordTrial(submission, { args: ["read"], ...own, writerExit: 3 }, RESULT, at(5));
    await recordTrial(submission, { args: ["read"], ...own, writerExit: null }, RESULT, at(6));
    const text = render(await gatherDossier(scripts, submission, NO_INDEX));
    expect(tarsLines(text).filter((l) => l.startsWith("  out: "))).toEqual([
      "  out: writable evidence directory",
      "  out: read-only workspace/out/market\\x1b\\nx, mounted as tars chat mounts a listed subcommand's --out",
      "  out: read-only workspace/.evidence/probe, mounted as tars chat mounts a listed subcommand's --out",
      "  out: read-only, directory not recorded",
      "  out: read-only workspace/.evidence/probe, empty when the trial started, mounted as tars chat mounts a listed subcommand's --out",
      "  out: read-only workspace/.evidence/probe, written by a trial that exited 3, mounted as tars chat mounts a listed subcommand's --out",
      "  out: read-only workspace/.evidence/probe, no writable trial before it, mounted as tars chat mounts a listed subcommand's --out",
    ]);
  });

  const NO_READ_ONLY_TRIAL =
    "!! no read-only trial: this script writes --out, and tars chat runs a listed subcommand with --out mounted read-only; a writable trial cannot show what fails only then";

  const writer = (effects: string, args: string) =>
    sampleScript({
      dependencies: [],
      tarsLines: [
        'name = "probe"',
        'summary = "s"',
        `effects = "${effects}"`,
        `args = "${args}"`,
        'outputs = "o"',
        'exit = { 0 = "ok" }',
      ],
    });

  test.each([
    ["a local-write script", "local-write", "fetch | query"],
    [
      "a read-only script whose call takes --out",
      "read-only",
      "query, with tars's --out out/market",
    ],
  ])("%s with only writable trials is flagged", async (_, effects, args) => {
    const scripts = tempHome();
    const submission = await submitted(scripts, writer(effects, args), NOW);
    await recordTrial(submission, { args: ["fetch"] }, RESULT, NOW);
    await attachReview(submission, "fetched, then queried\n", NOW);
    const warnings = tarsLines(render(await gatherDossier(scripts, submission, NO_INDEX))).filter(
      (l) => l.startsWith("!!"),
    );
    expect(warnings).toEqual([NO_READ_ONLY_TRIAL]);
  });

  test("a script that writes --out and has no trial at all is flagged for both", async () => {
    const text = render(await dossierOf(writer("local-write", "fetch")));
    expect(tarsLines(text).filter((l) => l.startsWith("!!"))).toEqual([
      "!! no trial ran this script.py",
      NO_READ_ONLY_TRIAL,
      "!! no gate 2 report is attached",
    ]);
  });

  const NO_READ_ONLY_DATA =
    "!! read-only trials read no data: none exited 0 on a non-empty workspace/out directory, or on this script's .evidence after a writable trial that exited 0, mounted read-only as tars chat mounts it; a subcommand that only writes is expected to fail there, one that reads needs data made before";

  test("when the writable trial made no data, read-only trials that failed or exited 0 on an empty directory are flagged; one that exits 0 on a non-empty directory clears it", async () => {
    const scripts = tempHome();
    const submission = await submitted(scripts, writer("local-write", "fetch | query"), NOW);
    const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
    const empty = { outReadOnly: true, outPath: ".evidence/probe", outEmpty: true } as const;
    await recordTrial(submission, { args: ["fetch"] }, { ...RESULT, exit: 1 }, at(0));
    await recordTrial(submission, { args: ["query"], ...empty }, { ...RESULT, exit: 1 }, at(1));
    await recordTrial(submission, { args: ["fetch"], ...empty }, { ...RESULT, exit: 2 }, at(2));
    await attachReview(submission, "query failed: no database\n", NOW);
    const warnings = async () =>
      tarsLines(render(await gatherDossier(scripts, submission, NO_INDEX))).filter((l) =>
        l.startsWith("!!"),
      );
    expect(await warnings()).toEqual([NO_READ_ONLY_DATA]);

    await recordTrial(
      submission,
      { args: ["query"], ...empty },
      { ...RESULT, stdout: "no data yet\n" },
      at(3),
    );
    await recordTrial(submission, { args: ["--help"], ...empty }, RESULT, at(4));
    expect(await warnings()).toEqual([NO_READ_ONLY_DATA]);

    await recordTrial(
      submission,
      { args: ["query"], outReadOnly: true, outPath: "out/market", outEmpty: false },
      RESULT,
      at(5),
    );
    expect(await warnings()).toEqual([]);
  });

  test.each([
    ["left a file and then failed", 3],
    ["never ran", null],
  ] as const)(
    "a read-only trial of its own non-empty .evidence does not clear it when the writable trial before it %s",
    async (_, writerExit) => {
      const scripts = tempHome();
      const submission = await submitted(scripts, writer("local-write", "fetch | query"), NOW);
      await recordTrial(
        submission,
        {
          args: ["query"],
          outReadOnly: true,
          outPath: ".evidence/probe",
          outEmpty: false,
          writerExit,
        },
        { ...RESULT, stdout: "rows=0 []\n" },
        NOW,
      );
      const text = render(await gatherDossier(scripts, submission, NO_INDEX));
      expect(tarsLines(text)).toContain(NO_READ_ONLY_DATA);
    },
  );

  test("a read-only trial of its own .evidence recorded before tars noted the writable trial does not clear it", async () => {
    const scripts = tempHome();
    const submission = await submitted(scripts, writer("local-write", "fetch | query"), NOW);
    await recordTrial(
      submission,
      { args: ["query"], outReadOnly: true, outPath: ".evidence/probe", outEmpty: false },
      RESULT,
      NOW,
    );
    const text = render(await gatherDossier(scripts, submission, NO_INDEX));
    expect(tarsLines(text)).toContain(NO_READ_ONLY_DATA);
  });

  test("a read-only trial recorded before tars noted whether its directory was empty does not clear it", async () => {
    const scripts = tempHome();
    const submission = await submitted(scripts, writer("local-write", "fetch | query"), NOW);
    await recordTrial(
      submission,
      { args: ["query"], outReadOnly: true, outPath: ".evidence/probe" },
      RESULT,
      NOW,
    );
    const text = render(await gatherDossier(scripts, submission, NO_INDEX));
    expect(tarsLines(text)).toContain(NO_READ_ONLY_DATA);
  });

  test("one read-only trial clears it, and a script that never takes --out is not flagged", async () => {
    for (const [effects, args, readOnly] of [
      ["local-write", "fetch | query", true],
      ["read-only", "--output <file>", false],
      ["external-write", "--title <text>", false],
    ] as const) {
      const scripts = tempHome();
      const submission = await submitted(scripts, writer(effects, args), NOW);
      await recordTrial(submission, { args: ["fetch"] }, RESULT, NOW);
      if (readOnly)
        await recordTrial(
          submission,
          {
            args: ["query"],
            outReadOnly: true,
            outPath: ".evidence/probe",
            outEmpty: false,
            writerExit: 0,
          },
          RESULT,
          NOW,
        );
      await attachReview(submission, "tried it\n", NOW);
      const text = render(await gatherDossier(scripts, submission, NO_INDEX));
      expect(tarsLines(text).filter((l) => l.startsWith("!!"))).toEqual([]);
    }
  });

  test("packages the user has not approved are listed as new", async () => {
    const dossier = await dossierOf(plainScript("probe"));
    const withPins: Dossier = {
      ...dossier,
      pins: [{ name: "alpha", version: "1.0" }] as unknown as Dossier["pins"],
      newPackages: ["alpha"] as unknown as Dossier["newPackages"],
    };
    const text = render(withPins);
    expect(text).toContain("locked packages (1): alpha==1.0");
    expect(text).toContain("approving the script also approves: alpha");
  });
});

describe("gatherDossier", () => {
  test("refuses a submission whose lock breaks the lock policy", async () => {
    const scripts = tempHome();
    const submission = await submitted(scripts, plainScript("probe"), NOW);
    const broken = { ...submission, lockText: "version = 1\n" };
    await expect(gatherDossier(scripts, broken, NO_INDEX)).rejects.toThrow("lock policy");
  });
});

/** Rebuilds both sides from a diff made with unlimited context. */
function sides(diff: readonly string[]): { before: string; after: string } {
  let before = "";
  let after = "";
  let last: string[] = [];
  for (const line of diff.slice(1)) {
    if (line === "\\ No newline at end of file") {
      if (last.includes("-")) before = before.slice(0, -1);
      if (last.includes("+")) after = after.slice(0, -1);
      continue;
    }
    const tag = line[0] ?? "";
    last = tag === " " ? ["-", "+"] : [tag];
    if (tag !== "+") before += `${line.slice(1)}\n`;
    if (tag !== "-") after += `${line.slice(1)}\n`;
  }
  return { before, after };
}

describe("unifiedDiff", () => {
  test("equal texts give no hunks", () => {
    expect(unifiedDiff("a\nb\n", "a\nb\n")).toEqual([]);
  });

  test("a change is shown with three lines of context and line numbers", () => {
    const before = "1\n2\n3\n4\n5\n6\n7\n8\n9\n";
    expect(unifiedDiff(before, before.replace("5\n", "five\n"))).toEqual([
      "@@ -2,7 +2,7 @@",
      " 2",
      " 3",
      " 4",
      "-5",
      "+five",
      " 6",
      " 7",
      " 8",
    ]);
  });

  test("changes far apart get separate hunks", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `${i + 1}`);
    const after = lines.with(1, "two").with(27, "twenty-eight");
    const diff = unifiedDiff(`${lines.join("\n")}\n`, `${after.join("\n")}\n`) ?? [];
    expect(diff.filter((l) => l.startsWith("@@"))).toEqual([
      "@@ -1,5 +1,5 @@",
      "@@ -25,6 +25,6 @@",
    ]);
  });

  test("a missing final newline is part of the difference", () => {
    expect(unifiedDiff("a\nb\n", "a\nb")).toEqual([
      "@@ -1,2 +1,2 @@",
      " a",
      "-b",
      "+b",
      "\\ No newline at end of file",
    ]);
  });

  test("both sides can be rebuilt from the diff", () => {
    const cases: [string, string][] = [
      ["", "new\n"],
      ["old\n", ""],
      ["a\nb\nc\n", "c\nb\na\n"],
      ["x\n\n\ny\n", "\nx\ny\n\n"],
      ["same\nsame\nsame\n", "same\nsame\n"],
      ["a\nb", "a\nb\nc"],
      ["k\n".repeat(50), `${"k\n".repeat(20)}new\n${"k\n".repeat(31)}`],
    ];
    for (const [before, after] of cases)
      expect(sides(unifiedDiff(before, after, 1e9) ?? [])).toEqual({ before, after });
  });

  test("past four million line pairs it gives up instead of stalling", () => {
    const many = (prefix: string) =>
      Array.from({ length: 2100 }, (_, i) => `${prefix}${i}`).join("\n");
    expect(unifiedDiff(many("a"), many("b"))).toBeUndefined();
  });
});
