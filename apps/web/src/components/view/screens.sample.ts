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

/** What a holdings script prints: each stock with its closes, tags, news and dated events. */
export function stockResult(o: { stocks: number; points: number; news: number }) {
  const dates = tradingDays(o.points);
  return {
    as_of: dates.at(-1),
    stocks: Array.from({ length: o.stocks }, (_, i) => {
      const us = i % 4 === 3;
      const etf = i % 5 === 4;
      const held = i % 2 === 0;
      const code = us ? `US${i}` : `${2300 + i}`;
      const closes = dates.map(
        (_, j) => Math.round((100 + i * 7 + 20 * Math.sin(j / 9 + i)) * 100) / 100,
      );
      return {
        code,
        name: us ? (US[i % US.length] as string) : (NAMES[i % NAMES.length] as string),
        market: us ? "US" : "TW",
        kind: etf ? "etf" : "stock",
        tags: [us ? "美股" : "台股", etf ? "ETF" : "個股", held ? "持有" : "關注"],
        currency: us ? "USD" : "TWD",
        price_prefix: us ? "US$" : "NT$",
        dates,
        closes,
        range52w: { low: Math.min(...closes) - 5, high: Math.max(...closes) + 5 },
        ...(held
          ? {
              holding: {
                shares: 1000 + i,
                avg_cost: 95.5 + i,
                ...(i % 4 === 0 ? { note: `帳本 Assets:Broker:${us ? "US" : "TW"}` } : {}),
              },
            }
          : {}),
        news: Array.from({ length: o.news }, (_, j) => ({
          title: `${code} 第 ${j + 1} 則新聞`,
          url: `https://news.example.com/${code}/${j}`,
          source: "範例新聞",
          date: dates.at(-1 - j) as string,
        })),
        events: [
          { kind: "財報", date: "2026-12-10", label: "公布營收" },
          ...(i % 3 === 0 ? [{ kind: "除息", date: "2026-11-20", label: "除息" }] : []),
        ],
      };
    }),
  };
}

const at = (p: string) => ({ "@path": p });

/**
 * The stock dashboard as a model writes it: every number named from the call `from`, derived
 * ones by @calc, and the layout from the catalog.
 */
export function stockScreen(from: string) {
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
        nameField: "name",
        codeField: "code",
      },
      { id: "agenda", component: "Section", title: "即將發布的財報與日程", children: ["upcoming"] },
      {
        id: "upcoming",
        component: "Timeline",
        items: at("/stocks"),
        within: "events",
        show: "upcoming",
        textField: "label",
        tagField: "kind",
        codeField: "code",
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
        countBy: "market",
        options: [
          { value: "all", label: "全部" },
          { value: "TW", label: "台股" },
          { value: "US", label: "美股" },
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
          { value: "code:asc", label: "代號" },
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
          { field: "market", value: at("/view/market") },
          { field: "kind", value: at("/view/kind") },
        ],
        sort: at("/view/sort"),
        unit: "檔",
        empty: "沒有符合篩選的股票",
      },
      {
        id: "card",
        component: "Tile",
        title: at("name"),
        code: at("code"),
        tags: at("tags"),
        prefix: at("price_prefix"),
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
        values: at("closes"),
        dates: at("dates"),
        trend: [at("m1"), at("d1")],
        label: [at("code"), " ", at("name"), " 收盤價"],
      },
      {
        id: "closed",
        component: "Note",
        parts: [
          { text: "收盤 " },
          { value: at("lastDate"), format: "date" },
          { text: "，" },
          { value: at("days") },
          { text: " 個交易日" },
        ],
      },
      { id: "news", component: "Links", items: at("news"), closedLimit: 1, empty: "沒有找到新聞" },
      {
        id: "next",
        component: "Timeline",
        items: at("events"),
        show: "next",
        textField: "label",
        tagField: "kind",
      },
      { id: "detail", component: "Column", children: ["big", "facts", "events"] },
      {
        id: "big",
        component: "Sparkline",
        size: "large",
        values: at("closes"),
        dates: at("dates"),
        label: [at("code"), " ", at("name"), " 收盤價（", at("currency"), "）"],
        valueLabel: "收盤價",
      },
      {
        id: "facts",
        component: "Facts",
        items: [
          {
            label: "52 週區間",
            range: {
              low: at("range52w/low"),
              high: at("range52w/high"),
              value: at("last"),
              format: "raw",
            },
            empty: "工具結果沒有",
          },
          {
            label: "持股紀錄",
            parts: [
              { value: at("holding/shares") },
              { text: " 股，平均成本 " },
              { value: at("holding/avg_cost"), prefix: at("price_prefix") },
              { value: at("holding/note"), optional: true, before: "（", suffix: "）" },
            ],
            empty: "帳本沒有持股（關注）",
          },
        ],
      },
      {
        id: "events",
        component: "Timeline",
        items: at("events"),
        show: "all",
        textField: "label",
        tagField: "kind",
      },
    ],
    dataModel: {
      view: { market: "all", kind: "all", sort: "default", palette: "tw", metric: "m1" },
      stocks: {
        "@calc": "each",
        of: { "@result": from, path: "/stocks" },
        set: {
          last: { calc: "last", of: "closes" },
          d1: { calc: "changePercent", of: "closes", back: 1 },
          m1: { calc: "changePercent", of: "closes", days: 30, dates: "dates" },
          lastDate: { calc: "last", of: "dates" },
          days: { calc: "count", of: "closes" },
        },
      },
      asOf: { "@calc": "max", of: at("/stocks"), field: "lastDate" },
      asOfFrom: { "@calc": "min", of: at("/stocks"), field: "lastDate" },
    },
  };
}

/** What an institutional-investors script prints: daily net buys by kind, in NT$. */
export function institutionalResult(days = 20) {
  const dates = tradingDays(days);
  const wave = (k: number, amp: number) =>
    dates.map((_, j) => Math.round(amp * Math.sin(j / 3 + k)) * 1_000_000);
  return {
    unit: "NT$",
    days: dates.map((d, j) => ({
      date: d,
      label: d.slice(5),
      foreign: wave(0, 60_000)[j],
      trust: wave(1, 8_000)[j],
      dealer: wave(2, 12_000)[j],
    })),
  };
}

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
        labelField: "label",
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
      days: { "@result": from, path: "/days" },
      sum: { foreign: col("foreign"), trust: col("trust"), dealer: col("dealer") },
    },
  };
}
