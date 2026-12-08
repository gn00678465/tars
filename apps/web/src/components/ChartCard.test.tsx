// @vitest-environment jsdom
import type { ServerMessage, WireItem } from "@tars/protocol";
import { act } from "react";
import { afterEach, expect, test } from "vite-plus/test";
import { App } from "../App.tsx";
import { render } from "../render.ts";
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
  const v = (i: number) => (sample.series[i]!.values[0]! / 1e8).toFixed(2);
  expect(first).toEqual(["11-09", v(0), v(1), v(2)]);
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

test("a chart the local end refused is a step only; one cut short or not allowed is a line", async () => {
  expect((await draw(items({ status: "failed" }))).querySelector("figure")).toBeNull();
  for (const over of [
    { truncated: true },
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

test("a reloaded page draws it from the snapshot, even when its result is beyond the snapshot", async () => {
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
          ...items({ status: null }),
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
  expect(r.root.querySelector("figure.chart-card figcaption")?.textContent).toBe(sample.title);
  r.unmount();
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
