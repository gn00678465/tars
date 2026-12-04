// A second tars process on a HOME the test set up, killed with SIGKILL at one point (T16b, T18, T23).
// bun pi-child.ts '<ChildPlan JSON>'
import type { FaultPoint } from "../../../src/features/agent/core/engine.ts";
import type { FakeAnthropic } from "../../fakes/anthropic.ts";
import { activate } from "../mcp/engine-fixture.ts";
import { all, piHarness } from "./pi-fixture.ts";

export interface ChildPlan {
  readonly home: string;
  readonly url: string;
  readonly action: "turn" | "compact";
  /** A FaultPoint, or: "running" in the child tars run, "pending" when the card is shown,
   * "asked" when ask_owner's card is shown, "watch" at the first watch revision after a
   * pi.compaction entry. */
  readonly kill: FaultPoint | "running" | "pending" | "asked" | "watch";
  /** The turn comes from a remote page, where ask_owner is offered. */
  readonly remote?: boolean;
  readonly text?: string;
  readonly convId?: string;
  readonly requestId?: string;
  /** The owner approves the card when it is shown. */
  readonly approve?: boolean;
  readonly summary?: "pi" | "tars";
  /** A message on a new conversation, sent first and left running. */
  readonly parallel?: string;
  /** A fake MCP server's origin: "search" on it is added and signed in before the turn. */
  readonly mcp?: string;
}

const plan = JSON.parse(process.argv[2] ?? "{}") as ChildPlan;
const die = () => process.kill(process.pid, "SIGKILL");
const at = (p: string) => {
  if (p !== plan.kill) return;
  // T16b(1): what the row and Pi hold at the moment of the kill.
  if (p === "bound")
    process.stderr.write(
      `${JSON.stringify({
        taskBound: all(
          h.db,
          "SELECT 1 FROM turns WHERE kind = 'compaction' AND pi_task_id IS NOT NULL",
        ).length,
        summaries: all(
          h.db,
          "SELECT 1 FROM pi_entries WHERE json_extract(record, '$.kind') = 'pi.compaction'",
        ).length,
      })}\n`,
    );
  die();
};

const h = await piHarness({
  home: plan.home,
  fake: { url: plan.url } as FakeAnthropic,
  ...(plan.mcp === undefined
    ? {}
    : { extraEnv: { TARS_E2E_MCP_ORIGIN: plan.mcp }, appUrl: "https://app.example.test" }),
  engine: {
    faults: at,
    ...(plan.summary === undefined ? {} : { summary: plan.summary }),
    ...(plan.summary === "tars" ? { summarize: async () => "the tars summary" } : {}),
    ...(plan.kill === "watch"
      ? {
          schedule: (run: () => void) => {
            const seen = all(
              h.db,
              "SELECT 1 FROM pi_entries WHERE json_extract(record, '$.kind') = 'pi.compaction'",
            );
            if (seen.length > 0) die();
            queueMicrotask(run);
          },
        }
      : {}),
  },
});
h.runTars = async (argv) => {
  if (plan.kill === "running") die();
  return { exit: 0, stdout: `ran ${argv.join(" ")}\n`, stderr: "", truncated: false } as never;
};
h.frontend.show = async (r) => {
  if (plan.kill === "pending") die();
  if (plan.approve === true)
    queueMicrotask(() => {
      void h.engine.decide({ approvalId: r.id, decision: "approved", hash: r.hash, via: "tty" });
    });
};
h.frontend.ask = async () => {
  if (plan.kill === "asked") die();
};
if (plan.remote === true) Object.assign(h.frontend, { via: "remote" });
if (plan.mcp !== undefined) await activate(h.mcp, "search", `${plan.mcp}/mcp`);
const signal = new AbortController().signal;
if (plan.parallel !== undefined) {
  void h.turn(plan.parallel);
  await new Promise((r) => setTimeout(r, 200));
}
const out =
  plan.action === "turn"
    ? await h.turn(plan.text ?? "hi", {
        ...(plan.convId === undefined ? {} : { convId: plan.convId }),
        ...(plan.requestId === undefined ? {} : { requestId: plan.requestId }),
      })
    : await h.engine.compact(plan.convId ?? "", { trigger: "manual" }, h.frontend, signal);
// The kill point was never reached.
process.stderr.write(`${JSON.stringify(out)}\n`);
process.exit(3);
