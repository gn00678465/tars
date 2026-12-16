// T78(b): killed after an MCP call's row went running and before it was sent. Started again, the
// call reads as interrupted and is never sent.
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { afterEach, expect, test } from "bun:test";
import { INTERRUPTED } from "../../../src/features/agent/reconcile.ts";
import { startFakeAnthropic, text, toolUse, type FakeAnthropic } from "../../fakes/anthropic.ts";
import { startFakeMcp, type FakeMcp } from "../../fakes/mcp.ts";
import { readItems } from "../../../src/features/agent/store.ts";
import {
  all,
  ended,
  piHarness,
  piHome,
  runChild,
  toolResults,
  type PiHarness,
} from "../agent/pi-fixture.ts";
import { READ_TOOL } from "./fixture.ts";

let fake: FakeAnthropic | undefined;
let mcp: FakeMcp | undefined;
let h: PiHarness | undefined;
afterEach(async () => {
  await h?.stop();
  await mcp?.close();
  await fake?.stop();
  h = undefined;
  mcp = undefined;
  fake = undefined;
});

test("T78(b) killed at mcp_running: interrupted after the restart, sent neither before nor after", async () => {
  fake = startFakeAnthropic();
  mcp = await startFakeMcp({ tools: [READ_TOOL] });
  const home = piHome(fake.url, { extraEnv: { TARS_E2E_MCP_ORIGIN: mcp.origin } });
  fake.reply(toolUse("tu1", "mcp_call", { server: "search", tool: "web_search", arguments: {} }));
  const child = await runChild(home, fake, {
    action: "turn",
    kill: "mcp_running",
    mcp: mcp.origin,
  });
  expect(child).toMatchObject({ signal: "SIGKILL" });
  expect(mcp.calls()).toBe(0);
  const requests = fake.messages().length;

  h = await piHarness({ home: home.home, fake, extraEnv: { TARS_E2E_MCP_ORIGIN: mcp.origin } });
  const convId = all<{ id: string }>(h.db, "SELECT id FROM conversations")[0]?.id ?? "";
  expect(all(h.db, "SELECT name, state FROM tool_calls")).toEqual([
    { name: "mcp_call", state: "interrupted" },
  ]);
  // Settled once, as T18's running case: nothing ran again on start.
  expect(toolResults(h.db, convId)).toMatchObject([{ status: "interrupted", text: INTERRUPTED }]);
  expect(readItems(h.db, convId).at(-1)?.kind).toBe("error");
  expect(fake.messages()).toHaveLength(requests);
  fake.reply(text("ok"));
  expect(ended(await h.turn("next", { convId })).state).toBe("completed");
  expect(JSON.stringify(fake.messages().at(-1)?.body.messages)).toContain(INTERRUPTED);
  expect(mcp.calls()).toBe(0);
  expect(mcp.requests("tools/call")).toBe(0);
});

test("T78(b) Pi's recovery before start()'s aborts does not send the call again (invariant 4)", async () => {
  fake = startFakeAnthropic();
  mcp = await startFakeMcp({ tools: [READ_TOOL] });
  const env = { TARS_E2E_MCP_ORIGIN: mcp.origin };
  const home = piHome(fake.url, { extraEnv: env });
  fake.reply(toolUse("tu1", "mcp_call", { server: "search", tool: "web_search", arguments: {} }));
  const child = await runChild(home, fake, {
    action: "turn",
    kill: "mcp_running",
    mcp: mcp.origin,
  });
  expect(child).toMatchObject({ signal: "SIGKILL" });
  let started: PiHarness | undefined;
  started = await piHarness({
    home: home.home,
    fake,
    extraEnv: env,
    start: false,
    engine: {
      // Pi resumes the left task before tars aborts it: only the tool's replay policy decides.
      faults: async (at) => {
        if (at !== "inspect" || started === undefined) return;
        const pi = started.engine.harness();
        pi.resume();
        await pi.waitForIdle(BG);
      },
    },
  });
  h = started;
  await h.engine.start();
  const convId = all<{ id: string }>(h.db, "SELECT id FROM conversations")[0]?.id ?? "";
  // A rerun would find no live turn and say so; the model must read the interruption instead.
  expect(toolResults(h.db, convId)).toMatchObject([{ status: "interrupted", text: INTERRUPTED }]);
  expect(mcp.requests("tools/call")).toBe(0);
});
