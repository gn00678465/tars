import {
  DASHBOARD_TOOL,
  DASHBOARD_WORDS as W,
  type Dashboard,
  dayAt,
  eventsFrom,
  newsUrlsIn,
  readDashboard,
  signedPercent,
  stockFigures,
} from "@tars/protocol/dashboard";
import type { ToolOutcome } from "./tools.ts";
import type { Item, ToolCallBody } from "./types.ts";

/**
 * A news URL counts only from a result that fetched data: a script run, an MCP call, a file read.
 * Other results can repeat what a model wrote: a chart title, an owner's answer, a wiki page.
 */
function fetchesData(call: ToolCallBody): boolean {
  if (call.name === "file_read" || call.name === "mcp_call") return true;
  const argv = (call.input as { argv?: unknown } | null)?.argv;
  return call.name === "tars" && Array.isArray(argv) && argv[0] === "script" && argv[1] === "run";
}

export function newsSources(items: readonly Item[]): string[] {
  const source = new Set<string>();
  for (const i of items)
    if (i.kind === "tool_call" && fetchesData(i.body)) source.add(i.body.callId);
  return items.flatMap((i) =>
    i.kind === "tool_result" && i.body.status === "done" && source.has(i.body.callId)
      ? [i.body.text]
      : [],
  );
}

const refused = (why: string): ToolOutcome => ({
  status: "failed",
  text: `儀表板沒有顯示：${why}。改好再呼叫 ${DASHBOARD_TOOL}。`,
  truncated: false,
});

const cell = (s: string) => s.replaceAll("|", "／").replaceAll("\n", " ");

export function dashboardTable(d: Dashboard, today: string): string {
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
  const events = eventsFrom(
    d.stocks.flatMap((s) => s.events.map((e) => ({ ...e, symbol: s.symbol }))),
    today,
  );
  const line = (e: (typeof events.past)[number]) =>
    `- ${e.date} ${e.symbol} ${W.event[e.kind]}：${cell(e.label)}`;
  if (news.length > 0) lines.push("", "新聞：", ...news);
  if (events.upcoming.length > 0)
    lines.push("", `即將發布（${today} 起）：`, ...events.upcoming.map(line));
  if (events.past.length > 0) lines.push("", `已過（${today} 以前）：`, ...events.past.map(line));
  return lines.join("\n");
}

export function dashboardShow(
  input: unknown,
  via: "tty" | "remote",
  toolTexts: readonly string[],
  now: Date = new Date(),
): ToolOutcome {
  const urls = new Set(toolTexts.flatMap((t) => [...newsUrlsIn(t)]));
  const read = readDashboard(input, { kind: "seen", urls });
  if (!read.ok) return refused(read.problem);
  const d = read.dashboard;
  if (via === "remote")
    return {
      status: "done",
      text: `已在網頁顯示儀表板，共 ${d.stocks.length} 檔。`,
      truncated: false,
    };
  return {
    status: "done",
    text: `終端不能畫儀表板，下面是同樣資料的文字表格。把它原樣放進回覆給擁有者，再照規則說明依據與資料時間。\n\n${dashboardTable(d, dayAt(now))}`,
    truncated: false,
  };
}
