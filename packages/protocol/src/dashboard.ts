import { z } from "zod";
import { withinBytes } from "./bytes.ts";
import { TOOL_TEXT_BYTES } from "./limits.ts";

export const DASHBOARD_TOOL = "dashboard_show";

export const DASHBOARD_STOCKS = 20;
export const DASHBOARD_POINTS = 60;
export const DASHBOARD_NEWS = 3;
export const DASHBOARD_EVENTS = 4;
export const DASHBOARD_NODES = 2_000;
export const DASHBOARD_DEPTH = 6;
export const DASHBOARD_TITLE_CHARS = 40;
export const DASHBOARD_SYMBOL_CHARS = 12;
export const DASHBOARD_NAME_CHARS = 24;
export const DASHBOARD_NEWS_TITLE_CHARS = 120;
export const DASHBOARD_SOURCE_CHARS = 40;
export const DASHBOARD_URL_CHARS = 500;
export const DASHBOARD_EVENT_CHARS = 40;
export const DASHBOARD_NOTE_CHARS = 60;
export const DASHBOARD_PRICE_MAX = 1e9;

export const DASHBOARD_MARKETS = ["TW", "US"] as const;
export const DASHBOARD_KINDS = ["stock", "etf"] as const;
export const DASHBOARD_RELATIONS = ["held", "watched"] as const;
export const DASHBOARD_EVENT_KINDS = ["earnings", "dividend", "other"] as const;

export const DASHBOARD_SPEC_KEYS: readonly string[] = [
  "spec",
  "$schema",
  "vega",
  "vegaLite",
  "mark",
  "marks",
  "encoding",
  "data",
  "datasets",
  "transform",
  "signals",
  "layer",
  "params",
  "scales",
  "config",
  "usermeta",
  "expr",
  "href",
];

const BAD_KEYS = ["__proto__", "constructor", "prototype"];

const text = (max: number) => z.string().trim().min(1).max(max);

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const day = z
  .string()
  .regex(DATE, "日期要寫成 YYYY-MM-DD")
  .refine((d) => {
    const t = new Date(`${d}T00:00:00Z`);
    return !Number.isNaN(t.getTime()) && t.toISOString().startsWith(d);
  }, "不是有效的日期");

const price = z.number().gt(0).max(DASHBOARD_PRICE_MAX);

/** The URL as the browser will open it, or undefined unless it is plain https. */
export function canonicalNewsUrl(url: string): string | undefined {
  if (url.length > DASHBOARD_URL_CHARS) return undefined;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.protocol !== "https:" || u.username !== "" || u.password !== "") return undefined;
  if (!u.hostname.includes(".")) return undefined;
  return u.href;
}

/**
 * Every https URL written in a text, as canonicalNewsUrl gives it. A JSON writer may escape the
 * slashes; trailing punctuation belongs to the sentence, not the address.
 */
export function newsUrlsIn(text: string): Set<string> {
  const found = new Set<string>();
  for (const m of text
    .replaceAll("\\/", "/")
    .matchAll(/https:\/\/[^\s"'<>\\`{}|^\]）」』，。、]+/g)) {
    const href = canonicalNewsUrl(m[0].replace(/[.,;:!?)]+$/, ""));
    if (href !== undefined) found.add(href);
  }
  return found;
}

const news = z.strictObject({
  title: text(DASHBOARD_NEWS_TITLE_CHARS),
  url: z.string().max(DASHBOARD_URL_CHARS),
  source: text(DASHBOARD_SOURCE_CHARS),
  date: day,
});

const stock = z
  .strictObject({
    symbol: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9.-]*$/, "代號只能有英數字、點與連字號")
      .max(DASHBOARD_SYMBOL_CHARS),
    name: text(DASHBOARD_NAME_CHARS),
    market: z.enum(DASHBOARD_MARKETS),
    kind: z.enum(DASHBOARD_KINDS),
    relation: z.enum(DASHBOARD_RELATIONS),
    dates: z.array(day).min(1).max(DASHBOARD_POINTS),
    closes: z.array(price).min(1).max(DASHBOARD_POINTS),
    range52w: z.strictObject({ low: price, high: price }).optional(),
    holding: z
      .strictObject({
        shares: z.number().gt(0).max(DASHBOARD_PRICE_MAX),
        avgCost: price.optional(),
        note: text(DASHBOARD_NOTE_CHARS).optional(),
      })
      .optional(),
    news: z.array(news).max(DASHBOARD_NEWS),
    events: z
      .array(
        z.strictObject({
          kind: z.enum(DASHBOARD_EVENT_KINDS),
          date: day,
          label: text(DASHBOARD_EVENT_CHARS),
        }),
      )
      .max(DASHBOARD_EVENTS),
  })
  .superRefine((s, ctx) => {
    if (s.dates.length !== s.closes.length)
      ctx.addIssue({
        code: "custom",
        path: ["closes"],
        message: `有 ${s.closes.length} 個收盤價，dates 有 ${s.dates.length} 個，要一樣多`,
      });
    for (let i = 1; i < s.dates.length; i++)
      if ((s.dates[i] as string) <= (s.dates[i - 1] as string)) {
        ctx.addIssue({ code: "custom", path: ["dates", i], message: "日期要由舊到新、不重複" });
        break;
      }
    if (s.range52w !== undefined && s.range52w.low > s.range52w.high)
      ctx.addIssue({ code: "custom", path: ["range52w"], message: "low 大於 high" });
  });

const dashboard = z
  .strictObject({
    title: text(DASHBOARD_TITLE_CHARS),
    stocks: z.array(stock).min(1).max(DASHBOARD_STOCKS),
  })
  .superRefine((d, ctx) => {
    const seen = new Set<string>();
    for (const [i, s] of d.stocks.entries()) {
      const key = `${s.market}:${s.symbol.toUpperCase()}`;
      if (seen.has(key))
        ctx.addIssue({ code: "custom", path: ["stocks", i, "symbol"], message: "代號重複" });
      seen.add(key);
    }
  });

export type Dashboard = z.infer<typeof dashboard>;
export type DashboardStock = Dashboard["stocks"][number];
export type DashboardNews = DashboardStock["news"][number];
export type DashboardEvent = DashboardStock["events"][number];

/**
 * Where a news link may come from. The local end checks each against the URLs its conversation's
 * tool results held; the page draws only a call the local end reported done, and its copy of the
 * results is cut, so it takes the local end's word.
 */
export type NewsUrlCheck =
  | { readonly kind: "seen"; readonly urls: ReadonlySet<string> }
  | { readonly kind: "accepted" };

function shapeProblem(
  v: unknown,
  path: string,
  depth: number,
  walk: { nodes: number },
): string | undefined {
  if (++walk.nodes > DASHBOARD_NODES) return `超過 ${DASHBOARD_NODES} 個值`;
  if (typeof v !== "object" || v === null) return undefined;
  if (depth > DASHBOARD_DEPTH) return `巢狀超過 ${DASHBOARD_DEPTH} 層`;
  const entries = Array.isArray(v) ? v.map((x, i) => [String(i), x] as const) : Object.entries(v);
  for (const [k, x] of entries) {
    const at = path === "" ? k : `${path}.${k}`;
    if (!Array.isArray(v) && DASHBOARD_SPEC_KEYS.includes(k))
      return `${at}：不接受 Vega／Vega-Lite 規格欄位，只給資料，圖由網頁依固定範本畫`;
    if (BAD_KEYS.includes(k)) return `${at}：不接受這個鍵`;
    const p = shapeProblem(x, at, depth + 1, walk);
    if (p !== undefined) return p;
  }
  return undefined;
}

export function readDashboard(
  input: unknown,
  urls: NewsUrlCheck,
): { ok: true; dashboard: Dashboard } | { ok: false; problem: string } {
  const json = JSON.stringify(input) ?? "";
  if (!withinBytes(json, TOOL_TEXT_BYTES))
    return { ok: false, problem: `輸入超過 ${TOOL_TEXT_BYTES} 位元組，減少股票、收盤價或新聞` };
  const shape = shapeProblem(input, "", 1, { nodes: 0 });
  if (shape !== undefined) return { ok: false, problem: shape };
  const parsed = dashboard.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const at = issue === undefined || issue.path.length === 0 ? "" : `${issue.path.join(".")}：`;
    return { ok: false, problem: `${at}${issue?.message ?? "格式不對"}` };
  }
  for (const [i, s] of parsed.data.stocks.entries())
    for (const [j, n] of s.news.entries()) {
      const at = `stocks.${i}.news.${j}.url：`;
      const href = canonicalNewsUrl(n.url);
      if (href === undefined)
        return { ok: false, problem: `${at}新聞連結只能是 https 網址，不能帶帳號密碼` };
      if (urls.kind === "seen" && !urls.urls.has(href))
        return {
          ok: false,
          problem: `${at}這個網址沒有出現在這個對話的工具結果裡，只能用工具結果原樣給的網址`,
        };
      n.url = href;
    }
  return { ok: true, dashboard: parsed.data };
}

export interface StockFigures {
  readonly price: number;
  readonly asOf: string;
  readonly change1d: number | null;
  readonly change1m: number | null;
}

const monthBefore = (d: string) => {
  const [y, m, day] = d.split("-").map(Number) as [number, number, number];
  const last = new Date(Date.UTC(y, m - 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 2, Math.min(day, last))).toISOString().slice(0, 10);
};

const pct = (now: number, then: number) => ((now - then) / then) * 100;

export function stockFigures(s: Pick<DashboardStock, "dates" | "closes">): StockFigures {
  const n = s.closes.length;
  const price = s.closes[n - 1] as number;
  const asOf = s.dates[n - 1] as string;
  const prev = s.closes[n - 2];
  const cut = monthBefore(asOf);
  const base = s.dates.findLastIndex((d) => d <= cut);
  return {
    price,
    asOf,
    change1d: prev === undefined ? null : pct(price, prev),
    change1m: base < 0 ? null : pct(price, s.closes[base] as number),
  };
}

export function signedPercent(v: number | null): string {
  if (v === null) return "—";
  const t = Math.abs(v).toFixed(2);
  if (t === "0.00") return "0.00%";
  return `${v > 0 ? "+" : "−"}${t}%`;
}

export const DASHBOARD_WORDS = {
  market: { TW: "台股", US: "美股" },
  kind: { stock: "個股", etf: "ETF" },
  relation: { held: "持有", watched: "關注" },
  event: { earnings: "財報", dividend: "除息", other: "事件" },
} as const;
