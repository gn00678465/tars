import type { StockView } from "./view.ts";

export type VegaLiteSpec = Readonly<Record<string, unknown>>;

const x = {
  field: "d",
  type: "temporal",
  timeUnit: "utcyearmonthdate",
  title: null,
} as const;

function described(s: StockView) {
  const closes = s.points.map((p) => p.c);
  const first = s.points[0];
  const last = s.points.at(-1);
  return `${s.symbol} ${s.name} 收盤價，${first?.d ?? ""} 至 ${last?.d ?? ""}，最低 ${Math.min(...closes)}、最高 ${Math.max(...closes)}、最新 ${s.price}`;
}

export function sparkSpec(s: StockView): VegaLiteSpec {
  return {
    description: described(s),
    width: "container",
    height: 44,
    autosize: { type: "fit", contains: "padding" },
    padding: 2,
    background: null,
    config: { view: { stroke: null }, aria: false },
    data: { values: s.points },
    mark: { type: "line", strokeWidth: 1.6, point: s.points.length <= 5, interpolate: "linear" },
    encoding: {
      x: { ...x, axis: null },
      y: { field: "c", type: "quantitative", scale: { zero: false }, axis: null },
    },
  };
}

export function detailSpec(s: StockView): VegaLiteSpec {
  const y = { field: "c", type: "quantitative", scale: { zero: false }, title: null } as const;
  return {
    description: described(s),
    width: "container",
    height: 220,
    autosize: { type: "fit", contains: "padding" },
    background: null,
    config: {
      view: { stroke: null },
      aria: false,
      axis: { labelFontSize: 11, grid: true, tickCount: 5, domain: false, ticks: false },
    },
    data: { values: s.points },
    encoding: {
      x: { ...x, axis: { format: "%m/%d", labelAngle: 0, labelOverlap: true, title: null } },
    },
    layer: [
      {
        mark: { type: "area", opacity: 0.14 },
        encoding: { y, y2: { datum: Math.min(...s.points.map((p) => p.c)) } },
      },
      {
        mark: { type: "line", strokeWidth: 2, point: s.points.length <= 12 },
        encoding: { y },
      },
    ],
  };
}
