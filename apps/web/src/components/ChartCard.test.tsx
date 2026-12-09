// @vitest-environment jsdom
import type { ServerMessage, WireItem } from "@tars/protocol";
import { act } from "react";
import { afterEach, expect, test } from "vite-plus/test";
import { App } from "../App.tsx";
import { render } from "../render.ts";
import { CHART_VALUE_ABS, CHART_VALUE_MIN } from "@tars/protocol";
import { initial, type State } from "../state.ts";
import { inScroller, server, socketHarness } from "../testing.ts";
import { niceTicks, scaleFor } from "./ChartCard.tsx";
import sample from "./institutional-chart.sample.json";
import { Thread as Rows } from "./Thread.tsx";

const Thread = (props: Parameters<typeof Rows>[0]) => inScroller(<Rows {...props} />);

afterEach(() => {
  document.body.innerHTML = "";
});

const T = "turn-00000001";
const CALL = "call-chart-0001";

function items(over: { input?: string; truncated?: boolean; status?: string | null }): WireItem[] {
  const list: WireItem[] = [
    {
      seq: 1,
      turn: T,
      kind: "tool_call",
      callId: CALL,
      name: "chart_show",
      input: over.input ?? JSON.stringify(sample),
      truncated: over.truncated ?? false,
    },
  ];
  if (over.status !== null)
    list.push({
      seq: 2,
      turn: T,
      kind: "tool_result",
      callId: CALL,
      status: over.status ?? "done",
      text: "已在網頁顯示圖表。",
      truncated: false,
    });
  return list;
}

const state = (list: WireItem[]) =>
  ({ ...initial, connection: "open", conv: "conv-1", items: list }) satisfies State;

async function draw(list: WireItem[]) {
  const { root } = await render(<Thread state={state(list)} />);
  return root;
}

const legend = (root: HTMLElement) =>
  [...root.querySelectorAll(".chart-legend li")].map((li) => li.textContent);

test("a chart_show call is a chart in a frame the model cannot draw, with its legend and unit", async () => {
  const root = await draw(items({}));
  const figure = root.querySelector("figure.chart-card");
  expect(figure?.querySelector(".chart-head")?.textContent).toBe("圖表（由 TARS 產生）");
  expect(figure?.querySelector("figcaption")?.textContent).toBe(sample.title);
  expect(legend(root)).toEqual(["外資", "投信", "自營商"]);
  expect(figure?.querySelector(".chart-unit")?.textContent).toBe("單位：億元");
  const svg = figure?.querySelector("svg[role=img]");
  expect(svg?.getAttribute("aria-label")).toBe(`${sample.title}，折線圖，數值見表格`);
  const paths = [...(svg?.querySelectorAll(".chart-line path") ?? [])];
  expect(paths).toHaveLength(3);
  expect(new Set(paths.map((p) => p.getAttribute("stroke-dasharray"))).size).toBe(3);
  expect(svg?.querySelectorAll(".chart-line > :not(path)")).toHaveLength(60);
  const ticks = [...(svg?.querySelectorAll(".chart-grid text") ?? [])].map((t) => t.textContent);
  expect(ticks).toEqual(["-600", "-400", "-200", "0", "200", "400", "600", "800"]);
  expect(figure?.querySelector(".chart-zero")).not.toBeNull();
});

test("only shows: nothing to press, follow or type, and only the page's own words besides data", async () => {
  const root = await draw(items({}));
  const figure = root.querySelector("figure.chart-card")!;
  expect(figure.querySelectorAll("button, a, input, select, textarea, [tabindex]")).toHaveLength(0);
  expect(figure.querySelector("foreignObject, script, image, use")).toBeNull();
});

test("the numbers as a table for a screen reader, in the same unit", async () => {
  const root = await draw(items({}));
  const table = root.querySelector("figure.chart-card table.sr-only")!;
  expect(table.querySelector("caption")?.textContent).toBe(`${sample.title}（單位：億元）`);
  expect([...table.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual([
    "項目",
    "外資",
    "投信",
    "自營商",
  ]);
  const rows = [...table.querySelectorAll("tbody tr")];
  expect(rows).toHaveLength(20);
  const first = [...rows[0]!.children].map((c) => c.textContent);
  expect(first).toEqual(["11-09", "427.44", "70.44", "29.02"]);
});

const one = (values: (number | null)[], type = "line") =>
  JSON.stringify({
    title: "小數",
    type,
    labels: values.map((_, i) => `d${i}`),
    series: [{ name: "s", values }],
  });

const tickText = (root: HTMLElement) =>
  [...root.querySelectorAll(".chart-grid text")].map((t) => t.textContent);
const cells = (root: HTMLElement) =>
  [...root.querySelectorAll("tbody td")].map((t) => t.textContent);

test("small values keep their digits: ticks as fine as their step, the table as given", async () => {
  const cases: [(number | null)[], string[], string[]][] = [
    [
      [0.0001, 0.0002],
      ["0.00010", "0.00012", "0.00014", "0.00016", "0.00018", "0.00020"],
      ["0.0001", "0.0002"],
    ],
    [
      [1e-6],
      ["0.00000090", "0.00000095", "0.00000100", "0.00000105", "0.00000110", "0.00000115"],
      ["0.000001"],
    ],
    [
      [-0.25, 0.5, -0.125],
      ["-0.3", "-0.2", "-0.1", "0.0", "0.1", "0.2", "0.3", "0.4", "0.5"],
      ["-0.25", "0.5", "-0.125"],
    ],
    [
      [0.03, 0.03, 0.03],
      ["0.027", "0.028", "0.029", "0.030", "0.031", "0.032", "0.033"],
      ["0.03", "0.03", "0.03"],
    ],
  ];
  for (const [values, ticks, table] of cases) {
    const root = await draw(items({ input: one(values) }));
    expect(tickText(root)).toEqual(ticks);
    expect(cells(root)).toEqual(table);
    document.body.innerHTML = "";
  }
});

test("a bar chart: a group per label, negatives below the zero line, bars told apart by fill", async () => {
  const root = await draw(items({ input: JSON.stringify({ ...sample, type: "bar" }) }));
  const svg = root.querySelector("figure.chart-card svg[role=img]")!;
  expect(svg.getAttribute("aria-label")).toContain("長條圖");
  const groups = [...svg.querySelectorAll(".chart-bars")];
  expect(groups.map((g) => g.querySelectorAll("rect").length)).toEqual([20, 20, 20]);
  expect(groups.map((g) => g.querySelector("rect")?.getAttribute("fill"))).toEqual([
    "var(--fg)",
    expect.stringMatching(/^url\(#.+-hatch\)$/),
    "var(--fg-3)",
  ]);
  const zero = Number(svg.querySelector(".chart-zero")?.getAttribute("y1"));
  const foreign = [...groups[0]!.querySelectorAll("rect")];
  sample.series[0]!.values.forEach((value, i) => {
    const y = Number(foreign[i]!.getAttribute("y"));
    const h = Number(foreign[i]!.getAttribute("height"));
    if (value < 0) expect(y).toBeCloseTo(zero, 5);
    else expect(y + h).toBeCloseTo(zero, 5);
  });
  const swatches = [...root.querySelectorAll(".chart-legend svg rect")];
  expect(swatches.map((r) => r.getAttribute("fill"))).toEqual(
    groups.map((g) => g.querySelector("rect")?.getAttribute("fill")),
  );
});

test("a gap stays a gap: null splits the line and is said as no data", async () => {
  const gap = {
    ...sample,
    series: [
      { name: "外資", values: sample.series[0]!.values.map((v, i) => (i === 5 ? null : v)) },
    ],
  };
  const root = await draw(items({ input: JSON.stringify(gap) }));
  const d = root.querySelector(".chart-line path")?.getAttribute("d") ?? "";
  expect(d.match(/M/g)).toHaveLength(2);
  const cell = root.querySelectorAll("tbody tr")[5]?.querySelector("td")?.textContent;
  expect(cell).toBe("無資料");
});

test("drawn only once the local end reports it shown: not before, not when refused", async () => {
  for (const status of [null, "failed"]) {
    const root = await draw(items({ status }));
    expect(root.querySelector("figure")).toBeNull();
    expect(root.querySelector(".ui-form-fallback")).toBeNull();
    document.body.innerHTML = "";
  }
  expect((await draw(items({}))).querySelector("figure.chart-card")).not.toBeNull();
});

test("a shown chart cut short is read whole first; one the local end cannot give, or not allowed, is a line instead", async () => {
  const cut = items({ truncated: true });
  const loading = (await render(<Thread state={state(cut)} />)).root;
  expect(loading.querySelector("figure")).toBeNull();
  expect(loading.querySelector(".ui-form-fallback")?.textContent).toBe(
    "圖表資料較大，正在向本機端讀取完整內容…",
  );
  document.body.innerHTML = "";
  const whole = {
    ...state(cut),
    drawn: { byCall: { [CALL]: { kind: "ready", text: JSON.stringify(sample) } }, pending: {} },
  } satisfies State;
  expect(
    (await render(<Thread state={whole} />)).root.querySelector("figure.chart-card"),
  ).not.toBeNull();
  document.body.innerHTML = "";
  const none = {
    ...state(cut),
    drawn: { byCall: { [CALL]: { kind: "missing" } }, pending: {} },
  } satisfies State;
  const root = (await render(<Thread state={none} />)).root;
  expect(root.querySelector(".ui-form-fallback")?.textContent).toBe(
    "圖表內容不完整或格式不對，無法顯示。",
  );
  document.body.innerHTML = "";
  for (const over of [
    { input: "{not json" },
    { input: JSON.stringify({ ...sample, href: "https://x.example" }) },
  ]) {
    const root = await draw(items(over));
    expect(root.querySelector("figure")).toBeNull();
    expect(root.querySelector(".ui-form-fallback")?.textContent).toBe(
      "圖表內容不完整或格式不對，無法顯示。",
    );
    document.body.innerHTML = "";
  }
});

async function reopen(status: string | null) {
  const h = socketHarness();
  const r = await render(<App socket={h.socket} now={h.now} />);
  await act(async () => h.last().ready());
  const receive = (m: ServerMessage) => act(async () => h.last().receive(m));
  const conv = "0a1b2c3d-0000-4000-8000-00000000000a";
  await receive(server("relay.status", { online: true, localSince: 1 }));
  await receive(
    server("conv.list.result", {
      convs: [{ id: conv, title: "三大法人", provider: "anthropic", model: "m", updatedAt: 1 }],
    }),
  );
  await act(async () => r.root.querySelector<HTMLButtonElement>(".side-bar .conv")?.click());
  await receive(
    server(
      "conv.snapshot",
      {
        epoch: "epoch-1",
        more: true,
        items: [
          ...items({ status }),
          {
            seq: 3,
            turn: T,
            kind: "assistant",
            text: "畫好了。",
            truncated: false,
            state: "complete",
          },
        ],
      },
      { conv },
    ),
  );
  return r;
}

test("a reloaded page draws it from the snapshot; a call there without its result is not drawn", async () => {
  const shown = await reopen("done");
  expect(shown.root.querySelector("figure.chart-card figcaption")?.textContent).toBe(sample.title);
  shown.unmount();
  document.body.innerHTML = "";
  const pending = await reopen(null);
  expect(pending.root.querySelector("figure.chart-card")).toBeNull();
  pending.unmount();
});

test("ticks step by 1, 2 or 5 and cover the data; amounts read in 萬 or 億", () => {
  expect(niceTicks(-6.7e10, 6.2e10)).toEqual([
    -8e10, -6e10, -4e10, -2e10, 0, 2e10, 4e10, 6e10, 8e10,
  ]);
  expect(niceTicks(0, 7)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  expect(niceTicks(0, 9)).toEqual([0, 2, 4, 6, 8, 10]);
  expect(niceTicks(5, 5)).toEqual(
    [4.4, 4.6, 4.8, 5, 5.2, 5.4, 5.6].map((v) => expect.closeTo(v, 9)),
  );
  expect(scaleFor([0, 2e10])).toEqual({ div: 1e8, word: "億" });
  expect(scaleFor([-5e4, 0])).toEqual({ div: 1e4, word: "萬" });
  expect(scaleFor([0, 9999])).toEqual({ div: 1, word: "" });
});

function acceptedValue(next: () => number): number {
  const r = next();
  if (r < 0.05) return 0;
  const edge = [
    CHART_VALUE_MIN,
    CHART_VALUE_ABS,
    CHART_VALUE_ABS - 0.125,
    CHART_VALUE_MIN * 1.0000001,
  ];
  const mag =
    r < 0.25
      ? edge[Math.floor(next() * edge.length)]!
      : 10 **
        (Math.log10(CHART_VALUE_MIN) +
          next() * (Math.log10(CHART_VALUE_ABS) - Math.log10(CHART_VALUE_MIN)));
  return Math.min(CHART_VALUE_ABS, Math.max(CHART_VALUE_MIN, mag)) * (next() < 0.5 ? -1 : 1);
}

test("for any range readChart allows, ticks are few, finite, increasing and cover it", () => {
  let seed = 0x5eed;
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let n = 0; n < 20000; n++) {
    const a = acceptedValue(next);
    const b = n % 3 === 0 ? a : n % 3 === 1 ? acceptedValue(next) : a * (1 + next() * 1e-9);
    const lo = Math.min(a, b, ...(n % 2 === 0 ? [0] : []));
    const hi = Math.max(a, b, ...(n % 2 === 0 ? [0] : []));
    const ticks = niceTicks(lo, hi);
    const at = `niceTicks(${lo}, ${hi}) = [${ticks.join(", ")}]`;
    expect(ticks.length, at).toBeGreaterThanOrEqual(2);
    expect(ticks.length, at).toBeLessThanOrEqual(11);
    expect(ticks.every(Number.isFinite), at).toBe(true);
    expect(
      ticks.every((t, i) => i === 0 || t > ticks[i - 1]!),
      at,
    ).toBe(true);
    const step = ticks[1]! - ticks[0]!;
    expect(ticks[0]! - lo, at).toBeLessThanOrEqual(step * 1e-9);
    expect(hi - ticks.at(-1)!, at).toBeLessThanOrEqual(step * 1e-9);
  }
});

test("a range readChart refuses still ends, with two distinct ticks", () => {
  for (const [lo, hi] of [
    [5e-324, 5e-324],
    [0, 5e-324],
    [-5e-324, 5e-324],
    [1e-7, 1e-7],
  ] as const) {
    const ticks = niceTicks(lo, hi);
    expect(ticks.length).toBeGreaterThanOrEqual(2);
    expect(ticks[0]).toBeLessThan(ticks.at(-1)!);
    expect(ticks.every(Number.isFinite)).toBe(true);
  }
});
