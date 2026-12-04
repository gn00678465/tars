// T110(b): a start after a crash mid-call ends the cut turn with its error row, whether the call
// was a script or an approved MCP write; only a script's row names it (M5-D10 第 7 點).
import { afterEach, describe, expect, test } from "bun:test";
import type { Tool } from "@earendil-works/pi-mcp";
import { readItems } from "../../../src/features/agent/store.ts";
import {
  startFakeAnthropic,
  tarsCall,
  text,
  toolUse,
  type FakeAnthropic,
} from "../../fakes/anthropic.ts";
import { startFakeMcp, type FakeMcp } from "../../fakes/mcp.ts";
import {
  addScript,
  all,
  ended,
  piHarness,
  piHome,
  runArgv,
  runChild,
  type PiHarness,
} from "./pi-fixture.ts";

const POST: Tool = {
  name: "post",
  description: "Post a note.",
  inputSchema: { type: "object", properties: { x: { type: "number" } } },
};

let fake: FakeAnthropic | undefined;
let mcp: FakeMcp | undefined;
const harnesses: PiHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.stop();
  await mcp?.close();
  fake?.stop();
  mcp = undefined;
  fake = undefined;
});

/** The cut turn's error row, and the next message going through. */
async function afterRestart(h: PiHarness) {
  const convId = all<{ id: string }>(h.db, "SELECT id FROM conversations")[0]?.id ?? "";
  expect(all<{ state: string }>(h.db, "SELECT state FROM turns")).toEqual([
    { state: "interrupted" },
  ]);
  const error = readItems(h.db, convId).at(-1);
  expect(error?.kind).toBe("error");
  h.fake.reply(text("ok"));
  expect(ended(await h.turn("next", { convId })).state).toBe("completed");
  return (error?.body as { data?: Record<string, string> } | undefined)?.data;
}

describe("T110(b) 重啟時的中斷呼叫", () => {
  test("T110(b) 核准的 MCP 寫入在執行中結束 → start() 完成，回合 interrupted，錯誤列沒有 script，對話能再送", async () => {
    fake = startFakeAnthropic();
    mcp = await startFakeMcp({ tools: [POST] });
    const env = { TARS_E2E_MCP_ORIGIN: mcp.origin };
    const home = piHome(fake.url, { extraEnv: env });
    fake.reply(toolUse("tu1", "mcp_call", { server: "search", tool: "post", arguments: { x: 1 } }));
    const child = await runChild(home, fake, {
      action: "turn",
      kill: "mcp_running",
      approve: true,
      mcp: mcp.origin,
    });
    expect(child).toMatchObject({ signal: "SIGKILL" });
    // piHarness runs engine.start(); before the fix, reconcile threw on the MCP row's script.
    const h = await piHarness({ home: home.home, fake, extraEnv: env });
    harnesses.push(h);
    expect(
      all(h.db, "SELECT c.state FROM tool_calls c JOIN approvals a ON a.tool_call_id = c.id"),
    ).toEqual([{ state: "interrupted" }]);
    const data = await afterRestart(h);
    expect(data?.script).toBeUndefined();
  });

  test("T110(b) 對照：核准的 external-write 腳本在執行中結束 → 錯誤列仍有 script", async () => {
    fake = startFakeAnthropic();
    const home = piHome(fake.url);
    addScript(home, "push", "external-write");
    fake.reply(tarsCall("tu1", runArgv("push")));
    const child = await runChild(home, fake, { action: "turn", kill: "running", approve: true });
    expect(child).toMatchObject({ signal: "SIGKILL" });
    const h = await piHarness({ home: home.home, fake });
    harnesses.push(h);
    expect(all(h.db, "SELECT state FROM tool_calls")).toEqual([{ state: "interrupted" }]);
    const data = await afterRestart(h);
    expect(data?.script).toBe("push");
  });
});
