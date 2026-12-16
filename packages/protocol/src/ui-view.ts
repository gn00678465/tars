/**
 * A ui_show screen: a form's sibling that shows instead of asks. The model composes it from the
 * catalog below (A2UI's basic layout and text, and the page's own general components) and fills
 * its data model by naming tool results; the local end resolves those names and the calculations
 * into plain data (resolveView), and the page draws only what readDrawnView accepts. Both ends
 * call these, so neither trusts a check the other skipped.
 */
import { z } from "zod";
import { utf8Bytes, withinBytes } from "./bytes.ts";
import { UI_EVENT } from "./ui.ts";
import {
  calc,
  canonicalUrl,
  fieldOf,
  UI_CALCS,
  UI_FORMATS,
  type CalcArgs,
  type UiCalc,
} from "./ui-values.ts";

/** The model's input: components and a data model that names results, not their data. */
export const UI_VIEW_INPUT_BYTES = 64 * 1024;
/**
 * The screen once the local end filled in what it names, kept and sent in parts with tool.input.
 * Fifty items with a year of daily values each fit.
 */
export const UI_VIEW_BYTES = 1024 * 1024;
export const UI_VIEW_COMPONENTS = 300;
export const UI_VIEW_DEPTH = 16;
export const UI_VIEW_NODES = 6_000;
export const UI_VIEW_DATA_NODES = 120_000;
export const UI_TEXT_CHARS = 200;
export const UI_LABEL_CHARS = 40;
export const UI_OPTIONS = 12;
export const UI_SERIES = 4;
export const UI_COLUMNS = 12;
export const UI_LIMIT = 100;

/** Components a form holds: it takes input, so it is not a screen. */
export const UI_INPUTS: readonly string[] = [
  "TextField",
  "DateTimeInput",
  "ChoicePicker",
  "AccountSelect",
  "Button",
];

/**
 * Keys of a Vega or Vega-Lite spec. A chart here is drawn from fixed templates on the page; the
 * model gives data and names, never a spec, so none of these may appear in what it writes.
 */
export const UI_SPEC_KEYS: readonly string[] = [
  "spec",
  "$schema",
  "vega",
  "vegaLite",
  "mark",
  "marks",
  "encoding",
  "data",
  "datasets",
  "transform",
  "signals",
  "layer",
  "params",
  "scales",
  "config",
  "usermeta",
  "expr",
  "href",
];

const BAD_KEYS = ["__proto__", "constructor", "prototype"];

/** A2UI takes an id only as a UAX #31 identifier. */
const id = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, "id 以英文字母或底線開頭，只能有英數字與底線");
/** A data model path: absolute from /, or relative to a template's item. */
const path = z
  .string()
  .min(1)
  .max(200)
  .regex(/^\/?[^\s/][^\s]*$|^\/$/, "路徑不能有空白");
/** A field below an item, as Collection, Table and the like read it: a/b, no leading /. */
const field = z
  .string()
  .max(100)
  .regex(/^[A-Za-z0-9_$.-]+(?:\/[A-Za-z0-9_$.-]+)*$/, "欄位寫成 a 或 a/b，不加開頭的 /");
const text = (max = UI_TEXT_CHARS) => z.string().max(max);
const bind = z.strictObject({ "@path": path });
/** A string, or one read from the data model. */
const dynText = z.union([text(), bind]);
/** Data comes from the data model only: the model writes no numbers and no lists of them. */
const data = bind;
const childList = z.union([
  z.array(id).max(UI_VIEW_COMPONENTS),
  z.strictObject({ componentId: id, path }),
]);
const limit = z.int().min(1).max(UI_LIMIT);
const format = z.enum(UI_FORMATS);

/** An optional value part with no value leaves itself out, `before` and `suffix` with it. */
const part = z.union([
  z.strictObject({ text: text() }),
  z.strictObject({
    value: bind,
    format: format.optional(),
    before: text(UI_LABEL_CHARS).optional(),
    prefix: dynText.optional(),
    suffix: text(UI_LABEL_CHARS).optional(),
    optional: z.boolean().optional(),
  }),
]);
const parts = z.array(part).min(1).max(12);

const JUSTIFY = ["start", "center", "end", "spaceBetween", "spaceAround", "spaceEvenly", "stretch"];
const ALIGN = ["start", "center", "end", "stretch"];

/**
 * Each component the screen may use and its properties, nothing else. Column, Row, List, Text,
 * Divider, Card and Tabs are A2UI's basic catalog's; the rest are the page's own (apps/web
 * components/view/catalog.tsx), named for what they show, not for any one use.
 */
export const UI_VIEW_SHAPES = {
  Column: {
    children: childList,
    justify: z.enum(JUSTIFY).optional(),
    align: z.enum(ALIGN).optional(),
  },
  Row: {
    children: childList,
    justify: z.enum(JUSTIFY).optional(),
    align: z.enum(ALIGN).optional(),
  },
  List: {
    children: childList,
    direction: z.enum(["vertical", "horizontal"]).optional(),
    align: z.enum(ALIGN).optional(),
  },
  Text: { text: dynText, variant: z.enum(["caption", "body"]).optional() },
  Divider: { axis: z.enum(["horizontal", "vertical"]).optional() },
  Card: { child: id },
  Tabs: {
    tabs: z
      .array(z.strictObject({ title: dynText, child: id }))
      .min(1)
      .max(UI_OPTIONS),
  },
  /** A framed screen: its title, what kind of screen it is, how current its data is. */
  Panel: {
    title: dynText,
    label: text(12).optional(),
    asOf: dynText.optional(),
    asOfFrom: dynText.optional(),
    palette: dynText.optional(),
    children: childList,
  },
  /** A titled part of a screen, with controls beside its title. */
  Section: { title: dynText, actions: id.optional(), children: childList },
  /** Children laid out: stacked, in columns that wrap, or as a row of controls. */
  Group: {
    children: childList,
    layout: z.enum(["stack", "columns", "toolbar"]).optional(),
    label: text(UI_LABEL_CHARS).optional(),
  },
  /** A choice kept in the data model at value's path; nothing goes back to the local end. */
  Choice: {
    label: text(UI_LABEL_CHARS),
    value: bind,
    options: z
      .array(z.strictObject({ value: text(UI_LABEL_CHARS), label: text(UI_LABEL_CHARS) }))
      .min(2)
      .max(UI_OPTIONS),
    variant: z.enum(["radio", "buttons", "select", "toggle"]),
    items: data.optional(),
    countBy: field.optional(),
  },
  /** One child per item of a list, filtered and sorted by choices in the data model. */
  Collection: {
    items: bind,
    children: z.strictObject({ componentId: id, path }),
    filters: z
      .array(z.strictObject({ field, value: dynText }))
      .max(4)
      .optional(),
    sort: dynText.optional(),
    layout: z.enum(["grid", "list"]).optional(),
    unit: text(8).optional(),
    empty: text().optional(),
  },
  /** The items with the largest rises and falls of one field. */
  Ranking: {
    items: data,
    field: dynText,
    nameField: field,
    codeField: field.optional(),
    format: format.optional(),
    limit: limit.optional(),
    upTitle: text(UI_LABEL_CHARS).optional(),
    downTitle: text(UI_LABEL_CHARS).optional(),
    upEmpty: text(UI_LABEL_CHARS).optional(),
    downEmpty: text(UI_LABEL_CHARS).optional(),
  },
  /** Dated entries: those from today on, all of them with the past marked, or the next one. */
  Timeline: {
    items: data,
    show: z.enum(["upcoming", "all", "next"]),
    within: field.optional(),
    dateField: field.optional(),
    textField: field.optional(),
    tagField: field.optional(),
    codeField: field.optional(),
    limit: limit.optional(),
    empty: text().optional(),
  },
  /** A card whose head opens a detail: a title, tags, a value and its changes. */
  Tile: {
    title: dynText,
    code: dynText.optional(),
    tags: data.optional(),
    value: data.optional(),
    prefix: dynText.optional(),
    changes: z
      .array(z.strictObject({ label: text(UI_LABEL_CHARS), value: data }))
      .max(3)
      .optional(),
    children: childList.optional(),
    detail: id.optional(),
  },
  /** A line of values over time; large adds axes and the values as a table. */
  Sparkline: {
    values: data,
    dates: data.optional(),
    /** Written joined as is, e.g. [{"@path": "code"}, " ", {"@path": "name"}, " 收盤價"]. */
    label: z.array(dynText).min(1).max(6),
    valueLabel: text(UI_LABEL_CHARS).optional(),
    /** The first of these with a rise or fall colors the line: e.g. the month's, else the day's. */
    trend: z.array(data).min(1).max(3).optional(),
    size: z.enum(["small", "large"]).optional(),
  },
  /** A line or bar chart of up to four series: lists, or each item's labelField and series' field. */
  Chart: {
    type: z.enum(["line", "bar"]),
    title: dynText,
    labels: data.optional(),
    items: data.optional(),
    labelField: field.optional(),
    /** How the labels read, e.g. monthDay for YYYY-MM-DD dates as MM-DD. */
    labelFormat: format.optional(),
    series: z
      .array(
        z.strictObject({
          name: text(UI_LABEL_CHARS),
          values: data.optional(),
          field: field.optional(),
        }),
      )
      .min(1)
      .max(UI_SERIES),
    unit: text(8).optional(),
  },
  Table: {
    rows: data,
    columns: z
      .array(z.strictObject({ field, label: text(UI_LABEL_CHARS), format: format.optional() }))
      .min(1)
      .max(UI_COLUMNS),
    caption: dynText.optional(),
    limit: limit.optional(),
  },
  /** Links out, each opened in a new tab with its site's name beside it. */
  Links: {
    items: data,
    titleField: field.optional(),
    urlField: field.optional(),
    sourceField: field.optional(),
    dateField: field.optional(),
    closedLimit: limit.optional(),
    empty: text().optional(),
  },
  /** Labelled values: written from parts, or a value within a low–high range. */
  Facts: {
    items: z
      .array(
        z.strictObject({
          label: text(UI_LABEL_CHARS),
          parts: parts.optional(),
          range: z
            .strictObject({ low: data, high: data, value: data, format: format.optional() })
            .optional(),
          empty: text().optional(),
        }),
      )
      .min(1)
      .max(UI_COLUMNS),
  },
  /** A line of text and values. */
  Note: { parts },
  /** One number with its label, and a change beside it. */
  Metric: {
    label: dynText,
    value: data,
    format: format.optional(),
    prefix: dynText.optional(),
    suffix: text(UI_LABEL_CHARS).optional(),
    change: data.optional(),
    changeLabel: text(UI_LABEL_CHARS).optional(),
  },
  Badge: { text: dynText },
} as const;

export type UiViewComponent = keyof typeof UI_VIEW_SHAPES;
export const UI_VIEW_COMPONENTS_LIST = Object.keys(UI_VIEW_SHAPES) as UiViewComponent[];
/** The ones A2UI's basic catalog draws; the page draws the rest. */
export const UI_BASIC: readonly string[] = [
  "Column",
  "Row",
  "List",
  "Text",
  "Divider",
  "Card",
  "Tabs",
];

const componentSchemas = new Map(
  Object.entries(UI_VIEW_SHAPES).map(([name, shape]) => [
    name,
    z.strictObject({ id, component: z.literal(name), ...shape }),
  ]),
);

const at = (issue: z.core.$ZodIssue | undefined) =>
  issue === undefined || issue.path.length === 0 ? "" : `${issue.path.join(".")}：`;

const fail = (problem: string) => ({ ok: false as const, problem });

type Walk = { nodes: number; readonly max: number };

type Where = "components" | "model" | "drawn";

/**
 * Bounds and refused keys at every level. What the model wrote takes no spec key; components also
 * no catalog, function, action or check: a screen only shows.
 */
function shapeProblem(
  v: unknown,
  where: string,
  depth: number,
  walk: Walk,
  kind: Where,
): string | undefined {
  if (++walk.nodes > walk.max) return `超過 ${walk.max} 個值`;
  if (typeof v !== "object" || v === null) return undefined;
  if (depth > UI_VIEW_DEPTH) return `${where}：巢狀超過 ${UI_VIEW_DEPTH} 層`;
  const entries = Array.isArray(v) ? v.map((x, i) => [String(i), x] as const) : Object.entries(v);
  for (const [k, x] of entries) {
    const here = `${where}.${k}`;
    if (!Array.isArray(v)) {
      if (BAD_KEYS.includes(k)) return `${here}：不接受這個鍵`;
      if (kind !== "drawn" && UI_SPEC_KEYS.includes(k))
        return `${here}：不接受 Vega／Vega-Lite 規格欄位，圖由網頁依固定範本畫，只給資料的路徑`;
      if (kind === "components" && (k === "catalogId" || k === "@catalogId"))
        return `${here}：元件的 catalog 由網頁決定`;
      if (kind === "components" && ["@call", "functionCall", "action", "checks"].includes(k))
        return `${here}：畫面不接受函式、動作或檢查`;
    }
    const p = shapeProblem(x, here, depth + 1, walk, kind);
    if (p !== undefined) return p;
  }
  return undefined;
}

export type UrlCheck =
  | { readonly kind: "seen"; readonly urls: ReadonlySet<string> }
  | { readonly kind: "accepted" };

// Inside a URL these are written percent-encoded, so in a text they end it.
const URL_END = /[\s"'<>\\`{}|^[\]（）「」『』【】《》〈〉，。、！？；：]/u;

/**
 * Every https URL written whole in a text, as canonicalUrl gives it. A URL runs from its scheme to
 * the first character that cannot be in one, or to a `)` that closes nothing inside it, as
 * Markdown's `[t](url)` needs; nothing is cut off its end, so no URL the text lacks gets in. A
 * JSON writer may escape the slashes.
 */
export function urlsIn(t0: string): Set<string> {
  const t = t0.replaceAll("\\/", "/");
  const found = new Set<string>();
  for (const m of t.matchAll(/(?<![A-Za-z0-9+.-])https:\/\//gi)) {
    let end = m.index + m[0].length;
    for (let open = 0; end < t.length; end++) {
      const c = t[end] as string;
      if (URL_END.test(c)) break;
      if (c === "(") open++;
      else if (c === ")" && open-- === 0) break;
    }
    const href = canonicalUrl(t.slice(m.index, end));
    if (href !== undefined) found.add(href);
  }
  return found;
}

/** What a browser would open: scheme:// or a scheme that runs or embeds; `m1:desc` is text. */
const SCHEME = /^\s*(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|(?:javascript|vbscript|data|blob|file):)/i;
/** A number written as text: what the model must name from a result instead. */
const NUMERIC = /^\s*[+\-−]?(?:\d[\d,]*)(?:\.\d+)?\s*%?\s*$/;

/**
 * A string that would open as a link: only an https URL some data tool's result holds whole. The
 * page opens what canonicalUrl makes of a string, which also turns `https:x.y`, a tab inside the
 * scheme or a leading control character into a link, so that is what must have been seen. Text
 * with a URL inside is text; the page opens nothing but what a Links item names. Every absolute
 * URL has a colon, so text without one is skipped unparsed.
 */
function literalUrlProblem(s: string, urls: UrlCheck): string | undefined {
  if (!s.includes(":")) return undefined;
  const href = canonicalUrl(s);
  if (href === undefined)
    return SCHEME.test(s) ? "連結只能是 https 網址，不能帶帳號密碼" : undefined;
  if (urls.kind === "seen" && !urls.urls.has(href))
    return "這個網址沒有完整出現在這個對話取資料的工具結果裡，只能原樣照抄那些結果裡的完整網址，連結尾的標點也一樣";
  return undefined;
}

function stringsProblem(v: unknown, where: string, urls: UrlCheck): string | undefined {
  if (typeof v === "string") {
    const p = literalUrlProblem(v, urls);
    return p === undefined ? undefined : `${where}：${p}`;
  }
  if (typeof v !== "object" || v === null) return undefined;
  const entries = Array.isArray(v) ? v.map((x, i) => [String(i), x] as const) : Object.entries(v);
  for (const [k, x] of entries) {
    const p = stringsProblem(x, where === "" ? k : `${where}.${k}`, urls);
    if (p !== undefined) return p;
  }
  return undefined;
}

/**
 * Every string of a screen that the page would open as a link, against the URLs seen. The local
 * end runs it on the filled-in screen too: a result's text names a link only as its data tools
 * wrote it.
 */
export function linksProblem(view: UiView, urls: UrlCheck): string | undefined {
  return (
    stringsProblem(view.components, "components", urls) ??
    stringsProblem(view.dataModel, "dataModel", urls)
  );
}

export interface ViewComponent {
  readonly id: string;
  readonly component: UiViewComponent;
  readonly [prop: string]: unknown;
}

export interface UiView {
  readonly components: readonly ViewComponent[];
  readonly dataModel: Record<string, unknown>;
}

/** Ids and children: one root, every id once, every child named, no component its own ancestor. */
function treeProblem(components: readonly ViewComponent[]): string | undefined {
  const byId = new Map<string, ViewComponent>();
  for (const c of components) {
    if (byId.has(c.id)) return `id ${c.id} 重複`;
    byId.set(c.id, c);
  }
  if (!byId.has("root")) return "要有一個 id 是 root 的元件";
  const kids = (c: ViewComponent): string[] => {
    const out: string[] = [];
    for (const key of ["child", "actions", "detail"]) {
      const v = c[key];
      if (typeof v === "string") out.push(v);
    }
    const ch = c.children;
    if (Array.isArray(ch)) out.push(...(ch as string[]));
    else if (typeof ch === "object" && ch !== null)
      out.push((ch as { componentId: string }).componentId);
    if (Array.isArray(c.tabs)) out.push(...(c.tabs as { child: string }[]).map((t) => t.child));
    return out;
  };
  for (const c of components)
    for (const k of kids(c)) if (!byId.has(k)) return `${c.id} 的子元件 ${k} 不存在`;
  const state = new Map<string, "open" | "done">();
  const visit = (cid: string): string | undefined => {
    if (state.get(cid) === "done") return undefined;
    if (state.get(cid) === "open") return `${cid} 是自己的子孫`;
    state.set(cid, "open");
    for (const k of kids(byId.get(cid) as ViewComponent)) {
      const p = visit(k);
      if (p !== undefined) return p;
    }
    state.set(cid, "done");
    return undefined;
  };
  return visit("root");
}

/** The components, each against its own shape, and their tree. */
function componentsOf(
  components: unknown,
): { ok: true; components: ViewComponent[] } | { ok: false; problem: string } {
  if (!Array.isArray(components) || components.length === 0) return fail("components 要是非空陣列");
  if (components.length > UI_VIEW_COMPONENTS) return fail(`元件超過 ${UI_VIEW_COMPONENTS} 個`);
  const out: ViewComponent[] = [];
  for (const [i, c] of components.entries()) {
    const name = (c as { component?: unknown } | null)?.component;
    const schema = typeof name === "string" ? componentSchemas.get(name) : undefined;
    if (schema === undefined)
      return fail(
        UI_INPUTS.includes(String(name))
          ? `components.${i}：${String(name)} 是表單元件，畫面不能有；表單要有一個 ${UI_EVENT} 按鈕`
          : `components.${i}：沒有 ${String(name)} 這種元件`,
      );
    const parsed = schema.safeParse(c);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return fail(`components.${i}（${name}）.${at(issue)}${issue?.message ?? "格式不對"}`);
    }
    out.push(parsed.data as unknown as ViewComponent);
  }
  const tree = treeProblem(out);
  return tree === undefined ? { ok: true, components: out } : fail(tree);
}

/**
 * A screen as the page draws it, the local end having filled in its data. The page takes the
 * local end's word on URLs (accepted): it draws only a call the local end reported done.
 */
export function readDrawnView(
  input: unknown,
): { ok: true; view: UiView } | { ok: false; problem: string } {
  const json = JSON.stringify(input) ?? "";
  if (!withinBytes(json, UI_VIEW_BYTES)) return fail(`畫面超過 ${UI_VIEW_BYTES} 位元組`);
  if (typeof input !== "object" || input === null) return fail("不是物件");
  const { components, dataModel, ...rest } = input as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return fail("只能有 components 與 dataModel");
  const shape =
    shapeProblem(components, "components", 1, { nodes: 0, max: UI_VIEW_NODES }, "components") ??
    shapeProblem(dataModel, "dataModel", 1, { nodes: 0, max: UI_VIEW_DATA_NODES }, "drawn");
  if (shape !== undefined) return fail(shape);
  const read = componentsOf(components);
  if (!read.ok) return read;
  if (typeof dataModel !== "object" || dataModel === null || Array.isArray(dataModel))
    return fail("dataModel 要是物件");
  if (hasAtKey(dataModel)) return fail("dataModel 裡還有沒填入的引用或計算");
  return { ok: true, view: { components: read.components, dataModel: dataModel as never } };
}

function hasAtKey(v: unknown): boolean {
  if (typeof v !== "object" || v === null) return false;
  if (Array.isArray(v)) return v.some(hasAtKey);
  return Object.entries(v).some(([k, x]) => k.startsWith("@") || hasAtKey(x));
}

// --- The model's data model: literal text, references to results, calculations ---

/** `{"@result": <tool call id>, "path": <JSON pointer>, "where"?: {field: text}}` */
const resultRef = z.strictObject({
  "@result": z.string().min(1).max(200),
  path: z
    .string()
    .max(200)
    .regex(/^(?:\/[^\s]*)?$/, "path 是以 / 開頭的 JSON pointer，整份寫空字串"),
  where: z.record(field, text(UI_LABEL_CHARS)).optional(),
});
export type ResultRef = z.infer<typeof resultRef>;

const calcOp = z.enum(UI_CALCS);
const days = z.int().min(1).max(3660);
const back = z.int().min(1).max(10_000);
/** A calculation on each item, below `each`: fields relative to the item. */
const itemCalc = z.strictObject({
  calc: calcOp,
  of: field,
  field: field.optional(),
  back: back.optional(),
  days: days.optional(),
  dates: field.optional(),
  maxGapDays: days.optional(),
});
/** The most fields a pivot makes, its key's included. */
export const UI_PIVOT_FIELDS = 24;
const calcSpec = z.strictObject({
  "@calc": z.union([calcOp, z.literal("each"), z.literal("pivot")]),
  of: z.unknown(),
  field: field.optional(),
  back: back.optional(),
  days: days.optional(),
  dates: z.unknown().optional(),
  maxGapDays: days.optional(),
  set: z.record(field, itemCalc).optional(),
  /** pivot: the names of a row's places when rows are arrays, e.g. a result's `columns`. */
  columns: z.unknown().optional(),
  key: field.optional(),
  by: field.optional(),
  value: field.optional(),
  groups: z.record(field, z.array(text(UI_LABEL_CHARS)).min(1).max(UI_PIVOT_FIELDS)).optional(),
});

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The data model as the model wrote it: text, lists and objects of text, references to results
 * and calculations. A number, or a number written as text, must be named from a result: the model
 * copies none.
 */
function modelDataProblem(v: unknown, where: string, inCalc: boolean): string | undefined {
  if (typeof v === "number" || typeof v === "boolean")
    return `${where}：資料裡的數字要用 @result 引用工具結果或 @calc 計算，不能自己寫`;
  if (typeof v === "string") {
    if (NUMERIC.test(v))
      return `${where}：「${v}」是數字，要用 @result 引用工具結果或 @calc 計算，不能自己寫`;
    return undefined;
  }
  if (v === null || typeof v !== "object") return undefined;
  if (Array.isArray(v)) {
    for (const [i, x] of v.entries()) {
      const p = modelDataProblem(x, `${where}.${i}`, inCalc);
      if (p !== undefined) return p;
    }
    return undefined;
  }
  if ("@result" in v) {
    const r = resultRef.safeParse(v);
    return r.success ? undefined : `${where}.${at(r.error.issues[0])}${r.error.issues[0]?.message}`;
  }
  if ("@path" in v) {
    if (!inCalc) return `${where}：@path 只能寫在 @calc 的 of 或 dates 裡`;
    return bind.safeParse(v).success && String(v["@path"]).startsWith("/")
      ? undefined
      : `${where}：@path 要以 / 開頭`;
  }
  if ("@calc" in v) {
    const c = calcSpec.safeParse(v);
    if (!c.success) return `${where}.${at(c.error.issues[0])}${c.error.issues[0]?.message}`;
    const p =
      modelDataProblem(c.data.of, `${where}.of`, true) ??
      (c.data.dates === undefined || typeof c.data.dates === "string"
        ? undefined
        : modelDataProblem(c.data.dates, `${where}.dates`, true)) ??
      (c.data.columns === undefined
        ? undefined
        : modelDataProblem(c.data.columns, `${where}.columns`, true));
    if (p !== undefined) return p;
    if (c.data["@calc"] === "each" && Object.keys(c.data.set ?? {}).length === 0)
      return `${where}：each 的 set 至少要有一項`;
    if (
      c.data["@calc"] === "pivot" &&
      (c.data.key === undefined || c.data.by === undefined || c.data.value === undefined)
    )
      return `${where}：pivot 要有 key、by 與 value`;
    if (c.data.maxGapDays !== undefined && c.data.dates === undefined)
      return `${where}：用 maxGapDays 時要給 dates（日期陣列）`;
    for (const [name, s] of Object.entries(c.data.set ?? {}))
      if (s.maxGapDays !== undefined && s.dates === undefined)
        return `${where}.set.${name}：用 maxGapDays 時要給 dates（日期欄位）`;
    return undefined;
  }
  for (const [k, x] of Object.entries(v)) {
    if (k.startsWith("@")) return `${where}.${k}：資料只認 @result、@calc 與 @calc 裡的 @path`;
    const p = modelDataProblem(x, `${where}.${k}`, inCalc);
    if (p !== undefined) return p;
  }
  return undefined;
}

/** Whether a ui_show input is a form: it takes input from the owner. */
export function isUiForm(components: readonly unknown[]): boolean {
  return components.some(
    (c) => isObject(c) && typeof c.component === "string" && UI_INPUTS.includes(c.component),
  );
}

/**
 * The model's screen before its data is filled in: its components, its data model's rules, and
 * every link-like string it wrote against the URLs the conversation's data tools returned.
 */
export function readViewInput(
  input: unknown,
  urls: UrlCheck,
): { ok: true; view: UiView } | { ok: false; problem: string } {
  const json = JSON.stringify(input) ?? "";
  if (!withinBytes(json, UI_VIEW_INPUT_BYTES))
    return fail(`輸入超過 ${UI_VIEW_INPUT_BYTES} 位元組；資料用 @result 引用工具結果，不要抄`);
  if (!isObject(input)) return fail("輸入要是物件");
  const { components, dataModel = {}, ...rest } = input;
  if (Object.keys(rest).length > 0) return fail("輸入只能有 components 與 dataModel");
  const walk = { nodes: 0, max: UI_VIEW_NODES };
  const shape =
    shapeProblem(components, "components", 1, walk, "components") ??
    shapeProblem(dataModel, "dataModel", 1, walk, "model");
  if (shape !== undefined) return fail(shape);
  const read = componentsOf(components);
  if (!read.ok) return read;
  if (!isObject(dataModel)) return fail("dataModel 要是物件");
  const data = modelDataProblem(dataModel, "dataModel", false);
  if (data !== undefined) return fail(data);
  const link = linksProblem({ components: read.components, dataModel }, urls);
  if (link !== undefined) return fail(link);
  return { ok: true, view: { components: read.components, dataModel } };
}

// --- Filling in: the local end's step between readViewInput and readDrawnView ---

export type ResultSource =
  | { readonly ok: true; readonly json: unknown }
  | { readonly ok: false; readonly problem: string };

/** The value at a JSON pointer, or undefined. */
export function atPointer(root: unknown, pointer: string): unknown {
  if (pointer === "" || pointer === "/") return root;
  let v = root;
  for (const raw of pointer.slice(1).split("/")) {
    const key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (typeof v !== "object" || v === null) return undefined;
    if (Array.isArray(v)) {
      if (!/^\d+$/.test(key)) return undefined;
      v = v[Number(key)];
    } else {
      if (!Object.hasOwn(v, key)) return undefined;
      v = (v as Record<string, unknown>)[key];
    }
  }
  return v;
}

class Refused extends Error {}

/**
 * Rows of a table as one item per `key`: each of the item's fields sums `value` over the rows
 * whose `by` is one of its group's names, or, with no groups, is that field's own name. Rows that
 * are arrays name their places by `columns`. Items keep the order their keys first came in.
 */
function pivotRows(
  rows: readonly unknown[],
  o: {
    columns: readonly unknown[] | undefined;
    key: string;
    by: string;
    value: string;
    groups: Record<string, readonly string[]> | undefined;
  },
  refuse: (why: string) => never,
): Record<string, unknown>[] {
  const place = (name: string) => {
    if (o.columns === undefined) return undefined;
    const i = o.columns.indexOf(name.split("/")[0]);
    if (i === -1) return refuse(`columns 裡沒有 ${name}`);
    return [String(i), ...name.split("/").slice(1)].join("/");
  };
  const read = (row: unknown, name: string) => {
    if (Array.isArray(row) !== (o.columns !== undefined))
      return refuse(
        o.columns === undefined ? "列是陣列時要給 columns" : "給了 columns，列要是陣列",
      );
    return fieldOf(row, place(name) ?? name);
  };
  if (BAD_KEYS.includes(o.key)) return refuse(`key ${o.key} 不能當欄位名`);
  const fieldFor = new Map<string, string>();
  for (const [name, members] of Object.entries(o.groups ?? {}))
    for (const m of members) fieldFor.set(m, name);
  const items = new Map<string, Record<string, unknown>>();
  const fields = new Set<string>([o.key]);
  for (const row of rows) {
    const k = read(row, o.key);
    const by = read(row, o.by);
    if (k === undefined || k === null || by === undefined || by === null) continue;
    const f = o.groups === undefined ? String(by) : fieldFor.get(String(by));
    if (f === undefined) continue;
    if (BAD_KEYS.includes(f) || f.startsWith("@")) return refuse(`${o.by} 的值 ${f} 不能當欄位名`);
    fields.add(f);
    if (fields.size > UI_PIVOT_FIELDS)
      return refuse(`欄位超過 ${UI_PIVOT_FIELDS} 個，用 groups 指定`);
    let item = items.get(String(k));
    if (item === undefined) {
      item = { [o.key]: k };
      items.set(String(k), item);
    }
    const v = read(row, o.value);
    const had = item[f];
    if (typeof v === "number" && Number.isFinite(v))
      item[f] = (typeof had === "number" ? had : 0) + v;
    else if (had === undefined) item[f] = null;
  }
  return [...items.values()];
}

/**
 * JSON bytes of v, counted only until they pass `cap`: a value holding one large part many times
 * is measured without writing it out.
 */
function jsonBytesPast(v: unknown, cap: number): number {
  let n = 0;
  const walk = (x: unknown): void => {
    if (Array.isArray(x)) {
      n += 2 + Math.max(0, x.length - 1);
      for (const y of x) {
        if (n > cap) return;
        walk(y ?? null);
      }
    } else if (typeof x === "object" && x !== null) {
      const entries = Object.entries(x).filter(([, y]) => y !== undefined);
      n += 2 + Math.max(0, entries.length - 1);
      for (const [k, y] of entries) {
        if (n > cap) return;
        n += utf8Bytes(JSON.stringify(k)) + 1;
        walk(y);
      }
    } else n += utf8Bytes(JSON.stringify(x) ?? "");
  };
  walk(v);
  return n;
}

/**
 * The data model with every @result replaced by the data it names and every @calc by its value.
 * A @path inside a calculation reads the filled-in model, so a calculation may use another's.
 * What it fills in counts against UI_VIEW_BYTES as it goes: naming one large result many times
 * is refused before the copies are written out.
 */
export function resolveView(
  view: UiView,
  result: (callId: string) => ResultSource,
): { ok: true; view: UiView } | { ok: false; problem: string } {
  const done = new Map<string, unknown>();
  const busy = new Set<string>();
  const refuse = (where: string, why: string): never => {
    throw new Refused(`${where}：${why}`);
  };
  const tooBig = `填入的資料超過 ${UI_VIEW_BYTES} 位元組；同一份結果不要重複引用，只引用需要的路徑，或少放幾項`;
  let spent = 0;

  const ref = (r: ResultRef, where: string): unknown => {
    const source = result(r["@result"]);
    if (!source.ok) return refuse(`${where}.@result`, source.problem);
    const found = atPointer(source.json, r.path);
    if (found === undefined)
      return refuse(
        `${where}.path`,
        `${r["@result"]} 的結果裡沒有 ${r.path === "" ? "內容" : r.path}`,
      );
    if (r.where === undefined) return found;
    if (!Array.isArray(found)) return refuse(`${where}.where`, `${r.path} 不是陣列`);
    const want = Object.entries(r.where);
    const hit = found.find((item) => want.every(([f, v]) => String(fieldOf(item, f)) === v));
    if (hit === undefined) {
      const seen = found
        .slice(0, 20)
        .map((item) => String(fieldOf(item, want[0]?.[0] ?? "")))
        .join("、");
      return refuse(
        `${where}.where`,
        `${r.path} 裡沒有 ${want.map(([f, v]) => `${f}=${v}`).join("、")}（有 ${seen}${found.length > 20 ? "…" : ""}）`,
      );
    }
    return hit;
  };

  /** A calculation's list: a @path into the filled model, a result, or (for each) a list. */
  const listOf = (v: unknown, where: string): unknown => {
    if (isObject(v) && typeof v["@path"] === "string") return pathValue(v["@path"], where);
    return fill(v, where);
  };

  /** A pointer into the model, through any reference or calculation on the way. */
  const pathValue = (p: string, where: string): unknown => {
    if (done.has(p)) return done.get(p);
    if (busy.has(p)) return refuse(where, `${p} 的計算用到自己`);
    busy.add(p);
    const keys = p === "/" ? [] : p.slice(1).split("/");
    let node: unknown = view.dataModel;
    let soFar = "";
    let i = 0;
    for (; i < keys.length; i++) {
      if (isObject(node) && ("@result" in node || "@calc" in node)) break;
      node = atPointer(node, `/${keys[i]}`);
      soFar += `/${keys[i]}`;
      if (node === undefined) return refuse(where, `dataModel 裡沒有 ${p}`);
    }
    let v: unknown;
    if (i < keys.length) {
      v = atPointer(pathValue(soFar === "" ? "/" : soFar, where), `/${keys.slice(i).join("/")}`);
      if (v === undefined) return refuse(where, `dataModel 裡沒有 ${p}`);
    } else v = fill(node, p, true);
    busy.delete(p);
    done.set(p, v);
    return v;
  };

  const applyCalc = (
    op: UiCalc,
    list: unknown,
    args: { field?: string | undefined } & CalcArgs,
    where: string,
  ) => {
    if (!Array.isArray(list)) return refuse(where, `${op} 的 of 要是陣列`);
    const values = args.field === undefined ? list : list.map((x) => fieldOf(x, args.field ?? ""));
    if ((args.days !== undefined || args.maxGapDays !== undefined) && !Array.isArray(args.dates))
      return refuse(where, "用 days 或 maxGapDays 時要給 dates（日期陣列）");
    return calc(op, values, args);
  };

  const compute = (c: z.infer<typeof calcSpec>, where: string): unknown => {
    const list = listOf(c.of, `${where}/of`);
    if (c["@calc"] === "each") {
      if (!Array.isArray(list)) return refuse(where, "each 的 of 要是陣列");
      // Items times set entries could be built far past the budget before fill counts them.
      let left = UI_VIEW_BYTES - spent;
      return list.map((item, i) => {
        if (!isObject(item)) return refuse(`${where}/of/${i}`, "each 的每一項要是物件");
        const added: Record<string, unknown> = { ...item };
        for (const [name, s] of Object.entries(c.set ?? {})) {
          const at = `${where}/set/${name}（第 ${i} 項）`;
          added[name] = applyCalc(
            s.calc,
            fieldOf(item, s.of),
            {
              ...(s.field === undefined ? {} : { field: s.field }),
              ...(s.back === undefined ? {} : { back: s.back }),
              ...(s.days === undefined ? {} : { days: s.days }),
              ...(s.dates === undefined ? {} : { dates: fieldOf(item, s.dates) as unknown[] }),
              ...(s.maxGapDays === undefined ? {} : { maxGapDays: s.maxGapDays }),
            },
            at,
          );
          left -= jsonBytesPast(added[name], left);
          if (left < 0) return refuse(at, tooBig);
        }
        return added;
      });
    }
    if (c["@calc"] === "pivot") {
      if (!Array.isArray(list)) return refuse(where, "pivot 的 of 要是陣列");
      const columns = c.columns === undefined ? undefined : listOf(c.columns, `${where}/columns`);
      if (columns !== undefined && !Array.isArray(columns))
        return refuse(`${where}/columns`, "columns 要是欄位名稱的陣列");
      return pivotRows(
        list,
        { columns, key: c.key ?? "", by: c.by ?? "", value: c.value ?? "", groups: c.groups },
        (why) => refuse(where, why),
      );
    }
    const dates =
      c.dates === undefined
        ? undefined
        : typeof c.dates === "string"
          ? undefined
          : listOf(c.dates, `${where}/dates`);
    return applyCalc(
      c["@calc"],
      list,
      {
        ...(c.field === undefined ? {} : { field: c.field }),
        ...(c.back === undefined ? {} : { back: c.back }),
        ...(c.days === undefined ? {} : { days: c.days }),
        ...(dates === undefined ? {} : { dates: dates as unknown[] }),
        ...(c.maxGapDays === undefined ? {} : { maxGapDays: c.maxGapDays }),
      },
      where,
    );
  };

  /**
   * A node's value. Reached by a pointer (viaPath), its children are filled by theirs, so a value
   * another calculation reads by @path is filled, and counted, once.
   */
  const fill = (v: unknown, where: string, viaPath = false): unknown => {
    const child = (k: string, x: unknown) => {
      const at = `${where === "/" ? "" : where}/${k.replaceAll("~", "~0").replaceAll("/", "~1")}`;
      return viaPath ? pathValue(at, at) : fill(x, at);
    };
    if (Array.isArray(v)) return v.map((x, i) => child(String(i), x));
    if (!isObject(v)) return v;
    if (!("@result" in v) && !("@calc" in v))
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, child(k, x)]));
    // The one place filled-in values count, once for each place they are put: a calculation that
    // hands back what it read by @path counts again, as the drawn screen writes it out again.
    const out = "@result" in v ? ref(v as ResultRef, where) : compute(calcSpec.parse(v), where);
    spent += jsonBytesPast(out, UI_VIEW_BYTES - spent);
    if (spent > UI_VIEW_BYTES) refuse(where, tooBig);
    return out;
  };

  try {
    const dataModel = pathValue("/", "dataModel") as Record<string, unknown>;
    return { ok: true, view: { components: view.components, dataModel } };
  } catch (e) {
    if (e instanceof Refused) return fail(e.message);
    throw e;
  }
}
