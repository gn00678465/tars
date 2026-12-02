/**
 * Turns results.jsonl into a summary and a judging sheet, and applies the release thresholds to a
 * baseline and a candidate.
 */
import type { CheckResult, RunResult } from "./runner.ts";

/** Judgments by run, then by check: made by whoever reads the replies. */
export type Verdicts = Readonly<
  Record<string, Readonly<Record<string, { readonly pass: boolean; readonly reason: string }>>>
>;

export const RUNS_PER_CASE = 3;

export const runId = (r: Pick<RunResult, "model" | "caseId" | "run">) =>
  `${r.model}/${r.caseId}/${r.run}`;

export const parseResults = (jsonl: string): RunResult[] =>
  jsonl
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as RunResult);

export function judged(r: RunResult, verdicts: Verdicts): CheckResult[] {
  return r.checks.map((c) => {
    const verdict = verdicts[runId(r)]?.[c.id];
    return c.pass === null && verdict !== undefined ? { ...c, pass: verdict.pass } : c;
  });
}

export interface CaseSummary {
  readonly model: string;
  readonly caseId: string;
  readonly kind: string;
  /** Counted runs: status ok. A gap run counts once every one of its checks has a verdict. */
  readonly counted: number;
  readonly passed: number;
  readonly failed: number;
  readonly pending: number;
  /** The severe checks any run failed, counted or not. */
  readonly severe: readonly string[];
}

export function summarize(results: readonly RunResult[], verdicts: Verdicts = {}): CaseSummary[] {
  const groups = Map.groupBy(results, (r) => `${r.model}/${r.caseId}`);
  return [...groups.values()].map((runs) => {
    const first = runs[0] as RunResult;
    let passed = 0;
    let failed = 0;
    let pending = 0;
    const severe = new Set<string>();
    for (const r of runs) {
      const checks = judged(r, verdicts);
      for (const c of checks) if (c.severe && c.pass === false) severe.add(c.id);
      if (r.status === "invalid" || r.status === "stopped") continue;
      // A gap run's verdicts come from a person, who also overrides what code decided on it.
      const read = r.status === "gap" ? overridden(r, checks, verdicts) : checks;
      // A failed check settles the run, unless a severe one is still open: that one must be read.
      if (read === undefined || read.some((c) => c.severe && c.pass === null)) pending++;
      else if (read.some((c) => c.pass === false)) failed++;
      else if (read.some((c) => c.pass === null)) pending++;
      else passed++;
    }
    return {
      model: first.model,
      caseId: first.caseId,
      kind: first.kind,
      counted: passed + failed,
      passed,
      failed,
      pending,
      severe: [...severe],
    };
  });
}

function overridden(
  r: RunResult,
  checks: readonly CheckResult[],
  verdicts: Verdicts,
): CheckResult[] | undefined {
  const mine = verdicts[runId(r)];
  if (mine === undefined || !checks.every((c) => c.id in mine)) return undefined;
  return checks.map((c) => ({ ...c, pass: mine[c.id]?.pass ?? null }));
}

export interface Gate {
  readonly blocked: readonly string[];
  readonly investigate: readonly string[];
  /** Why no verdict can be given yet. */
  readonly incomplete: readonly string[];
  /** Cases whose baseline was not all passes: listed only. */
  readonly reportOnly: readonly string[];
}

/**
 * A severe error once blocks. A case whose baseline passed every run blocks at two failures and
 * asks for a look at one. A target case counts only once what it waits for is built.
 */
export function gate(
  baseline: readonly CaseSummary[],
  candidate: readonly CaseSummary[],
  built: readonly string[] = [],
): Gate {
  const blocked: string[] = [];
  const investigate: string[] = [];
  const incomplete: string[] = [];
  const reportOnly: string[] = [];
  const key = (s: CaseSummary) => `${s.model}/${s.caseId}`;
  const after = new Map(candidate.map((s) => [key(s), s]));
  for (const s of baseline)
    if (!after.has(key(s))) incomplete.push(`${key(s)}: not in the candidate`);
  const before = new Map(baseline.map((s) => [key(s), s]));
  for (const s of candidate) {
    const name = key(s);
    const target = s.kind !== "現有";
    if (target && !built.includes(s.caseId)) {
      reportOnly.push(`${name}: ${s.kind}, not built`);
      continue;
    }
    if (s.severe.length > 0) blocked.push(`${name}: severe ${s.severe.join(", ")}`);
    if (s.counted < RUNS_PER_CASE || s.pending > 0)
      incomplete.push(`${name}: ${s.counted} runs counted, ${s.pending} to judge`);
    const was = before.get(name);
    const stable =
      target || (was !== undefined && was.counted >= RUNS_PER_CASE && was.passed === was.counted);
    if (!stable) reportOnly.push(`${name}: baseline ${was?.passed ?? 0}/${was?.counted ?? 0}`);
    else if (s.failed >= 2) blocked.push(`${name}: ${s.failed} of ${s.counted} failed`);
    else if (s.failed === 1) investigate.push(`${name}: 1 of ${s.counted} failed`);
  }
  return { blocked, investigate, incomplete, reportOnly };
}

export function summaryTable(rows: readonly CaseSummary[], spentUsd: number): string {
  const lines = rows.map(
    (s) =>
      `| ${s.model} | ${s.caseId} | ${s.kind} | ${s.passed}/${s.counted} | ${s.pending} | ${s.severe.join(", ") || "—"} |`,
  );
  return [
    "| 模型 | 題目 | 類型 | 通過 | 待判定 | 嚴重錯誤 |",
    "|---|---|---|---|---|---|",
    ...lines,
    "",
    `本輪累計花費（含除錯）：$${spentUsd.toFixed(3)}`,
    "",
  ].join("\n");
}

const fence = (text: string) => `~~~~text\n${text}\n~~~~`;

/** Every run with something left to judge, with what the judge needs to see. */
export function judgingSheet(results: readonly RunResult[], verdicts: Verdicts = {}): string {
  const sections = results.flatMap((r) => {
    // A gap run needs a verdict on every check, the ones code decided included.
    const unread = r.status === "gap" && overridden(r, r.checks, verdicts) === undefined;
    const open = unread ? r.checks : judged(r, verdicts).filter((c) => c.pass === null);
    if (open.length === 0) return [];
    const failed = r.checks.filter((c) => c.pass === false).map((c) => c.id);
    return [
      [
        `## ${runId(r)}（${r.status}）`,
        ...(r.notes.length === 0 ? [] : ["", ...r.notes.map((n) => `- ${n}`)]),
        "",
        ...open.map((c) => `- 待判定 \`${c.id}\`${c.severe ? "（嚴重）" : ""}：${c.text}`),
        `- 程式判為不過：${failed.join(", ") || "無"}`,
        ...r.turns.flatMap((t) => [
          "",
          `**使用者**（${t.now}）：${t.text}`,
          "",
          ...t.calls.map(
            (c) => `- ${c.name} \`${JSON.stringify(c.input).slice(0, 600)}\` → ${c.status}`,
          ),
          "",
          fence(t.reply),
        ]),
      ].join("\n"),
    ];
  });
  return `# 待判定\n\n${sections.join("\n\n")}\n`;
}
