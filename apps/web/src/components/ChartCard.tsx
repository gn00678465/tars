import { type Chart, readChart } from "@tars/protocol";
import { type ReactNode, useId, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { DrawnText } from "../drawn/state.ts";

/**
 * Colour on this page is a state, and a green or orange series would read as good or bad, so
 * series keep to the neutral foreground steps and differ by dash, marker and bar fill.
 */
const STYLES = [
  { color: "var(--fg)", dash: undefined, marker: "circle", bar: "solid" },
  { color: "var(--fg-2)", dash: "6 4", marker: "square", bar: "hatch" },
  { color: "var(--fg-3)", dash: "1 4", marker: "triangle", bar: "solid" },
  { color: "var(--fg)", dash: "10 4 2 4", marker: "diamond", bar: "hollow" },
] as const;
type Style = (typeof STYLES)[number];

const FONT = 12;
const FALLBACK_WIDTH = 640;

function chartOf(text: string): Chart | undefined {
  try {
    const read = readChart(JSON.parse(text));
    return read.ok ? read.chart : undefined;
  } catch {
    return undefined;
  }
}

export function niceTicks(lo: number, hi: number, count = 5): number[] {
  const pad = lo < hi ? 0 : lo === 0 ? 1 : Math.abs(lo) / 10;
  // Keep the span well above a double's resolution at this magnitude, or neighbouring ticks round
  // to the same value.
  const span = Math.max(hi - lo + 2 * pad, Math.max(Math.abs(lo), Math.abs(hi)) * 1e-12);
  const rough = span / count;
  const pow = 10 ** Math.floor(Math.log10(rough));
  const f = rough / pow;
  const step = (f >= 7.5 ? 10 : f >= 3.5 ? 5 : f >= 1.5 ? 2 : 1) * pow;
  if (!(step > 0 && Number.isFinite(step))) return [lo - 1, hi + 1];
  const first = Math.floor((lo - pad) / step);
  const last = Math.max(Math.ceil((hi + pad) / step), first + 1);
  return Array.from({ length: last - first + 1 }, (_, i) => (first + i) * step);
}

const decimals = (step: number) => Math.max(0, -Math.floor(Math.log10(step) + 1e-9));

export function scaleFor(ticks: readonly number[]): { div: number; word: string } {
  const top = Math.max(...ticks.map(Math.abs));
  if (top >= 1e8) return { div: 1e8, word: "億" };
  if (top >= 1e4) return { div: 1e4, word: "萬" };
  return { div: 1, word: "" };
}

const format = (digits: number) =>
  new Intl.NumberFormat("zh-TW", { minimumFractionDigits: digits, maximumFractionDigits: digits });

// Fifteen significant digits drop the float noise dividing by 萬 or 億 leaves, e.g. 1.11 / 1e4 is
// 0.00011100000000000001.
const valueText = new Intl.NumberFormat("zh-TW", { maximumSignificantDigits: 15 });

const CHARS = /./gsu;
const WIDE = /[\u{2e80}-\u{10ffff}]/gu;

/** Mono at FONT px: from the CJK radicals (U+2E80) up a character is a full em, else 0.6 em. */
const textWidth = (s: string) =>
  FONT * (0.6 * (s.match(CHARS)?.length ?? 0) + 0.4 * (s.match(WIDE)?.length ?? 0));

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(FALLBACK_WIDTH);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    const take = (w: number) => setWidth(w > 0 ? Math.round(w) : FALLBACK_WIDTH);
    take(el.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([entry]) => take(entry?.contentRect.width ?? 0));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, width };
}

/** In a frame the model cannot draw. Display only: nothing goes back to the local end. */
export default function ChartCard({ input, step }: { input: DrawnText; step: ReactNode }) {
  const text = input.kind === "text" ? input.text : undefined;
  const chart = useMemo(() => (text === undefined ? undefined : chartOf(text)), [text]);
  if (input.kind === "loading")
    return (
      <>
        <p className="ui-form-fallback">圖表資料較大，正在向本機端讀取完整內容…</p>
        {step}
      </>
    );
  if (chart === undefined)
    return (
      <>
        <p className="ui-form-fallback">圖表內容不完整或格式不對，無法顯示。</p>
        {step}
      </>
    );
  return <Figure chart={chart} />;
}

function Figure({ chart }: { chart: Chart }) {
  const id = useId();
  const { ref, width } = useWidth();
  const values = chart.series.flatMap((s) => s.values.filter((v) => v !== null));
  const lo = Math.min(...values, ...(chart.type === "bar" ? [0] : []));
  const hi = Math.max(...values, ...(chart.type === "bar" ? [0] : []));
  const ticks = niceTicks(lo, hi);
  const { div, word } = scaleFor(ticks);
  const step = (ticks[1] ?? 1) - (ticks[0] ?? 0);
  const tickText = format(decimals(step / div));
  const unit = `${word}${chart.unit ?? ""}`;
  const cell = (v: number | null) => (v === null ? "無資料" : valueText.format(v / div));
  return (
    <figure className="chart-card" aria-labelledby={`${id}-title`}>
      <header className="chart-head">圖表（由 TARS 產生）</header>
      <figcaption className="chart-title" id={`${id}-title`}>
        {chart.title}
      </figcaption>
      <div className="chart-meta">
        <ul className="chart-legend">
          {chart.series.map((s, i) => (
            <li key={s.name}>
              <Swatch style={STYLES[i] ?? STYLES[0]} type={chart.type} pattern={`${id}-hatch`} />
              {s.name}
            </li>
          ))}
        </ul>
        {unit === "" ? null : <p className="chart-unit">單位：{unit}</p>}
      </div>
      <div className="chart-plot" ref={ref}>
        <Plot
          chart={chart}
          width={width}
          ticks={ticks}
          tick={(t) => tickText.format(t / div)}
          pattern={`${id}-hatch`}
        />
      </div>
      <table className="sr-only">
        <caption>
          {chart.title}
          {unit === "" ? "" : `（單位：${unit}）`}
        </caption>
        <thead>
          <tr>
            <th scope="col">項目</th>
            {chart.series.map((s) => (
              <th scope="col" key={s.name}>
                {s.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {chart.labels.map((label, i) => (
            <tr key={i}>
              <th scope="row">{label}</th>
              {chart.series.map((s) => (
                <td key={s.name}>{cell(s.values[i] ?? null)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

function Plot({
  chart,
  width,
  ticks,
  tick,
  pattern,
}: {
  chart: Chart;
  width: number;
  ticks: readonly number[];
  tick: (t: number) => string;
  pattern: string;
}) {
  const height = width < 480 ? 220 : 260;
  const tickLabels = ticks.map(tick);
  const left = Math.max(...tickLabels.map(textWidth)) + 10;
  const top = 10;
  const bottom = height - FONT * 2;
  const right = width - 8;
  const n = chart.labels.length;
  const band = (right - left) / n;
  const x = (i: number) => left + band * (i + 0.5);
  const lo = ticks[0] ?? 0;
  const hi = ticks.at(-1) ?? 1;
  const y = (v: number) => bottom - ((v - lo) / (hi - lo)) * (bottom - top);
  const zero = lo <= 0 && hi >= 0 ? y(0) : undefined;

  const labelWidth = Math.max(...chart.labels.map(textWidth));
  const every = Math.max(
    1,
    Math.ceil(n / Math.max(1, Math.floor((right - left) / (labelWidth + 12)))),
  );
  const markers = band >= 10;

  return (
    <svg
      role="img"
      aria-label={`${chart.title}，${chart.type === "line" ? "折線圖" : "長條圖"}，數值見表格`}
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
    >
      <defs>
        <pattern
          id={pattern}
          width="5"
          height="5"
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(45)"
        >
          <line x1="0" y1="0" x2="0" y2="5" stroke="var(--fg-2)" strokeWidth="2" />
        </pattern>
      </defs>
      <g className="chart-grid">
        {ticks.map((t, i) => (
          <g key={t}>
            <line x1={left} x2={right} y1={y(t)} y2={y(t)} />
            <text x={left - 6} y={y(t)} textAnchor="end" dominantBaseline="middle">
              {tickLabels[i]}
            </text>
          </g>
        ))}
      </g>
      {zero === undefined ? null : (
        <line className="chart-zero" x1={left} x2={right} y1={zero} y2={zero} />
      )}
      <g className="chart-x">
        {chart.labels.map((label, i) => {
          if (i % every !== 0) return null;
          const half = textWidth(label) / 2;
          const at = Math.min(Math.max(x(i), half), width - half);
          return (
            <text key={i} x={at} y={height - 4} textAnchor="middle">
              {label}
            </text>
          );
        })}
      </g>
      {chart.type === "line"
        ? chart.series.map((s, k) => (
            <Line
              key={s.name}
              values={s.values}
              style={STYLES[k] ?? STYLES[0]}
              x={x}
              y={y}
              markers={markers}
            />
          ))
        : chart.series.map((s, k) => {
            const group = band * 0.8;
            const w = group / chart.series.length;
            const base = zero ?? bottom;
            return (
              <g key={s.name} className="chart-bars">
                {s.values.map((v, i) =>
                  v === null ? null : (
                    <rect
                      key={i}
                      x={x(i) - group / 2 + w * k + 0.5}
                      width={Math.max(1, w - 1)}
                      y={Math.min(y(v), base)}
                      height={Math.max(1, Math.abs(base - y(v)))}
                      {...barPaint(STYLES[k] ?? STYLES[0], pattern)}
                    />
                  ),
                )}
              </g>
            );
          })}
    </svg>
  );
}

function barPaint(style: Style, pattern: string) {
  switch (style.bar) {
    case "solid":
      return { fill: style.color };
    case "hatch":
      return { fill: `url(#${pattern})`, stroke: style.color, strokeWidth: 1 };
    case "hollow":
      return { fill: "var(--panel-solid)", stroke: style.color, strokeWidth: 1.5 };
  }
}

function Line({
  values,
  style,
  x,
  y,
  markers,
}: {
  values: readonly (number | null)[];
  style: Style;
  x: (i: number) => number;
  y: (v: number) => number;
  markers: boolean;
}) {
  let d = "";
  values.forEach((v, i) => {
    if (v === null) return;
    d += `${i > 0 && values[i - 1] !== null ? "L" : "M"}${x(i).toFixed(1)} ${y(v).toFixed(1)}`;
  });
  return (
    <g className="chart-line">
      <path
        d={d}
        fill="none"
        stroke={style.color}
        strokeWidth="2"
        strokeDasharray={style.dash}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {values.map((v, i) => {
        // A point with no neighbour draws no segment: its marker is all there is of it.
        const alone = values[i - 1] == null && values[i + 1] == null;
        return v === null || (!markers && !alone) ? null : (
          <Marker key={i} kind={style.marker} cx={x(i)} cy={y(v)} color={style.color} />
        );
      })}
    </g>
  );
}

function Marker({
  kind,
  cx,
  cy,
  color,
}: {
  kind: Style["marker"];
  cx: number;
  cy: number;
  color: string;
}) {
  const r = 3.5;
  switch (kind) {
    case "circle":
      return <circle cx={cx} cy={cy} r={r} fill={color} />;
    case "square":
      return <rect x={cx - r} y={cy - r} width={r * 2} height={r * 2} fill={color} />;
    case "triangle":
      return (
        <polygon
          points={`${cx},${cy - r - 0.5} ${cx + r},${cy + r} ${cx - r},${cy + r}`}
          fill={color}
        />
      );
    case "diamond":
      return (
        <polygon
          points={`${cx},${cy - r - 1} ${cx + r + 1},${cy} ${cx},${cy + r + 1} ${cx - r - 1},${cy}`}
          fill="var(--panel-solid)"
          stroke={color}
          strokeWidth="1.5"
        />
      );
  }
}

function Swatch({ style, type, pattern }: { style: Style; type: Chart["type"]; pattern: string }) {
  return (
    <svg aria-hidden="true" width="28" height="12" viewBox="0 0 28 12">
      {type === "line" ? (
        <>
          <line
            x1="1"
            x2="27"
            y1="6"
            y2="6"
            stroke={style.color}
            strokeWidth="2"
            strokeDasharray={style.dash}
            strokeLinecap="round"
          />
          <Marker kind={style.marker} cx={14} cy={6} color={style.color} />
        </>
      ) : (
        <rect x="7" y="1" width="14" height="10" {...barPaint(style, pattern)} />
      )}
    </svg>
  );
}
