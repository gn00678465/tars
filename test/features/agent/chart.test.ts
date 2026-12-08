import { describe, expect, test } from "bun:test";
import { chartShow } from "../../../src/features/agent/chart.ts";
import sample from "../../../apps/web/src/components/institutional-chart.sample.json";

describe("chart_show: what the local end checks before the page draws the chart", () => {
  test("the web page: shown, and the model is told which chart", () => {
    expect(chartShow(sample, "remote")).toEqual({
      status: "done",
      text: "已在網頁顯示圖表「三大法人買賣超（近 20 個交易日）」。",
      truncated: false,
    });
  });

  test("the terminal draws nothing: the model writes the same numbers as a table", () => {
    const out = chartShow(sample, "tty");
    expect(out.status).toBe("failed");
    expect(out.text).toBe("圖表沒有顯示：這個入口不能顯示圖表，改用文字表格列出同樣的數字。");
  });

  test("a chart the page would refuse is not reported as shown; the rule is named", () => {
    const out = chartShow({ ...sample, type: "pie" }, "remote");
    expect(out.status).toBe("failed");
    expect(out.text).toStartWith("圖表沒有顯示：type：");
    expect(out.text).toEndWith("。改好再呼叫 chart_show。");
    expect(chartShow({ ...sample, link: "https://x.example" }, "remote").status).toBe("failed");
  });
});
