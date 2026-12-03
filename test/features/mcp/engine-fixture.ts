// The engine with the MCP plugin against a fake MCP server: a temp HOME, a fake model, a page that
// approves every card unless the test says otherwise.
import type { Tool } from "@earendil-works/pi-mcp";
import type { EngineOptions, TurnOutcome } from "../../../src/features/agent/core/engine.ts";
import { readItems } from "../../../src/features/agent/store.ts";
import type { McpService } from "../../../src/features/mcp/service.ts";
import * as store from "../../../src/features/mcp/store.ts";
import { text, toolUse } from "../../fakes/anthropic.ts";
import { authorize, startFakeMcp, type FakeMcp } from "../../fakes/mcp.ts";
import { engineHarness, MODEL_ID, type EngineHarness } from "../agent/engine-fixture.ts";
import { APP, READ_TOOL, WRITE_TOOL } from "./fixture.ts";

export interface McpEngine {
  readonly h: EngineHarness;
  readonly fake: FakeMcp;
  /** Every fake server this test started, closed with the harness. */
  readonly fakes: FakeMcp[];
  /** One turn: the model makes each call in a request of its own, then says 好. */
  turn(
    calls: readonly (readonly [tool: string, input: unknown])[],
    o?: { convId?: string; signal?: AbortSignal; text?: string },
  ): Promise<TurnOutcome & { kind: "ended" }>;
  /** A model request's tools, as sent. */
  toolsSent(i: number): string;
  /** The tool_result items of a conversation, in order. */
  results(convId: string): { text: string; status: string }[];
  /** The model request's messages as sent, as JSON. */
  sent(i: number): string;
  /** The rows of tool_calls, in order. */
  calls(): { name: string; state: string }[];
  stop(): Promise<void>;
}

const engines: McpEngine[] = [];
export const stopEngines = async () => {
  for (const e of engines.splice(0)) await e.stop();
};

/** Signs `name` in again after an unlink or an expiry. */
export async function signInAgain(service: McpService, name: string) {
  const out = await service.signInStart(name, { kind: "web" });
  if (out.kind !== "redirect") throw new Error(`sign-in: ${JSON.stringify(out)}`);
  const r = await authorize(out.authorizationUrl);
  const done = await service.signInComplete({ code: r.code, state: r.state, iss: r.iss });
  if (done.kind !== "ok") throw new Error(`complete: ${JSON.stringify(done)}`);
}

/** Adds `name` over the web and completes its sign-in against the fake. */
export async function activate(service: McpService, name: string, url: string) {
  const out = await service.add({ name, url, via: { kind: "web" } });
  if (out.kind !== "redirect") throw new Error(`add: ${JSON.stringify(out)}`);
  const r = await authorize(out.authorizationUrl);
  const done = await service.signInComplete({ code: r.code, state: r.state, iss: r.iss });
  if (done.kind !== "ok") throw new Error(`complete: ${JSON.stringify(done)}`);
}

let ids = 0;

export async function mcpEngine(
  o: {
    tools?: Tool[];
    via?: "tty" | "remote";
    /** The server added and signed in before the test; null for none. */
    server?: string | null;
    config?: string;
    engine?: EngineOptions;
    /** null: no [link] app_url, so no web sign-in. */
    appUrl?: null;
  } = {},
): Promise<McpEngine> {
  const fake = await startFakeMcp({ tools: o.tools ?? [READ_TOOL, WRITE_TOOL] });
  const h = await engineHarness({
    extraEnv: { TARS_E2E_MCP_ORIGIN: fake.origin },
    ...(o.appUrl === null ? {} : { appUrl: APP }),
    ...(o.config === undefined ? {} : { config: o.config }),
    ...(o.engine === undefined ? {} : { engine: o.engine }),
  });
  Object.assign(h.frontend, { via: o.via ?? "remote" });
  h.frontend.answer = async () => "approved";
  if (o.server !== null) await activate(h.mcp, o.server ?? "search", fake.url);
  const e: McpEngine = {
    h,
    fake,
    fakes: [fake],
    turn(calls, t = {}) {
      const turn = (async () => {
        h.fake.reply(
          ...calls.map(([tool, input]) => toolUse(`tu${++ids}`, tool, input)),
          text(t.text ?? "好"),
        );
        const out = await h.engine.runTurn(
          {
            provider: "anthropic",
            model: MODEL_ID,
            effort: "medium",
            text: "做",
            ...(t.convId === undefined ? {} : { convId: t.convId }),
          },
          h.frontend,
          t.signal ?? new AbortController().signal,
        );
        if (out.kind !== "ended") throw new Error(JSON.stringify(out));
        return out;
      })();
      // A test that fails before awaiting its turn leaves it to the teardown, which closes Pi
      // under it: that rejection is not the test's error (mutant-kit counts it as a broken file).
      turn.catch(() => undefined);
      return turn;
    },
    sent: (i) => JSON.stringify(h.fake.messages()[i]?.body.messages),
    toolsSent: (i) => JSON.stringify(h.fake.messages()[i]?.body.tools),
    results: (convId) =>
      readItems(h.db, convId).flatMap((i) =>
        i.kind === "tool_result" ? [{ text: i.body.text, status: i.body.status }] : [],
      ),
    calls: () =>
      h.db.query("SELECT name, state FROM tool_calls ORDER BY rowid").all() as {
        name: string;
        state: string;
      }[],
    async stop() {
      await h.stop();
      for (const f of e.fakes) await f.close();
    },
  };
  engines.push(e);
  return e;
}

export const rowIn = (e: McpEngine, name = "search") => store.byName(e.h.db, name);
