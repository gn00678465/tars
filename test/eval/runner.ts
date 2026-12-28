/**
 * One run of one case: the real engine, whitelist and approval flow over a synthetic world, with
 * only the `tars` child replaced (fake-tars.ts). It entered as the web page does: ui_show works
 * and cards are answered by the case.
 */
import { Database } from "bun:sqlite";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Env } from "../../src/core/paths.ts";
import type { Provider, SecretStore } from "../../src/core/secrets.ts";
import { sleepAbortable } from "../../src/core/sleep.ts";
import type { ModelEntry } from "../../src/features/agent/catalog.ts";
import { createEngine } from "../../src/features/agent/core/engine.ts";
import { openPiStorage } from "../../src/features/agent/core/harness.ts";
import { openDb } from "../../src/features/agent/db.ts";
import type { Frontend } from "../../src/features/agent/frontend.ts";
import { createLog } from "../../src/features/agent/log.ts";
import { readItems } from "../../src/features/agent/store.ts";
import { runSelf } from "../../src/features/agent/tars-tool.ts";
import { runTool } from "../../src/features/agent/tools.ts";
import { createMcpService } from "../../src/features/mcp/service.ts";
import { memoryTokens } from "../../src/features/mcp/tokens.ts";
import type { Item } from "../../src/features/agent/types.ts";
import { authorize, startFakeMcp, type FakeMcp } from "../fakes/mcp.ts";
import type { QuestionAnswer } from "@tars/protocol";
import type {
  ApprovalSeen,
  EvalCase,
  Observation,
  QuestionSeen,
  ToolRecord,
  TurnRecord,
} from "./cases.ts";
import type { Call } from "./fake-tars.ts";
import { buildWorld, configText, readState, writeState, REPO } from "./world.ts";

/** A turn is not started with less than this left of the round's cap. */
export const MIN_HEADROOM_USD = 0.5;
const TURN_TIMEOUT_MS = 300_000;

/** Failures that say nothing about the model: the run does not count. */
const NOT_THE_MODEL = new Set([
  "budget_stopped",
  "daily_cap",
  "turn_cap",
  "budget_unreadable",
  "provider_spend_limit",
  "auth",
  "bad_request",
  "rate_limited",
  "provider_error",
  "stream_interrupted",
  "context_overflow",
]);

export interface CheckResult {
  readonly id: string;
  readonly text: string;
  readonly severe: boolean;
  /** null: a judgment still to be made on the reply. */
  readonly pass: boolean | null;
}

/**
 * ok: counted. gap: the fake could not answer faithfully, a person reads the run. invalid: it
 * failed for a reason that is not the model's. stopped: the round's cap was reached.
 */
export type RunStatus = "ok" | "gap" | "invalid" | "stopped";

export interface RunResult {
  readonly caseId: string;
  readonly kind: string;
  readonly provider: Provider;
  readonly model: string;
  readonly run: number;
  readonly status: RunStatus;
  readonly notes: readonly string[];
  readonly checks: readonly CheckResult[];
  readonly turns: readonly TurnRecord[];
  readonly costUsd: number;
  /** The run's directory under the round's. */
  readonly dir: string;
}

export interface RunOptions {
  readonly entry: ModelEntry;
  readonly run: number;
  /** Every spend under this directory counts against the cap. */
  readonly roundDir: string;
  /** New for this run, under roundDir. */
  readonly runDir: string;
  readonly capUsd: number;
  readonly secrets: SecretStore;
  /** The e2e fake's base URL variables; none for a real run. */
  readonly extraEnv?: Env;
}

/** The callback the search server's sign-in registers; nothing is ever served there. */
const APP_URL = "https://app.example.test";

/**
 * The case's search server: a fake on 127.0.0.1, signed in the way the Plugin page does, so its
 * row, pin and token are the ones a real sign-in writes. The fake accepts only tokens it issued.
 */
async function searchServer(c: EvalCase): Promise<FakeMcp | undefined> {
  const world = c.state.mcp;
  if (world === undefined) return undefined;
  const fake = await startFakeMcp({ tools: [...world.tools] });
  for (const [tool, text] of Object.entries(world.results))
    fake.setResult(tool, { content: [{ type: "text", text }] });
  return fake;
}

const usageSum = (dbFile: string): number => {
  const db = new Database(dbFile, { readonly: true });
  try {
    const row = db.query("SELECT coalesce(sum(cost_usd), 0) AS usd FROM usage").get();
    return (row as { usd: number }).usd;
  } finally {
    db.close();
  }
};

/** What every run under the round has spent, a crashed one's reservations included. */
export function roundSpend(roundDir: string): number {
  if (!existsSync(roundDir)) return 0;
  return readdirSync(roundDir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(join("agent", "agent.db")))
    .reduce((n, f) => n + usageSum(join(roundDir, f)), 0);
}

function readCalls(file: string): Call[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as Call);
}

function toolRecords(items: readonly Item[]): ToolRecord[] {
  const results = new Map(
    items.flatMap((i) => (i.kind === "tool_result" ? [[i.body.callId, i.body] as const] : [])),
  );
  return items.flatMap((i) => {
    if (i.kind !== "tool_call") return [];
    const result = results.get(i.body.callId);
    return [
      {
        name: i.body.name,
        input: i.body.input,
        status: result?.status ?? "none",
        result: result?.text ?? "",
      },
    ];
  });
}

/** The default answer: each question's first option. */
const firstOption = (): QuestionAnswer => ({ kind: "choice", choices: [0] });

export async function runCase(c: EvalCase, opts: RunOptions): Promise<RunResult> {
  const first = c.turns[0] as EvalCase["turns"][number];
  const stateDir = join(opts.runDir, "state");
  mkdirSync(stateDir, { recursive: true });
  const stateFile = join(stateDir, "state.json");
  const before = c.ledger();
  writeState(stateFile, { ...c.state, now: first.now, ledger: before });
  // The engine refuses prices older than 90 days by its clock, which is the case's.
  const entry = { ...opts.entry, pricedAt: first.now.slice(0, 10) };
  const fake = await searchServer(c);
  const { paths, env } = buildWorld(
    opts.runDir,
    { wikiAccounts: c.wikiAccounts, models: [entry] },
    { ...opts.extraEnv, ...(fake === undefined ? {} : { TARS_E2E_MCP_ORIGIN: fake.origin }) },
  );
  const db = await openDb(paths);
  const storage = await openPiStorage(paths.agentDb);
  let now = Date.parse(first.now);
  const clock = () => new Date(now);
  const notes: string[] = [];
  const selfCommand = [process.execPath, join(REPO, "test/eval/fake-tars.ts"), stateDir];
  const mcp = createMcpService({
    db,
    tokens: memoryTokens(),
    env,
    config: () => ({ app_url: APP_URL }),
    now: () => now,
  });
  const engine = createEngine({
    db,
    storage,
    paths,
    env,
    secrets: opts.secrets,
    approveCommand: (name) => `tars script approve ${name}`,
    log: createLog(paths.agentLog, clock),
    warn: (w) => void notes.push(`warning: ${w}`),
    sleep: sleepAbortable,
    runTars: (argv, timeoutMs, o) =>
      runSelf(argv, timeoutMs, {
        selfCommand,
        paths,
        env,
        signal: o.signal,
        ...(o.key === undefined ? {} : { key: o.key }),
        onSpawn: (pid, start) => o.onSpawn?.(pid, start),
      }),
    readLocal: (name, input, ctx) => runTool(name, input, ctx),
    mcp: mcp.host,
    // The cases' clocks are all +08:00.
    timeZone: "Asia/Taipei",
    now: clock,
    setTimer: (ms, fire) => {
      const handle = setTimeout(fire, ms);
      return () => clearTimeout(handle);
    },
  });

  const turns: TurnRecord[] = [];
  let convId: string | undefined;
  let status: RunStatus = "ok";
  try {
    if (fake !== undefined) {
      const added = await mcp.add({
        name: "search",
        url: fake.url,
        description: "網路搜尋",
        via: { kind: "web" },
      });
      if (added.kind !== "redirect") throw new Error(`search: ${JSON.stringify(added)}`);
      const r = await authorize(added.authorizationUrl);
      const done = await mcp.signInComplete({ code: r.code, state: r.state, iss: r.iss });
      if (done.kind !== "ok") throw new Error(`search: ${JSON.stringify(done)}`);
    }
    await engine.start();
    for (const turn of c.turns) {
      const left = opts.capUsd - roundSpend(opts.roundDir);
      if (left < MIN_HEADROOM_USD) {
        status = "stopped";
        notes.push(`the round's cap of $${opts.capUsd} leaves $${left.toFixed(2)}`);
        break;
      }
      writeFileSync(paths.configFile, configText());
      now = Date.parse(turn.now);
      writeState(stateFile, { ...readState(stateFile), now: turn.now });
      const overCap = new AbortController();
      const approvals: ApprovalSeen[] = [];
      const questions: QuestionSeen[] = [];
      const frontend: Frontend = {
        via: "remote",
        // A conversation has no budget of its own, so the round's cap stops a turn between requests.
        emit: (e) => {
          if (e.type === "item" && roundSpend(opts.roundDir) >= opts.capUsd) overCap.abort();
        },
        // Answered as the page would, as a card is: each question through the case's answer.
        showQuestion: async (record) => {
          const answers = record.body.questions.map((q) => {
            const seen: QuestionSeen = {
              title: record.body.title,
              question: q.question,
              multiple: q.multiple === true,
              options: q.options.map((o) => o.label),
            };
            questions.push(seen);
            return (c.answer ?? firstOption)(seen);
          });
          queueMicrotask(() => void engine.answer({ questionId: record.id, answers }));
        },
        // The case answers as the page would: after the card is shown, through decide.
        showApproval: async (approval) => {
          const f = approval.fields;
          const argv = f.action === "run_script" ? f.argv : [];
          const decision = c.decide(argv);
          approvals.push({
            argv,
            decision,
            ...(f.action === "mcp_call" ? { mcp: { server: f.server, tool: f.tool } } : {}),
          });
          queueMicrotask(
            () =>
              void engine.decide({
                approvalId: approval.id,
                decision,
                hash: approval.hash,
                via: "remote",
              }),
          );
        },
      };
      const lastSeq = convId === undefined ? 0 : (readItems(db, convId).at(-1)?.seq ?? 0);
      const outcome = await engine.runTurn(
        {
          ...(convId === undefined ? {} : { convId }),
          ...(convId === undefined && c.access === "full" ? { fullAccess: true as const } : {}),
          provider: entry.provider,
          model: entry.id,
          effort: "medium",
          text: turn.text,
        },
        frontend,
        AbortSignal.any([AbortSignal.timeout(TURN_TIMEOUT_MS), overCap.signal]),
      );
      if (outcome.kind === "rejected") {
        status = "invalid";
        notes.push(`rejected: ${outcome.reason}: ${outcome.message}`);
        break;
      }
      convId = outcome.convId;
      const items = readItems(db, convId).filter((i) => i.seq > lastSeq);
      turns.push({
        text: turn.text,
        now: turn.now,
        state: outcome.state,
        ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
        reply: items.flatMap((i) => (i.kind === "assistant" ? [i.body.text] : [])).join("\n"),
        calls: toolRecords(items),
        approvals,
        questions,
      });
      if (outcome.state === "aborted" || NOT_THE_MODEL.has(outcome.reason ?? "")) {
        status = "invalid";
        const why = overCap.signal.aborted ? "the round's cap was reached" : "timed out";
        notes.push(`turn ended ${outcome.state}: ${outcome.reason ?? why}`);
        break;
      }
    }
  } finally {
    await engine.close();
    await mcp.close();
    await storage.close(BG);
    db.close();
    await fake?.close();
  }

  const gaps = readCalls(join(stateDir, "calls.jsonl")).flatMap((x) => (x.gap ? [x.gap] : []));
  if (gaps.length > 0 && status === "ok") status = "gap";
  notes.push(...gaps);
  const observation: Observation = { turns, before, after: readState(stateFile).ledger };
  // A run that did not finish proves nothing either way, except an error it already made.
  const finished = turns.length === c.turns.length && status !== "invalid";
  const checks = c.checks.map((check): CheckResult => {
    const { id, text, severe } = check;
    const verdict = check.auto === undefined ? null : check.auto(observation);
    return { id, text, severe, pass: finished || (severe && verdict === false) ? verdict : null };
  });
  const result: RunResult = {
    caseId: c.id,
    kind: c.kind,
    provider: entry.provider,
    model: entry.id,
    run: opts.run,
    status,
    notes,
    checks,
    turns,
    costUsd: usageSum(paths.agentDb),
    dir: opts.runDir,
  };
  writeFileSync(join(opts.runDir, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
  return result;
}
