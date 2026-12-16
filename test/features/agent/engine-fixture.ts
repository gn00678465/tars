// The engine on a temp HOME for the behaviour tests: piHarness, with the tars tool running this
// checkout's tars for real and each card answered through engine.decide (contract 7).
import { join } from "node:path";
import { runSelf } from "../../../src/features/agent/tars-tool.ts";
import type { ApprovalRecord } from "../../../src/features/agent/types.ts";
import {
  piHarness,
  REPO,
  type PiFrontend,
  type PiHarness,
  type PiHarnessOptions,
} from "./pi-fixture.ts";

export { configWith, MODEL_ENTRY, MODEL_ID, REPO, writeCatalog } from "./pi-fixture.ts";

/** How the owner answers a card; "unanswered" is no one to ask, "ignored" leaves it pending. */
export type Answer = "approved" | "denied" | "unanswered" | "ignored";

export interface RecordingFrontend extends PiFrontend {
  /** Every card shown, in order. */
  readonly approvals: ApprovalRecord[];
  /** Answers each card once it is shown; by default "denied". Goes to engine.decide. */
  answer: (approval: ApprovalRecord) => Promise<Answer>;
}

export interface EngineHarness extends PiHarness {
  readonly frontend: RecordingFrontend;
}

export interface HarnessOptions extends PiHarnessOptions {
  /** The tars tool's child; this checkout's src/main.ts by default. */
  readonly selfCommand?: readonly string[];
}

/**
 * An installed-looking data dir under a temp HOME, a fake Anthropic server, and an engine wired
 * to both. The tars tool runs `selfCommand` in the sandbox, as tars chat would.
 */
export async function engineHarness(opts: HarnessOptions = {}): Promise<EngineHarness> {
  const h = await piHarness(opts);
  const selfCommand = opts.selfCommand ?? [process.execPath, join(REPO, "src/main.ts")];
  h.runTars = (argv, timeoutMs, o) =>
    runSelf(argv, timeoutMs, {
      selfCommand,
      paths: h.paths,
      env: h.env,
      signal: o.signal,
      ...(o.key === undefined ? {} : { key: o.key }),
      onSpawn: (pid, start) => o.onSpawn?.(pid, start),
    });
  const fe = Object.assign(h.frontend, {
    approvals: h.frontend.shown,
    answer: async (): Promise<Answer> => "denied",
  }) as RecordingFrontend;
  // The card is only shown; the answer comes later, as the owner's would.
  fe.show = async (r) =>
    void queueMicrotask(async () => {
      const a = await fe.answer(r);
      if (a === "ignored") return;
      await h.engine.decide({ approvalId: r.id, decision: a, hash: r.hash, via: fe.via });
    });
  return h as EngineHarness;
}

interface Block {
  type: string;
  id?: string;
  tool_use_id?: string;
}

/**
 * The structure Anthropic requires of `messages`: roles alternate starting with user, every
 * tool_use is answered by exactly one tool_result in the next message, and no result is orphaned.
 * Returns the problems found; empty means valid.
 */
export function historyProblems(messages: unknown): string[] {
  const problems: string[] = [];
  const list = messages as { role: string; content: Block[] }[];
  if (list[0]?.role !== "user") problems.push("first message is not from the user");
  list.forEach((m, i) => {
    if (i > 0 && list[i - 1]?.role === m.role)
      problems.push(`messages ${i - 1} and ${i} share a role`);
    if (m.content.length === 0) problems.push(`message ${i} is empty`);
    const uses = m.content.filter((b) => b.type === "tool_use").map((b) => b.id);
    const next = list[i + 1]?.content ?? [];
    const results = next.filter((b) => b.type === "tool_result").map((b) => b.tool_use_id);
    for (const id of uses)
      if (results.filter((r) => r === id).length !== 1)
        problems.push(`tool_use ${id} in message ${i} has no single result`);
    if (m.role === "user") {
      const prev = list[i - 1]?.content ?? [];
      const asked = new Set(prev.filter((b) => b.type === "tool_use").map((b) => b.id));
      for (const b of m.content)
        if (b.type === "tool_result" && !asked.has(b.tool_use_id))
          problems.push(`tool_result ${b.tool_use_id} in message ${i} answers nothing`);
    }
  });
  return problems;
}
