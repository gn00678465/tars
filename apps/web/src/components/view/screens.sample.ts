// Screens as a model composes them with ui_show, and the tool results they name, for tests here,
// on the local end and in the e2e. Nothing here ships: the page and the local end know no screen.

/** `n` weekdays, oldest first, the last one 2026-12-08. */
export function tradingDays(n: number): string[] {
  const days: string[] = [];
  for (let t = Date.UTC(2026, 11, 8); days.length < n; t -= 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) days.push(d.toISOString().slice(0, 10));
  }
  return days.reverse();
}

const NAMES = ["台積電", "聯發科", "鴻海", "台達電", "元大台灣50", "國泰永續高股息"];
const US = ["Apple", "Microsoft", "NVIDIA", "Vanguard S&P 500"];

export interface StockPick {
  readonly id: string;
  readonly kind: "stock" | "etf";
  /** The ledger's commodity and account when the ledger holds it: its row in the holdings query. */
  readonly commodity?: string;
  readonly account?: string;
}

/** The holdings query's columns, as stock-dashboard.md asks for them. */
export const HOLDING_COLUMNS = ["account", "currency", "units", "average_cost"] as const;

/**
 * What `tars script run fava-ledger -- query --bql <holdings>` prints: fava's /api/query table
 * in `body`, one row per account and commodity, as `[account, commodity, units, average_cost]`.
 */
export function ledgerResult(rows: readonly (readonly [string, string, number, number | null])[]) {
  return {
    status: 200,
    body: {
      data: {
        rows,
        t: "table",
        types: HOLDING_COLUMNS.map((name, i) => ({ dtype: i < 2 ? "str" : "Decimal", name })),
      },
      mtime: "1765180800",
    },
  };
}

/** The holdings query in stock-dashboard.md's step 1. */
export function playbookBql(playbook: string): string {
  const bql = /```sql\n\s*(.+)\n\s*```/.exec(playbook)?.[1];
  if (bql === undefined) throw new Error("stock-dashboard.md 沒有 BQL");
  return bql;
}

/**
 * The rows fava gives `bql` for these positions: an account that sold all of a commodity keeps a
 * row of 0 units and no average cost, unless the query drops it with HAVING.
 */
export function holdingRows<R extends readonly [string, string, number, number | null]>(
  positions: readonly R[],
  bql: string,
): R[] {
  return /\bHAVING\s+sum\(number\)\s*!=\s*0\b/i.test(bql)
    ? positions.filter((r) => r[2] !== 0)
    : [...positions];
}

/**
 * Two data tools' results for `o.stocks` stocks: finmind-market `query --dataset price` (ids,
 * names, markets, dates and closes, dividend events) and a quote script's (52-week range, dated
 * calendar, news); and fava-ledger's holdings query for the held ones.
 */
export function stockResult(o: { stocks: number; points: number; news: number }, bql: string) {
  const dates = tradingDays(o.points);
  const picks: { id: string; kind: StockPick["kind"]; commodity?: string }[] = [];
  const held: [string, string, number, number][] = [];
  const sold: [string, string, number, number | null][] = [];
  const stocks = [];
  const quotes = [];
  for (let i = 0; i < o.stocks; i++) {
    const us = i % 4 === 3;
    const id = us ? `US${i}` : `${2300 + i}`;
    const closes = dates.map(
      (_, j) => Math.round((100 + i * 7 + 20 * Math.sin(j / 9 + i)) * 100) / 100,
    );
    const commodity = us ? id : `TW${id}`;
    picks.push({
      id,
      kind: i % 5 === 4 ? "etf" : "stock",
      ...(i % 2 === 0 ? { commodity } : {}),
    });
    if (i % 2 === 0) {
      held.push([`Assets:Broker:${us ? "US" : "TW"}`, commodity, (i + 1) * 10, 100 + i * 7.25]);
      sold.push(["Assets:Broker:Closed", commodity, 0, null]);
    }
    stocks.push({
      id,
      name: us ? (US[i % US.length] as string) : (NAMES[i % NAMES.length] as string),
      market: us ? "us" : "tw",
      currency: us ? "USD" : "TWD",
      last_date: dates.at(-1),
      dates,
      closes,
      ...(i % 3 === 0 && !us
        ? { events: [{ date: "2026-11-20", kind: "息", dividend: 2.5 }] }
        : {}),
    });
    quotes.push({
      id,
      range52w: { low: Math.min(...closes) - 5, high: Math.max(...closes) + 5 },
      calendar: [
        { kind: "財報", date: "2026-12-10", label: "公布營收" },
        ...(i % 3 === 0 ? [{ kind: "除息", date: "2026-11-20", label: "除息" }] : []),
      ],
      news: Array.from({ length: o.news }, (_, j) => ({
        title: `${id} 第 ${j + 1} 則新聞`,
        url: `https://news.example.com/${id}/${j}`,
        source: "範例新聞",
        date: dates.at(-1 - j) as string,
      })),
    });
  }
  // fava orders by account, so the sold-out account's rows come first.
  const rows = holdingRows([...sold, ...held], bql);
  return {
    price: {
      dataset: "price",
      query: { ids: picks.map((x) => x.id), start: dates[0], end: null },
      stocks,
      missing: [],
    },
    quotes: { quotes },
    ledger: ledgerResult(rows),
    held,
    // The model takes a stock's account from the first row the query gave for its commodity.
    picks: picks.map((x): StockPick => {
      const row = rows.find((r) => r[1] === x.commodity);
      return row === undefined ? { id: x.id, kind: x.kind } : { ...x, account: row[0] };
    }),
  };
}

const at = (p: string) => ({ "@path": p });

const WORDS = { tw: "台股", us: "美股", stock: "個股", etf: "ETF" } as const;

/**
 * The stock dashboard as a model writes it: a row per stock joining the price run `from.price`
 * and the quote run `from.quotes` by id and the ledger's holdings query by account and commodity, every number named
 * from a result or derived by @calc, and the layout from the catalog.
 */
export function stockScreen(
  from: { readonly price: string; readonly quotes: string; readonly ledger: string },
  picks: readonly StockPick[],
) {
  return {
    components: [
      {
        id: "root",
        component: "Panel",
        title: "我的股票儀表板",
        label: "儀表板",
        asOf: at("/asOf"),
        asOfFrom: at("/asOfFrom"),
        palette: at("/view/palette"),
        children: ["summary", "controls", "grid"],
      },
      { id: "summary", component: "Group", layout: "columns", children: ["movers", "agenda"] },
      {
        id: "movers",
        component: "Section",
        title: "漲跌最大",
        actions: "metric",
        children: ["ranking"],
      },
      {
        id: "metric",
        component: "Choice",
        label: "漲跌期間",
        variant: "buttons",
        value: at("/view/metric"),
        options: [
          { value: "m1", label: "近 1 月" },
          { value: "d1", label: "單日" },
        ],
      },
      {
        id: "ranking",
        component: "Ranking",
        items: at("/stocks"),
        field: at("/view/metric"),
        nameField: "p/name",
        codeField: "p/id",
      },
      { id: "agenda", component: "Section", title: "即將發布的財報與日程", children: ["upcoming"] },
      {
        id: "upcoming",
        component: "Timeline",
        items: at("/stocks"),
        within: "q/calendar",
        show: "upcoming",
        textField: "label",
        tagField: "kind",
        codeField: "p/id",
        limit: 6,
        empty: "工具結果裡沒有今天以後的日程",
      },
      {
        id: "controls",
        component: "Group",
        layout: "toolbar",
        label: "篩選與排序",
        children: ["market", "kind", "sort", "palette"],
      },
      {
        id: "market",
        component: "Choice",
        label: "市場",
        variant: "radio",
        value: at("/view/market"),
        items: at("/stocks"),
        countBy: "p/market",
        options: [
          { value: "all", label: "全部" },
          { value: "tw", label: "台股" },
          { value: "us", label: "美股" },
        ],
      },
      {
        id: "kind",
        component: "Choice",
        label: "類別",
        variant: "radio",
        value: at("/view/kind"),
        items: at("/stocks"),
        countBy: "kind",
        options: [
          { value: "all", label: "全部" },
          { value: "stock", label: "個股" },
          { value: "etf", label: "ETF" },
        ],
      },
      {
        id: "sort",
        component: "Choice",
        label: "排序",
        variant: "select",
        value: at("/view/sort"),
        options: [
          { value: "default", label: "預設順序" },
          { value: "m1:desc", label: "近 1 月漲幅：高到低" },
          { value: "m1:asc", label: "近 1 月跌幅：大到小" },
          { value: "d1:desc", label: "單日漲幅：高到低" },
          { value: "d1:asc", label: "單日跌幅：大到小" },
          { value: "p/id:asc", label: "代號" },
        ],
      },
      {
        id: "palette",
        component: "Choice",
        label: "配色",
        variant: "toggle",
        value: at("/view/palette"),
        options: [
          { value: "tw", label: "配色：台股（紅漲綠跌）" },
          { value: "intl", label: "配色：國際（綠漲紅跌）" },
        ],
      },
      {
        id: "grid",
        component: "Collection",
        items: at("/stocks"),
        children: { componentId: "card", path: "/stocks" },
        filters: [
          { field: "p/market", value: at("/view/market") },
          { field: "kind", value: at("/view/kind") },
        ],
        sort: at("/view/sort"),
        unit: "檔",
        empty: "沒有符合篩選的股票",
      },
      {
        id: "card",
        component: "Tile",
        title: at("p/name"),
        code: at("p/id"),
        tags: at("tags"),
        prefix: at("prefix"),
        value: at("last"),
        changes: [
          { label: "單日", value: at("d1") },
          { label: "近 1 月", value: at("m1") },
        ],
        children: ["spark", "closed", "news", "next"],
        detail: "detail",
      },
      {
        id: "spark",
        component: "Sparkline",
        values: at("p/closes"),
        dates: at("p/dates"),
        trend: [at("m1"), at("d1")],
        label: [at("p/id"), " ", at("p/name"), " 收盤價"],
      },
      {
        id: "closed",
        component: "Note",
        parts: [
          { text: "收盤 " },
          { value: at("p/last_date"), format: "date" },
          { text: "，" },
          { value: at("days") },
          { text: " 個交易日" },
        ],
      },
      {
        id: "news",
        component: "Links",
        items: at("q/news"),
        closedLimit: 1,
        empty: "沒有找到新聞",
      },
      {
        id: "next",
        component: "Timeline",
        items: at("q/calendar"),
        show: "next",
        textField: "label",
        tagField: "kind",
      },
      { id: "detail", component: "Column", children: ["big", "facts", "events"] },
      {
        id: "big",
        component: "Sparkline",
        size: "large",
        values: at("p/closes"),
        dates: at("p/dates"),
        label: [at("p/id"), " ", at("p/name"), " 收盤價（", at("p/currency"), "）"],
        valueLabel: "收盤價",
      },
      {
        id: "facts",
        component: "Facts",
        items: [
          {
            label: "52 週區間",
            range: {
              low: at("q/range52w/low"),
              high: at("q/range52w/high"),
              value: at("last"),
              format: "raw",
            },
            empty: "工具結果沒有",
          },
          {
            label: "持股紀錄",
            parts: [
              { value: at("h/2"), format: "number", suffix: " 股，平均成本 " },
              { value: at("h/3"), format: "number", prefix: at("prefix") },
              { text: "（帳本 " },
              { value: at("h/0") },
              { text: "）" },
            ],
            empty: "帳本沒有持股（關注）",
          },
        ],
      },
      {
        id: "events",
        component: "Timeline",
        items: at("q/calendar"),
        show: "all",
        textField: "label",
        tagField: "kind",
      },
    ],
    dataModel: {
      view: { market: "all", kind: "all", sort: "default", palette: "tw", metric: "m1" },
      rows: picks.map((x) => ({
        p: { "@result": from.price, path: "/stocks", where: { id: x.id } },
        q: { "@result": from.quotes, path: "/quotes", where: { id: x.id } },
        kind: x.kind,
        tags: [
          WORDS[/^\d/.test(x.id) ? "tw" : "us"],
          WORDS[x.kind],
          x.commodity === undefined ? "關注" : "持有",
        ],
        prefix: /^\d/.test(x.id) ? "NT$" : "US$",
        ...(x.commodity === undefined
          ? {}
          : {
              h: {
                "@result": from.ledger,
                path: "/body/data/rows",
                where: { "0": x.account ?? "", "1": x.commodity },
              },
            }),
      })),
      stocks: {
        "@calc": "each",
        of: at("/rows"),
        set: {
          last: { calc: "last", of: "p/closes" },
          d1: { calc: "changePercent", of: "p/closes", back: 1, dates: "p/dates", maxGapDays: 14 },
          m1: { calc: "changePercent", of: "p/closes", days: 30, dates: "p/dates" },
          days: { calc: "count", of: "p/closes" },
        },
      },
      asOf: { "@calc": "max", of: at("/stocks"), field: "p/last_date" },
      asOfFrom: { "@calc": "min", of: at("/stocks"), field: "p/last_date" },
    },
  };
}

/** The investor kinds finmind-market names, and the three the screens add them up into. */
export const INVESTOR_GROUPS = {
  foreign: ["Foreign_Investor", "Foreign_Dealer_Self"],
  trust: ["Investment_Trust"],
  dealer: ["Dealer_self", "Dealer_Hedging"],
};
const LABELS: Record<string, string> = {
  Foreign_Investor: "外資及陸資(不含外資自營商)",
  Foreign_Dealer_Self: "外資自營商",
  Investment_Trust: "投信",
  Dealer_self: "自營商(自行買賣)",
  Dealer_Hedging: "自營商(避險)",
};

/**
 * finmind-market `query --dataset institutional` for days given as the three kinds' daily net
 * buys: one row per day per investor kind, a column list naming each row's places. The dealers'
 * net splits between their own trading and hedging, the foreign one is all Foreign_Investor.
 */
export function institutionalRows(
  days: readonly { date: string; foreign: number; trust: number; dealer: number }[],
) {
  const rows: (string | number)[][] = [];
  for (const d of days) {
    const self = Math.round((d.dealer * 0.6) / 1_000_000) * 1_000_000;
    for (const [name, net] of [
      ["Dealer_Hedging", d.dealer - self],
      ["Dealer_self", self],
      ["Foreign_Dealer_Self", 0],
      ["Foreign_Investor", d.foreign],
      ["Investment_Trust", d.trust],
    ] as const) {
      const buy = Math.abs(net) * 3 + 5_000_000_000;
      rows.push([d.date, name, LABELS[name] as string, buy, buy - net, net]);
    }
  }
  return {
    dataset: "institutional",
    table: "TaiwanStockTotalInstitutionalInvestors",
    unit: "元",
    query: { start: days[0]?.date, end: days.at(-1)?.date },
    start: days[0]?.date,
    end: days.at(-1)?.date,
    columns: ["date", "name", "label", "buy", "sell", "net"],
    rows,
  };
}

/** finmind-market's institutional result for the last `days` trading days. */
export function institutionalResult(days = 20) {
  const dates = tradingDays(days);
  const wave = (k: number, amp: number, j: number) =>
    Math.round(amp * Math.sin(j / 3 + k)) * 1_000_000;
  return institutionalRows(
    dates.map((date, j) => ({
      date,
      foreign: wave(0, 60_000, j),
      trust: wave(1, 8_000, j),
      dealer: wave(2, 12_000, j),
    })),
  );
}

/** finmind-market's rows as one item per day, a field for each of the three kinds. */
export const institutionalDays = (from: string) => ({
  "@calc": "pivot",
  of: { "@result": from, path: "/rows" },
  columns: { "@result": from, path: "/columns" },
  key: "date",
  by: "name",
  value: "net",
  groups: INVESTOR_GROUPS,
});

/** A screen that is no stock board: a bar chart of the same days, and the table under it. */
export function institutionalScreen(from: string) {
  const col = (field: string) => ({ "@calc": "sum", of: at("/days"), field });
  return {
    components: [
      { id: "root", component: "Column", children: ["totals", "chart", "table"] },
      { id: "totals", component: "Row", children: ["tForeign", "tTrust", "tDealer"] },
      {
        id: "tForeign",
        component: "Metric",
        label: "外資合計",
        value: at("/sum/foreign"),
        format: "signed",
      },
      {
        id: "tTrust",
        component: "Metric",
        label: "投信合計",
        value: at("/sum/trust"),
        format: "signed",
      },
      {
        id: "tDealer",
        component: "Metric",
        label: "自營商合計",
        value: at("/sum/dealer"),
        format: "signed",
      },
      {
        id: "chart",
        component: "Chart",
        type: "bar",
        title: "三大法人買賣超（近 20 個交易日）",
        items: at("/days"),
        labelField: "date",
        labelFormat: "monthDay",
        unit: "元",
        series: [
          { name: "外資", field: "foreign" },
          { name: "投信", field: "trust" },
          { name: "自營商", field: "dealer" },
        ],
      },
      {
        id: "table",
        component: "Table",
        rows: at("/days"),
        caption: "每日買賣超（元）",
        columns: [
          { field: "date", label: "日期", format: "date" },
          { field: "foreign", label: "外資", format: "signed" },
          { field: "trust", label: "投信", format: "signed" },
          { field: "dealer", label: "自營商", format: "signed" },
        ],
      },
    ],
    dataModel: {
      days: institutionalDays(from),
      sum: { foreign: col("foreign"), trust: col("trust"), dealer: col("dealer") },
    },
  };
}
