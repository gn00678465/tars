// Stage 22 drew every screen with ui_show and removed chart_show and dashboard_show: a tool made
// for one screen (a chart, a stock dashboard) was written twice before that.
import { afterEach, expect, test } from "bun:test";
import { text } from "../../fakes/anthropic.ts";
import { ended, MODEL_ID, piFrontend, piHarness, type PiHarness } from "./pi-fixture.ts";

/**
 * A display tool draws something in the web page's conversation: named *_show, as every one has
 * been, or saying it shows or draws there. ask_owner shows a question card too, but it asks: its
 * result is the owner's answer.
 */
const DRAWS_IN_PAGE = /在遠端網頁.{0,12}(畫|顯示)/;
const ASKS = new Set(["ask_owner"]);
const isDisplay = (t: { name: string; description: string }) =>
  t.name.endsWith("_show") || (!ASKS.has(t.name) && DRAWS_IN_PAGE.test(t.description));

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
  const tools = h.fake.messages()[0]?.body.tools as { name: string; description: string }[];
  expect(tools.length).toBeGreaterThan(5);
  expect(
    tools.filter(isDisplay).map((t) => t.name),
    "顯示類工具只能有 ui_show。要在網頁顯示新的東西，用 ui_show 以通用 catalog 組合（元件與寫法在 tars-skills/tars-mode/reference/ui-catalog.md），不要新增專用的顯示工具。",
  ).toEqual(["ui_show"]);
});
