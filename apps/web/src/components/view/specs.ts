/** Fixed Vega-Lite templates: the model gives values and names, never any of this. */
export type VegaLiteSpec = Readonly<Record<string, unknown>>;

export interface Point {
  readonly d: string;
  readonly c: number;
}

const x = {
  field: "d",
  type: "temporal",
  timeUnit: "utcyearmonthdate",
  title: null,
} as const;

export function described(label: string, points: readonly Point[]): string {
  const values = points.map((p) => p.c);
  return `${label}，${points[0]?.d ?? ""} 至 ${points.at(-1)?.d ?? ""}，最低 ${Math.min(...values)}、最高 ${Math.max(...values)}、最新 ${values.at(-1) ?? ""}`;
}

export function sparkSpec(points: readonly Point[], description: string): VegaLiteSpec {
  return {
    description,
    width: "container",
    height: 44,
    autosize: { type: "fit", contains: "padding" },
    padding: 2,
    background: null,
    config: { view: { stroke: null }, aria: false },
    data: { values: points },
    mark: { type: "line", strokeWidth: 1.6, point: points.length <= 5, interpolate: "linear" },
    encoding: {
      x: { ...x, axis: null },
      y: { field: "c", type: "quantitative", scale: { zero: false }, axis: null },
    },
  };
}

export function detailSpec(points: readonly Point[], description: string): VegaLiteSpec {
  const y = { field: "c", type: "quantitative", scale: { zero: false }, title: null } as const;
  return {
    description,
    width: "container",
    height: 220,
    autosize: { type: "fit", contains: "padding" },
    background: null,
    config: {
      view: { stroke: null },
      aria: false,
      axis: { labelFontSize: 11, grid: true, tickCount: 5, domain: false, ticks: false },
    },
    data: { values: points },
    encoding: {
      x: { ...x, axis: { format: "%m/%d", labelAngle: 0, labelOverlap: true, title: null } },
    },
    layer: [
      {
        mark: { type: "area", opacity: 0.14 },
        encoding: { y, y2: { datum: Math.min(...points.map((p) => p.c)) } },
      },
      {
        mark: { type: "line", strokeWidth: 2, point: points.length <= 12 },
        encoding: { y },
      },
    ],
  };
}
