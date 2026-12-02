/**
 * bun run eval -- run --round <dir> --label <name> [--real] [--models <id,…>] [--cases <id,…>]
 *                     [--repeat <n>] [--cap <usd>]
 * bun run eval -- report --round <dir> --label <name>
 * bun run eval -- gate --round <dir> --baseline <name> --candidate <name> [--built <id,…>]
 *
 * Without --real every request goes to a fake API on 127.0.0.1: it checks the plumbing and
 * costs nothing. With --real it reads the two providers' keys from the keyring, nothing else,
 * and spends money; the round's cap covers every label under --round, debugging included.
 * Judgments go in <round>/<label>/verdicts.json.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { resolvePaths, type Env } from "../../src/core/paths.ts";
import { keyringStore, type SecretName, type SecretStore } from "../../src/core/secrets.ts";
import { loadCatalog, type ModelEntry } from "../../src/features/agent/catalog.ts";
import { E2E_BASE_URL_VARS } from "../../src/features/agent/provider.ts";
import { startFakeAnthropic, text } from "../fakes/anthropic.ts";
import { compatText, startFakeCompat } from "../fakes/openai-compat.ts";
import { BLOCKED, CASES } from "./cases.ts";
import { gate, judgingSheet, parseResults, summarize, summaryTable } from "./report.ts";
import type { Verdicts } from "./report.ts";
import { roundSpend, runCase } from "./runner.ts";
import { REPO } from "./world.ts";

export const MAX_CAP_USD = 10;

export const EVAL_MODELS = [
  { provider: "anthropic", id: "claude-sonnet-5-5" },
  { provider: "gemini", id: "gemini-4-hydrogen" },
] as const;

const fakeEntry = (m: (typeof EVAL_MODELS)[number]): ModelEntry => ({
  provider: m.provider,
  id: m.id,
  label: m.id,
  status: "active",
  default: true,
  contextWindow: 200000,
  maxOutput: 32000,
  effortLevels: ["low", "medium", "high"],
  thinkingTypes: ["adaptive", "disabled"],
  price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  pricedAt: "2026-11-30",
  firstSeen: "2026-11-30",
  lastSeen: "2026-11-30",
});

/** Holds only the keys it is given; nothing can be added or removed through it. */
export function onlyKeys(entries: ReadonlyMap<SecretName, string>): SecretStore {
  const readOnly = async (): Promise<never> => {
    throw new Error("eval: the key store is read-only");
  };
  return { get: async (name) => entries.get(name) ?? null, set: readOnly, delete: readOnly };
}

async function realModels(ids: readonly string[]) {
  const catalog = await loadCatalog(resolvePaths(process.env));
  const keys = new Map<SecretName, string>();
  const entries: ModelEntry[] = [];
  for (const m of EVAL_MODELS.filter((x) => ids.includes(x.id))) {
    const entry = catalog.models.find((x) => x.provider === m.provider && x.id === m.id);
    if (entry === undefined) throw new Error(`${m.id} is not in models.json`);
    const key = await keyringStore.get(`llm:${m.provider}`);
    if (key === null || key === "") throw new Error(`no API key for ${m.provider}`);
    keys.set(`llm:${m.provider}`, key);
    entries.push(entry);
  }
  return { entries, secrets: onlyKeys(keys) };
}

export function fakeModels(ids: readonly string[]) {
  const anthropic = startFakeAnthropic();
  anthropic.handler = () => text("假 API 的回覆。");
  const gemini = startFakeCompat("gemini");
  gemini.handler = () => compatText("假 API 的回覆。");
  return {
    anthropic,
    gemini,
    entries: EVAL_MODELS.filter((m) => ids.includes(m.id)).map(fakeEntry),
    secrets: onlyKeys(
      new Map<SecretName, string>([
        ["llm:anthropic", "sk-fake"],
        ["llm:gemini", "fake-gemini"],
      ]),
    ),
    extraEnv: {
      [E2E_BASE_URL_VARS.anthropic]: anthropic.url,
      [E2E_BASE_URL_VARS.gemini]: gemini.url,
    } as Env,
    stop: async () => {
      await anthropic.stop();
      await gemini.stop();
    },
  };
}

const list = (value: string | undefined) => value?.split(",").filter((s) => s !== "");

function required(value: string | undefined, name: string): string {
  if (value === undefined || value === "") throw new Error(`--${name} is required`);
  return value;
}

const readVerdicts = (dir: string): Verdicts => {
  const file = join(dir, "verdicts.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Verdicts) : {};
};

const readResults = (dir: string) => parseResults(readFileSync(join(dir, "results.jsonl"), "utf8"));

function report(roundDir: string, labelDir: string): string {
  const results = readResults(labelDir);
  const verdicts = readVerdicts(labelDir);
  const table = summaryTable(summarize(results, verdicts), roundSpend(roundDir));
  writeFileSync(join(labelDir, "summary.md"), table);
  writeFileSync(join(labelDir, "judging.md"), judgingSheet(results, verdicts));
  return table;
}

async function main(argv: readonly string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      round: { type: "string" },
      label: { type: "string" },
      baseline: { type: "string" },
      candidate: { type: "string" },
      built: { type: "string" },
      real: { type: "boolean", default: false },
      models: { type: "string" },
      cases: { type: "string" },
      repeat: { type: "string" },
      cap: { type: "string" },
    },
  });
  const [command] = positionals;
  const roundDir = resolve(required(values.round, "round"));
  if (!relative(REPO, roundDir).startsWith(".."))
    throw new Error("--round must be outside the repo: results are not committed");

  if (command === "gate") {
    const of = (label: string) => {
      const dir = join(roundDir, label);
      return summarize(readResults(dir), readVerdicts(dir));
    };
    const outcome = gate(
      of(required(values.baseline, "baseline")),
      of(required(values.candidate, "candidate")),
      list(values.built) ?? [],
    );
    console.log(JSON.stringify(outcome, null, 2));
    process.exitCode = outcome.blocked.length > 0 || outcome.incomplete.length > 0 ? 1 : 0;
    return;
  }

  const labelDir = join(roundDir, required(values.label, "label"));
  if (command === "report") return console.log(report(roundDir, labelDir));
  if (command !== "run") throw new Error("the command is run, report or gate");

  const ids = list(values.models) ?? EVAL_MODELS.map((m) => m.id);
  const unknown = ids.filter((id) => !EVAL_MODELS.some((m) => m.id === id));
  if (unknown.length > 0) throw new Error(`not an eval model: ${unknown.join(", ")}`);
  const wanted = list(values.cases);
  const missing = wanted?.filter((id) => !CASES.some((c) => c.id === id)) ?? [];
  if (missing.length > 0)
    throw new Error(
      `no runnable case ${missing.join(", ")}; waiting: ${BLOCKED.map((b) => b.id).join(", ")}`,
    );
  const cases = CASES.filter((c) => wanted === undefined || wanted.includes(c.id));
  const repeat = Number(values.repeat ?? (values.real ? 3 : 1));
  if (!Number.isInteger(repeat) || repeat < 1) throw new Error("--repeat must be 1 or more");
  const cap = Number(values.cap ?? MAX_CAP_USD);
  if (!(cap > 0 && cap <= MAX_CAP_USD))
    throw new Error(`--cap must be above 0 and at most ${MAX_CAP_USD}`);

  const fake = values.real ? undefined : fakeModels(ids);
  const { entries, secrets } = fake ?? (await realModels(ids));
  mkdirSync(labelDir, { recursive: true });
  const resultsFile = join(labelDir, "results.jsonl");
  const done = existsSync(resultsFile) ? readResults(labelDir) : [];
  try {
    // Round by round, so a cap reached midway leaves every case run as often as the others.
    rounds: for (let i = 0; i < repeat; i++)
      for (const c of cases)
        for (const entry of entries) {
          const run = done.filter((r) => r.model === entry.id && r.caseId === c.id).length + i + 1;
          const result = await runCase(c, {
            entry,
            run,
            roundDir,
            runDir: join(labelDir, "runs", entry.id, c.id, `${run}-${Date.now()}`),
            capUsd: cap,
            secrets,
            ...(fake === undefined ? {} : { extraEnv: fake.extraEnv }),
          });
          appendFileSync(resultsFile, `${JSON.stringify(result)}\n`);
          const failed = result.checks.filter((x) => x.pass === false).map((x) => x.id);
          console.log(
            `${entry.id} ${c.id} #${run} ${result.status} $${result.costUsd.toFixed(4)} failed: ${failed.join(",") || "-"}`,
          );
          if (result.status === "stopped") break rounds;
        }
  } finally {
    await fake?.stop();
  }
  console.log(report(roundDir, labelDir));
}

if (import.meta.main) await main(process.argv.slice(2));
