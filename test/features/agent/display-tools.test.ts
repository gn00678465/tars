// Stage 22 drew every screen with ui_show and removed chart_show and dashboard_show: a tool made
// for one screen (a chart, a stock dashboard) was written twice before that.
import { afterEach, expect, test } from "bun:test";
import { text } from "../../fakes/anthropic.ts";
import { ended, MODEL_ID, piFrontend, piHarness, type PiHarness } from "./pi-fixture.ts";

/**
 * Every built-in tool the model is given, classified by hand: a name or a description cannot tell
 * a display tool. display draws something in the web page's conversation. ask_owner shows a
 * question card, but it asks: its result is the owner's answer. The owner's MCP servers are not
 * here: their tools reach the model only through mcp_call, never as tools of their own.
 */
const KIND: Record<string, "display" | "not"> = {
  skill_load: "not",
  file_read: "not",
  ui_show: "display",
  tars: "not",
  ask_owner: "not",
  mcp_list: "not",
  mcp_describe: "not",
  mcp_call: "not",
};
const ONLY_UI_SHOW =
  "顯示類工具只能有 ui_show。要在網頁顯示新的東西，用 ui_show 以通用 catalog 組合（元件與寫法在 tars-skills/tars-mode/reference/ui-catalog.md），不要新增專用的顯示工具。";

let h: PiHarness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

test("ui_show is the only display tool the model is given", async () => {
  h = await piHarness();
  h.fake.reply(text("a"));
  ended(
    await h.engine.runTurn(
      { provider: "anthropic", model: MODEL_ID, effort: "low", text: "hi" },
      piFrontend("remote"),
      new AbortController().signal,
    ),
  );
  const tools = h.fake.messages()[0]?.body.tools as { name: string }[];
  expect(tools.length).toBeGreaterThan(5);
  expect(
    tools.map((t) => t.name).filter((name) => !Object.hasOwn(KIND, name)),
    `新的內建工具要先在這個檔案的 KIND 分類：在網頁的對話裡畫東西的是 display，其他是 not。分成 display 的話：${ONLY_UI_SHOW}`,
  ).toEqual([]);
  expect(
    Object.keys(KIND).filter((name) => KIND[name] === "display"),
    ONLY_UI_SHOW,
  ).toEqual(["ui_show"]);
});
