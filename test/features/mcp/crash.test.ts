// T78(b): killed after an MCP call's row went running and before it was sent. Started again, the
// call reads as interrupted and is never sent.
import { afterEach, expect, test } from "bun:test";
import { INTERRUPTED } from "../../../src/features/agent/reconcile.ts";
import { startFakeAnthropic, text, toolUse, type FakeAnthropic } from "../../fakes/anthropic.ts";
import { startFakeMcp, type FakeMcp } from "../../fakes/mcp.ts";
import { all, ended, piHarness, piHome, runChild, type PiHarness } from "../agent/pi-fixture.ts";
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

  h = await piHarness({ home: home.home, fake, extraEnv: { TARS_E2E_MCP_ORIGIN: mcp.origin } });
  const convId = all<{ id: string }>(h.db, "SELECT id FROM conversations")[0]?.id ?? "";
  expect(all(h.db, "SELECT name, state FROM tool_calls")).toEqual([
    { name: "mcp_call", state: "interrupted" },
  ]);
  fake.reply(text("ok"));
  expect(ended(await h.turn("next", { convId })).state).toBe("completed");
  expect(JSON.stringify(fake.messages().at(-1)?.body.messages)).toContain(INTERRUPTED);
  expect(mcp.calls()).toBe(0);
  expect(mcp.requests("tools/call")).toBe(0);
});
