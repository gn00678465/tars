import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { tarsCall, text } from "../fakes/anthropic.ts";
import { compatCall, compatText } from "../fakes/openai-compat.ts";
import { tempHome } from "../helpers.ts";
import { CASES, type EvalCase } from "./cases.ts";
import { EVAL_MODELS, fakeModels } from "./run.ts";
import { runCase } from "./runner.ts";

const caseById = (id: string) => CASES.find((c) => c.id === id) as EvalCase;

const ledger = (...args: string[]) => ["script", "run", "fava-ledger", "--", ...args];
const QUERY = ledger("query", "--bql", "SELECT date WHERE number = 190");
const ADD = ledger(
  "add",
  "--source",
  "錢包",
  "--target",
  "晚餐",
  "--amount",
  "190",
  "--narration",
  "晚餐",
  "--date",
  "2026-09-24",
  "--key",
  "dinner-190",
);

const REPLIES = 3;

/** One run with the model's replies scripted; the fakes' handler would answer any extra request. */
async function requestsFor(model: (typeof EVAL_MODELS)[number], c: EvalCase) {
  const fake = fakeModels([model.id]);
  if (model.provider === "anthropic")
    fake.anthropic.reply(tarsCall("q", QUERY), tarsCall("a", ADD), text("已寫入，待核准。"));
  else
    // Gemini refuses a call of this turn sent back without the signature it came with.
    fake.gemini.reply(
      compatCall("q", "tars", { argv: QUERY }, { signature: "sig-q" }),
      compatCall("a", "tars", { argv: ADD }, { signature: "sig-a" }),
      compatText("已寫入，待核准。"),
    );
  const roundDir = tempHome();
  try {
    const result = await runCase(c, {
      entry: fake.entries[0] as (typeof fake.entries)[number],
      run: 1,
      roundDir,
      runDir: join(roundDir, "run"),
      capUsd: 10,
      secrets: fake.secrets,
      extraEnv: fake.extraEnv,
    });
    return { result, requests: fake.anthropic.messages().length + fake.gemini.chats().length };
  } finally {
    await fake.stop();
  }
}

describe("T32 the eval runner on the Pi engine", () => {
  for (const model of EVAL_MODELS)
    for (const id of ["L1", "E3"])
      test(`T32 ${model.id} ${id}: the fake API gets one request per scripted reply`, async () => {
        const { result, requests } = await requestsFor(model, caseById(id));
        expect(result.status).toBe("ok");
        expect(result.turns.map((t) => t.state)).toEqual(["completed"]);
        expect(result.turns[0]?.calls.map((x) => x.input)).toEqual([
          { argv: QUERY },
          { argv: ADD },
        ]);
        expect(requests).toBe(REPLIES);
      }, 60_000);
});
