import { describe, expect, test } from "bun:test";
import { dashboardShow } from "../../../src/features/agent/dashboard.ts";
import sample from "../../../apps/web/src/components/stock-dashboard.sample.json";

const results = sample.stocks.flatMap((s) =>
  s.news.map((n) => JSON.stringify({ title: n.title, link: n.url })),
);

describe("dashboard_show: what the local end checks before the page draws it", () => {
  test("the web page: shown, and the model is told how many cards", () => {
    expect(dashboardShow(sample, "remote", results)).toEqual({
      status: "done",
      text: "已在網頁顯示儀表板「我的股票儀表板」，共 11 檔。",
      truncated: false,
    });
  });

  test("a news link no tool result held is refused; so is a spec", () => {
    const out = dashboardShow(sample, "remote", results.slice(1));
    expect(out.status).toBe("failed");
    expect(out.text).toStartWith("儀表板沒有顯示：stocks.0.news.0.url：這個網址沒有出現");
    expect(out.text).toEndWith("。改好再呼叫 dashboard_show。");
    const spec = dashboardShow({ ...sample, spec: { mark: "line" } }, "remote", results);
    expect(spec.text).toContain("不接受 Vega／Vega-Lite 規格欄位");
  });

  test("the terminal does not fail: the same data comes back as a text table", () => {
    const out = dashboardShow(sample, "tty", results);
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
    expect(out.text).toContain("- 2026-12-10 2330 財報：公布 11 月營收");
    expect(lines.filter((l) => /^\| [0-9A-Z]+ \|/.test(l)).length).toBe(11);
  });
});
