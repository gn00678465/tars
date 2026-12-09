import { describe, expect, test } from "bun:test";
import sample from "../../../apps/web/src/components/stock-dashboard.sample.json";
import {
  canonicalNewsUrl,
  DASHBOARD_NEWS,
  DASHBOARD_NODES,
  DASHBOARD_POINTS,
  DASHBOARD_STOCKS,
  type NewsUrlCheck,
  newsUrlsIn,
  readDashboard,
  stockFigures,
} from "../src/dashboard.ts";
import { TOOL_TEXT_BYTES } from "../src/limits.ts";

type Input = typeof sample;
const copy = (): Input => structuredClone(sample);
const seenAll: NewsUrlCheck = {
  kind: "seen",
  urls: new Set(sample.stocks.flatMap((s) => s.news.map((n) => n.url))),
};
const problem = (input: unknown, urls: NewsUrlCheck = seenAll) => {
  const r = readDashboard(input, urls);
  return r.ok ? undefined : r.problem;
};
const withStock = (patch: (s: Record<string, unknown>) => void) => {
  const d = copy() as unknown as { stocks: Record<string, unknown>[] };
  patch(d.stocks[0] as Record<string, unknown>);
  return d;
};

describe("readDashboard: the sample", () => {
  test("eleven cards, every news link seen, fits one tool call", () => {
    const r = readDashboard(sample, seenAll);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.dashboard.stocks.length).toBe(11);
    expect(new TextEncoder().encode(JSON.stringify(sample)).length).toBeLessThan(TOOL_TEXT_BYTES);
  });

  test("the page's check takes the local end's word on links", () => {
    expect(problem(sample, { kind: "accepted" })).toBeUndefined();
  });
});

describe("readDashboard: no spec from the model", () => {
  test("a Vega or Vega-Lite key is refused wherever it is, with why", () => {
    const cases: [unknown, string][] = [
      [{ ...copy(), spec: { mark: "line" } }, "spec"],
      [{ ...copy(), $schema: "https://vega.github.io/schema/vega-lite/v6.json" }, "$schema"],
      [withStock((s) => (s.usermeta = { embedOptions: { loader: {} } })), "stocks.0.usermeta"],
      [withStock((s) => (s.encoding = {})), "stocks.0.encoding"],
      [withStock((s) => (s.data = { url: "https://evil.example/x.csv" })), "stocks.0.data"],
      [
        withStock((s) => (s.transform = [{ calculate: "alert(1)", as: "x" }])),
        "stocks.0.transform",
      ],
      [withStock((s) => (s.signals = [])), "stocks.0.signals"],
      [
        withStock(
          (s) => ((s.news as Record<string, unknown>[])[0] = { href: "https://x.example" }),
        ),
        "stocks.0.news.0.href",
      ],
      [withStock((s) => (s.holding = { shares: 1, expr: "datum.x" })), "stocks.0.holding.expr"],
    ];
    for (const [input, at] of cases)
      expect(problem(input), at).toBe(
        `${at}：不接受 Vega／Vega-Lite 規格欄位，只給資料，圖由網頁依固定範本畫`,
      );
  });

  test("any other unknown key and prototype keys are refused", () => {
    expect(problem(withStock((s) => (s.color = "red")))).toContain("color");
    expect(problem(JSON.parse('{"title":"x","stocks":[],"__proto__":{}}'))).toContain("__proto__");
  });
});

describe("readDashboard: news links", () => {
  const link = (url: string) =>
    withStock((s) => {
      (s.news as { url: string }[])[0] = {
        ...(s.news as { url: string }[])[0],
        url,
      } as { url: string };
    });

  test("only https, no credentials", () => {
    for (const url of [
      "javascript:alert(1)",
      "http://news.example.com/tw/2330-az-fab",
      "data:text/html,<script>alert(1)</script>",
      "https://user:pw@news.example.com/a",
      "https://localhost/a",
      "news.example.com/a",
    ])
      expect(problem(link(url)), url).toContain("新聞連結只能是 https 網址");
  });

  test("an https URL not in this conversation's tool results is refused", () => {
    expect(problem(link("https://news.example.com/tw/made-up"))).toBe(
      "stocks.0.news.0.url：這個網址沒有出現在這個對話的工具結果裡，只能用工具結果原樣給的網址",
    );
  });

  test("a seen URL passes in canonical form", () => {
    const seen: NewsUrlCheck = {
      kind: "seen",
      urls: newsUrlsIn("見 https://News.Example.com/a?b=1。"),
    };
    const d = link("https://news.example.com/a?b=1");
    const r = readDashboard({ ...d, stocks: [d.stocks[0]] }, seen);
    expect(r.ok && r.dashboard.stocks[0]?.news[0]?.url).toBe("https://news.example.com/a?b=1");
  });

  test("newsUrlsIn reads URLs out of prose, JSON and Markdown", () => {
    const text =
      '{"link":"https:\\/\\/a.example.com\\/x"} [b](https://b.example.org/y), https://c.example.net/z. http://d.example.com/w';
    expect([...newsUrlsIn(text)]).toEqual([
      "https://a.example.com/x",
      "https://b.example.org/y",
      "https://c.example.net/z",
    ]);
  });

  test("canonicalNewsUrl keeps https only", () => {
    expect(canonicalNewsUrl("https://EXAMPLE.com")).toBe("https://example.com/");
    expect(canonicalNewsUrl("ftp://example.com")).toBeUndefined();
  });
});

describe("readDashboard: bounds", () => {
  test("cards, closes, news", () => {
    const many = copy();
    many.stocks = Array.from({ length: DASHBOARD_STOCKS + 1 }, (_, i) => ({
      ...(sample.stocks[10] as Input["stocks"][number]),
      symbol: `S${i}`,
      news: [],
    }));
    expect(problem(many)).toContain("stocks");
    expect(
      problem(
        withStock((s) => {
          s.dates = Array.from({ length: DASHBOARD_POINTS + 1 }, (_, i) =>
            new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10),
          );
          s.closes = (s.dates as string[]).map(() => 1);
        }),
      ),
    ).toContain("stocks.0.dates");
    expect(
      problem(
        withStock((s) => (s.news = Array(DASHBOARD_NEWS + 1).fill(sample.stocks[0]?.news[0]))),
      ),
    ).toContain("stocks.0.news");
  });

  test("bytes, values and depth are counted before the schema reads anything", () => {
    expect(problem({ title: "x".repeat(TOOL_TEXT_BYTES), stocks: [] })).toContain(
      `${TOOL_TEXT_BYTES} 位元組`,
    );
    expect(problem({ title: "x", stocks: Array(DASHBOARD_NODES).fill(0) })).toContain(
      `${DASHBOARD_NODES} 個值`,
    );
    expect(problem({ title: "x", stocks: [[[[[[[1]]]]]]] })).toContain("巢狀");
  });

  test("dates and closes line up, dates rise and are real days", () => {
    expect(problem(withStock((s) => (s.closes = (s.closes as number[]).slice(1))))).toContain(
      "要一樣多",
    );
    expect(problem(withStock((s) => (s.dates = (s.dates as string[]).toReversed())))).toContain(
      "由舊到新",
    );
    expect(problem(withStock((s) => ((s.dates as string[])[0] = "2026-13-01")))).toContain(
      "不是有效的日期",
    );
    expect(problem(withStock((s) => ((s.dates as string[])[0] = "12/01")))).toContain("YYYY-MM-DD");
  });

  test("prices are positive, the range is ordered, symbols are unique per market", () => {
    expect(problem(withStock((s) => ((s.closes as number[])[0] = 0)))).toContain("closes.0");
    expect(problem(withStock((s) => (s.range52w = { low: 2, high: 1 })))).toContain(
      "low 大於 high",
    );
    const dup = copy();
    dup.stocks[1] = { ...(dup.stocks[1] as Input["stocks"][number]), symbol: "2330" };
    expect(problem(dup)).toContain("代號重複");
    expect(problem(withStock((s) => (s.symbol = "<b>")))).toContain("代號");
  });
});

describe("stockFigures", () => {
  const at = (symbol: string) =>
    sample.stocks.find((s) => s.symbol === symbol) as Input["stocks"][number];

  test("price and date are the last close; changes in percent", () => {
    const f = stockFigures({
      dates: ["2026-11-07", "2026-12-04", "2026-12-07"],
      closes: [100, 110, 99],
    });
    expect(f.price).toBe(99);
    expect(f.asOf).toBe("2026-12-07");
    expect(f.change1d).toBeCloseTo(-10);
    expect(f.change1m).toBeCloseTo(-1);
  });

  test("a month back from the 31st lands on the month's last day", () => {
    const f = stockFigures({ dates: ["2026-02-28", "2026-03-31"], closes: [50, 100] });
    expect(f.change1m).toBeCloseTo(100);
  });

  test("the sample's short histories: 4 closes and 9 closes have no month", () => {
    expect(stockFigures(at("6669")).change1m).toBeNull();
    expect(stockFigures(at("6669")).change1d).not.toBeNull();
    expect(stockFigures(at("LLY")).change1m).toBeNull();
    expect(stockFigures(at("2330")).change1m).not.toBeNull();
    expect(stockFigures({ dates: ["2026-12-08"], closes: [1] }).change1d).toBeNull();
  });
});
