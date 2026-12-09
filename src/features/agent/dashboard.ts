import {
  DASHBOARD_TOOL,
  DASHBOARD_WORDS as W,
  type Dashboard,
  newsUrlsIn,
  readDashboard,
  signedPercent,
  stockFigures,
} from "@tars/protocol/dashboard";
import type { ToolOutcome } from "./tools.ts";

const refused = (why: string): ToolOutcome => ({
  status: "failed",
  text: `儀表板沒有顯示：${why}。改好再呼叫 ${DASHBOARD_TOOL}。`,
  truncated: false,
});

const cell = (s: string) => s.replaceAll("|", "／").replaceAll("\n", " ");

export function dashboardTable(d: Dashboard): string {
  const rows = d.stocks.map((s) => ({ s, f: stockFigures(s) }));
  const asOf = rows.reduce((m, r) => (r.f.asOf > m ? r.f.asOf : m), "");
  const lines = [
    `${d.title}（資料截至 ${asOf}）`,
    "",
    "| 代號 | 名稱 | 市場 | 類別 | 持有/關注 | 價格 | 單日 | 近 1 月 | 資料日期 |",
    "|---|---|---|---|---|---:|---:|---:|---|",
    ...rows.map(
      ({ s, f }) =>
        `| ${s.symbol} | ${cell(s.name)} | ${W.market[s.market]} | ${W.kind[s.kind]} | ${W.relation[s.relation]} | ${f.price} | ${signedPercent(f.change1d)} | ${signedPercent(f.change1m)} | ${f.asOf} |`,
    ),
  ];
  const news = d.stocks.flatMap((s) =>
    s.news.map(
      (n) =>
        `- ${s.symbol} ${n.date} ${cell(n.title)}（${cell(n.source)}，${new URL(n.url).hostname}）${n.url}`,
    ),
  );
  const events = d.stocks
    .flatMap((s) => s.events.map((e) => ({ s, e })))
    .toSorted((a, b) => (a.e.date < b.e.date ? -1 : a.e.date > b.e.date ? 1 : 0))
    .map(({ s, e }) => `- ${e.date} ${s.symbol} ${W.event[e.kind]}：${cell(e.label)}`);
  if (news.length > 0) lines.push("", "新聞：", ...news);
  if (events.length > 0) lines.push("", "事件：", ...events);
  return lines.join("\n");
}

export function dashboardShow(
  input: unknown,
  via: "tty" | "remote",
  toolTexts: readonly string[],
): ToolOutcome {
  const urls = new Set(toolTexts.flatMap((t) => [...newsUrlsIn(t)]));
  const read = readDashboard(input, { kind: "seen", urls });
  if (!read.ok) return refused(read.problem);
  const d = read.dashboard;
  if (via === "remote")
    return {
      status: "done",
      text: `已在網頁顯示儀表板「${d.title}」，共 ${d.stocks.length} 檔。`,
      truncated: false,
    };
  return {
    status: "done",
    text: `終端不能畫儀表板，下面是同樣資料的文字表格。把它原樣放進回覆給擁有者，再照規則說明依據與資料時間。\n\n${dashboardTable(d)}`,
    truncated: false,
  };
}
