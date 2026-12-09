import {
  DASHBOARD_BYTES,
  DASHBOARD_EVENT_CHARS,
  DASHBOARD_EVENTS,
  DASHBOARD_PRICE_REF,
  DASHBOARD_PRICE_RESULT,
  DASHBOARD_TOOL,
  DASHBOARD_WORDS as W,
  type Dashboard,
  type DashboardPriceStock as SourceStock,
  dayAt,
  eventsFrom,
  newsUrlsIn,
  readDashboard,
  signedPercent,
  stockFigures,
} from "@tars/protocol/dashboard";
import type { ToolOutcome } from "./tools.ts";
import { withinBytes } from "@tars/protocol";
import type { Item, ToolCallBody } from "./types.ts";

/**
 * A news URL or a prices reference counts only from a result that fetched data: a script run, an
 * MCP call, a file read. Other results can repeat what a model wrote: a chart title, an owner's
 * answer, a wiki page.
 */
export function fetchesData(call: Pick<ToolCallBody, "name" | "input">): boolean {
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

/** The largest whole result kept for a prices reference, the dashboard's own limit. */
export const WHOLE_RESULT_BYTES = DASHBOARD_BYTES;

export type PriceSource =
  | { readonly ok: true; readonly stocks: ReadonlyMap<string, SourceStock> }
  | { readonly ok: false; readonly problem: string };

export interface DashboardSources {
  /** The texts a news URL may come from: what the model saw of each data tool's result. */
  readonly news: readonly string[];
  /** The result a prices reference names, by the call id the model gave it. */
  readonly prices: (from: string) => PriceSource;
}

const SOURCE_TOOLS = "tars script run、file_read 或 mcp_call";

/** Where the data is in a data tool's text: a run's stdout, a page after file_read's header. */
function payloadOf(name: string, text: string): string {
  if (name === "file_read") return text.slice(text.indexOf("\n") + 1);
  if (name !== "tars") return text;
  const head = "\n--- stdout ---\n";
  const start = text.indexOf(head);
  if (start === -1) return text;
  const end = text.indexOf("\n--- stderr ---\n", start + head.length);
  return text.slice(start + head.length, end === -1 ? undefined : end);
}

/**
 * The sources a dashboard_show call reads: `whole` gives a data tool's result as it ran, not as
 * tool_result_bytes cut it for the model.
 */
export function dashboardSources(
  items: readonly Item[],
  whole: (callId: string) => string | undefined,
): DashboardSources {
  const read = (from: string): PriceSource => {
    const failed = (problem: string): PriceSource => ({ ok: false, problem });
    const call = items.findLast((i) => i.kind === "tool_call" && i.body.providerCallId === from);
    if (call?.kind !== "tool_call")
      return failed(`找不到工具呼叫 ${from}，from 要填這個對話裡 ${SOURCE_TOOLS} 的工具呼叫 id`);
    if (!fetchesData(call.body))
      return failed(`${from} 是 ${call.body.name}，不是取資料的工具，from 要指向 ${SOURCE_TOOLS}`);
    const done = items.some(
      (i) =>
        i.kind === "tool_result" && i.body.callId === call.body.callId && i.body.status === "done",
    );
    if (!done) return failed(`${from} 沒有成功的結果`);
    const text = whole(call.body.callId);
    if (text === undefined)
      return failed(
        `${from} 的完整結果沒有存下（超過 ${WHOLE_RESULT_BYTES} 位元組，或是更新 tars 以前的結果），重新執行一次再引用`,
      );
    let json: unknown;
    try {
      json = JSON.parse(payloadOf(call.body.name, text));
    } catch {
      return failed(`${from} 的結果不是一份完整的 JSON`);
    }
    const parsed = DASHBOARD_PRICE_RESULT.safeParse(json);
    if (!parsed.success) {
      const at = parsed.error.issues[0]?.path.join(".") ?? "";
      return failed(
        `${from} 的結果不符合格式${at === "" ? "" : `（${at}）`}：頂層要有 stocks 陣列，每項有 id、dates、closes`,
      );
    }
    return { ok: true, stocks: new Map(parsed.data.stocks.map((s) => [s.id, s])) };
  };
  const cache = new Map<string, PriceSource>();
  return {
    news: newsSources(items),
    prices: (from) => {
      const kept = cache.get(from);
      if (kept !== undefined) return kept;
      const got = read(from);
      cache.set(from, got);
      return got;
    },
  };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Whether any stock reads its prices from a tool result, so the call's input alone draws nothing. */
export function refersToResults(input: unknown): boolean {
  return (
    isObject(input) &&
    Array.isArray(input.stocks) &&
    input.stocks.some((s) => isObject(s) && "prices" in s)
  );
}

/** A result's ex-dividend rows as the dashboard's events: 息、權、權息 are written 除息 and so on. */
function sourceEvents(s: SourceStock) {
  return (s.events ?? []).map((e) => {
    const name = e.kind.startsWith("除") ? e.kind : `除${e.kind}`;
    const label = e.dividend === undefined ? name : `${name} ${e.dividend}`;
    return {
      kind: "dividend" as const,
      date: e.date,
      label: label.slice(0, DASHBOARD_EVENT_CHARS),
    };
  });
}

/**
 * The input with every `prices` reference replaced by the result's dates and closes, and its
 * events after the model's own while DASHBOARD_EVENTS has room, the latest first.
 */
function fillPrices(
  input: unknown,
  sources: DashboardSources,
): { ok: true; input: unknown } | { ok: false; problem: string } {
  if (!isObject(input) || !Array.isArray(input.stocks)) return { ok: true, input };
  const stocks: unknown[] = [];
  for (const [i, s] of input.stocks.entries()) {
    const at = `stocks.${i}`;
    if (!isObject(s) || !("prices" in s)) {
      if (isObject(s) && !("dates" in s) && !("closes" in s))
        return { ok: false, problem: `${at}：要給 prices（引用工具結果），或 dates 與 closes` };
      stocks.push(s);
      continue;
    }
    const { prices, ...rest } = s;
    if ("dates" in rest || "closes" in rest)
      return { ok: false, problem: `${at}：prices 與 dates、closes 只能擇一` };
    const ref = DASHBOARD_PRICE_REF.safeParse(prices);
    if (!ref.success)
      return {
        ok: false,
        problem: `${at}.prices：要寫成 { "from": "<工具呼叫 id>", "id": "<結果裡的代號>" }`,
      };
    const source = sources.prices(ref.data.from);
    if (!source.ok) return { ok: false, problem: `${at}.prices.from：${source.problem}` };
    const found = source.stocks.get(ref.data.id);
    if (found === undefined) {
      const ids = [...source.stocks.keys()];
      return {
        ok: false,
        problem: `${at}.prices.id：${ref.data.from} 的結果裡沒有代號 ${ref.data.id}（有 ${ids.slice(0, 20).join("、")}${ids.length > 20 ? "…" : ""}）`,
      };
    }
    const own = Array.isArray(rest.events) ? rest.events : [];
    const taken = new Set(own.flatMap((e) => (isObject(e) ? [`${e.kind}:${e.date}`] : [])));
    const room = Math.max(0, DASHBOARD_EVENTS - own.length);
    const added = sourceEvents(found)
      .filter((e) => !taken.has(`${e.kind}:${e.date}`))
      .toSorted((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
      .slice(0, room);
    stocks.push({
      ...rest,
      dates: found.dates,
      closes: found.closes,
      ...(rest.events === undefined && added.length === 0 ? {} : { events: [...own, ...added] }),
    });
  }
  return { ok: true, input: { ...input, stocks } };
}

export type DashboardOutcome = ToolOutcome & {
  /** What the page draws: the input with its prices references filled in. */
  readonly drawn?: Dashboard;
};

export function dashboardShow(
  input: unknown,
  via: "tty" | "remote",
  sources: DashboardSources,
  now: Date = new Date(),
): DashboardOutcome {
  const filled = fillPrices(input, sources);
  if (!filled.ok) return refused(filled.problem);
  const urls = new Set(sources.news.flatMap((t) => [...newsUrlsIn(t)]));
  const read = readDashboard(filled.input, { kind: "seen", urls });
  if (!read.ok) return refused(read.problem);
  const d = read.dashboard;
  if (via === "remote")
    return {
      status: "done",
      text: `已在網頁顯示儀表板，共 ${d.stocks.length} 檔。`,
      truncated: false,
      drawn: d,
    };
  return {
    status: "done",
    text: `終端不能畫儀表板，下面是同樣資料的文字表格。把它原樣放進回覆給擁有者，再照規則說明依據與資料時間。\n\n${dashboardTable(d, dayAt(now))}`,
    truncated: false,
    drawn: d,
  };
}

/** Whether a data tool's whole result fits what tool_texts keeps. */
export const keepsWhole = (text: string) => withinBytes(text, WHOLE_RESULT_BYTES);
