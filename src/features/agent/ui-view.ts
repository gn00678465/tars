import { withinBytes } from "@tars/protocol";
import {
  atPointer,
  linksProblem,
  readDrawnView,
  readViewInput,
  resolveView,
  type ResultSource,
  UI_VIEW_BYTES,
  type UiView,
  urlsIn,
} from "@tars/protocol/ui-view";
import { fieldOf, formatValue } from "@tars/protocol/ui-values";
import type { ToolOutcome } from "./tools.ts";
import type { Item, ToolCallBody } from "./types.ts";

/**
 * A URL or a @result counts only from a result that fetched data: a script run, an MCP call, a
 * file read. Other results can repeat what a model wrote: a screen's title, an owner's answer, a
 * wiki page.
 */
export function fetchesData(call: Pick<ToolCallBody, "name" | "input">): boolean {
  if (call.name === "file_read" || call.name === "mcp_call") return true;
  const argv = (call.input as { argv?: unknown } | null)?.argv;
  return call.name === "tars" && Array.isArray(argv) && argv[0] === "script" && argv[1] === "run";
}

/** The largest whole result kept for a @result, the screen's own limit. */
export const WHOLE_RESULT_BYTES = UI_VIEW_BYTES;

/** Whether a data tool's whole result fits what tool_texts keeps. */
export const keepsWhole = (text: string) => withinBytes(text, WHOLE_RESULT_BYTES);

const SOURCE_TOOLS = "tars script run、file_read 或 mcp_call";

/** Where the data is in a data tool's whole text: a run's stdout, or all of it for the others. */
function payloadOf(name: string, text: string): string {
  if (name !== "tars") return text;
  const head = "\n--- stdout ---\n";
  const start = text.indexOf(head);
  if (start === -1) return text;
  const end = text.indexOf("\n--- stderr ---\n", start + head.length);
  return text.slice(start + head.length, end === -1 ? undefined : end);
}

export interface ViewSources {
  /** The URLs a link may name: in what the model saw of each data tool's result, or in all of it. */
  readonly urls: ReadonlySet<string>;
  /** The result a @result names, by the call id the model gave it, parsed as JSON. */
  readonly result: (from: string) => ResultSource;
}

/**
 * What a ui_show screen may name: `whole` gives a data tool's result as it ran, not as
 * tool_result_bytes cut it for the model.
 */
export function viewSources(
  items: readonly Item[],
  whole: (callId: string) => string | undefined,
): ViewSources {
  const calls = new Map<string, ToolCallBody>();
  for (const i of items)
    if (i.kind === "tool_call" && fetchesData(i.body)) calls.set(i.body.callId, i.body);
  const urls = new Set<string>();
  for (const i of items) {
    if (i.kind !== "tool_result" || i.body.status !== "done" || !calls.has(i.body.callId)) continue;
    for (const u of urlsIn(i.body.text)) urls.add(u);
    for (const u of urlsIn(whole(i.body.callId) ?? "")) urls.add(u);
  }
  const read = (from: string): ResultSource => {
    const failed = (problem: string): ResultSource => ({ ok: false, problem });
    const call = items.findLast((i) => i.kind === "tool_call" && i.body.providerCallId === from);
    if (call?.kind !== "tool_call")
      return failed(`找不到工具呼叫 ${from}，@result 要填這個對話裡 ${SOURCE_TOOLS} 的工具呼叫 id`);
    if (!fetchesData(call.body))
      return failed(
        `${from} 是 ${call.body.name}，不是取資料的工具，@result 要指向 ${SOURCE_TOOLS}`,
      );
    const done = items.some(
      (i) =>
        i.kind === "tool_result" && i.body.callId === call.body.callId && i.body.status === "done",
    );
    if (!done) return failed(`${from} 沒有成功的結果`);
    const text = whole(call.body.callId);
    if (text === undefined)
      return failed(
        `${from} 的完整結果沒有存下（超過 ${WHOLE_RESULT_BYTES} 位元組，或是更新 tars 以前的結果）。太大就改用腳本查詢縮小範圍；舊結果重新執行一次再引用`,
      );
    try {
      return { ok: true, json: JSON.parse(payloadOf(call.body.name, text)) };
    } catch {
      return failed(
        `${from} 的結果不是一份完整的 JSON，沒辦法用 path 取值；文字結果裡的標題與網址照抄成字串`,
      );
    }
  };
  const cache = new Map<string, ResultSource>();
  return {
    urls,
    result: (from) => {
      const kept = cache.get(from);
      if (kept !== undefined) return kept;
      const got = read(from);
      cache.set(from, got);
      return got;
    },
  };
}

export type ViewOutcome = ToolOutcome & {
  /** What the page draws: the screen with its data filled in. */
  readonly drawn?: UiView;
};

const refused = (why: string): ToolOutcome => ({
  status: "failed",
  text: `畫面沒有顯示：${why}。改好再呼叫 ui_show。`,
  truncated: false,
});

/** A ui_show screen: checked, its data filled in, checked again as the page will. */
export function uiView(input: unknown, via: "tty" | "remote", sources: ViewSources): ViewOutcome {
  const read = readViewInput(input, { kind: "seen", urls: sources.urls });
  if (!read.ok) return refused(read.problem);
  const filled = resolveView(read.view, sources.result);
  if (!filled.ok) return refused(filled.problem);
  const link = linksProblem(filled.view, { kind: "seen", urls: sources.urls });
  if (link !== undefined) return refused(link);
  const drawn = readDrawnView(filled.view);
  if (!drawn.ok) return refused(`${drawn.problem}；減少引用的資料，例如少放幾項或縮短期間`);
  const items = read.view.components.length;
  if (via === "remote")
    return {
      status: "done",
      text: `已在網頁顯示畫面，共 ${items} 個元件。`,
      truncated: false,
      drawn: drawn.view,
    };
  return {
    status: "done",
    text: `終端不能畫畫面，下面是同樣資料的文字摘要。把要點照規則寫進回覆。\n\n${viewText(drawn.view)}`,
    truncated: false,
    drawn: drawn.view,
  };
}

const cell = (v: unknown, format?: "percent"): string => {
  if (Array.isArray(v)) {
    if (v.length <= 6 && v.every((x) => typeof x === "string")) return v.join("、");
    const last = v.at(-1);
    return `${v.length} 筆${last === undefined || typeof last === "object" ? "" : `，最後 ${formatValue(last)}`}`;
  }
  if (typeof v === "object" && v !== null) return "…";
  return formatValue(v, format).replaceAll("|", "／").replaceAll("\n", " ");
};

const ROWS = 50;
const COLS = 8;

const table = (title: string, heads: string[], rows: string[][]) => [
  "",
  `${title}（${rows.length} 項${rows.length > ROWS ? `，列前 ${ROWS} 項` : ""}）`,
  `| ${heads.join(" | ")} |`,
  `|${heads.map(() => "---").join("|")}|`,
  ...rows.slice(0, ROWS).map((r) => `| ${r.join(" | ")} |`),
];

const relative = (v: unknown): string | undefined => {
  const p = (v as { "@path"?: unknown } | null)?.["@path"];
  return typeof p === "string" && !p.startsWith("/") ? p : undefined;
};

/**
 * A Collection's items as the page shows them: one row each, a column for every field its
 * template names directly (a title, a code, a value) and for each labelled change.
 */
function collectionTable(view: UiView, c: UiView["components"][number]) {
  const from = (c.items as { "@path"?: unknown } | undefined)?.["@path"];
  const kid = (c.children as { componentId?: unknown } | undefined)?.componentId;
  const template = view.components.find((x) => x.id === kid);
  if (typeof from !== "string" || template === undefined) return undefined;
  const items = atPointer(view.dataModel, from);
  if (!Array.isArray(items)) return undefined;
  const cols: { head: string; field: string; format?: "percent" }[] = [];
  for (const [prop, v] of Object.entries(template)) {
    const f = relative(v);
    if (f !== undefined) cols.push({ head: f, field: f });
    else if (prop === "changes" && Array.isArray(v))
      for (const ch of v as { label?: unknown; value?: unknown }[]) {
        const cf = relative(ch.value);
        if (cf !== undefined && typeof ch.label === "string")
          cols.push({ head: ch.label, field: cf, format: "percent" });
      }
  }
  if (cols.length === 0) return undefined;
  const shown = cols.slice(0, COLS);
  return {
    from,
    lines: table(
      from.slice(1),
      shown.map((x) => x.head),
      items.map((item) => shown.map((x) => cell(fieldOf(item, x.field), x.format))),
    ),
  };
}

/** An item's fields, and one level into an object field: `p/name`. Values before lists. */
function fieldsOf(items: readonly object[]): string[] {
  const seen = new Map<string, boolean>();
  for (const x of items)
    for (const [k, v] of Object.entries(x)) {
      if (typeof v === "object" && v !== null && !Array.isArray(v))
        for (const [k2, v2] of Object.entries(v))
          seen.set(`${k}/${k2}`, typeof v2 !== "object" || v2 === null);
      else seen.set(k, typeof v !== "object" || v === null);
    }
  const all = [...seen.keys()];
  return [...all.filter((f) => seen.get(f)), ...all.filter((f) => !seen.get(f))].slice(0, COLS);
}

/**
 * The terminal's view of a screen: its titles and texts, each Collection as the rows the page
 * shows, then each other list of items in the data as a table of their fields. No layout
 * survives, the numbers do.
 */
export function viewText(view: UiView): string {
  const lines: string[] = [];
  for (const c of view.components) {
    const t = c.title ?? c.text;
    if (typeof t === "string" && t.trim() !== "")
      lines.push(c.component === "Text" ? t : `## ${t}`);
  }
  const listed = new Set<string>();
  for (const c of view.components) {
    if (c.component !== "Collection") continue;
    const got = collectionTable(view, c);
    if (got === undefined || listed.has(got.from)) continue;
    listed.add(got.from);
    lines.push(...got.lines);
  }
  for (const [key, v] of Object.entries(view.dataModel)) {
    if (
      listed.has(`/${key}`) ||
      !Array.isArray(v) ||
      !v.every((x) => typeof x === "object" && x !== null && !Array.isArray(x))
    )
      continue;
    const fields = fieldsOf(v as object[]);
    if (fields.length === 0) continue;
    lines.push(
      ...table(
        key,
        fields,
        v.map((x) => fields.map((f) => cell(fieldOf(x, f)))),
      ),
    );
  }
  const scalars = Object.entries(view.dataModel).filter(
    ([, v]) => typeof v === "string" || typeof v === "number",
  );
  if (scalars.length > 0) lines.push("", ...scalars.map(([k, v]) => `- ${k}：${cell(v)}`));
  return lines.join("\n");
}
