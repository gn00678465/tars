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
