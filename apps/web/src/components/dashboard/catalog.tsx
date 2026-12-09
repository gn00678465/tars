/**
 * Written as a JSON Schema catalog document and loaded with Catalog.fromJson, as A2UI's own
 * vegachart catalog is: this chunk must not import zod (the page's is 4, A2UI's is 3).
 */
import { createComponentImplementation, type ReactCatalogComponent } from "@a2ui/react";
import { Catalog, type ComponentApi } from "@a2ui/web_core/v1_0";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import type { VegaLiteSpec } from "./specs.ts";
import type { EventView, StockView, Trend } from "./view.ts";

export const DASHBOARD_CATALOG_ID = "urn:tars:a2ui:dashboard:v1";

const ref = (def: string) => ({ $ref: `common_types.json#/$defs/${def}` });
const component = (name: string, props: Record<string, string>) => ({
  type: "object",
  properties: {
    component: { const: name },
    ...Object.fromEntries(Object.entries(props).map(([k, def]) => [k, ref(def)])),
  },
  required: ["component", ...Object.keys(props)],
});

const COMPONENTS = {
  DashboardRoot: component("DashboardRoot", {
    title: "DynamicString",
    asOf: "DynamicString",
    asOfFrom: "DynamicString",
    palette: "DynamicString",
    children: "ChildList",
  }),
  DashboardSummary: component("DashboardSummary", {
    stocks: "DynamicValue",
    upcoming: "DynamicValue",
    metric: "DynamicString",
  }),
  DashboardControls: component("DashboardControls", {
    stocks: "DynamicValue",
    market: "DynamicString",
    kind: "DynamicString",
    sort: "DynamicString",
    palette: "DynamicString",
  }),
  StockGrid: component("StockGrid", {
    stocks: "DynamicValue",
    market: "DynamicString",
    kind: "DynamicString",
    sort: "DynamicString",
    children: "ChildList",
  }),
  StockCard: component("StockCard", {
    stock: "DynamicValue",
    spark: "ComponentId",
    detail: "ComponentId",
  }),
  VegaChart: {
    type: "object",
    description: "Displays a Vega or Vega-Lite chart.",
    properties: {
      component: { const: "VegaChart" },
      spec: ref("DynamicValue"),
      height: ref("DynamicNumber"),
    },
    required: ["component", "spec"],
  },
};

const api = Catalog.fromJson(
  {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: DASHBOARD_CATALOG_ID,
    catalogId: DASHBOARD_CATALOG_ID,
    protocolVersion: "1.0",
    components: COMPONENTS,
    $defs: {
      anyComponent: {
        oneOf: Object.keys(COMPONENTS).map((n) => ({ $ref: `#/components/${n}` })),
        discriminator: { propertyName: "component" },
      },
      anyFunction: { not: {} },
    },
  },
  "1.0",
);

function apiOf(name: keyof typeof COMPONENTS): ComponentApi {
  const found = api.components.get(name);
  if (found === undefined) throw new Error(`the dashboard catalog has no ${name}`);
  return found;
}

export const MARKETS = ["all", "TW", "US"] as const;
export const KINDS = ["all", "stock", "etf"] as const;
export const SORTS = ["default", "1m-desc", "1m-asc", "1d-desc", "1d-asc", "symbol"] as const;
export const PALETTES = ["tw", "intl"] as const;
export const METRICS = ["1m", "1d"] as const;
export type Sort = (typeof SORTS)[number];

const MARKET_WORDS = { all: "全部", TW: "台股", US: "美股" } as const;
const KIND_WORDS = { all: "全部", stock: "個股", etf: "ETF" } as const;
const SORT_WORDS: Record<Sort, string> = {
  default: "預設順序",
  "1m-desc": "近 1 月漲幅：高到低",
  "1m-asc": "近 1 月跌幅：大到小",
  "1d-desc": "單日漲幅：高到低",
  "1d-asc": "單日跌幅：大到小",
  symbol: "代號",
};

function pick<T extends string>(choices: readonly T[], value: unknown): T {
  return choices.find((c) => c === value) ?? (choices[0] as T);
}

const stocksOf = (v: unknown): readonly StockView[] => (Array.isArray(v) ? v : []);
const eventsOf = (v: unknown): readonly EventView[] => (Array.isArray(v) ? v : []);

const by = (key: (s: StockView) => number | null, dir: 1 | -1) => (a: StockView, b: StockView) => {
  const x = key(a);
  const y = key(b);
  if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
  return (x - y) * dir;
};

export function visible(
  stocks: readonly StockView[],
  view: { market: string; kind: string; sort: Sort },
): number[] {
  const order: Record<Sort, ((a: StockView, b: StockView) => number) | undefined> = {
    default: undefined,
    "1m-desc": by((s) => s.change1m, -1),
    "1m-asc": by((s) => s.change1m, 1),
    "1d-desc": by((s) => s.change1d, -1),
    "1d-asc": by((s) => s.change1d, 1),
    symbol: (a, b) => a.symbol.localeCompare(b.symbol, "en"),
  };
  const cmp = order[view.sort];
  const kept = stocks
    .map((s, i) => ({ s, i }))
    .filter(
      ({ s }) =>
        (view.market === "all" || s.market === view.market) &&
        (view.kind === "all" || s.kind === view.kind),
    );
  return (cmp === undefined ? kept : kept.toSorted((a, b) => cmp(a.s, b.s))).map(({ i }) => i);
}

const priceText = (n: number, currency: string) =>
  `${currency === "USD" ? "US$" : "NT$"} ${n.toLocaleString("zh-TW", { maximumFractionDigits: 4 })}`;

const Change = ({ trend, text, label }: { trend: Trend; text: string; label: string }) => (
  <span className={`dash-change ${trend}`}>
    <span className="dash-change-label">{label}</span> {trend === "none" ? "資料不足" : text}
  </span>
);

const DashboardRoot = createComponentImplementation(
  apiOf("DashboardRoot"),
  ({ props, buildChild }) => {
    const id = useId();
    const kids = Array.isArray(props.children) ? props.children : [];
    const span =
      props.asOf === props.asOfFrom
        ? `資料截至 ${String(props.asOf)}`
        : `資料截至 ${String(props.asOf)}（各檔最後收盤日 ${String(props.asOfFrom)} 至 ${String(props.asOf)}）`;
    return (
      <section
        className={`dash palette-${pick(PALETTES, props.palette)}`}
        aria-labelledby={`${id}-title`}
      >
        <header className="dash-head">
          <p className="dash-by">儀表板（由 TARS 產生）</p>
          <h2 className="dash-title" id={`${id}-title`}>
            {String(props.title)}
          </h2>
          <p className="dash-asof">{span}</p>
        </header>
        {kids.map((k: unknown) =>
          typeof k === "string" ? <div key={k}>{buildChild(k)}</div> : null,
        )}
      </section>
    );
  },
);

const DashboardSummary = createComponentImplementation(apiOf("DashboardSummary"), ({ props }) => {
  const id = useId();
  const metric = pick(METRICS, props.metric);
  const key = (s: StockView) => (metric === "1m" ? s.change1m : s.change1d);
  const text = (s: StockView) => (metric === "1m" ? s.change1mText : s.change1dText);
  const trendOf = (s: StockView) => (metric === "1m" ? s.change1mTrend : s.change1dTrend);
  const stocks = stocksOf(props.stocks);
  const up = stocks
    .filter((s) => trendOf(s) === "up")
    .toSorted(by(key, -1))
    .slice(0, 3);
  const down = stocks
    .filter((s) => trendOf(s) === "down")
    .toSorted(by(key, 1))
    .slice(0, 3);
  const upcoming = eventsOf(props.upcoming).slice(0, 6);
  const row = (s: StockView) => (
    <li key={s.symbol}>
      <span className="dash-mover-name" title={`${s.symbol} ${s.name}`}>
        <span className="dash-sym">{s.symbol}</span> {s.name}
      </span>
      <span className={`dash-change ${trendOf(s)}`}>{text(s)}</span>
    </li>
  );
  return (
    <div className="dash-summary">
      <section aria-labelledby={`${id}-movers`} className="dash-panel">
        <div className="dash-panel-head">
          <h3 id={`${id}-movers`}>漲跌最大</h3>
          <div className="dash-seg" role="group" aria-label="漲跌期間">
            {METRICS.map((m) => (
              <button
                key={m}
                type="button"
                aria-pressed={metric === m}
                onClick={() => props.setMetric?.(m)}
              >
                {m === "1m" ? "近 1 月" : "單日"}
              </button>
            ))}
          </div>
        </div>
        <div className="dash-movers">
          <div>
            <h4>漲幅</h4>
            {up.length === 0 ? <p className="dash-none">沒有上漲的</p> : <ol>{up.map(row)}</ol>}
          </div>
          <div>
            <h4>跌幅</h4>
            {down.length === 0 ? <p className="dash-none">沒有下跌的</p> : <ol>{down.map(row)}</ol>}
          </div>
        </div>
      </section>
      <section aria-labelledby={`${id}-events`} className="dash-panel">
        <div className="dash-panel-head">
          <h3 id={`${id}-events`}>即將發布的財報與日程</h3>
        </div>
        {upcoming.length === 0 ? (
          <p className="dash-none">工具結果裡沒有今天以後的日程</p>
        ) : (
          <ul className="dash-events">
            {upcoming.map((e) => (
              <li key={`${e.symbol}-${e.date}-${e.label}`}>
                <time dateTime={e.date}>{e.date}</time>
                <span className="dash-sym">{e.symbol}</span>
                <span className="dash-tag">{e.kind}</span>
                {e.label}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
});

function Choices<T extends string>({
  legend,
  name,
  choices,
  value,
  word,
  count,
  onChange,
}: {
  legend: string;
  name: string;
  choices: readonly T[];
  value: T;
  word: (c: T) => string;
  count: (c: T) => number;
  onChange: ((v: T) => void) | undefined;
}) {
  return (
    <fieldset className="dash-seg">
      <legend className="sr-only">{legend}</legend>
      {choices.map((c) => (
        <label key={c}>
          <input
            type="radio"
            name={name}
            value={c}
            checked={value === c}
            onChange={() => onChange?.(c)}
          />
          <span>
            {word(c)}（{count(c)}）
          </span>
        </label>
      ))}
    </fieldset>
  );
}

const DashboardControls = createComponentImplementation(apiOf("DashboardControls"), ({ props }) => {
  const id = useId();
  const stocks = stocksOf(props.stocks);
  const palette = pick(PALETTES, props.palette);
  return (
    <div className="dash-controls" role="group" aria-label="篩選與排序">
      <Choices
        legend="市場"
        name={`${id}-market`}
        choices={MARKETS}
        value={pick(MARKETS, props.market)}
        word={(c) => MARKET_WORDS[c]}
        count={(c) => stocks.filter((s) => c === "all" || s.market === c).length}
        onChange={props.setMarket}
      />
      <Choices
        legend="類別"
        name={`${id}-kind`}
        choices={KINDS}
        value={pick(KINDS, props.kind)}
        word={(c) => KIND_WORDS[c]}
        count={(c) => stocks.filter((s) => c === "all" || s.kind === c).length}
        onChange={props.setKind}
      />
      <label className="dash-sort">
        <span>排序</span>
        <select
          value={pick(SORTS, props.sort)}
          onChange={(e) => props.setSort?.(pick(SORTS, e.target.value))}
        >
          {SORTS.map((s) => (
            <option key={s} value={s}>
              {SORT_WORDS[s]}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        className="dash-palette"
        aria-pressed={palette === "intl"}
        onClick={() => props.setPalette?.(palette === "tw" ? "intl" : "tw")}
      >
        {palette === "tw" ? "配色：台股（紅漲綠跌）" : "配色：國際（綠漲紅跌）"}
      </button>
    </div>
  );
});

const StockGrid = createComponentImplementation(apiOf("StockGrid"), ({ props, buildChild }) => {
  const stocks = stocksOf(props.stocks);
  const kids = new Map<number, { id: string; basePath?: string }>();
  for (const k of Array.isArray(props.children) ? props.children : []) {
    if (typeof k !== "object" || k === null) continue;
    const { id, basePath } = k as { id?: unknown; basePath?: unknown };
    const at = typeof basePath === "string" ? /\/(\d+)$/.exec(basePath)?.[1] : undefined;
    if (typeof id === "string" && at !== undefined)
      kids.set(Number(at), { id, ...(typeof basePath === "string" ? { basePath } : {}) });
  }
  const order = visible(stocks, {
    market: pick(MARKETS, props.market),
    kind: pick(KINDS, props.kind),
    sort: pick(SORTS, props.sort),
  });
  return (
    <>
      <p className="sr-only" aria-live="polite">
        顯示 {order.length} 檔，共 {stocks.length} 檔
      </p>
      {order.length === 0 ? (
        <p className="dash-none">沒有符合篩選的股票</p>
      ) : (
        <ul className="dash-grid">
          {order.map((i) => {
            const k = kids.get(i);
            return k === undefined ? null : (
              <li key={stocks[i]?.symbol ?? i}>{buildChild(k.id, k.basePath)}</li>
            );
          })}
        </ul>
      )}
    </>
  );
});

function Detail({ s, chart }: { s: StockView; chart: ReactNode }) {
  const range = s.range52w;
  const where =
    range === undefined || range.high === range.low
      ? undefined
      : Math.min(100, Math.max(0, ((s.price - range.low) / (range.high - range.low)) * 100));
  return (
    <div className="dash-detail">
      <div className="dash-detail-chart">{chart}</div>
      <table className="sr-only">
        <caption>
          {s.symbol} {s.name} 收盤價（{s.currency}）
        </caption>
        <thead>
          <tr>
            <th scope="col">日期</th>
            <th scope="col">收盤價</th>
          </tr>
        </thead>
        <tbody>
          {s.points.map((p) => (
            <tr key={p.d}>
              <th scope="row">{p.d}</th>
              <td>{p.c}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <dl className="dash-facts">
        <div>
          <dt>52 週區間</dt>
          <dd>
            {range === undefined ? (
              "工具結果沒有"
            ) : (
              <>
                {range.low} – {range.high}
                {where === undefined ? null : (
                  // Not <meter>: its bar takes the browser's green, which reads as a rise here.
                  <svg
                    className="dash-range"
                    viewBox="0 0 100 8"
                    preserveAspectRatio="none"
                    role="img"
                    aria-label={`現價 ${s.price} 位於 52 週區間的 ${Math.round(where)}%`}
                  >
                    <rect className="dash-range-track" x="0" y="3" width="100" height="2" />
                    <rect
                      className="dash-range-mark"
                      x={Math.min(98, where)}
                      y="0"
                      width="2"
                      height="8"
                    />
                  </svg>
                )}
              </>
            )}
          </dd>
        </div>
        <div>
          <dt>持股紀錄</dt>
          <dd>
            {s.holding === undefined
              ? s.relation === "held"
                ? "持有，股數資料不足"
                : "帳本沒有持股（關注）"
              : `${s.holding.shares.toLocaleString("zh-TW")} 股${s.holding.avgCost === undefined ? "" : `，平均成本 ${priceText(s.holding.avgCost, s.currency)}`}${s.holding.note === undefined ? "" : `（${s.holding.note}）`}`}
          </dd>
        </div>
      </dl>
      {s.events.length === 0 ? null : (
        <ul className="dash-events">
          {s.events.map((e) => (
            <li key={`${e.date}-${e.label}`} className={e.past ? "past" : undefined}>
              <time dateTime={e.date}>{e.date}</time>
              <span className="dash-tag">{e.kind}</span>
              {e.label}
              {e.past ? <span className="dash-tag">已過</span> : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const StockCard = createComponentImplementation(apiOf("StockCard"), ({ props, buildChild }) => {
  const id = useId();
  const [open, setOpen] = useState(false);
  const s = props.stock as StockView | undefined;
  if (s === undefined || typeof s !== "object") return null;
  const lead = s.change1m === null ? s.change1dTrend : s.change1mTrend;
  const next = s.events.find((e) => !e.past);
  return (
    <article className={`dash-card${open ? " open" : ""}`} aria-labelledby={`${id}-name`}>
      <button
        type="button"
        className="dash-card-head"
        aria-expanded={open}
        aria-controls={`${id}-detail`}
        onClick={() => setOpen(!open)}
      >
        <span className="dash-card-name" id={`${id}-name`}>
          <span className="dash-sym">{s.symbol}</span> {s.name}
        </span>
        <span className="dash-badges">
          <span className="dash-tag">{s.marketWord}</span>
          <span className="dash-tag">{s.kindWord}</span>
          <span className="dash-tag">{s.relationWord}</span>
        </span>
        <span className="dash-price">{priceText(s.price, s.currency)}</span>
        <span className="dash-changes">
          <Change trend={s.change1dTrend} text={s.change1dText} label="單日" />
          <Change trend={s.change1mTrend} text={s.change1mText} label="近 1 月" />
        </span>
        <span className="dash-expand" aria-hidden="true">
          {open ? "收合" : "詳情"}
        </span>
      </button>
      <div className={`dash-spark ${lead}`}>
        {typeof props.spark === "string" ? buildChild(props.spark) : null}
      </div>
      <p className="dash-meta">
        收盤 <time dateTime={s.asOf}>{s.asOf}</time>，{s.points.length} 個交易日
      </p>
      {s.news.length === 0 ? (
        <p className="dash-none">沒有找到新聞</p>
      ) : (
        <ul className="dash-news">
          {s.news.slice(0, open ? undefined : 1).map((n) => (
            <li key={n.url}>
              <a href={n.url} target="_blank" rel="noopener noreferrer">
                {n.title}
              </a>
              <span className="dash-source">
                {n.source} · {n.host} · <time dateTime={n.date}>{n.date}</time>
              </span>
            </li>
          ))}
        </ul>
      )}
      {!open && next !== undefined ? (
        <p className="dash-meta">
          近期：{next.date} {next.kind} {next.label}
        </p>
      ) : null}
      <div id={`${id}-detail`} hidden={!open}>
        {open ? (
          <Detail
            s={s}
            chart={typeof props.detail === "string" ? buildChild(props.detail) : null}
          />
        ) : null}
      </div>
    </article>
  );
});

const VegaChart = createComponentImplementation(apiOf("VegaChart"), ({ props }) => {
  const host = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  const spec = props.spec as VegaLiteSpec | undefined;
  const height = typeof props.height === "number" ? props.height : undefined;
  useEffect(() => {
    const el = host.current;
    if (el === null || spec === undefined) return;
    let done = false;
    let finalize: (() => void) | undefined;
    import("./vega.ts")
      .then(({ draw }) => draw(el, spec, height))
      .then((f) => {
        if (done) f();
        else finalize = f;
      })
      .catch(() => {
        if (!done) setFailed(true);
      });
    return () => {
      done = true;
      finalize?.();
    };
  }, [spec, height]);
  if (failed) return <p className="dash-none">走勢圖畫不出來，數字見上方文字。</p>;
  const label = typeof spec?.description === "string" ? spec.description : undefined;
  // Vega marks its own container as a graphics document, so the image is the element around it.
  return (
    <div className="dash-vega" role="img" aria-label={label}>
      <div ref={host} />
    </div>
  );
});

export const dashboardCatalog = new Catalog<ReactCatalogComponent>(DASHBOARD_CATALOG_ID, "1.0", [
  DashboardRoot,
  DashboardSummary,
  DashboardControls,
  StockGrid,
  StockCard,
  VegaChart,
]);
