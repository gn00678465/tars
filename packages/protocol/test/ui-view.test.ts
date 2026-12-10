import { describe, expect, test } from "bun:test";
import { calc, canonicalUrl, formatValue, trendOf } from "../src/ui-values.ts";
import {
  isUiForm,
  readDrawnView,
  readViewInput,
  resolveView,
  type ResultSource,
  UI_VIEW_BYTES,
  UI_VIEW_COMPONENTS,
  UI_VIEW_DEPTH,
  UI_VIEW_INPUT_BYTES,
  linksProblem,
  urlsIn,
} from "../src/ui-view.ts";

const SEEN = "https://news.example.com/a?id=1";
const seen = { kind: "seen", urls: new Set([SEEN]) } as const;
const text = (t: unknown) => ({
  components: [{ id: "root", component: "Text", text: { "@path": "/t" } }],
  dataModel: { t },
});
const problem = (input: unknown) => {
  const r = readViewInput(input, seen);
  return r.ok ? "" : r.problem;
};

describe("readViewInput: no Vega spec, no function, no catalog from the model", () => {
  test("a spec key is refused in a component and in the data model", () => {
    const chart = {
      id: "root",
      component: "Chart",
      type: "line",
      title: "t",
      labels: { "@path": "/l" },
      series: [{ name: "a", values: { "@path": "/v" } }],
    };
    expect(problem({ components: [{ ...chart, mark: "line" }] })).toContain(
      "不接受 Vega／Vega-Lite 規格欄位",
    );
    expect(problem({ components: [chart], dataModel: { opts: { encoding: {} } } })).toContain(
      "dataModel.opts.encoding：不接受 Vega／Vega-Lite 規格欄位",
    );
    expect(problem({ components: [chart], dataModel: { x: { $schema: "vega" } } })).toContain(
      "Vega",
    );
    expect(problem({ components: [chart] })).toBe("");
  });

  test("a function call, an action, a catalog or an unknown component is refused", () => {
    const t = { id: "root", component: "Text", text: "x" };
    expect(problem({ components: [{ ...t, action: { event: { name: "x" } } }] })).toContain(
      "畫面不接受函式、動作或檢查",
    );
    expect(
      problem({ components: [{ ...t, text: { call: "openUrl", "@call": "openUrl" } }] }),
    ).toContain("畫面不接受函式、動作或檢查");
    expect(problem({ components: [{ ...t, catalogId: "x" }] })).toContain("catalog 由網頁決定");
    expect(problem({ components: [{ id: "root", component: "Html", text: "x" }] })).toContain(
      "沒有 Html 這種元件",
    );
    expect(problem({ components: [{ ...t, __proto__x: 1 }] })).not.toBe("");
  });

  test("a form component is a form's, not a screen's; forms are told apart", () => {
    const field = { id: "root", component: "TextField", label: "金額" };
    expect(isUiForm([field])).toBe(true);
    expect(isUiForm([{ id: "root", component: "Text", text: "x" }])).toBe(false);
    expect(problem({ components: [field] })).toContain("TextField 是表單元件，畫面不能有");
  });
});

describe("readViewInput: links only to https URLs a data tool's result held", () => {
  test("an unseen, http, javascript or credentialed URL is refused; a seen one passes", () => {
    expect(problem(text("https://news.example.com/b"))).toContain("這個網址沒有完整出現");
    expect(problem(text("http://news.example.com/a?id=1"))).toContain("連結只能是 https 網址");
    expect(problem(text("javascript:alert(1)"))).toContain("連結只能是 https 網址");
    expect(problem(text("data:text/html,x"))).toContain("連結只能是 https 網址");
    expect(problem(text("https://u:p@news.example.com/a"))).toContain("不能帶帳號密碼");
    expect(problem(text(SEEN))).toBe("");
    expect(problem(text("m1:desc"))).toBe("");
  });

  // The page opens what canonicalUrl makes of a string; these all become https://evil.example/x.
  test("a URL written so the browser rewrites it is checked as the browser reads it", () => {
    for (const url of [
      "https://evil.example/x",
      "https:evil.example/x",
      "ht\ttps://evil.example/x",
      "\u0001https://evil.example/x",
      "https:\\\\evil.example\\x",
    ]) {
      expect(canonicalUrl(url)).toBe("https://evil.example/x");
      expect(problem(text(url))).toContain("這個網址沒有完整出現");
      const links = {
        components: [{ id: "root", component: "Links", items: { "@path": "/news" } }],
        dataModel: { news: [{ title: "t", url }] },
      };
      expect(problem(links)).toContain("這個網址沒有完整出現");
    }
    expect(problem(text("ht\ttps://news.example.com/a?id=1"))).toBe("");
  });

  test("a URL a result gives is checked once filled in, as the page will open it", () => {
    const view = {
      components: [{ id: "root", component: "Links", items: { "@path": "/news" } }],
      dataModel: { news: { "@result": "r", path: "/news" } },
    };
    const read = readViewInput(view, seen);
    if (!read.ok) throw new Error(read.problem);
    const filledWith = (url: string) => {
      const r = resolveView(read.view, () => ({ ok: true, json: { news: [{ title: "t", url }] } }));
      if (!r.ok) throw new Error(r.problem);
      return linksProblem(r.view, seen) ?? "";
    };
    expect(filledWith(SEEN)).toBe("");
    expect(filledWith("https:evil.example/x")).toContain("這個網址沒有完整出現");
  });

  test("a component's literal is checked too", () => {
    const c = { id: "root", component: "Text", text: "https://evil.example.com/" };
    expect(problem({ components: [c] })).toContain("這個網址沒有完整出現");
  });

  test("urlsIn takes URLs whole, and canonicalUrl only https without credentials", () => {
    expect([...urlsIn(`見 ${SEEN}，以及 [b](https://x.example.com/b)`)]).toEqual([
      SEEN,
      "https://x.example.com/b",
    ]);
    expect(canonicalUrl("https://x.example.com/a")).toBe("https://x.example.com/a");
    expect(canonicalUrl("http://x.example.com/a")).toBeUndefined();
    expect(canonicalUrl("https://u@x.example.com/a")).toBeUndefined();
  });
});

describe("readViewInput: the model writes text, never numbers", () => {
  test("a number, a boolean, or a number written as text is refused", () => {
    expect(problem(text(42))).toContain("資料裡的數字要用 @result 引用工具結果或 @calc 計算");
    expect(problem(text(true))).toContain("@calc");
    for (const n of ["2330", "1,234", "-3.5", "+12.5%", "−0.8 %"])
      expect(problem(text(n))).toContain(`「${n}」是數字`);
    expect(problem(text("第 3 季營收"))).toBe("");
    expect(problem(text(["台股", "持有"]))).toBe("");
  });

  test("a @path is only for a calculation's list; an unknown calculation is refused", () => {
    expect(problem(text({ "@path": "/x" }))).toContain("@path 只能寫在 @calc 的 of 或 dates 裡");
    expect(problem(text({ "@calc": "eval", of: [] }))).not.toBe("");
    expect(problem(text({ "@calc": "sum", of: { "@path": "/x" } }))).toBe("");
    expect(problem(text({ "@calc": "sum", of: [1, 2] }))).toContain("資料裡的數字");
    expect(problem(text({ "@x": 1 }))).toContain("資料只認 @result、@calc 與 @calc 裡的 @path");
  });
});

describe("readViewInput and readDrawnView: bounds", () => {
  test("too big, too many components, too deep, or a broken tree is refused", () => {
    expect(problem(text("字".repeat(UI_VIEW_INPUT_BYTES)))).toContain(
      `輸入超過 ${UI_VIEW_INPUT_BYTES} 位元組`,
    );
    const many = Array.from({ length: UI_VIEW_COMPONENTS + 1 }, (_, i) => ({
      id: i === 0 ? "root" : `c${i}`,
      component: "Divider",
    }));
    expect(problem({ components: many })).toContain(`元件超過 ${UI_VIEW_COMPONENTS} 個`);
    let deep: unknown = "x";
    for (let i = 0; i < UI_VIEW_DEPTH + 2; i++) deep = { a: deep };
    expect(problem(text(deep))).toContain(`巢狀超過 ${UI_VIEW_DEPTH} 層`);
    expect(problem({ components: [{ id: "a", component: "Divider" }] })).toContain("root");
    expect(
      problem({
        components: [
          { id: "root", component: "Column", children: ["b"] },
          { id: "b", component: "Column", children: ["root"] },
        ],
      }),
    ).toContain("是自己的子孫");
  });

  test("the drawn screen: at most 1 MiB, every reference filled in", () => {
    const comp = [{ id: "root", component: "Text", text: { "@path": "/t" } }];
    expect(readDrawnView({ components: comp, dataModel: { t: "x" } }).ok).toBe(true);
    const big = readDrawnView({ components: comp, dataModel: { t: "x".repeat(UI_VIEW_BYTES) } });
    expect(big.ok ? "" : big.problem).toContain(`畫面超過 ${UI_VIEW_BYTES} 位元組`);
    const left = readDrawnView({
      components: comp,
      dataModel: { t: { "@result": "a", path: "" } },
    });
    expect(left.ok ? "" : left.problem).toContain("沒填入的引用或計算");
    const spec = readDrawnView({ components: [{ ...comp[0], mark: "x" }], dataModel: {} });
    expect(spec.ok).toBe(false);
  });
});

describe("resolveView: references and calculations", () => {
  const json = {
    stocks: [
      {
        code: "A",
        dates: ["2026-11-06", "2026-11-09", "2026-12-07", "2026-12-08"],
        closes: [80, 90, 100, 110],
      },
      { code: "B", dates: ["2026-12-07", "2026-12-08"], closes: [10, 9] },
    ],
  };
  const source = (id: string): ResultSource =>
    id === "r1" ? { ok: true, json } : { ok: false, problem: `找不到 ${id}` };
  const resolved = (dataModel: Record<string, unknown>) => {
    const read = readViewInput(
      { components: [{ id: "root", component: "Divider" }], dataModel },
      seen,
    );
    if (!read.ok) throw new Error(read.problem);
    const r = resolveView(read.view, source);
    return r.ok ? r.view.dataModel : r.problem;
  };

  test("a reference, one item by field, and calculations on each item", () => {
    const m = resolved({
      all: { "@result": "r1", path: "/stocks" },
      b: { "@result": "r1", path: "/stocks", where: { code: "B" } },
      each: {
        "@calc": "each",
        of: { "@path": "/all" },
        set: {
          last: { calc: "last", of: "closes" },
          d1: { calc: "changePercent", of: "closes", back: 1 },
          m1: { calc: "changePercent", of: "closes", days: 30, dates: "dates" },
        },
      },
      top: { "@calc": "max", of: { "@path": "/each" }, field: "last" },
    }) as Record<string, unknown>;
    expect((m.b as { code: string }).code).toBe("B");
    expect(m.each).toMatchObject([
      { code: "A", last: 110, d1: 10, m1: ((110 - 90) / 90) * 100 },
      { code: "B", last: 9, d1: -10, m1: null },
    ]);
    expect(m.top).toBe(110);
  });

  test("items joined from a result by code, as ui-catalog.md shows, then computed each", () => {
    const m = resolved({
      rows: [
        { p: { "@result": "r1", path: "/stocks", where: { code: "B" } }, tags: ["台股", "持有"] },
        { p: { "@result": "r1", path: "/stocks", where: { code: "A" } }, tags: ["關注"] },
      ],
      stocks: {
        "@calc": "each",
        of: { "@path": "/rows" },
        set: { last: { calc: "last", of: "p/closes" }, day: { calc: "last", of: "p/dates" } },
      },
    }) as { stocks: { tags: string[]; last: number; day: string }[] };
    expect(m.stocks.map((x) => [x.tags[0], x.last, x.day])).toEqual([
      ["台股", 9, "2026-12-08"],
      ["關注", 110, "2026-12-08"],
    ]);
  });

  // Two closes two months apart are no day's change: dashboard.ts refused past 14 days.
  test("maxGapDays: a change from a value dated too long before the last has none", () => {
    expect(calc("changePercent", [100, 110], { back: 1 })).toBe(10);
    const gap = { back: 1, dates: ["2026-10-01", "2026-12-01"], maxGapDays: 14 };
    expect(calc("changePercent", [100, 110], gap)).toBeNull();
    expect(calc("change", [100, 110], gap)).toBeNull();
    const near = { back: 1, dates: ["2026-11-20", "2026-12-01"], maxGapDays: 14 };
    expect(calc("changePercent", [100, 110], near)).toBe(10);
    expect(
      resolved({
        s: {
          "@calc": "each",
          of: { "@result": "r1", path: "/stocks" },
          set: {
            d1: {
              calc: "changePercent",
              of: "closes",
              back: 1,
              dates: "dates",
              maxGapDays: 14,
            },
          },
        },
      }),
    ).toMatchObject({
      s: [
        { code: "A", d1: 10 },
        { code: "B", d1: -10 },
      ],
    });
    const far = resolved({
      s: {
        "@calc": "changePercent",
        of: { "@result": "r1", path: "/stocks/0/closes" },
        back: 2,
        dates: { "@result": "r1", path: "/stocks/0/dates" },
        maxGapDays: 14,
      },
    });
    expect(far).toEqual({ s: null });
    expect(
      problem({
        components: [{ id: "root", component: "Divider" }],
        dataModel: {
          s: { "@calc": "change", of: { "@result": "r1", path: "/x" }, maxGapDays: 14 },
        },
      }),
    ).toContain("用 maxGapDays 時要給 dates");
  });

  test("pivot: a result's rows by column names, one item per key, kinds added up in groups", () => {
    const table = {
      columns: ["date", "name", "label", "buy", "sell", "net"],
      rows: [
        ["2026-12-01", "Dealer_Hedging", "自營商（避險）", 5, 3, 2],
        ["2026-12-01", "Dealer_self", "自營商（自行買賣）", 1, 4, -3],
        ["2026-12-01", "Foreign_Investor", "外資", 9, 1, 8],
        ["2026-12-02", "Foreign_Investor", "外資", 1, 2, -1],
        ["2026-12-02", "Dealer_self", "自營商（自行買賣）", 7, 0, 7],
      ],
    };
    const of = { "@result": "t", path: "/rows" };
    const columns = { "@result": "t", path: "/columns" };
    const run = (spec: Record<string, unknown>, json: unknown = table) => {
      const read = readViewInput(
        { components: [{ id: "root", component: "Divider" }], dataModel: { d: spec } },
        seen,
      );
      if (!read.ok) return read.problem;
      const r = resolveView(read.view, () => ({ ok: true, json }));
      return r.ok ? r.view.dataModel.d : r.problem;
    };
    const base = { "@calc": "pivot", of, columns, key: "date", by: "name", value: "net" };
    expect(
      run({
        ...base,
        groups: { foreign: ["Foreign_Investor"], dealer: ["Dealer_self", "Dealer_Hedging"] },
      }),
    ).toEqual([
      { date: "2026-12-01", dealer: -1, foreign: 8 },
      { date: "2026-12-02", foreign: -1, dealer: 7 },
    ]);
    expect(run(base)).toEqual([
      { date: "2026-12-01", Dealer_Hedging: 2, Dealer_self: -3, Foreign_Investor: 8 },
      { date: "2026-12-02", Foreign_Investor: -1, Dealer_self: 7 },
    ]);
    const objects = table.rows.map((r) => ({ date: r[0], name: r[1], net: r[5] }));
    expect(run({ ...base, of: { "@result": "t", path: "" }, columns: undefined }, objects)).toEqual(
      run(base),
    );
    expect(run({ ...base, value: "nope" })).toContain("columns 裡沒有 nope");
    expect(run({ ...base, columns: undefined })).toContain("列是陣列時要給 columns");
    expect(run({ "@calc": "pivot", of, columns, key: "date" })).toContain(
      "pivot 要有 key、by 與 value",
    );
    const evil = { columns: table.columns, rows: [["2026-12-01", "__proto__", "x", 1, 0, 1]] };
    expect(run(base, evil)).toContain("__proto__ 不能當欄位名");
    expect(
      run({ ...base, columns: undefined, of: { "@result": "t", path: "" }, key: "__proto__" }, []),
    ).toContain("key __proto__ 不能當欄位名");
  });

  test("what cannot be read says why; a calculation using itself ends", () => {
    expect(resolved({ x: { "@result": "nope", path: "" } })).toContain("找不到 nope");
    expect(resolved({ x: { "@result": "r1", path: "/none" } })).toContain("r1 的結果裡沒有 /none");
    expect(resolved({ x: { "@calc": "sum", of: { "@path": "/x" } } })).toContain("用到自己");
  });

  test("the whitelist's values: change, sign, flat, formats", () => {
    expect(calc("change", [1, 2, 4])).toBe(2);
    expect(calc("changePercent", [4, 0, 2], { back: 2 })).toBe(-50);
    expect(calc("sum", [1, null, 2])).toBe(3);
    expect(calc("average", ["a"])).toBeNull();
    expect(trendOf(0.004)).toBe("flat");
    expect(trendOf(-1)).toBe("down");
    expect(formatValue(1.234, "percent")).toBe("+1.23%");
    expect(formatValue(-1.234, "percent")).toBe("−1.23%");
    expect(formatValue(1234567, "signed")).toStartWith("+");
  });
});

// A 1 MiB result named again and again: every copy used to be built, then written out whole
// before the size check, some 3.4 GB at 1,900 copies.
describe("resolveView: what it fills in counts against UI_VIEW_BYTES as it goes", () => {
  const big = { text: "x".repeat(UI_VIEW_BYTES - 64) };
  const named = (n: number) => ({
    components: [{ id: "root", component: "Divider" }],
    dataModel: { all: Array.from({ length: n }, () => ({ "@result": "c1", path: "" })) },
  });

  test("the second copy of a 1 MiB result is refused, before any is written out", () => {
    const read = readViewInput(named(1900), seen);
    if (!read.ok) throw new Error(read.problem);
    let reads = 0;
    const before = process.memoryUsage().rss;
    const r = resolveView(read.view, () => {
      reads++;
      return { ok: true, json: big };
    });
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.problem).toContain(`填入的資料超過 ${UI_VIEW_BYTES} 位元組`);
    expect(r.ok ? "" : r.problem).toContain("/all/1：");
    expect(reads).toBe(2);
    expect(process.memoryUsage().rss - before).toBeLessThan(200 * 1024 * 1024);
  });

  test("one copy fits; pivot and each count too", () => {
    const read = readViewInput(named(1), seen);
    if (!read.ok) throw new Error(read.problem);
    expect(resolveView(read.view, () => ({ ok: true, json: big })).ok).toBe(true);
    const rows = Array.from({ length: 20_000 }, (_, i) => ({ d: `k${i}`, n: "a", v: i }));
    const pivot = readViewInput(
      {
        components: [{ id: "root", component: "Divider" }],
        dataModel: {
          a: { "@result": "c1", path: "/rows" },
          b: { "@calc": "pivot", of: { "@path": "/a" }, key: "d", by: "n", value: "v" },
        },
      },
      seen,
    );
    if (!pivot.ok) throw new Error(pivot.problem);
    const r = resolveView(pivot.view, () => ({ ok: true, json: { rows } }));
    expect(r.ok ? "" : r.problem).toStartWith("/b：填入的資料超過");
  });

  // each copies every item of a list read by @path: 1,100 of them came to some 2 GB.
  const eaches = (n: number, set: object) => ({
    components: [{ id: "root", component: "Divider" }],
    dataModel: {
      a: { "@result": "c1", path: "" },
      ...Object.fromEntries(
        Array.from({ length: n }, (_, i) => [
          `e${i}`,
          { "@calc": "each", of: { "@path": "/a" }, set },
        ]),
      ),
    },
  });
  const list = [{ t: "x".repeat(UI_VIEW_BYTES * 0.6), l: ["a"] }];

  test("each counts the list it copies: 1,100 of one big list are refused at the first", () => {
    const before = process.memoryUsage().rss;
    for (const set of [{}, { n: { calc: "count", of: "l" } }]) {
      const r = resolveView(eaches(1100, set) as Parameters<typeof resolveView>[0], () => ({
        ok: true,
        json: list,
      }));
      expect(r.ok ? "" : r.problem).toStartWith("/e0：填入的資料超過");
    }
    expect(process.memoryUsage().rss - before).toBeLessThan(200 * 1024 * 1024);
  });

  // The review's reproduction, for each node that fills in a value: last, first, min and max hand
  // back what they read by @path.
  const long = "x".repeat(UI_VIEW_BYTES * 0.6);
  const rows = Array.from({ length: 8000 }, (_, i) => ({ d: `k${i}`, n: "a", v: i }));
  const kinds: [string, unknown, () => unknown][] = [
    ["@result", { t: long }, () => ({ "@result": "c1", path: "" })],
    [
      "each",
      [{ t: long, l: ["a"] }],
      () => ({ "@calc": "each", of: { "@path": "/a" }, set: { n: { calc: "count", of: "l" } } }),
    ],
    [
      "pivot",
      { rows },
      () => ({ "@calc": "pivot", of: { "@path": "/a/rows" }, key: "d", by: "n", value: "v" }),
    ],
    ...(["last", "first", "min", "max"] as const).map((op): [string, unknown, () => unknown] => [
      op,
      [long],
      () => ({ "@calc": op, of: { "@path": "/a" } }),
    ]),
  ];
  test.each(kinds)(
    "%s: 1,100 nodes over one large result are refused in resolveView",
    (_, json, node) => {
      const view = (n: number) => ({
        components: [{ id: "root", component: "Divider" }],
        dataModel: {
          a: { "@result": "c1", path: "" },
          ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`n${i}`, node()])),
        },
      });
      const one = readViewInput(view(1), seen);
      if (!one.ok) throw new Error(one.problem);
      const before = process.memoryUsage().rss;
      const r = resolveView(view(1100) as Parameters<typeof resolveView>[0], () => ({
        ok: true,
        json,
      }));
      expect(r.ok ? "" : r.problem).toMatch(/^\/n\d+\S*：填入的資料超過/);
      expect(process.memoryUsage().rss - before).toBeLessThan(200 * 1024 * 1024);
    },
  );

  test("each with an empty set is refused when read", () => {
    const read = readViewInput(eaches(1, {}), seen);
    expect(read.ok ? "" : read.problem).toContain("each 的 set 至少要有一項");
    const one = readViewInput(eaches(1, { n: { calc: "count", of: "l" } }), seen);
    if (!one.ok) throw new Error(one.problem);
    const small = [{ t: "x".repeat(UI_VIEW_BYTES * 0.4), l: ["a"] }];
    expect(resolveView(one.view, () => ({ ok: true, json: small })).ok).toBe(true);
  });
});
