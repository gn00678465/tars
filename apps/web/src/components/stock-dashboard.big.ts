import {
  DASHBOARD_EVENT_CHARS,
  DASHBOARD_EVENTS,
  DASHBOARD_NAME_CHARS,
  DASHBOARD_NEWS,
  DASHBOARD_NEWS_TITLE_CHARS,
  DASHBOARD_NOTE_CHARS,
  DASHBOARD_POINTS,
  DASHBOARD_SOURCE_CHARS,
  DASHBOARD_STOCKS,
  DASHBOARD_SYMBOL_CHARS,
  DASHBOARD_TITLE_CHARS,
  DASHBOARD_URL_CHARS,
} from "@tars/protocol/dashboard";

// Dashboards at the sizes the owner's holdings reach, for tests here, in the protocol and on the
// local end, and the e2e.

/** `n` weekdays, oldest first, the last one 2026-12-08. */
export function tradingDays(n: number): string[] {
  const days: string[] = [];
  for (let t = Date.UTC(2026, 11, 8); days.length < n; t -= 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) days.push(d.toISOString().slice(0, 10));
  }
  return days.reverse();
}

/** The owner's kind of dashboard, at the size asked: plain names, closes with two decimals. */
export function bigDashboard(o: { stocks: number; points: number; news: number }) {
  const dates = tradingDays(o.points);
  return {
    title: "持股與關注",
    stocks: Array.from({ length: o.stocks }, (_, i) => ({
      symbol: `${2300 + i}`,
      name: `股票${i}`,
      market: "TW",
      kind: "stock",
      relation: i % 2 === 0 ? "held" : "watched",
      dates,
      closes: dates.map((_, j) => Math.round((100 + i + 20 * Math.sin(j / 9 + i)) * 100) / 100),
      ...(i % 2 === 0 ? { holding: { shares: 1000, avgCost: 95.5 } } : {}),
      news: Array.from({ length: o.news }, (_, j) => ({
        title: `第 ${i} 檔的第 ${j} 則新聞`,
        url: `https://news.example.com/${2300 + i}/${j}`,
        source: "範例新聞",
        date: dates.at(-1 - j) as string,
      })),
      events: [{ kind: "earnings", date: "2026-12-10", label: "公布營收" }],
    })),
  };
}

/** finmind-market's `query --dataset price` output for bigDashboard's stocks and closes. */
export function bigPriceResult(o: { stocks: number; points: number }) {
  const { stocks } = bigDashboard({ ...o, news: 0 });
  return {
    dataset: "price",
    query: { ids: stocks.map((s) => s.symbol), start: stocks[0]?.dates[0], end: "2026-12-08" },
    stocks: stocks.map((s) => ({
      id: s.symbol,
      name: s.name,
      market: "tw",
      currency: "TWD",
      last_date: s.dates.at(-1),
      dates: s.dates,
      closes: s.closes,
    })),
    missing: [],
  };
}

/** bigDashboard as a model writes it now: each stock's closes read from the call `from`. */
export function bigDashboardRefs(
  o: { stocks: number; points: number; news: number },
  from: string,
) {
  const d = bigDashboard(o);
  return {
    ...d,
    stocks: d.stocks.map(({ dates: _d, closes: _c, ...s }) => ({
      ...s,
      prices: { from, id: s.symbol },
    })),
  };
}

/** Every count and every text at its limit: the largest input readDashboard takes. */
export function largestDashboard() {
  const dates = tradingDays(DASHBOARD_POINTS);
  const fill = (head: string, n: number) => head + "字".repeat(n - head.length);
  const wide = 123_456_789 + 1 / 3;
  return {
    title: fill("", DASHBOARD_TITLE_CHARS),
    stocks: Array.from({ length: DASHBOARD_STOCKS }, (_, i) => ({
      symbol: `${i}`.padStart(DASHBOARD_SYMBOL_CHARS, "A"),
      name: fill("", DASHBOARD_NAME_CHARS),
      market: "TW",
      kind: "stock",
      relation: "held",
      dates,
      closes: dates.map(() => wide),
      range52w: { low: wide, high: wide + 100_000_000 },
      holding: {
        shares: wide,
        avgCost: wide,
        note: fill("", DASHBOARD_NOTE_CHARS),
      },
      news: Array.from({ length: DASHBOARD_NEWS }, (_, j) => {
        const head = `https://news.example.com/${i}/${j}/`;
        return {
          title: fill("", DASHBOARD_NEWS_TITLE_CHARS),
          url: head + "a".repeat(DASHBOARD_URL_CHARS - head.length),
          source: fill("", DASHBOARD_SOURCE_CHARS),
          date: dates.at(-1) as string,
        };
      }),
      events: Array.from({ length: DASHBOARD_EVENTS }, () => ({
        kind: "other",
        date: dates.at(-1) as string,
        label: fill("", DASHBOARD_EVENT_CHARS),
      })),
    })),
  };
}
