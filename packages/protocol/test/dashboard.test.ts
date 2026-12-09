import { describe, expect, test } from "bun:test";
import sample from "../../../apps/web/src/components/stock-dashboard.sample.json";
import {
  canonicalNewsUrl,
  DASHBOARD_BYTES,
  DASHBOARD_NEWS,
  DASHBOARD_NODES,
  DASHBOARD_POINTS,
  DASHBOARD_STOCKS,
  dayAt,
  eventsFrom,
  type NewsUrlCheck,
  newsUrlsIn,
  percentTrend,
  readDashboard,
  signedPercent,
  stockFigures,
} from "../src/dashboard.ts";
import { utf8Bytes } from "../src/bytes.ts";
import {
  bigDashboard,
  largestDashboard,
} from "../../../apps/web/src/components/stock-dashboard.big.ts";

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
  test("eleven cards, every news link seen", () => {
    const r = readDashboard(sample, seenAll);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.dashboard.stocks.length).toBe(11);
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
      "stocks.0.news.0.url：這個網址沒有完整出現在這個對話取資料的工具結果裡，只能原樣照抄那些結果裡的完整網址，連結尾的標點也一樣",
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
      '{"link":"https:\\/\\/a.example.com\\/x"} [b](https://b.example.org/y)，見 https://c.example.net/z。 http://d.example.com/w <https://e.example.com/v>';
    expect([...newsUrlsIn(text)]).toEqual([
      "https://a.example.com/x",
      "https://b.example.org/y",
      "https://c.example.net/z",
      "https://e.example.com/v",
    ]);
  });

  test("a URL counts only as written whole: nothing is cut off its end", () => {
    for (const end of ["!", ";", ")", ".", ","]) {
      const whole = `https://news.example/story${end === ")" ? "(1)" : end}`;
      expect([...newsUrlsIn(`see ${whole} now`)], whole).toEqual([whole]);
    }
    expect([...newsUrlsIn("https://news.example/a(b)")]).toEqual(["https://news.example/a(b)"]);
    expect([...newsUrlsIn("(see https://news.example/a)")]).toEqual(["https://news.example/a"]);
    expect([...newsUrlsIn("讀 https://news.example/a！")]).toEqual(["https://news.example/a"]);
    expect([...newsUrlsIn("xhttps://news.example/a")]).toEqual([]);
  });

  test("a model link that drops what the text wrote after it is refused", () => {
    for (const [said, given] of [
      ["https://news.example.com/story!", "https://news.example.com/story"],
      ["https://news.example.com/a(b)", "https://news.example.com/a(b"],
      ["https://news.example.com/x.", "https://news.example.com/x"],
    ] as const) {
      const d = link(given);
      const seen: NewsUrlCheck = { kind: "seen", urls: newsUrlsIn(`result: ${said}`) };
      expect(problem({ ...d, stocks: [d.stocks[0]] }, seen), said).toContain("沒有完整出現");
      const whole = link(said);
      expect(problem({ ...whole, stocks: [whole.stocks[0]] }, seen), said).toBeUndefined();
    }
  });

  test("the scheme's case does not matter, as the host's does not", () => {
    expect([...newsUrlsIn("HTTPS://News.Example.com/story")]).toEqual([
      "https://news.example.com/story",
    ]);
    const d = link("Https://news.example.com/story");
    const seen: NewsUrlCheck = { kind: "seen", urls: newsUrlsIn("HTTPS://NEWS.example.com/story") };
    expect(problem({ ...d, stocks: [d.stocks[0]] }, seen)).toBeUndefined();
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

  test("fifty stocks with a year of closes and two news each pass; so does every limit at once", () => {
    const owner = bigDashboard({ stocks: 50, points: 260, news: 2 });
    const r = readDashboard(owner, { kind: "accepted" });
    expect(r.ok && r.dashboard.stocks.length).toBe(50);
    const largest = largestDashboard();
    expect(problem(largest, { kind: "accepted" })).toBeUndefined();
    expect(utf8Bytes(JSON.stringify(largest))).toBeLessThan(DASHBOARD_BYTES);
  });

  test("bytes, values and depth are counted before the schema reads anything", () => {
    expect(problem({ title: "x".repeat(DASHBOARD_BYTES), stocks: [] })).toContain(
      `${DASHBOARD_BYTES} 位元組`,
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

  test("a watched stock has no holding; a held one may lack it", () => {
    const watched = withStock((s) => (s.relation = "watched"));
    expect(problem(watched)).toBe(
      "stocks.0.holding：關注的股票沒有持股，不帶 holding；帳本有持股就寫 relation: held",
    );
    expect(problem(withStock((s) => delete s.holding))).toBeUndefined();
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

  test("a previous close counts for the day only within 14 days, a long closing included", () => {
    const day = (from: string) =>
      stockFigures({ dates: [from, "2025-02-03"], closes: [100, 110] }).change1d;
    expect(day("2025-01-22")).toBeCloseTo(10);
    expect(day("2025-01-20")).toBeCloseTo(10);
    expect(day("2025-01-19")).toBeNull();
    const far = stockFigures({ dates: ["2026-01-01", "2026-12-01"], closes: [100, 120] });
    expect(far.change1d).toBeNull();
    expect(far.change1m).toBeNull();
  });

  test("a month's base is the close nearest 30 days back, from 28 to 35 days only", () => {
    const month = (from: string) =>
      stockFigures({ dates: [from, "2026-12-08"], closes: [100, 110] }).change1m;
    expect(month("2026-11-10")).toBeCloseTo(10);
    expect(month("2026-11-03")).toBeCloseTo(10);
    expect(month("2026-11-11")).toBeNull();
    expect(month("2026-11-02")).toBeNull();
    const two = stockFigures({
      dates: ["2026-11-06", "2026-11-09", "2026-12-08"],
      closes: [50, 100, 110],
    });
    expect(two.change1m).toBeCloseTo(10);
  });

  test("the sample's short histories: 4 closes and 9 closes have no month", () => {
    expect(stockFigures(at("6669")).change1m).toBeNull();
    expect(stockFigures(at("6669")).change1d).not.toBeNull();
    expect(stockFigures(at("LLY")).change1m).toBeNull();
    expect(stockFigures(at("2330")).change1m).not.toBeNull();
    expect(stockFigures({ dates: ["2026-12-08"], closes: [1] }).change1d).toBeNull();
  });
});

describe("one flat test for signs, colors and ranks", () => {
  test("what shows as 0.00% is flat, either side", () => {
    for (const v of [0.004, -0.004, 0, 0.0049])
      expect([percentTrend(v), signedPercent(v)], String(v)).toEqual(["flat", "0.00%"]);
    expect([percentTrend(0.006), signedPercent(0.006)]).toEqual(["up", "+0.01%"]);
    expect([percentTrend(-0.006), signedPercent(-0.006)]).toEqual(["down", "−0.01%"]);
    expect([percentTrend(null), signedPercent(null)]).toEqual(["none", "—"]);
  });
});

describe("events against today", () => {
  test("today in Taipei, or in the machine's zone", () => {
    const late = new Date("2026-12-09T17:00:00Z");
    expect(dayAt(late, "Asia/Taipei")).toBe("2026-12-10");
    expect(dayAt(late, "UTC")).toBe("2026-12-09");
    expect(dayAt(late)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test("by date, today's counted as coming, earlier ones apart", () => {
    const e = (date: string) => ({ date });
    expect(
      eventsFrom(
        [e("2026-12-22"), e("2026-02-01"), e("2026-12-09"), e("2026-12-08")],
        "2026-12-09",
      ),
    ).toEqual({
      upcoming: [e("2026-12-09"), e("2026-12-22")],
      past: [e("2026-02-01"), e("2026-12-08")],
    });
  });
});
