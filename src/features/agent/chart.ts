import { readChart } from "@tars/protocol";
import type { ToolOutcome } from "./tools.ts";

const refused = (why: string): ToolOutcome => ({
  status: "failed",
  text: `圖表沒有顯示：${why}。`,
  truncated: false,
});

/**
 * The page draws the chart from the stored tool_call, so this only validates. The terminal has
 * nothing to draw on and the model already holds the numbers, so it is told to write the table
 * itself rather than handed one to repeat.
 */
export function chartShow(input: unknown, via: "tty" | "remote"): ToolOutcome {
  if (via !== "remote") return refused("這個入口不能顯示圖表，改用文字表格列出同樣的數字");
  const read = readChart(input);
  if (!read.ok) return refused(`${read.problem}。改好再呼叫 chart_show`);
  return {
    status: "done",
    text: `已在網頁顯示圖表「${read.chart.title}」。`,
    truncated: false,
  };
}
