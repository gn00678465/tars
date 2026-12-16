/**
 * The page's general components for ui_show screens, beside A2UI's basic catalog (Column, Row,
 * List, Text, Divider, Card, Tabs). Written as a JSON Schema catalog document and loaded with
 * Catalog.fromJson, as A2UI's own vegachart catalog is: this chunk must not import zod (the
 * page's is 4, A2UI's is 3), so it reads only @tars/protocol/ui-values. The shapes here follow
 * packages/protocol ui-view.ts UI_VIEW_SHAPES, which both ends check first; `framed` is the
 * page's own, set on the root.
 */
import { createComponentImplementation, type ReactCatalogComponent } from "@a2ui/react";
import { Catalog, type ComponentApi } from "@a2ui/web_core";
import {
  canonicalUrl,
  compareValues,
  dayAt,
  fieldOf,
  formatValue,
  trendOf,
  UI_FORMATS,
  type UiFormat,
} from "@tars/protocol/ui-values";
import {
  createContext,
  Fragment,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Figure } from "./chart.tsx";
import { described, detailSpec, type Point, sparkSpec, type VegaLiteSpec } from "./specs.ts";

export const VIEW_CATALOG_ID = "urn:tars:a2ui:view:v1";

const D = (def: string) => ({ $ref: `common_types.json#/$defs/${def}` });
const STR = { type: "string" };
const INT = { type: "integer" };
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const arr = (items: unknown) => ({ type: "array", items });
const PART = obj({
  text: STR,
  value: D("DynamicValue"),
  format: STR,
  before: STR,
  prefix: D("DynamicString"),
  suffix: STR,
  optional: { type: "boolean" },
});

const component = (
  name: string,
  props: Record<string, unknown>,
  required: string[],
  description: string,
) => ({
  type: "object",
  description,
  properties: { component: { const: name }, ...props },
  required: ["component", ...required],
});

const COMPONENTS = {
  Panel: component(
    "Panel",
    {
      title: D("DynamicString"),
      label: STR,
      asOf: D("DynamicString"),
      asOfFrom: D("DynamicString"),
      palette: D("DynamicString"),
      children: D("ChildList"),
    },
    ["title", "children"],
    "A framed screen: title, kind, how current its data is.",
  ),
  Section: component(
    "Section",
    { title: D("DynamicString"), actions: D("ComponentId"), children: D("ChildList") },
    ["title", "children"],
    "A titled part of a screen with controls beside its title.",
  ),
  Group: component(
    "Group",
    { children: D("ChildList"), layout: STR, label: STR },
    ["children"],
    "Children stacked, in wrapping columns, or as a row of controls.",
  ),
  Choice: component(
    "Choice",
    {
      label: STR,
      value: D("DynamicString"),
      options: arr(obj({ value: STR, label: STR }, ["value", "label"])),
      variant: STR,
      items: D("DynamicValue"),
      countBy: STR,
    },
    ["label", "value", "options", "variant"],
    "A choice kept in the data model.",
  ),
  Collection: component(
    "Collection",
    {
      items: D("DynamicValue"),
      children: D("ChildList"),
      filters: arr(obj({ field: STR, value: D("DynamicString") }, ["field", "value"])),
      sort: D("DynamicString"),
      layout: STR,
      unit: STR,
      empty: STR,
    },
    ["items", "children"],
    "One child per item, filtered and sorted.",
  ),
  Ranking: component(
    "Ranking",
    {
      items: D("DynamicValue"),
      field: D("DynamicString"),
      nameField: STR,
      codeField: STR,
      format: STR,
      limit: INT,
      upTitle: STR,
      downTitle: STR,
      upEmpty: STR,
      downEmpty: STR,
    },
    ["items", "field", "nameField"],
    "The largest rises and falls of one field.",
  ),
  Timeline: component(
    "Timeline",
    {
      items: D("DynamicValue"),
      show: STR,
      within: STR,
      dateField: STR,
      textField: STR,
      tagField: STR,
      codeField: STR,
      limit: INT,
      empty: STR,
    },
    ["items", "show"],
    "Dated entries.",
  ),
  Tile: component(
    "Tile",
    {
      title: D("DynamicString"),
      code: D("DynamicString"),
      tags: D("DynamicValue"),
      value: D("DynamicValue"),
      prefix: D("DynamicString"),
      changes: arr(obj({ label: STR, value: D("DynamicValue") }, ["label", "value"])),
      children: D("ChildList"),
      detail: D("ComponentId"),
    },
    ["title"],
    "A card whose head opens a detail.",
  ),
  Sparkline: component(
    "Sparkline",
    {
      values: D("DynamicValue"),
      dates: D("DynamicValue"),
      label: arr(D("DynamicString")),
      valueLabel: STR,
      trend: arr(D("DynamicValue")),
      size: STR,
    },
    ["values", "label"],
    "A line of values over time.",
  ),
  Chart: component(
    "Chart",
    {
      type: STR,
      title: D("DynamicString"),
      labels: D("DynamicValue"),
      items: D("DynamicValue"),
      labelField: STR,
      labelFormat: STR,
      series: arr(obj({ name: STR, values: D("DynamicValue"), field: STR }, ["name"])),
      unit: STR,
      framed: { type: "boolean" },
    },
    ["type", "title", "series"],
    "A line or bar chart.",
  ),
  Table: component(
    "Table",
    {
      rows: D("DynamicValue"),
      columns: arr(obj({ field: STR, label: STR, format: STR }, ["field", "label"])),
      caption: D("DynamicString"),
      limit: INT,
    },
    ["rows", "columns"],
    "A table of items.",
  ),
  Links: component(
    "Links",
    {
      items: D("DynamicValue"),
      titleField: STR,
      urlField: STR,
      sourceField: STR,
      dateField: STR,
      closedLimit: INT,
      empty: STR,
    },
    ["items"],
    "Links out, in a new tab with the site's name.",
  ),
  Facts: component(
    "Facts",
    {
      items: arr(
        obj(
          {
            label: STR,
            parts: arr(PART),
            range: obj(
              {
                low: D("DynamicValue"),
                high: D("DynamicValue"),
                value: D("DynamicValue"),
                format: STR,
              },
              ["low", "high", "value"],
            ),
            empty: STR,
          },
          ["label"],
        ),
      ),
    },
    ["items"],
    "Labelled values.",
  ),
  Note: component("Note", { parts: arr(PART) }, ["parts"], "A line of text and values."),
  Metric: component(
    "Metric",
    {
      label: D("DynamicString"),
      value: D("DynamicValue"),
      format: STR,
      prefix: D("DynamicString"),
      suffix: STR,
      change: D("DynamicValue"),
      changeLabel: STR,
    },
    ["label", "value"],
    "One number and its change.",
  ),
  Badge: component("Badge", { text: D("DynamicString") }, ["text"], "A short tag."),
};

const api = Catalog.fromJson(
  {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: VIEW_CATALOG_ID,
    catalogId: VIEW_CATALOG_ID,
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
  if (found === undefined) throw new Error(`the view catalog has no ${name}`);
  return found;
}

const listOf = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown, fallback = "") => (typeof v === "string" ? v : fallback);
const num = (v: unknown, fallback: number) => (typeof v === "number" ? v : fallback);
const fmt = (v: unknown): UiFormat => UI_FORMATS.find((f) => f === v) ?? "text";

/** The children a template made: each with its item's path, by its index in the list. */
function templated(children: unknown): Map<number, { id: string; basePath?: string }> {
  const kids = new Map<number, { id: string; basePath?: string }>();
  for (const k of listOf(children)) {
    if (typeof k !== "object" || k === null) continue;
    const { id, basePath } = k as { id?: unknown; basePath?: unknown };
    const at = typeof basePath === "string" ? /\/(\d+)$/.exec(basePath)?.[1] : undefined;
    if (typeof id === "string" && at !== undefined)
      kids.set(Number(at), { id, ...(typeof basePath === "string" ? { basePath } : {}) });
  }
  return kids;
}

type Build = (id: string, basePath?: string) => ReactNode;

function childrenOf(children: unknown, build: Build): ReactNode[] {
  const list = listOf(children);
  return list.map((k, i) => {
    if (typeof k === "string") return <Fragment key={k}>{build(k)}</Fragment>;
    const t = k as { id?: unknown; basePath?: unknown };
    return typeof t.id === "string" ? (
      <Fragment key={`${t.id}-${i}`}>
        {build(t.id, typeof t.basePath === "string" ? t.basePath : undefined)}
      </Fragment>
    ) : null;
  });
}

const OWNER_ZONE = "Asia/Taipei";
const ownerToday = () => dayAt(new Date(), OWNER_ZONE);
// A timer set for midnight can fire hours late after the computer sleeps, so check each minute;
// a background tab's timers are throttled, so check again when it is shown.
function watchDay(changed: () => void) {
  const timer = setInterval(changed, 60_000);
  document.addEventListener("visibilitychange", changed);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", changed);
  };
}
const useToday = () => useSyncExternalStore(watchDay, ownerToday);

/** Whether the Tile around is open: a closed one shows fewer links and its next date. */
const TileOpen = createContext(false);

const Value = ({ v, format }: { v: unknown; format: UiFormat }) =>
  format === "date" && typeof v === "string" ? (
    <time dateTime={v}>{v}</time>
  ) : (
    <>{formatValue(v, format)}</>
  );

const Change = ({ value, label }: { value: unknown; label: string }) => {
  const trend = trendOf(value);
  return (
    <span className={`dash-change ${trend}`}>
      <span className="dash-change-label">{label}</span>{" "}
      {trend === "none" ? "資料不足" : formatValue(value, "percent")}
    </span>
  );
};

type Part = {
  text?: string;
  value?: unknown;
  format?: string;
  before?: string;
  prefix?: string;
  suffix?: string;
  optional?: boolean;
};

const missing = (v: unknown) => v === null || v === undefined || v === "";

/** null when a required value part has no value: the caller says empty instead. */
function partsOf(parts: unknown): ReactNode[] | null {
  const out: ReactNode[] = [];
  for (const [i, raw] of listOf(parts).entries()) {
    const p = raw as Part;
    if (p.text !== undefined) {
      out.push(<span key={i}>{p.text}</span>);
      continue;
    }
    if (missing(p.value)) {
      if (p.optional === true) continue;
      return null;
    }
    out.push(
      <span key={i}>
        {p.before ?? ""}
        {p.prefix === undefined || p.prefix === "" ? "" : `${p.prefix} `}
        <Value v={p.value} format={fmt(p.format)} />
        {p.suffix ?? ""}
      </span>,
    );
  }
  return out;
}

const Panel = createComponentImplementation(apiOf("Panel"), ({ props, buildChild }) => {
  const id = useId();
  const asOf = str(props.asOf);
  const from = str(props.asOfFrom, asOf);
  const span =
    asOf === ""
      ? undefined
      : from === asOf
        ? `資料截至 ${asOf}`
        : `資料截至 ${asOf}（各項最後資料日 ${from} 至 ${asOf}）`;
  const palette = props.palette === "intl" ? "intl" : "tw";
  return (
    <section className={`dash palette-${palette}`} aria-labelledby={`${id}-title`}>
      <header className="dash-head">
        <p className="dash-by">{str(props.label, "畫面")}（由 TARS 產生）</p>
        <h2 className="dash-title" id={`${id}-title`}>
          {str(props.title)}
        </h2>
        {span === undefined ? null : <p className="dash-asof">{span}</p>}
      </header>
      {childrenOf(props.children, buildChild)}
    </section>
  );
});

const Section = createComponentImplementation(apiOf("Section"), ({ props, buildChild }) => {
  const id = useId();
  return (
    <section aria-labelledby={`${id}-t`} className="dash-panel">
      <div className="dash-panel-head">
        <h3 id={`${id}-t`}>{str(props.title)}</h3>
        {typeof props.actions === "string" ? buildChild(props.actions) : null}
      </div>
      {childrenOf(props.children, buildChild)}
    </section>
  );
});

const Group = createComponentImplementation(apiOf("Group"), ({ props, buildChild }) => {
  const kids = childrenOf(props.children, buildChild);
  if (props.layout === "toolbar")
    return (
      <div className="dash-controls" role="group" aria-label={str(props.label, "控制項")}>
        {kids}
      </div>
    );
  return (
    <div
      className={props.layout === "columns" ? "dash-summary" : "ui-stack"}
      {...(props.label === undefined ? {} : { role: "group", "aria-label": props.label })}
    >
      {kids}
    </div>
  );
});

const Choice = createComponentImplementation(apiOf("Choice"), ({ props }) => {
  const id = useId();
  const options = listOf(props.options) as { value: string; label: string }[];
  const value = options.find((o) => o.value === props.value)?.value ?? options[0]?.value ?? "";
  const set = (v: string) => props.setValue?.(v);
  const items = listOf(props.items);
  const by = typeof props.countBy === "string" ? props.countBy : undefined;
  const count = (o: { value: string }) =>
    by === undefined
      ? undefined
      : items.filter((x) => o.value === "all" || String(fieldOf(x, by)) === o.value).length;
  // Label, brackets and count as separate text: the browser trims the full-width bracket's space
  // within one text only, so one string would sit a fraction of a pixel narrower.
  const word = (o: { value: string; label: string }) => {
    const n = count(o);
    return n === undefined ? (
      o.label
    ) : (
      <>
        {o.label}（{n}）
      </>
    );
  };
  switch (props.variant) {
    case "select":
      return (
        <label className="dash-sort">
          <span>{str(props.label)}</span>
          <select value={value} onChange={(e) => set(e.target.value)}>
            {options.map((o) => (
              <option key={o.value} value={o.value}>
                {count(o) === undefined ? o.label : `${o.label}（${count(o)}）`}
              </option>
            ))}
          </select>
        </label>
      );
    case "toggle": {
      const at = Math.max(
        0,
        options.findIndex((o) => o.value === value),
      );
      const next = options[(at + 1) % options.length];
      return (
        <button
          type="button"
          className="dash-palette"
          aria-pressed={at !== 0}
          onClick={() => next !== undefined && set(next.value)}
        >
          {options[at]?.label}
        </button>
      );
    }
    case "buttons":
      return (
        <div className="dash-seg" role="group" aria-label={str(props.label)}>
          {options.map((o) => (
            <button
              key={o.value}
              type="button"
              aria-pressed={value === o.value}
              onClick={() => set(o.value)}
            >
              {word(o)}
            </button>
          ))}
        </div>
      );
    default:
      return (
        <fieldset className="dash-seg">
          <legend className="sr-only">{str(props.label)}</legend>
          {options.map((o) => (
            <label key={o.value}>
              <input
                type="radio"
                name={`${id}-choice`}
                value={o.value}
                checked={value === o.value}
                onChange={() => set(o.value)}
              />
              <span>{word(o)}</span>
            </label>
          ))}
        </fieldset>
      );
  }
});

/** Which items show and in what order: each filter's value "all" or "" keeps every item. */
export function visible(
  items: readonly unknown[],
  filters: readonly { field: string; value: unknown }[],
  sort: string,
): number[] {
  const kept = items
    .map((item, i) => ({ item, i }))
    .filter(({ item }) =>
      filters.every(
        (f) =>
          f.value === "all" ||
          f.value === "" ||
          f.value === undefined ||
          String(fieldOf(item, f.field)) === f.value,
      ),
    );
  const [key, dir] = sort.split(":");
  if (key === undefined || key === "" || key === "default") return kept.map(({ i }) => i);
  const sign = dir === "desc" ? -1 : 1;
  return kept
    .toSorted((a, b) => {
      const x = fieldOf(a.item, key);
      const y = fieldOf(b.item, key);
      const xm = x === null || x === undefined;
      const ym = y === null || y === undefined;
      if (xm || ym) return xm === ym ? 0 : xm ? 1 : -1;
      return compareValues(x, y) * sign;
    })
    .map(({ i }) => i);
}

const Collection = createComponentImplementation(apiOf("Collection"), ({ props, buildChild }) => {
  const items = listOf(props.items);
  const kids = templated(props.children);
  const filters = (listOf(props.filters) as { field: string; value: unknown }[]).map((f) => ({
    field: f.field,
    value: f.value,
  }));
  const order = visible(items, filters, str(props.sort));
  const unit = str(props.unit, "項");
  const List = props.layout === "list" ? "ol" : "ul";
  return (
    <>
      <p className="sr-only" aria-live="polite">
        顯示 {order.length} {unit}，共 {items.length} {unit}
      </p>
      {order.length === 0 ? (
        <p className="dash-none">{str(props.empty, "沒有符合篩選的項目")}</p>
      ) : (
        <List className={props.layout === "list" ? "ui-list" : "dash-grid"}>
          {order.map((i) => {
            const k = kids.get(i);
            return k === undefined ? null : <li key={i}>{buildChild(k.id, k.basePath)}</li>;
          })}
        </List>
      )}
    </>
  );
});

const Ranking = createComponentImplementation(apiOf("Ranking"), ({ props }) => {
  const items = listOf(props.items);
  const field = str(props.field);
  const limit = num(props.limit, 3);
  const format = props.format === undefined ? "percent" : fmt(props.format);
  const name = str(props.nameField);
  const code = typeof props.codeField === "string" ? props.codeField : undefined;
  const v = (x: unknown) => fieldOf(x, field);
  const pick = (t: "up" | "down") =>
    items
      .filter((x) => trendOf(v(x)) === t)
      .toSorted((a, b) => ((v(a) as number) - (v(b) as number)) * (t === "up" ? -1 : 1))
      .slice(0, limit);
  const row = (x: unknown, i: number) => {
    const c = code === undefined ? "" : str(fieldOf(x, code));
    const n = str(fieldOf(x, name));
    return (
      <li key={`${c}-${n}-${i}`}>
        <span className="dash-mover-name" title={c === "" ? n : `${c} ${n}`}>
          {c === "" ? null : <span className="dash-sym">{c}</span>} {n}
        </span>
        <span className={`dash-change ${trendOf(v(x))}`}>{formatValue(v(x), format)}</span>
      </li>
    );
  };
  const side = (t: "up" | "down", title: string, empty: string) => {
    const list = pick(t);
    return (
      <div>
        <h4>{title}</h4>
        {list.length === 0 ? <p className="dash-none">{empty}</p> : <ol>{list.map(row)}</ol>}
      </div>
    );
  };
  return (
    <div className="dash-movers">
      {side("up", str(props.upTitle, "漲幅"), str(props.upEmpty, "沒有上漲的"))}
      {side("down", str(props.downTitle, "跌幅"), str(props.downEmpty, "沒有下跌的"))}
    </div>
  );
});

interface Entry {
  date: string;
  text: string;
  tag: string;
  code: string;
}

const Timeline = createComponentImplementation(apiOf("Timeline"), ({ props }) => {
  const today = useToday();
  const open = useContext(TileOpen);
  const f = (k: unknown, d: string) => (typeof k === "string" ? k : d);
  const dateF = f(props.dateField, "date");
  const textF = f(props.textField, "text");
  const tagF = f(props.tagField, "tag");
  const codeF = typeof props.codeField === "string" ? props.codeField : undefined;
  const within = typeof props.within === "string" ? props.within : undefined;
  const entryOf = (x: unknown, code: string): Entry => ({
    date: str(fieldOf(x, dateF)),
    text: str(fieldOf(x, textF)),
    tag: str(fieldOf(x, tagF)),
    code,
  });
  const entries = listOf(props.items)
    .flatMap((x) => {
      const code = codeF === undefined ? "" : str(fieldOf(x, codeF));
      return within === undefined
        ? [entryOf(x, code)]
        : listOf(fieldOf(x, within)).map((e) => entryOf(e, code));
    })
    .filter((e) => e.date !== "")
    .toSorted((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const upcoming = entries.filter((e) => e.date >= today);
  const limit = num(props.limit, 100);
  if (props.show === "next") {
    const next = upcoming[0];
    return open || next === undefined ? null : (
      <p className="dash-meta">
        近期：{next.date} {next.tag} {next.text}
      </p>
    );
  }
  const list = (props.show === "upcoming" ? upcoming : entries).slice(0, limit);
  if (list.length === 0)
    return props.empty === undefined ? null : <p className="dash-none">{str(props.empty)}</p>;
  return (
    <ul className="dash-events">
      {list.map((e) => {
        const past = props.show === "all" && e.date < today;
        return (
          <li key={`${e.code}-${e.date}-${e.text}`} className={past ? "past" : undefined}>
            <time dateTime={e.date}>{e.date}</time>
            {e.code === "" ? null : <span className="dash-sym">{e.code}</span>}
            {e.tag === "" ? null : <span className="dash-tag">{e.tag}</span>}
            {e.text}
            {past ? <span className="dash-tag">已過</span> : null}
          </li>
        );
      })}
    </ul>
  );
});

const Tile = createComponentImplementation(apiOf("Tile"), ({ props, buildChild }) => {
  const id = useId();
  const [open, setOpen] = useState(false);
  const detail = typeof props.detail === "string" ? props.detail : undefined;
  const code = str(props.code);
  const prefix = str(props.prefix);
  const changes = listOf(props.changes) as { label: string; value: unknown }[];
  const head = (
    <>
      <span className="dash-card-name" id={`${id}-name`}>
        {code === "" ? null : <span className="dash-sym">{code}</span>} {str(props.title)}
      </span>
      <span className="dash-badges">
        {listOf(props.tags).map((t, i) => (
          <span key={i} className="dash-tag">
            {String(t)}
          </span>
        ))}
      </span>
      {props.value === undefined ? (
        <span />
      ) : (
        <span className="dash-price">
          {prefix === "" ? "" : `${prefix} `}
          {formatValue(props.value, "number")}
        </span>
      )}
      <span className="dash-changes">
        {changes.map((c) => (
          <Change key={c.label} value={c.value} label={c.label} />
        ))}
      </span>
    </>
  );
  return (
    <TileOpen.Provider value={open}>
      <article className={`dash-card${open ? " open" : ""}`} aria-labelledby={`${id}-name`}>
        {detail === undefined ? (
          <div className="dash-card-head">{head}</div>
        ) : (
          <button
            type="button"
            className="dash-card-head"
            aria-expanded={open}
            aria-controls={`${id}-detail`}
            onClick={() => setOpen(!open)}
          >
            {head}
            <span className="dash-expand" aria-hidden="true">
              {open ? "收合" : "詳情"}
            </span>
          </button>
        )}
        {childrenOf(props.children, buildChild)}
        {detail === undefined ? null : (
          <div id={`${id}-detail`} hidden={!open}>
            {open ? <div className="dash-detail">{buildChild(detail)}</div> : null}
          </div>
        )}
      </article>
    </TileOpen.Provider>
  );
});

function Vega({ spec, height, label }: { spec: VegaLiteSpec; height: number; label: string }) {
  const host = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const el = host.current;
    if (el === null) return;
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
  // Vega marks its own container as a graphics document, so the image is the element around it.
  return (
    <div className="dash-vega" role="img" aria-label={label}>
      <div ref={host} />
    </div>
  );
}

const Sparkline = createComponentImplementation(apiOf("Sparkline"), ({ props }) => {
  const values = listOf(props.values);
  const dates = listOf(props.dates);
  const label = listOf(props.label)
    .map((x) => str(x))
    .join("");
  const points: Point[] = values.flatMap((c, i) =>
    typeof c === "number" ? [{ d: str(dates[i], String(i)), c }] : [],
  );
  const large = props.size === "large";
  const description = points.length === 0 ? label : described(label, points);
  // One spec per data: a new object would make Vega draw again on every render.
  const [spec] = useState(() =>
    large ? detailSpec(points, description) : sparkSpec(points, description),
  );
  if (points.length === 0) return <p className="dash-none">沒有可畫的數值</p>;
  if (!large)
    return (
      <div
        className={`dash-spark ${listOf(props.trend)
          .map(trendOf)
          .reduce((t, x) => (t === "none" ? x : t), "none" as ReturnType<typeof trendOf>)}`}
      >
        <Vega spec={spec} height={44} label={description} />
      </div>
    );
  return (
    <>
      <div className="dash-detail-chart">
        <Vega spec={spec} height={220} label={description} />
      </div>
      <div className="sr-only">
        <table>
          <caption>{label}</caption>
          <thead>
            <tr>
              <th scope="col">日期</th>
              <th scope="col">{str(props.valueLabel, "數值")}</th>
            </tr>
          </thead>
          <tbody>
            {points.map((p) => (
              <tr key={p.d}>
                <th scope="row">{p.d}</th>
                <td>{p.c}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
});

const Chart = createComponentImplementation(apiOf("Chart"), ({ props }) => {
  const items: readonly unknown[] | undefined = Array.isArray(props.items)
    ? (props.items as unknown[])
    : undefined;
  const labels = (
    items === undefined ? listOf(props.labels) : items.map((x) => fieldOf(x, str(props.labelField)))
  ).map((l) =>
    props.labelFormat === undefined ? String(l) : formatValue(l, fmt(props.labelFormat)),
  );
  const series = (listOf(props.series) as { name: string; values?: unknown; field?: string }[]).map(
    (s) => {
      const values =
        items === undefined ? listOf(s.values) : items.map((x) => fieldOf(x, s.field ?? ""));
      return {
        name: s.name,
        values: labels.map((_, i) => {
          const v = values[i];
          return typeof v === "number" ? v : null;
        }),
      };
    },
  );
  if (labels.length === 0 || series.every((s) => s.values.every((v) => v === null)))
    return <p className="dash-none">圖表沒有數值，無法顯示。</p>;
  return (
    <Figure
      framed={props.framed === true}
      chart={{
        title: str(props.title),
        type: props.type === "bar" ? "bar" : "line",
        labels,
        series,
        ...(typeof props.unit === "string" ? { unit: props.unit } : {}),
      }}
    />
  );
});

const Table = createComponentImplementation(apiOf("Table"), ({ props }) => {
  const rows = listOf(props.rows).slice(0, num(props.limit, 100));
  const columns = listOf(props.columns) as { field: string; label: string; format?: string }[];
  return (
    <div className="ui-table-wrap">
      <table className="ui-table">
        {props.caption === undefined ? null : <caption>{str(props.caption)}</caption>}
        <thead>
          <tr>
            {columns.map((c) => (
              <th scope="col" key={c.field}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {columns.map((c) => {
                const v = fieldOf(r, c.field);
                const f = fmt(c.format);
                const trend = f === "signed" || f === "percent" ? ` dash-change ${trendOf(v)}` : "";
                return (
                  <td key={c.field} className={typeof v === "number" ? `num${trend}` : undefined}>
                    <Value v={v} format={f} />
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
});

const Links = createComponentImplementation(apiOf("Links"), ({ props }) => {
  const open = useContext(TileOpen);
  const f = (k: unknown, d: string) => (typeof k === "string" ? k : d);
  const items = listOf(props.items).flatMap((x) => {
    const href = canonicalUrl(str(fieldOf(x, f(props.urlField, "url"))));
    return href === undefined
      ? []
      : [
          {
            href,
            host: new URL(href).hostname.replace(/^www\./, ""),
            title: str(fieldOf(x, f(props.titleField, "title")), href),
            source: str(fieldOf(x, f(props.sourceField, "source"))),
            date: str(fieldOf(x, f(props.dateField, "date"))),
          },
        ];
  });
  if (items.length === 0)
    return props.empty === undefined ? null : <p className="dash-none">{str(props.empty)}</p>;
  const shown =
    open || props.closedLimit === undefined ? items : items.slice(0, num(props.closedLimit, 1));
  return (
    <ul className="dash-news">
      {shown.map((n) => (
        <li key={n.href}>
          <a href={n.href} target="_blank" rel="noopener noreferrer">
            {n.title}
          </a>
          <span className="dash-source">
            {[n.source, n.host].filter((s) => s !== "").join(" · ")}
            {n.date === "" ? null : (
              <>
                {" · "}
                <time dateTime={n.date}>{n.date}</time>
              </>
            )}
          </span>
        </li>
      ))}
    </ul>
  );
});

const Facts = createComponentImplementation(apiOf("Facts"), ({ props }) => (
  <dl className="dash-facts">
    {(
      listOf(props.items) as { label: string; parts?: unknown; range?: unknown; empty?: string }[]
    ).map((it) => (
      <div key={it.label}>
        <dt>{it.label}</dt>
        <dd>{factValue(it)}</dd>
      </div>
    ))}
  </dl>
));

function factValue(it: { parts?: unknown; range?: unknown; empty?: string }): ReactNode {
  const empty = it.empty ?? "—";
  if (it.range !== undefined) {
    const { low, high, value, format } = it.range as {
      low: unknown;
      high: unknown;
      value: unknown;
      format?: string;
    };
    if (typeof low !== "number" || typeof high !== "number") return empty;
    const lo = formatValue(low, format === undefined ? "number" : fmt(format));
    const hi = formatValue(high, format === undefined ? "number" : fmt(format));
    const where =
      typeof value !== "number" || high === low
        ? undefined
        : Math.min(100, Math.max(0, ((value - low) / (high - low)) * 100));
    return (
      <>
        {lo} – {hi}
        {where === undefined ? null : (
          // Not <meter>: its bar takes the browser's green, which reads as a rise here.
          <svg
            className="dash-range"
            viewBox="0 0 100 8"
            preserveAspectRatio="none"
            role="img"
            aria-label={`${formatValue(value, "number")} 位於區間的 ${Math.round(where)}%`}
          >
            <rect className="dash-range-track" x="0" y="3" width="100" height="2" />
            <rect className="dash-range-mark" x={Math.min(98, where)} y="0" width="2" height="8" />
          </svg>
        )}
      </>
    );
  }
  const parts = partsOf(it.parts);
  return parts === null ? empty : <span>{parts}</span>;
}

const Note = createComponentImplementation(apiOf("Note"), ({ props }) => {
  const parts = partsOf(props.parts);
  return parts === null ? null : <p className="dash-meta">{parts}</p>;
});

const Metric = createComponentImplementation(apiOf("Metric"), ({ props }) => {
  const prefix = str(props.prefix);
  return (
    <div className="ui-metric">
      <span className="ui-metric-label">{str(props.label)}</span>
      <span className="dash-price">
        {prefix === "" ? "" : `${prefix} `}
        {formatValue(props.value, props.format === undefined ? "number" : fmt(props.format))}
        {str(props.suffix)}
      </span>
      {props.change === undefined ? null : (
        <Change value={props.change} label={str(props.changeLabel, "變動")} />
      )}
    </div>
  );
});

const Badge = createComponentImplementation(apiOf("Badge"), ({ props }) => (
  <span className="dash-tag">{str(props.text)}</span>
));

export const viewCatalog = new Catalog<ReactCatalogComponent>(VIEW_CATALOG_ID, "1.0", [
  Panel,
  Section,
  Group,
  Choice,
  Collection,
  Ranking,
  Timeline,
  Tile,
  Sparkline,
  Chart,
  Table,
  Links,
  Facts,
  Note,
  Metric,
  Badge,
]);
