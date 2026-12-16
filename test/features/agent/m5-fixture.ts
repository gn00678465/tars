// M5's engine tests: piHarness on a remote page, scripts with and without dangerous subcommands,
// and a page that answers each card as the test says, scope included.
import type { Database } from "bun:sqlite";
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TurnInput, TurnOutcome } from "../../../src/features/agent/core/engine.ts";
import { readItems } from "../../../src/features/agent/store.ts";
import type { ApprovalRecord, ToolResultBody } from "../../../src/features/agent/types.ts";
import { tarsCall, text } from "../../fakes/anthropic.ts";
import { installSample, sampleScript } from "../script/sample.ts";
import { piHarness, type PiHarness, type PiHarnessOptions } from "./pi-fixture.ts";

export const VERSION = "0123456789abcdef";

export type Answer =
  | "approved"
  | "denied"
  | "ignored"
  | { readonly decision: "approved"; readonly scope: "conversation" };

export interface M5Harness extends PiHarness {
  /** How the page answers each card; denied by default. */
  answer: (r: ApprovalRecord) => Answer;
  /** What engine.decide answered for each card the page decided, in order. */
  readonly decisions: unknown[];
}

const harnesses: PiHarness[] = [];
export const stopAll = async () => {
  for (const h of harnesses.splice(0)) await h.stop();
};

interface Shape {
  readonly effects: string;
  readonly dangerous?: string;
  readonly domains?: string;
  readonly args?: string;
}

export const SCRIPTS: Readonly<Record<string, Shape>> = {
  push: { effects: "external-write" },
  note: { effects: "local-write" },
  memo: { effects: "external-write", args: "add | edit" },
  ledger: { effects: "external-write", dangerous: '["update", "delete"]', args: "add | delete" },
  // The shape that runs with no card at all: read-only, one fixed host, no --out.
  notes: { effects: "read-only", dangerous: '["list"]', args: "list | show <id>" },
};

export const scriptSource = (name: string, s: Shape) =>
  sampleScript({
    name,
    tarsLines: [
      `name = "${name}"`,
      'summary = "記一筆"',
      `domains = ${s.domains ?? '["api.example.com"]'}`,
      `effects = "${s.effects}"`,
      ...(s.dangerous === undefined ? [] : [`dangerous = ${s.dangerous}`]),
      `args = "${s.args ?? "--city <名稱>"}"`,
      'outputs = "一行 JSON"',
      'exit = { 0 = "成功" }',
    ],
  });

export async function m5Harness(opts: PiHarnessOptions = {}): Promise<M5Harness> {
  const h = (await piHarness(opts)) as M5Harness;
  harnesses.push(h);
  Object.assign(h.frontend, { via: "remote" });
  Object.assign(h, { answer: () => "denied", decisions: [] });
  h.frontend.show = async (r) =>
    void queueMicrotask(async () => {
      const a = h.answer(r);
      if (a === "ignored") return;
      const d = typeof a === "string" ? { decision: a } : a;
      h.decisions.push(
        await h.engine.decide({
          approvalId: r.id,
          hash: r.hash,
          via: h.frontend.via,
          ...d,
        }),
      );
    });
  for (const [name, s] of Object.entries(SCRIPTS))
    installSample(h.paths.scripts, name, scriptSource(name, s), VERSION);
  return h;
}

/** Points the script at a new version, as the owner approving an update does. */
export function newVersion(h: PiHarness, name: string, version = "fedcba9876543210"): void {
  const dir = join(h.paths.scripts, "library", name);
  mkdirSync(join(dir, "versions", version), { recursive: true });
  writeFileSync(
    join(dir, "versions", version, "script.py"),
    scriptSource(name, SCRIPTS[name] as Shape),
  );
  unlinkSync(join(dir, "current"));
  symlinkSync(join("versions", version), join(dir, "current"));
}

let calls = 0;

/** Starts one turn whose model calls tars with each argv in turn, then says 好. */
export function startCall(
  h: PiHarness,
  argv: readonly (readonly string[])[] | readonly string[],
  more: Partial<TurnInput> = {},
): Promise<TurnOutcome> {
  const list = (typeof argv[0] === "string" ? [argv] : argv) as readonly (readonly string[])[];
  h.fake.reply(...list.map((a) => tarsCall(`tu${++calls}`, a)), text("好"));
  return h.turn("做", more);
}

/** One turn; its conversation and the result of its last tool call. */
export async function call(
  h: PiHarness,
  argv: readonly (readonly string[])[] | readonly string[],
  more: Partial<TurnInput> = {},
): Promise<{ convId: string; result: ToolResultBody | undefined }> {
  const out = await startCall(h, argv, more);
  if (out.kind !== "ended") throw new Error(JSON.stringify(out));
  const results = readItems(h.db, out.convId).flatMap((i) =>
    i.kind === "tool_result" ? [i.body] : [],
  );
  return { convId: out.convId, result: results.at(-1) };
}

export const run = (name: string, ...args: string[]) => ["script", "run", name, "--", ...args];

export interface Row {
  id: string;
  tool_call_id: string;
  state: string;
  decided_via: string | null;
  auto_basis: string | null;
}

export const rows = (db: Database): Row[] =>
  db
    .query(
      "SELECT id, tool_call_id, state, decided_via, auto_basis FROM approvals ORDER BY created_at, rowid",
    )
    .all() as Row[];

export const callRows = (db: Database) =>
  db
    .query(
      "SELECT id, name, state, idempotency_key AS key, key_reuse AS reuse FROM tool_calls ORDER BY rowid",
    )
    .all() as {
    id: string;
    name: string;
    state: string;
    key: string | null;
    reuse: string | null;
  }[];

/** The child answers as a timeout would: an external-write run ends unknown. */
export const timeOut = (h: PiHarness) => {
  h.runTars = async () => ({ exit: 124, stdout: "", stderr: "", truncated: false }) as never;
};
export const succeed = (h: PiHarness) => {
  h.runTars = async () => ({ exit: 0, stdout: "ok\n", stderr: "", truncated: false }) as never;
};
