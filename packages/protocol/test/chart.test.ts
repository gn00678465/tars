import { describe, expect, test } from "bun:test";
import {
  CHART_LABEL_CHARS,
  CHART_NAME_CHARS,
  CHART_POINTS,
  CHART_SERIES,
  CHART_TITLE_CHARS,
  CHART_UNIT_CHARS,
  CHART_VALUE_ABS,
  CHART_VALUE_MIN,
  readChart,
} from "../src/chart.ts";
import { utf8Bytes } from "../src/bytes.ts";
import { TOOL_TEXT_BYTES } from "../src/limits.ts";

const days = (n: number) =>
  Array.from({ length: n }, (_, i) => `12-${String(i + 1).padStart(2, "0")}`);

const sample = () => ({
  title: "三大法人買賣超",
  type: "line",
  labels: days(20),
  series: [
    { name: "外資", values: days(20).map((_, i) => (i % 2 === 0 ? 1 : -1) * 3.2e10) },
    { name: "投信", values: days(20).map(() => 4.1e9) },
    { name: "自營商", values: days(20).map((_, i) => (i === 3 ? null : -1.5e9)) },
  ],
  unit: "元",
});

const problem = (input: unknown) => {
  const r = readChart(input);
  return r.ok ? undefined : r.problem;
};

describe("readChart: what a chart_show chart may hold", () => {
  test("the sample is read as it is, nulls included", () => {
    const r = readChart(sample());
    expect(r).toEqual({ ok: true, chart: sample() as never });
  });

  test("line and bar only", () => {
    expect(problem({ ...sample(), type: "bar" })).toBeUndefined();
    expect(problem({ ...sample(), type: "pie" })).toStartWith("type：");
  });

  test("no key beyond the five: no markup, link or event can ride along", () => {
    for (const extra of [{ html: "<b>x</b>" }, { href: "https://x" }, { onClick: "x" }])
      expect(problem({ ...sample(), ...extra })).toContain("Unrecognized key");
    expect(
      problem({ ...sample(), series: [{ ...sample().series[0], url: "https://x" }] }),
    ).toContain("Unrecognized key");
    expect(problem(JSON.parse(`{"__proto__":{},${JSON.stringify(sample()).slice(1)}`))).toContain(
      "__proto__",
    );
  });

  test("series: one to CHART_SERIES, names unique", () => {
    const one = { ...sample(), series: sample().series.slice(0, 1) };
    expect(problem(one)).toBeUndefined();
    expect(problem({ ...sample(), series: [] })).toStartWith("series：");
    const four = [...sample().series, { name: "合計", values: days(20).map(() => 1) }];
    expect(four).toHaveLength(CHART_SERIES);
    expect(problem({ ...sample(), series: four })).toBeUndefined();
    const five = [...four, { name: "第五", values: days(20).map(() => 1) }];
    expect(problem({ ...sample(), series: five })).toStartWith("series：");
    const twin = [sample().series[0], { ...sample().series[1], name: "外資" }];
    expect(problem({ ...sample(), series: twin })).toBe("series.1.name：數列名稱重複");
  });

  test("points: one to CHART_POINTS, every series as long as the labels", () => {
    const at = (n: number) => ({
      ...sample(),
      labels: days(n).map((_, i) => `d${i}`),
      series: [{ name: "外資", values: Array.from({ length: n }, () => 1) }],
    });
    expect(problem(at(1))).toBeUndefined();
    expect(problem(at(CHART_POINTS))).toBeUndefined();
    expect(problem(at(CHART_POINTS + 1))).toStartWith("labels：");
    expect(problem(at(0))).toStartWith("labels：");
    const short = { ...sample(), series: [{ name: "外資", values: [1, 2] }] };
    expect(problem(short)).toBe("series.0.values：有 2 個值，labels 有 20 個，要一樣多");
  });

  test("strings: none empty, each within its limit", () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ title: "題".repeat(CHART_TITLE_CHARS) }, ""],
      [{ title: "題".repeat(CHART_TITLE_CHARS + 1) }, "title"],
      [{ title: "  " }, "title"],
      [{ unit: "億".repeat(CHART_UNIT_CHARS) }, ""],
      [{ unit: "億".repeat(CHART_UNIT_CHARS + 1) }, "unit"],
      [{ unit: "" }, "unit"],
      [{ labels: [...days(19), "x".repeat(CHART_LABEL_CHARS)] }, ""],
      [{ labels: [...days(19), "x".repeat(CHART_LABEL_CHARS + 1)] }, "labels.19"],
      [{ series: [{ name: "名".repeat(CHART_NAME_CHARS), values: days(20).map(() => 1) }] }, ""],
      [
        { series: [{ name: "名".repeat(CHART_NAME_CHARS + 1), values: days(20).map(() => 1) }] },
        "series.0.name",
      ],
    ];
    for (const [over, at] of cases) {
      const p = problem({ ...sample(), ...over });
      if (at === "") expect(p).toBeUndefined();
      else expect(p).toStartWith(`${at}：`);
    }
    const { unit: _, ...noUnit } = sample();
    expect(problem(noUnit)).toBeUndefined();
  });

  test("values: 0 or a magnitude from CHART_VALUE_MIN to CHART_VALUE_ABS, or null; at least one number", () => {
    const one = (v: unknown) => ({
      ...sample(),
      labels: ["a"],
      series: [{ name: "x", values: [v] }],
    });
    expect(problem(one(CHART_VALUE_ABS))).toBeUndefined();
    expect(problem(one(-CHART_VALUE_ABS))).toBeUndefined();
    expect(problem(one(CHART_VALUE_ABS * 10))).toStartWith("series.0.values.0：");
    for (const ok of [0, CHART_VALUE_MIN, -CHART_VALUE_MIN, 0.0001, -0.0002])
      expect(problem(one(ok))).toBeUndefined();
    for (const tiny of [5e-324, -5e-324, 1e-7, -1e-7, CHART_VALUE_MIN * 0.999])
      expect(problem(one(tiny))).toBe(
        `series.0.values.0：不是 0 的值，絕對值至少 ${CHART_VALUE_MIN}`,
      );
    expect(problem(one("12"))).toStartWith("series.0.values.0：");
    expect(problem(one(Number.NaN))).toStartWith("series.0.values.0：");
    expect(problem(one(null))).toBe("series：沒有任何數值");
  });

  test("the largest input the limits allow fits TOOL_TEXT_BYTES; anything over is refused first", () => {
    const labels = Array.from({ length: CHART_POINTS }, (_, i) =>
      `${i}`.padEnd(CHART_LABEL_CHARS, "日"),
    );
    const largest = {
      title: "題".repeat(CHART_TITLE_CHARS),
      type: "bar",
      labels,
      series: ["甲", "乙", "丙", "丁"].map((c) => ({
        name: c.repeat(CHART_NAME_CHARS),
        values: labels.map(() => -1.2345678901234567e-6),
      })),
      unit: "元".repeat(CHART_UNIT_CHARS),
    };
    expect(utf8Bytes(JSON.stringify(largest))).toBeLessThan(TOOL_TEXT_BYTES);
    expect(problem(largest)).toBeUndefined();
    const over = { ...largest, title: "x".repeat(TOOL_TEXT_BYTES) };
    expect(problem(over)).toBe(`輸入超過 ${TOOL_TEXT_BYTES} 位元組`);
  });

  test("anything that is not an object is refused, not thrown", () => {
    for (const v of [undefined, null, 1, "x", [], [sample()]]) expect(problem(v)).toBeDefined();
  });
});
