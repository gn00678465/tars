import { TarsError } from "../../core/exit.ts";
import { sha256 } from "../../core/hash.ts";
import type { Terminal } from "../../core/terminal.ts";
import { gatherDossier, inline, quoted, renderDossier, type Dossier } from "./dossier.ts";
import { registeredNames, type HostRegistry, type Hosts } from "./hosts.ts";
import type { ExecuteOptions } from "./execute.ts";
import { gate1ProblemText, pythonProblems } from "./gate1.ts";
import {
  checkApproval,
  discardStaged,
  installVersion,
  scriptsLayout,
  stageVersion,
  type ApprovalRecord,
  type ApprovalVia,
  type RunSummary,
  type StagedVersion,
  type VersionId,
} from "./library.ts";
import type { ScriptMeta } from "./metadata.ts";
import { findAdvisories, type OsvEndpoint } from "./osv.ts";
import { prepareOutDir, removeEvidence, type OutDirRules } from "./out-dir.ts";
import { readSubmission, removeSubmission, type Submission } from "./pending.ts";
import type { SandboxResult } from "./sandbox.ts";
import { problemText, type Toolchain } from "./supply.ts";

export type ApproveOutcome =
  | {
      readonly kind: "approved";
      readonly version: VersionId;
      /** versions/<id>/ was already there and valid, e.g. going back to an earlier version. */
      readonly reused: boolean;
      /**
       * "newer" when another submit arrived during the review and is still pending. "stuck" when
       * the approved submission could not be removed; the next approve of it finishes that.
       */
      readonly pending: "removed" | "newer" | "stuck";
    }
  /** The library already runs these exact bytes: an earlier approve stopped before removing pending. */
  | {
      readonly kind: "already-approved";
      readonly version: VersionId;
      readonly pending: "removed" | "newer";
    }
  | { readonly kind: "declined"; readonly reason: "end of input" | "name did not match" };

/** What gate 3 reads and writes with, whoever confirms it: the owner's terminal or the page. */
export interface GateContext {
  readonly scriptsDir: string;
  readonly toolchain: Toolchain;
  readonly osv: OsvEndpoint;
  outDirRules(): OutDirRules;
  now(): Date;
  /** config.toml's [hosts], for the addresses behind the host: names the dossier shows. */
  hosts(): Promise<HostRegistry>;
}

export interface ApproveContext extends GateContext {
  readonly terminal: Terminal;
  /** Runs <dir>/script.py in the sandbox with the secret it declares; the output comes back masked. */
  runLive(dir: string, meta: ScriptMeta, opts: ExecuteOptions): Promise<SandboxResult>;
}

/** A submission read once and ready to show, or one an earlier approve already put in the library. */
export type Opened =
  | Extract<ApproveOutcome, { kind: "already-approved" }>
  | {
      readonly kind: "review";
      readonly dossier: Dossier;
      readonly text: string;
      /** sha256 of everything in `text` but its clock-dependent age; a page sends it back to confirm. */
      readonly digest: string;
    };

/** The page's confirmation can also find that what it showed is no longer what is submitted. */
export type ShownOutcome = ApproveOutcome | { readonly kind: "changed" };

const LIVE_TIMEOUT_MS = 120_000;

/** The trials' files served the review; like the pending directory, they must not fail an approval. */
const dropEvidence = (ctx: GateContext, name: string) =>
  removeEvidence(ctx.outDirRules().data, name).catch(() => undefined);

/**
 * Gate 3's reading half, the same for the terminal and the page. The submission is read once;
 * what is shown, what a live run executes and what is installed all come from that one read, so a
 * file changed while the user reads is never approved. Nothing in the library changes before the
 * name is typed, and a kill anywhere after leaves a state the next approve of the same submission
 * completes; an already-approved submission is that case, and is finished here.
 */
export async function openReview(name: string, ctx: GateContext): Promise<Opened> {
  const submission = await readSubmission(ctx.scriptsDir, name);
  const dossier = await gatherDossier(ctx.scriptsDir, submission, ctx.toolchain.index);
  const { base } = dossier;
  const { version } = submission;
  if (
    base.kind === "current" &&
    base.script.version === version &&
    typeof (await checkApproval(base.script.versionDir, base.script.source)) !== "string"
  ) {
    const left = await removeSubmission(ctx.scriptsDir, submission);
    await dropEvidence(ctx, name);
    return {
      kind: "already-approved",
      version,
      pending: left === "removed" ? "removed" : "newer",
    };
  }
  await recheck(dossier, ctx);
  const hosts =
    registeredNames(submission.meta).length === 0 ? undefined : (await ctx.hosts()).hosts;
  return {
    kind: "review",
    dossier,
    text: reviewText(dossier, ctx.now(), hosts),
    // The age line is the only one that follows the clock: pinned, the digest moves only with
    // what the owner was shown.
    digest: sha256(reviewText(dossier, new Date(submission.gate1Time), hosts)),
  };
}

function reviewText(dossier: Dossier, now: Date, hosts: Hosts | undefined): string {
  const { evidence } = dossier;
  const bare = evidence.trials.length === 0 && evidence.review.kind !== "attached";
  return `${renderDossier(dossier, now, hosts)}${bare ? "!! nothing from gate 2 counts for this script.py: no trial and no report. Approving it rests on your own reading.\n" : ""}`;
}

export async function approve(name: string, ctx: ApproveContext): Promise<ApproveOutcome> {
  const { terminal } = ctx;
  const opened = await openReview(name, ctx);
  if (opened.kind === "already-approved") return opened;
  const { dossier } = opened;
  const { submission } = dossier;
  terminal.write(opened.text);
  return withStaged(submission, ctx, async (staged) => {
    const liveRuns: RunSummary[] = [];
    const how = submission.meta.secret === undefined ? "for real" : "with the real secret";
    for (let first = true; ; first = false) {
      const answer = await terminal.ask(
        first ? `Run it once ${how} before deciding? [y/N] ` : "Run it again? [y/N] ",
      );
      if (answer === undefined) return { kind: "declined", reason: "end of input" };
      if (!/^y(es)?$/i.test(answer.trim())) break;
      const run = await liveRun(submission, staged, ctx);
      if (run === "end of input") return { kind: "declined", reason: run };
      if (run !== undefined) liveRuns.push(run);
    }
    const typed = await terminal.ask(`Type ${name} to approve it, anything else cancels: `);
    if (typed === undefined) return { kind: "declined", reason: "end of input" };
    if (typed.trim() !== name) return { kind: "declined", reason: "name did not match" };
    return enter(dossier, { liveRuns, via: { kind: "terminal" } }, await staged(), ctx);
  });
}

/**
 * Gate 3 confirmed on the remote page, after it showed openReview's text and the owner typed the
 * name. The submission is read and checked again: when anything that was shown changed (the
 * script, the lock, gate 2's evidence, the version it replaces, a host's address), the digest
 * differs and nothing is installed. No live run: it needs the owner's terminal. `commit` gets the
 * version and the one it replaces just before it goes live (installVersion).
 */
export async function approveShown(
  name: string,
  shown: { readonly digest: string; readonly typed: string; readonly via: ApprovalVia },
  ctx: GateContext,
  commit: (version: VersionId, replaced: string | null) => Promise<void>,
): Promise<ShownOutcome> {
  if (shown.typed.trim() !== name) return { kind: "declined", reason: "name did not match" };
  const opened = await openReview(name, ctx);
  if (opened.kind === "already-approved") return opened;
  if (opened.digest !== shown.digest) return { kind: "changed" };
  const { dossier } = opened;
  return withStaged(dossier.submission, ctx, async (staged) =>
    enter(dossier, { liveRuns: [], via: shown.via }, await staged(), ctx, commit),
  );
}

/** Builds the version in staging/ on first use, and always takes away what install did not. */
async function withStaged<T>(
  submission: Submission,
  ctx: GateContext,
  use: (staged: () => Promise<StagedVersion>) => Promise<T>,
): Promise<T> {
  const layout = scriptsLayout(ctx.scriptsDir);
  const stage: { made?: StagedVersion } = {};
  try {
    return await use(
      async () => (stage.made ??= await stageVersion(layout, submission, ctx.toolchain, ctx.now())),
    );
  } finally {
    if (stage.made !== undefined) await discardStaged(stage.made);
  }
}

/** The one write of gate 3: the record, the version, the packages, then the pending submission. */
async function enter(
  dossier: Dossier,
  gate3: { readonly liveRuns: readonly RunSummary[]; readonly via: ApprovalVia },
  staged: StagedVersion,
  ctx: GateContext,
  commit?: (version: VersionId, replaced: string | null) => Promise<void>,
): Promise<Extract<ApproveOutcome, { kind: "approved" }>> {
  const { submission, base, evidence } = dossier;
  const record: ApprovalRecord = {
    script: submission.scriptSha,
    lock: submission.lockSha,
    time: ctx.now().toISOString(),
    gate1: { time: submission.gate1Time, packages: dossier.pins.length },
    gate2: {
      trials: evidence.trials.map((t) => ({
        ...summary(t.time, t.args, t.exit),
        outReadOnly: t.outReadOnly,
        ...(t.outPath === undefined ? {} : { outPath: t.outPath }),
        ...(t.outEmpty === undefined ? {} : { outEmpty: t.outEmpty }),
        ...(t.writerExit === undefined ? {} : { writerExit: t.writerExit }),
      })),
      ignoredTrials: evidence.ignoredTrials,
      review:
        evidence.review.kind === "attached"
          ? { time: evidence.review.time, report: evidence.review.report }
          : null,
    },
    gate3: {
      liveRuns: gate3.liveRuns,
      newPackages: [...dossier.newPackages],
      replaced: base.kind === "current" ? base.script.version : null,
      via: gate3.via,
    },
  };
  const installed = await installVersion(
    scriptsLayout(ctx.scriptsDir),
    ctx.scriptsDir,
    staged,
    record,
    dossier.newPackages,
    commit && (() => commit(submission.version, record.gate3.replaced)),
  );
  // The script is live from here; a pending directory that will not go away must not turn
  // an approval the user just gave into a failure.
  const pending = await removeSubmission(ctx.scriptsDir, submission).then(
    (left) => (left === "removed" ? "removed" : "newer"),
    () => "stuck" as const,
  );
  await dropEvidence(ctx, submission.name);
  return { kind: "approved", version: submission.version, reused: installed === "reused", pending };
}

/**
 * What may have changed since gate 1 without the submission changing: the system Python, and
 * the advisories against the locked packages. OSV out of reach refuses, as it does at gate 1.
 */
async function recheck({ submission, pins }: Dossier, ctx: GateContext): Promise<void> {
  const { name } = submission;
  const python = pythonProblems(submission.meta, ctx.toolchain.python.version);
  if (python.length > 0)
    throw new TarsError(
      `${name}: ${python.map(gate1ProblemText).join("; ")}. The system Python is not the one gate 1 saw; submit it again.`,
    );
  const verdict = await findAdvisories(pins, ctx.osv);
  if (verdict.kind === "unavailable")
    throw new TarsError(
      `${name}: cannot check advisories now (${verdict.detail}), so nothing was approved. Try again when OSV is reachable.`,
    );
  if (verdict.advisories.length > 0)
    throw new TarsError(
      `${name}: advisories appeared after gate 1:\n${verdict.advisories.map((a) => problemText({ kind: "advisory", ...a })).join("\n")}\nSubmit it again with fixed versions.`,
    );
}

async function liveRun(
  submission: Submission,
  staged: () => Promise<StagedVersion>,
  ctx: ApproveContext,
): Promise<RunSummary | "end of input" | undefined> {
  const { terminal } = ctx;
  const args = await askArgs(terminal);
  if (args === undefined) return "end of input";
  const rules = ctx.outDirRules();
  const out = await terminal.ask(
    `--out directory the script may write, relative to ${rules.cwd} (empty line for none): `,
  );
  if (out === undefined) return "end of input";
  try {
    // No shell reads this line, so a leading ~ would otherwise name a directory called "~".
    const requested = out.trim().replace(/^~(?=\/|$)/, rules.realHome);
    const outDir = requested === "" ? undefined : await prepareOutDir(requested, rules);
    const time = ctx.now().toISOString();
    const outcome = await ctx.runLive((await staged()).dir, submission.meta, {
      args,
      timeoutMs: LIVE_TIMEOUT_MS,
      ...(outDir === undefined ? {} : { outDir }),
    });
    terminal.write(
      [
        `exit ${outcome.exit}  ${outcome.ms} ms${outcome.truncated ? "  (output truncated)" : ""}`,
        "stdout:",
        ...quoted(outcome.stdout),
        "stderr:",
        ...quoted(outcome.stderr),
        "",
      ].join("\n"),
    );
    return summary(time, args, outcome.exit);
  } catch (err) {
    if (!(err instanceof TarsError)) throw err;
    terminal.write(`!! the run did not start: ${inline(err.message)}\n`);
    return undefined;
  }
}

// One JSON array per line: a shell-like split could express neither an empty argument nor one
// that holds a newline.
async function askArgs(terminal: Terminal): Promise<string[] | undefined> {
  for (;;) {
    const line = await terminal.ask(
      'Arguments as a JSON array of strings, e.g. ["--title", "hi"] (empty line for none): ',
    );
    if (line === undefined) return undefined;
    if (line.trim() === "") return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      parsed = undefined;
    }
    if (Array.isArray(parsed) && parsed.every((a): a is string => typeof a === "string"))
      return parsed;
    terminal.write("!! that is not a JSON array of strings\n");
  }
}

// Arguments are stored as a hash, the rule runs.jsonl follows: they may hold private text.
const summary = (time: string, args: readonly string[], exit: number): RunSummary => ({
  time,
  argsSha256: sha256(JSON.stringify(args)),
  exit,
});
