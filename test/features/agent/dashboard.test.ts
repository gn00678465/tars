import { describe, expect, test } from "bun:test";
import {
  dashboardShow,
  newsSources,
  type DashboardSources,
} from "../../../src/features/agent/dashboard.ts";
import type { Item } from "../../../src/features/agent/types.ts";
import sample from "../../../apps/web/src/components/stock-dashboard.sample.json";

const results = sample.stocks.flatMap((s) =>
  s.news.map((n) => JSON.stringify({ title: n.title, link: n.url })),
);
/** Sources with these texts for news and no result a prices reference could read. */
const newsOnly = (news: readonly string[]): DashboardSources => ({
  news,
  prices: () => ({ ok: false, problem: "沒有" }),
});

describe("dashboard_show: what the local end checks before the page draws it", () => {
  test("the web page: shown, and the model is told how many cards", () => {
    const { drawn, ...outcome } = dashboardShow(sample, "remote", newsOnly(results));
    expect(outcome).toEqual({
      status: "done",
      text: "已在網頁顯示儀表板，共 11 檔。",
      truncated: false,
    });
    expect(drawn).toEqual(sample as unknown as typeof drawn);
  });

  test("a news link no tool result held is refused; so is a spec", () => {
    const out = dashboardShow(sample, "remote", newsOnly(results.slice(1)));
    expect(out.status).toBe("failed");
    expect(out.text).toStartWith("儀表板沒有顯示：stocks.0.news.0.url：這個網址沒有完整出現");
    expect(out.text).toEndWith("。改好再呼叫 dashboard_show。");
    const spec = dashboardShow({ ...sample, spec: { mark: "line" } }, "remote", newsOnly(results));
    expect(spec.text).toContain("不接受 Vega／Vega-Lite 規格欄位");
  });

  test("the terminal does not fail: the same data comes back as a text table", () => {
    const out = dashboardShow(sample, "tty", newsOnly(results), new Date("2026-12-09T04:00:00"));
    expect(out.status).toBe("done");
    const lines = out.text.split("\n");
    expect(lines[0]).toBe(
      "終端不能畫儀表板，下面是同樣資料的文字表格。把它原樣放進回覆給擁有者，再照規則說明依據與資料時間。",
    );
    expect(out.text).toContain("我的股票儀表板（資料截至 2026-12-08）");
    expect(out.text).toContain(
      "| 代號 | 名稱 | 市場 | 類別 | 持有/關注 | 價格 | 單日 | 近 1 月 | 資料日期 |",
    );
    const row = lines.find((l) => l.startsWith("| 6669 |")) ?? "";
    expect(row).toMatch(
      /^\| 6669 \| 緯穎 \| 台股 \| 個股 \| 關注 \| \d+ \| [+−]\d+\.\d\d% \| — \| 2026-12-08 \|$/,
    );
    expect(lines.find((l) => l.startsWith("| LLY |"))).toContain("| — |");
    expect(out.text).toContain(
      "- 2330 2026-12-07 亞利桑那新廠動土，美國投資總額維持不變（範例新聞，news.example.com）https://news.example.com/tw/2330-az-fab",
    );
    const coming = lines.indexOf("即將發布（2026-12-09 起）：");
    const past = lines.indexOf("已過（2026-12-09 以前）：");
    expect(lines[coming + 1]).toBe("- 2026-12-10 2330 財報：公布 11 月營收");
    expect(lines.slice(past + 1)).toEqual(["- 2026-12-05 2317 財報：11 月營收已公布"]);
    expect(past).toBeGreaterThan(coming);
    expect(lines.filter((l) => /^\| [0-9A-Z]+ \|/.test(l)).length).toBe(11);
  });
});

describe("dashboard_show: where a news link may come from", () => {
  const url = "https://news.example.com/tw/2330-az-fab";
  let seq = 0;
  const call = (name: string, callId: string, input: unknown = {}): Item => ({
    seq: ++seq,
    turnId: "t1",
    step: 1,
    kind: "tool_call",
    body: { callId, providerCallId: callId, name, input },
  });
  const tars = (callId: string, ...argv: string[]) => call("tars", callId, { argv });
  const result = (callId: string, text: string, status: "done" | "failed" = "done"): Item => ({
    seq: ++seq,
    turnId: "t1",
    step: 1,
    kind: "tool_result",
    body: { callId, status, text, truncated: false },
  });

  test("only the done results of a script run, file_read and mcp_call", () => {
    const items = [
      tars("c1", "script", "run", "finmind-market", "--", "2330"),
      result("c1", "tars"),
      tars("c5", "wiki", "source", "conv/3"),
      result("c5", "wiki source"),
      tars("c6", "wiki", "show", "notes/x"),
      result("c6", "wiki show"),
      tars("c7", "script", "show", "web-md"),
      result("c7", "script show"),
      call("file_read", "c2"),
      result("c2", "file_read"),
      call("mcp_call", "c3"),
      result("c3", "mcp_call"),
      call("mcp_call", "c4"),
      result("c4", "failed", "failed"),
      ...[
        "dashboard_show",
        "chart_show",
        "ui_show",
        "ask_owner",
        "skill_load",
        "mcp_list",
        "mcp_describe",
      ].flatMap((name, i) => [call(name, `e${i}`), result(`e${i}`, name)]),
    ];
    expect(newsSources(items)).toEqual(["tars", "file_read", "mcp_call"]);
  });

  test("a URL a dashboard_show or chart_show result repeats from the model is refused", () => {
    const echoes = [
      call("dashboard_show", "d1"),
      result("d1", `已在網頁顯示儀表板「${url}」，共 1 檔。`),
      call("chart_show", "d2"),
      result("d2", `已在網頁顯示圖表「${url}」。`),
    ];
    const first = sample.stocks[0] as (typeof sample.stocks)[number];
    const one = {
      ...sample,
      stocks: [{ ...first, news: first.news.filter((n) => n.url === url) }],
    };
    const out = dashboardShow(one, "remote", newsOnly(newsSources(echoes)));
    expect(out.status).toBe("failed");
    expect(out.text).toContain("stocks.0.news.0.url：這個網址沒有完整出現");
    const fetched = [
      ...echoes,
      tars("d3", "script", "run", "web-md"),
      result("d3", JSON.stringify({ link: url })),
    ];
    expect(dashboardShow(one, "remote", newsOnly(newsSources(fetched))).status).toBe("done");
  });
});
